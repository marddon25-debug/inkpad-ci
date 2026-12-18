// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcV3Launcher} from "../src/arc/ArcV3Launcher.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";

/// @notice Opt-in rehearsal against real Arc mainnet code and state. No transaction is
/// broadcast. Run with ARC_MAINNET_RPC_URL set to a current chain-5042 RPC. An unset URL
/// skips these tests so the normal contract suite stays offline and deterministic.
///
/// This suite deliberately preserves the live USDC implementation and native integration:
/// no vm.etch, ERC-20 deal helper, storage patches, or mocked calls. vm.deal only funds local
/// fork accounts in the 18-decimal native USDC denomination. A stock EVM fork may not
/// implement Arc's native-transfer precompile; such an integration gap MUST fail the
/// transfer/launch tests rather than being hidden behind a replacement token.
contract ArcV3LauncherForkTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address internal constant CREATOR = address(0xA11CE5042);
    address internal constant TREASURY = address(0xFEE5042);
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    bool internal forkEnabled;
    IERC20 internal usdc;
    ArcV3Launcher internal launcher;
    LaunchRouter internal router;

    modifier arcFork() {
        vm.skip(!forkEnabled);
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("ARC_MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        forkEnabled = true;
        assertEq(block.chainid, 5042, "wrong fork network");
        assertGt(ARC_V3_FACTORY.code.length, 0, "canonical factory missing");
        assertGt(ARC_USDC.code.length, 0, "canonical USDC missing");
        usdc = IERC20(ARC_USDC);
        assertEq(IERC20Metadata(ARC_USDC).decimals(), 6, "USDC ERC-20 denomination");
        vm.deal(CREATOR, 1_000 ether);
    }

    function _deploy() internal {
        launcher = new ArcV3Launcher(ARC_V3_FACTORY, ARC_USDC, TREASURY, 0, 0, 0, 5_000);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, launcher.FEE_TIER(), address(launcher));
        launcher.wireRouter(address(router));
    }

    function _params() internal pure returns (ArcV3Launcher.LaunchParams memory) {
        return ArcV3Launcher.LaunchParams({
            name: "Arc Mainnet Fork Rehearsal",
            symbol: "ARCFORK",
            metadataURI: "",
            taxBps: 0,
            launchTaxBps: 0,
            launchTaxDuration: 0,
            lpMode: ArcV3Launcher.LpMode.BURN,
            lockDuration: 0,
            startMarketCapUsdc: 3_000e6,
            endMarketCapUsdc: 69_000e6
        });
    }

    function testFork_canonicalUsdcReflectsNativeBalance() public arcFork {
        assertEq(CREATOR.balance, 1_000 ether);
        assertEq(usdc.balanceOf(CREATOR), 1_000e6, "native 18dp and ERC-20 6dp must share a balance");
        assertEq(IUniswapV3Factory(ARC_V3_FACTORY).feeAmountTickSpacing(10_000), 200);
        emit log_named_uint("Arc mainnet fork block", block.number);
        emit log_named_uint("Arc mainnet fork timestamp", block.timestamp);
    }

    function testFork_nativeUsdcTransferIntegration() public arcFork {
        uint256 treasuryBefore = usdc.balanceOf(TREASURY);
        uint256 nativeTreasuryBefore = TREASURY.balance;
        vm.prank(CREATOR);
        assertTrue(usdc.transfer(TREASURY, 40e6));
        assertEq(usdc.balanceOf(CREATOR), 960e6);
        assertEq(CREATOR.balance, 960 ether);
        assertEq(usdc.balanceOf(TREASURY), treasuryBefore + 40e6);
        assertEq(TREASURY.balance, nativeTreasuryBefore + 40 ether);
    }

    function testFork_deployAndWireAgainstCanonicalContracts() public arcFork {
        _deploy();
        assertEq(address(launcher.factory()), ARC_V3_FACTORY);
        assertEq(address(launcher.usdc()), ARC_USDC);
        assertEq(launcher.router(), address(router));
        assertEq(address(router.launchpad()), address(launcher));
        assertEq(address(router.base()), ARC_USDC);
        assertEq(router.platformRecipient(), TREASURY);
        assertEq(router.feeTier(), 10_000);
    }

    function testFork_launchSingleSidedCanonicalV3Pool() public arcFork {
        _deploy();
        vm.prank(CREATOR);
        (address token, address pool, uint256 bought) = launcher.launch(_params(), 0, 0, block.timestamp + 1 hours);
        ArcV3Launcher.Launch memory launch = launcher.getLaunch(token);
        assertEq(IUniswapV3Factory(ARC_V3_FACTORY).getPool(token, ARC_USDC, 10_000), pool);
        assertEq(IUniswapV3Pool(pool).fee(), 10_000);
        assertEq(launch.creator, CREATOR);
        assertEq(bought, 0);
        assertEq(usdc.balanceOf(pool), 0, "token-only initial liquidity");
        assertEq(IERC20(token).balanceOf(pool) + IERC20(token).balanceOf(DEAD), launcher.TOTAL_SUPPLY());
        bytes32 positionKey = keccak256(abi.encodePacked(DEAD, launch.tickLower, launch.tickUpper));
        (uint128 liquidity,,,,) = IUniswapV3Pool(pool).positions(positionKey);
        assertGt(liquidity, 0, "burn address owns the real V3 position");
    }

    function testFork_atomicOpeningBuyAndFullSellExit() public arcFork {
        _deploy();
        vm.startPrank(CREATOR);
        assertTrue(usdc.approve(address(launcher), 40e6));
        (address token, address pool, uint256 bought) = launcher.launch(_params(), 40e6, 1, block.timestamp + 1 hours);
        assertGt(bought, 10_000_000 ether);
        assertLt(bought, 15_000_000 ether);
        assertEq(usdc.balanceOf(CREATOR), 960e6);
        assertEq(usdc.balanceOf(pool), 40e6);
        assertEq(IERC20(token).balanceOf(CREATOR), bought);
        assertEq(usdc.allowance(CREATOR, address(launcher)), 0, "exact approval consumed");
        assertEq(usdc.allowance(address(launcher), address(router)), 0, "temporary allowance cleared");

        assertTrue(IERC20(token).approve(address(router), bought));
        uint256 returnedUsdc = router.sell(token, bought, 1, CREATOR, block.timestamp + 1 hours);
        vm.stopPrank();

        assertGt(returnedUsdc, 39e6, "full sale returns capital less V3 fees");
        assertLt(returnedUsdc, 40e6, "round trip pays the pool fee");
        assertEq(IERC20(token).balanceOf(CREATOR), 0, "seller can exit the entire token balance");
        assertEq(usdc.balanceOf(CREATOR), 960e6 + returnedUsdc);
        assertEq(usdc.balanceOf(address(router)), 0, "no quote stranded in router");
        assertEq(usdc.balanceOf(address(launcher)), 0, "no quote stranded in launcher");
        assertEq(IERC20(token).balanceOf(address(router)), 0, "no token stranded in router");
        assertEq(IERC20(token).balanceOf(address(launcher)), 0, "no token stranded in launcher");
    }
}
