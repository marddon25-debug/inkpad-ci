// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {UniWarpFactory} from "../../src/crosschain/UniWarpFactory.sol";

interface IWarp {
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function routers(uint32 domain) external view returns (bytes32);
    function owner() external view returns (address);
    function handle(uint32 origin, bytes32 sender, bytes calldata message) external payable;
    function destinationGas(uint32 domain) external view returns (uint256);
    function enrollRemoteRouters(uint32[] calldata domains, bytes32[] calldata routers) external;
}

/// The real route on real chains: forks of Arc, Robinhood Chain and BNB Chain mainnet, Hyperlane's published router
/// bytecode, each chain's live Mailbox. Delivery is the Mailbox calling `handle` (what `process` does after the ISM
/// verifies), so everything below the ISM is the production path.
contract UniWarpFactoryForkTest is Test {
    address constant DETERMINISTIC_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint32 constant ARC = 5042;
    uint32 constant RH = 4663;
    uint32 constant BSC = 56;
    address constant MB_ARC = 0x7f50C5776722630a0024fAE05fDe8b47571D7B39;
    address constant MB_RH = 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7;
    address constant MB_BSC = 0x2971b9Aec44bE4eb673DF1B88cDB57b96eefe8a4;
    /// A live UniPad Arc launch (LaunchToken).
    address constant TOKEN = 0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B;
    bytes32 constant FACTORY_SALT = keccak256("unipad.warp.v1");

    bytes collateralCode;
    bytes syntheticCode;
    uint256 arcFork;
    uint256 rhFork;
    uint256 bscFork;
    string name_;
    string symbol_;
    uint8 decimals_;
    address user = address(0xA11CE);

    function setUp() public {
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        syntheticCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20.hex"));
        arcFork = vm.createFork(vm.envOr("ARC_FORK_RPC", string("https://arc-rpc.publicnode.com")));
        rhFork = vm.createFork(vm.envOr("RH_FORK_RPC", string("https://rpc.mainnet.chain.robinhood.com")));
        bscFork = vm.createFork(vm.envOr("BSC_FORK_RPC", string("https://bsc-rpc.publicnode.com")));
        // Hyperlane's routers are cancun bytecode (PUSH0, TLOAD); this repo's default EVM is berlin for the 0.7.6
        // vendor code. All three chains run cancun opcodes (probed live), so the test EVM must too.
        _sel(arcFork);
        name_ = IERC20Metadata(TOKEN).name();
        symbol_ = IERC20Metadata(TOKEN).symbol();
        decimals_ = IERC20Metadata(TOKEN).decimals();
    }

    function _sel(uint256 id) internal {
        vm.selectFork(id);
        vm.setEvmVersion("cancun");
    }

    function _factoryInit() internal view returns (bytes memory) {
        return abi.encodePacked(
            type(UniWarpFactory).creationCode,
            abi.encode([ARC, RH, BSC], [MB_ARC, MB_RH, MB_BSC], keccak256(collateralCode), keccak256(syntheticCode))
        );
    }

    /// Deploy the factory through the deterministic deployer (as the owner would) - same address on every chain.
    function _factory() internal returns (UniWarpFactory f) {
        bytes memory init = _factoryInit();
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DETERMINISTIC_DEPLOYER, FACTORY_SALT, keccak256(init))))));
        if (predicted.code.length == 0) {
            (bool ok,) = DETERMINISTIC_DEPLOYER.call(abi.encodePacked(FACTORY_SALT, init));
            require(ok && predicted.code.length != 0, "factory deploy");
        }
        return UniWarpFactory(predicted);
    }

    function _deploy(UniWarpFactory f) internal returns (address) {
        return f.deployRoute(collateralCode, syntheticCode, TOKEN, name_, symbol_, decimals_);
    }

    function _predict(UniWarpFactory f, uint32 d) internal view returns (address) {
        return f.routerAddress(collateralCode, syntheticCode, d, TOKEN, name_, symbol_, decimals_);
    }

    function test_fullRoute_arcToBscAndBack() public {
        uint256 amount = 1_000e18;

        // ── Arc: deploy + lock ──
        _sel(arcFork);
        UniWarpFactory fa = _factory();
        address arcRouter = _deploy(fa);
        assertEq(arcRouter, _predict(fa, ARC), "arc router at its predicted address");
        assertEq(IWarp(arcRouter).owner(), address(0), "nobody owns the route");
        address bscRouterPredicted = _predict(fa, BSC);
        address rhRouterPredicted = _predict(fa, RH);
        assertEq(IWarp(arcRouter).routers(BSC), bytes32(uint256(uint160(bscRouterPredicted))), "arc enrolled bsc");
        assertEq(IWarp(arcRouter).routers(RH), bytes32(uint256(uint160(rhRouterPredicted))), "arc enrolled rh");
        assertEq(IWarp(arcRouter).destinationGas(BSC), fa.GAS_TO_REMOTE());
        emit log_named_address("factory", address(fa));
        emit log_named_address("route arc", arcRouter);
        emit log_named_address("route rh", rhRouterPredicted);
        emit log_named_address("route bsc", bscRouterPredicted);

        deal(TOKEN, user, amount);
        vm.deal(user, 10 ether); // Arc native = USDC (18 dp): pays the interchain gas
        uint256 fee = IWarp(arcRouter).quoteGasPayment(BSC);
        vm.startPrank(user);
        IERC20(TOKEN).approve(arcRouter, amount);
        IWarp(arcRouter).transferRemote{value: fee}(BSC, bytes32(uint256(uint160(user))), amount);
        vm.stopPrank();
        assertEq(IERC20(TOKEN).balanceOf(arcRouter), amount, "locked on Arc");
        assertEq(IERC20(TOKEN).balanceOf(user), 0);
        emit log_named_uint("Arc->BSC interchain gas (native wei)", fee);

        // ── BSC: deploy (same factory address) + deliver ──
        _sel(bscFork);
        UniWarpFactory fb = _factory();
        assertEq(address(fb), address(fa), "factory has the same address on every chain");
        address bscRouter = _deploy(fb);
        assertEq(bscRouter, bscRouterPredicted, "bsc router where Arc enrolled it");
        assertEq(IWarp(bscRouter).routers(ARC), bytes32(uint256(uint160(arcRouter))), "bsc enrolled arc");
        assertEq(IWarp(bscRouter).owner(), address(0));
        assertEq(IERC20Metadata(bscRouter).symbol(), symbol_);

        bytes memory body = abi.encodePacked(bytes32(uint256(uint160(user))), amount);
        vm.prank(MB_BSC);
        IWarp(bscRouter).handle(ARC, bytes32(uint256(uint160(arcRouter))), body);
        assertEq(IERC20(bscRouter).balanceOf(user), amount, "minted on BSC");

        // tradeable: the bridged copy seeds a real PancakeSwap v2 pool and sells into it
        {
            address pcs = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
            address wbnb = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
            vm.deal(user, 2 ether);
            vm.startPrank(user);
            IERC20(bscRouter).approve(pcs, type(uint256).max);
            (bool ok,) = pcs.call{value: 1 ether}(abi.encodeWithSignature(
                "addLiquidityETH(address,uint256,uint256,uint256,address,uint256)", bscRouter, amount / 4, 0, 0, user, block.timestamp + 600));
            require(ok, "addLiquidityETH");
            address[] memory path = new address[](2);
            path[0] = bscRouter;
            path[1] = wbnb;
            uint256 bnbBefore = user.balance;
            (ok,) = pcs.call(abi.encodeWithSignature(
                "swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)", amount / 100, 0, path, user, block.timestamp + 600));
            require(ok, "sell on PancakeSwap");
            vm.stopPrank();
            assertGt(user.balance, bnbBefore, "sold the bridged copy for BNB");
            emit log_named_uint("BNB from selling 1% of the bridged amount", user.balance - bnbBefore);
        }
        uint256 onBsc = IERC20(bscRouter).balanceOf(user);

        // a message claiming to come from any other Arc sender is refused
        vm.prank(MB_BSC);
        vm.expectRevert();
        IWarp(bscRouter).handle(ARC, bytes32(uint256(uint160(address(0xBAD)))), body);
        // and only the mailbox can deliver
        vm.expectRevert();
        IWarp(bscRouter).handle(ARC, bytes32(uint256(uint160(arcRouter))), body);
        // nobody can enroll a fake router
        uint32[] memory ds = new uint32[](1);
        bytes32[] memory rs = new bytes32[](1);
        ds[0] = ARC;
        rs[0] = bytes32(uint256(uint160(address(0xBAD))));
        vm.expectRevert();
        IWarp(bscRouter).enrollRemoteRouters(ds, rs);

        // ── BSC -> Arc: burn half ──
        vm.deal(user, 1 ether);
        uint256 back = amount / 2;
        uint256 feeBack = IWarp(bscRouter).quoteGasPayment(ARC);
        vm.prank(user);
        IWarp(bscRouter).transferRemote{value: feeBack}(ARC, bytes32(uint256(uint160(user))), back);
        assertEq(IERC20(bscRouter).balanceOf(user), onBsc - back, "burned on BSC");
        assertEq(IERC20(bscRouter).totalSupply(), amount - back, "supply on BSC == what is still locked on Arc");
        emit log_named_uint("BSC->Arc interchain gas (BNB wei)", feeBack);

        // ── Arc: release ──
        _sel(arcFork);
        vm.prank(MB_ARC);
        IWarp(arcRouter).handle(BSC, bytes32(uint256(uint160(bscRouter))), abi.encodePacked(bytes32(uint256(uint160(user))), back));
        assertEq(IERC20(TOKEN).balanceOf(user), back, "released on Arc");
        assertEq(IERC20(TOKEN).balanceOf(arcRouter), amount - back, "collateral == supply still away");
    }

    function test_robinhoodRouterLandsWhereArcEnrolledIt() public {
        _sel(arcFork);
        UniWarpFactory fa = _factory();
        address predicted = _predict(fa, RH);
        address arcRouter = _deploy(fa);
        _sel(rhFork);
        UniWarpFactory fr = _factory();
        assertEq(address(fr), address(fa));
        address rhRouter = _deploy(fr);
        assertEq(rhRouter, predicted);
        assertEq(IWarp(rhRouter).routers(ARC), bytes32(uint256(uint160(arcRouter))));
        assertEq(IWarp(rhRouter).destinationGas(ARC), fr.GAS_TO_HOME());
        uint256 fee = IWarp(rhRouter).quoteGasPayment(ARC);
        emit log_named_uint("RH->Arc interchain gas (ETH wei)", fee);
    }

    function test_refusals() public {
        _sel(arcFork);
        UniWarpFactory f = _factory();
        // any other bytecode
        bytes memory evil = bytes.concat(collateralCode, hex"00");
        vm.expectRevert(UniWarpFactory.WrongCode.selector);
        f.deployRoute(evil, syntheticCode, TOKEN, name_, symbol_, decimals_);
        // metadata that is not the token's own, on HOME
        vm.expectRevert(UniWarpFactory.WrongMetadata.selector);
        f.deployRoute(collateralCode, syntheticCode, TOKEN, "Fake", symbol_, decimals_);
        // twice
        address r = _deploy(f);
        vm.expectRevert(abi.encodeWithSelector(UniWarpFactory.AlreadyDeployed.selector, r));
        _deploy(f);
    }

    function test_wrongNameOnRemoteIsInert() public {
        _sel(arcFork);
        UniWarpFactory fa = _factory();
        address arcRouter = _deploy(fa);
        address realBsc = _predict(fa, BSC);
        _sel(bscFork);
        UniWarpFactory fb = _factory();
        // a griefer deploys a "route" for the same token under another name first
        address fake = fb.deployRoute(collateralCode, syntheticCode, TOKEN, "Not It", symbol_, decimals_);
        assertTrue(fake != realBsc, "a different identity is a different address");
        // the real one still deploys where Arc enrolled it, and Arc never trusts the fake
        address real = _deploy(fb);
        assertEq(real, realBsc);
        _sel(arcFork);
        vm.prank(MB_ARC);
        vm.expectRevert();
        IWarp(arcRouter).handle(BSC, bytes32(uint256(uint160(fake))), abi.encodePacked(bytes32(uint256(uint160(user))), uint256(1)));
    }
}
