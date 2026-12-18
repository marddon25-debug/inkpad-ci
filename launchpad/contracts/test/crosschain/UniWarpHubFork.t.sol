// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {UniWarpHub} from "../../src/crosschain/UniWarpHub.sol";

interface IHubWarp {
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function routers(uint32 domain) external view returns (bytes32);
    function owner() external view returns (address);
    function handle(uint32 origin, bytes32 sender, bytes calldata message) external payable;
    function destinationGas(uint32 domain) external view returns (uint256);
    function enrollRemoteRouter(uint32 domain, bytes32 router) external;
    function domains() external view returns (uint32[] memory);
}

contract HomeToken is ERC20 {
    constructor() ERC20("Hub Home", "HUBH") {
        _mint(msg.sender, 1_000_000e18);
    }
}

/// Real forks of Arc, Robinhood Chain, BNB Chain and Base mainnet with each chain's live Hyperlane Mailbox and Hyperlane's
/// published router bytecode. Delivery is the Mailbox calling `handle` (what `process` does after the default ISM
/// verifies the validators' signatures), so everything below the ISM is the production path.
contract UniWarpHubForkTest is Test {
    address constant DETERMINISTIC_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 constant HUB_SALT = keccak256("unipad.warphub.v1");
    uint32 constant ETH = 1;
    uint32 constant OP = 10;
    uint32 constant BSC = 56;
    uint32 constant POLY = 137;
    uint32 constant MONAD = 143;
    uint32 constant RH = 4663;
    uint32 constant ARC = 5042;
    uint32 constant BASE = 8453;
    uint32 constant ARB = 42161;
    uint32 constant AVAX = 43114;
    uint32 constant SOLANA = 1399811149;
    /// A live UniPad Arc launch (LaunchToken).
    address constant ARC_TOKEN = 0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B;

    bytes collateralCode;
    bytes syntheticCode;
    uint256 arcFork;
    uint256 bscFork;
    uint256 baseFork;
    address user = address(0xA11CE);

    function setUp() public {
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        syntheticCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20.hex"));
        arcFork = vm.createFork(vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org")));
        bscFork = vm.createFork(vm.envOr("BSC_FORK_RPC", string("https://bsc-rpc.publicnode.com")));
        baseFork = vm.createFork(vm.envOr("BASE_FORK_RPC", string("https://base-rpc.publicnode.com")));
    }

    function _sel(uint256 id) internal {
        vm.selectFork(id);
        vm.setEvmVersion("cancun");
    }

    // The hub's served chains (ascending) and their Mailboxes, read live 2026-10-28 (`localDomain()` == chain id).
    function _cfg() internal pure returns (uint32[] memory d, address[] memory m) {
        d = new uint32[](10);
        m = new address[](10);
        (d[0], m[0]) = (ETH, 0xc005dc82818d67AF737725bD4bf75435d065D239);
        (d[1], m[1]) = (OP, 0xd4C1905BB1D26BC93DAC913e13CaCC278CdCC80D);
        (d[2], m[2]) = (BSC, 0x2971b9Aec44bE4eb673DF1B88cDB57b96eefe8a4);
        (d[3], m[3]) = (POLY, 0x5d934f4e2f797775e53561bB72aca21ba36B96BB);
        (d[4], m[4]) = (MONAD, 0x3a464f746D23Ab22155710f44dB16dcA53e0775E);
        (d[5], m[5]) = (RH, 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7);
        (d[6], m[6]) = (ARC, 0x7f50C5776722630a0024fAE05fDe8b47571D7B39);
        (d[7], m[7]) = (BASE, 0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D);
        (d[8], m[8]) = (ARB, 0x979Ca5202784112f4738403dBec5D0F3B9daabB9);
        (d[9], m[9]) = (AVAX, 0xFf06aFcaABaDDd1fb08371f9ccA15D73D51FeBD6);
    }

    function _hub() internal returns (UniWarpHub h) {
        (uint32[] memory d, address[] memory m) = _cfg();
        bytes memory init = abi.encodePacked(type(UniWarpHub).creationCode, abi.encode(d, m, keccak256(collateralCode), keccak256(syntheticCode)));
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DETERMINISTIC_DEPLOYER, HUB_SALT, keccak256(init))))));
        if (predicted.code.length == 0) {
            (bool ok,) = DETERMINISTIC_DEPLOYER.call(abi.encodePacked(HUB_SALT, init));
            require(ok && predicted.code.length != 0, "hub deploy");
        }
        return UniWarpHub(predicted);
    }

    function _b32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    function _spec(uint32 home, address token, uint32[] memory evm, UniWarpHub.Remote[] memory ext)
        internal
        view
        returns (UniWarpHub.RouteSpec memory s)
    {
        s.home = home;
        s.homeToken = _b32(token);
        s.deployer = address(this);
        s.name = IERC20Metadata(token).name();
        s.symbol = IERC20Metadata(token).symbol();
        s.decimals = IERC20Metadata(token).decimals();
        s.evm = evm;
        s.ext = ext;
    }

    function _three(uint32 a, uint32 b, uint32 c) internal pure returns (uint32[] memory x) {
        x = new uint32[](3);
        (x[0], x[1], x[2]) = (a, b, c);
    }

    function _solana() internal pure returns (UniWarpHub.Remote[] memory x) {
        x = new UniWarpHub.Remote[](1);
        x[0] = UniWarpHub.Remote({domain: SOLANA, router: keccak256("a solana warp program id"), gas: 300_000});
    }

    /// Arc home + BNB Chain + Base + a Solana member: lock on Arc, mint on BSC, BSC -> Base burn/mint, Base -> Arc release.
    function test_arcHome_roundTripThroughTwoRemotes() public {
        uint256 amount = 2_000e18;
        uint32[] memory evm = _three(BSC, ARC, BASE);
        UniWarpHub.Remote[] memory ext = _solana();

        _sel(arcFork);
        UniWarpHub ha = _hub();
        UniWarpHub.RouteSpec memory s = _spec(ARC, ARC_TOKEN, evm, ext);
        uint256 g0 = gasleft();
        address arcR = ha.deployRoute(collateralCode, syntheticCode, s);
        emit log_named_uint("deployRoute gas, home (4 members)", g0 - gasleft());
        address bscR = ha.routerAddress(collateralCode, syntheticCode, BSC, s);
        address baseR = ha.routerAddress(collateralCode, syntheticCode, BASE, s);
        assertEq(arcR, ha.routerAddress(collateralCode, syntheticCode, ARC, s));
        assertEq(IHubWarp(arcR).owner(), address(0), "ownerless");
        assertEq(IHubWarp(arcR).routers(BSC), _b32(bscR));
        assertEq(IHubWarp(arcR).routers(BASE), _b32(baseR));
        assertEq(IHubWarp(arcR).routers(SOLANA), ext[0].router, "non-EVM member enrolled");
        assertEq(IHubWarp(arcR).destinationGas(SOLANA), 300_000);
        assertEq(IHubWarp(arcR).destinationGas(BSC), ha.GAS_TO_REMOTE());
        assertEq(IHubWarp(arcR).domains().length, 3);
        bytes32 salt = ha.saltOf(s);
        assertEq(ha.routesOf(s.homeToken).length, 1);
        assertEq(ha.routesOf(s.homeToken)[0], salt);
        assertEq(ha.saltOfRouter(arcR), salt);
        assertEq(ha.routerOfSalt(salt), arcR);
        assertEq(ha.deployerOf(salt), address(this));
        assertEq(ha.deployedAt(salt), block.number);
        vm.expectRevert(); // nobody can add a member afterwards
        IHubWarp(arcR).enrollRemoteRouter(ETH, _b32(user));
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.AlreadyDeployed.selector, arcR));
        ha.deployRoute(collateralCode, syntheticCode, s);

        deal(ARC_TOKEN, user, amount);
        vm.deal(user, 10 ether);
        uint256 fee = IHubWarp(arcR).quoteGasPayment(BSC);
        emit log_named_uint("Arc->BSC interchain gas (USDC wei)", fee);
        vm.startPrank(user);
        IERC20(ARC_TOKEN).approve(arcR, amount);
        IHubWarp(arcR).transferRemote{value: fee}(BSC, _b32(user), amount);
        vm.stopPrank();
        assertEq(IERC20(ARC_TOKEN).balanceOf(arcR), amount, "locked on Arc");

        // ── BSC: same hub address, router where Arc enrolled it ──
        _sel(bscFork);
        UniWarpHub hb = _hub();
        assertEq(address(hb), address(ha), "same hub everywhere");
        g0 = gasleft();
        assertEq(hb.deployRoute(collateralCode, syntheticCode, s), bscR);
        emit log_named_uint("deployRoute gas, remote (4 members)", g0 - gasleft());
        assertEq(IHubWarp(bscR).routers(ARC), _b32(arcR));
        assertEq(IHubWarp(bscR).routers(BASE), _b32(baseR));
        assertEq(IHubWarp(bscR).destinationGas(ARC), hb.GAS_TO_HOME());
        assertEq(IERC20Metadata(bscR).symbol(), s.symbol);
        vm.prank(hb.mailboxOf(BSC));
        IHubWarp(bscR).handle(ARC, _b32(arcR), abi.encodePacked(_b32(user), amount));
        assertEq(IERC20(bscR).balanceOf(user), amount, "minted on BSC");
        emit log_named_address("route arc", arcR);
        emit log_named_address("route bsc", bscR);
        emit log_named_address("route base", baseR);
        emit log_named_address("hub", address(hb));
        emit log_named_bytes32("salt", hb.saltOf(s));
        // a message from anything but an enrolled router is refused
        vm.prank(hb.mailboxOf(BSC));
        vm.expectRevert();
        IHubWarp(bscR).handle(ARC, _b32(address(0xBAD)), abi.encodePacked(_b32(user), amount));
        // remote -> remote: BSC burns, Base mints
        vm.deal(user, 1 ether);
        fee = IHubWarp(bscR).quoteGasPayment(BASE);
        vm.prank(user);
        IHubWarp(bscR).transferRemote{value: fee}(BASE, _b32(user), amount / 2);
        assertEq(IERC20(bscR).totalSupply(), amount / 2, "burned on BSC");

        // ── Base ──
        _sel(baseFork);
        UniWarpHub hc = _hub();
        assertEq(hc.deployRoute(collateralCode, syntheticCode, s), baseR);
        vm.prank(hc.mailboxOf(BASE));
        IHubWarp(baseR).handle(BSC, _b32(bscR), abi.encodePacked(_b32(user), amount / 2));
        assertEq(IERC20(baseR).balanceOf(user), amount / 2, "minted on Base");
        vm.deal(user, 1 ether);
        fee = IHubWarp(baseR).quoteGasPayment(ARC);
        vm.prank(user);
        IHubWarp(baseR).transferRemote{value: fee}(ARC, _b32(user), amount / 2);
        assertEq(IERC20(baseR).totalSupply(), 0);

        // ── back on Arc: release ──
        _sel(arcFork);
        vm.prank(ha.mailboxOf(ARC));
        IHubWarp(arcR).handle(BASE, _b32(baseR), abi.encodePacked(_b32(user), amount / 2));
        assertEq(IERC20(ARC_TOKEN).balanceOf(user), amount / 2, "released on Arc");
        assertEq(IERC20(ARC_TOKEN).balanceOf(arcR), amount / 2, "the rest still backs BSC");
    }

    /// Any EVM chain can be home: a BNB Chain token, Arc as a remote, the collateral on BSC.
    function test_bscHome_arcRemote() public {
        _sel(bscFork);
        UniWarpHub hb = _hub();
        vm.prank(user);
        HomeToken t = new HomeToken();
        uint32[] memory evm = new uint32[](2);
        (evm[0], evm[1]) = (BSC, ARC);
        UniWarpHub.RouteSpec memory s = _spec(BSC, address(t), evm, new UniWarpHub.Remote[](0));
        address bscR = hb.deployRoute(collateralCode, syntheticCode, s);
        address arcR = hb.routerAddress(collateralCode, syntheticCode, ARC, s);
        assertEq(IHubWarp(bscR).routers(ARC), _b32(arcR));
        assertEq(IHubWarp(bscR).destinationGas(ARC), hb.GAS_TO_REMOTE());
        vm.deal(user, 1 ether);
        uint256 fee = IHubWarp(bscR).quoteGasPayment(ARC);
        vm.startPrank(user);
        t.approve(bscR, 500e18);
        IHubWarp(bscR).transferRemote{value: fee}(ARC, _b32(user), 500e18);
        vm.stopPrank();
        assertEq(t.balanceOf(bscR), 500e18, "locked on BSC");

        _sel(arcFork);
        UniWarpHub ha = _hub();
        assertEq(ha.deployRoute(collateralCode, syntheticCode, s), arcR, "Arc copy at the address BSC enrolled");
        assertEq(IHubWarp(arcR).destinationGas(BSC), ha.GAS_TO_HOME());
        vm.prank(ha.mailboxOf(ARC));
        IHubWarp(arcR).handle(BSC, _b32(bscR), abi.encodePacked(_b32(user), uint256(500e18)));
        assertEq(IERC20(arcR).balanceOf(user), 500e18, "minted on Arc");
    }

    /// The home chain checks the token's own metadata; a remote chain takes it as given (a wrong one is inert).
    function test_onlyTheDeployerDeploysHome_remotesAnyone() public {
        _sel(arcFork);
        UniWarpHub ha = _hub();
        UniWarpHub.RouteSpec memory s = _spec(ARC, ARC_TOKEN, _three(BSC, ARC, BASE), new UniWarpHub.Remote[](0));
        vm.prank(address(0xBEEF));
        vm.expectRevert(UniWarpHub.NotDeployer.selector);
        ha.deployRoute(collateralCode, syntheticCode, s);
        // a squatter naming itself deployer gets a different route; the creator's stays deployable
        UniWarpHub.RouteSpec memory squat = _spec(ARC, ARC_TOKEN, _three(BSC, ARC, BASE), new UniWarpHub.Remote[](0));
        squat.deployer = address(0xBEEF);
        assertTrue(ha.saltOf(squat) != ha.saltOf(s));
        vm.prank(address(0xBEEF));
        ha.deployRoute(collateralCode, syntheticCode, squat);
        assertEq(ha.deployRoute(collateralCode, syntheticCode, s), ha.routerAddress(collateralCode, syntheticCode, ARC, s));
        // a remote member: anyone
        _sel(bscFork);
        UniWarpHub hb = _hub();
        vm.prank(address(0xBEEF));
        assertEq(hb.deployRoute(collateralCode, syntheticCode, s), hb.routerAddress(collateralCode, syntheticCode, BSC, s));
    }

    function test_homeRejectsWrongMetadata() public {
        _sel(arcFork);
        UniWarpHub ha = _hub();
        UniWarpHub.RouteSpec memory s = _spec(ARC, ARC_TOKEN, _three(BSC, ARC, BASE), new UniWarpHub.Remote[](0));
        s.symbol = "FAKE";
        vm.expectRevert(UniWarpHub.WrongMetadata.selector);
        ha.deployRoute(collateralCode, syntheticCode, s);
    }

    function test_rejectsBadSpecsAndCode() public {
        _sel(arcFork);
        UniWarpHub ha = _hub();
        UniWarpHub.RouteSpec memory s = _spec(ARC, ARC_TOKEN, _three(BSC, ARC, BASE), _solana());

        // unordered EVM list
        s.evm = _three(ARC, BSC, BASE);
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.BadSpec.selector, "evm order"));
        ha.checkSpec(s);
        // a chain the hub does not serve
        s.evm = _three(BSC, 999, ARC);
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.NotARouteChain.selector, uint256(999)));
        ha.checkSpec(s);
        s.evm = _three(BSC, ARC, BASE);
        // a served EVM chain smuggled in as a non-EVM member (would enroll an arbitrary router)
        UniWarpHub.Remote[] memory bad = new UniWarpHub.Remote[](1);
        bad[0] = UniWarpHub.Remote({domain: ETH, router: _b32(user), gas: 120_000});
        s.ext = bad;
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.BadSpec.selector, "ext domain"));
        ha.checkSpec(s);
        // gas out of range
        bad[0] = UniWarpHub.Remote({domain: SOLANA, router: _b32(user), gas: 1});
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.BadSpec.selector, "ext gas"));
        ha.checkSpec(s);
        s.ext = _solana();
        // home not a member
        s.home = ETH;
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.BadSpec.selector, "home not a member"));
        ha.checkSpec(s);
        s.home = ARC;
        // a single member is not a route
        uint32[] memory one = new uint32[](1);
        one[0] = ARC;
        s.evm = one;
        s.ext = new UniWarpHub.Remote[](0);
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.BadSpec.selector, "members"));
        ha.checkSpec(s);
        // a chain not in the route cannot deploy it
        s.evm = _three(BSC, BASE, ARB);
        s.home = BSC;
        vm.expectRevert(abi.encodeWithSelector(UniWarpHub.NotARouteChain.selector, uint256(ARC)));
        ha.deployRoute(collateralCode, syntheticCode, s);
        // any other bytecode
        s = _spec(ARC, ARC_TOKEN, _three(BSC, ARC, BASE), new UniWarpHub.Remote[](0));
        vm.expectRevert(UniWarpHub.WrongCode.selector);
        ha.deployRoute(syntheticCode, syntheticCode, s);
    }

    /// Solana or Starknet as HOME: every EVM member is a synthetic and the collateral lives off-EVM.
    function test_nonEvmHome_allSynthetic() public {
        _sel(baseFork);
        UniWarpHub hc = _hub();
        UniWarpHub.RouteSpec memory s;
        s.home = SOLANA;
        s.homeToken = keccak256("a solana mint");
        s.deployer = address(this);
        s.name = "Sol Home";
        s.symbol = "SOLH";
        s.decimals = 18;
        uint32[] memory evm = new uint32[](2);
        (evm[0], evm[1]) = (ARC, BASE);
        s.evm = evm;
        s.ext = _solana();
        address baseR = hc.deployRoute(collateralCode, syntheticCode, s);
        assertEq(IHubWarp(baseR).routers(SOLANA), s.ext[0].router);
        assertEq(IHubWarp(baseR).destinationGas(SOLANA), 300_000);
        assertEq(IHubWarp(baseR).destinationGas(ARC), hc.GAS_TO_REMOTE());
        assertEq(IERC20(baseR).totalSupply(), 0, "a synthetic starts empty");
    }
}
