// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {ArcV4Launcher, ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcAllocationVault} from "../src/arc/ArcAllocationVault.sol";

interface IVenueF {
    function setHook(address h) external;
    function keyOf(address token) external view returns (ArcPoolKey memory);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

interface IHookF {
    function flagsOk() external view returns (bool);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
}

interface IPermit2F {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IURF {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IStateViewF {
    function getLiquidity(bytes32 poolId) external view returns (uint128);
    function getSlot0(bytes32 poolId) external view returns (uint160, int24, uint24, uint24);
}

/// Universal Router v2.1 / v2.0 single-hop v4 params.
struct ExactInSingle21 {
    ArcPoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    uint256 minHopPriceX36;
    bytes hookData;
}

struct ExactInSingle20 {
    ArcPoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    bytes hookData;
}

/// Arc mainnet fork: ArcV4Launcher on the REAL Uniswap v4 PoolManager, Universal Router, Permit2 and
/// StateView, with pad v3.2's PadV4Venue + PadFeeHook reused unchanged. A launch with 3 allocations
/// (unlocked, cliff, vesting) and an opening buy; the platform fee on our app's route AND on Uniswap's
/// Universal Router (what aggregators call); claims over time; the LP never moves. Nothing is broadcast.
///
/// A stock anvil cannot run Arc USDC's debit precompile, so the fork etches an ordinary 6-dp ERC-20 at
/// 0x3600 (as test/PadV31PreInitFork.t.sol does); the real-USDC half runs on the real node through
/// eth_simulateV1 (ops/arc-alloc-2026-10-16/sim-arc-v4.mjs).
///
///   anvil --fork-url https://arc.gateway.tenderly.co --port 8771 --compute-units-per-second 50 \
///     --retries 12 --fork-retry-backoff 2000 --prune-history 4000 --silent &
///   FOUNDRY_PROFILE=execnew forge test --fork-url http://127.0.0.1:8771 --match-contract ArcV4LauncherFork -j 1 -vv
contract ArcV4LauncherForkTest is Test {
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant UR = 0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant STATEVIEW = 0xF3334192D15450CdD385c8B70e03f9A6bD9E673b;
    address constant HOOK = address(uint160(0xa5c12044)); // flags 0x2044
    address constant TREASURY = address(0xFEE5042);
    address constant CREATOR = address(0xA11CE5042);
    address constant TRADER = address(0xB0B5042);
    address constant TEAM = address(0x7EA15042);
    address constant CLIFF = address(0xC11FF5042);
    address constant VEST = address(0x7E575042);
    uint256 constant SIGNER_PK = 0x5161A11C;
    uint256 constant S = 1_000_000_000 ether;

    function test_fork_v4LaunchAllocationsFeesClaims() public {
        if (block.chainid != 5042) {
            string memory rpc = vm.envOr("ARC_FORK_RPC", string(""));
            vm.skip(bytes(rpc).length == 0);
            vm.createSelectFork(rpc);
        }
        assertEq(block.chainid, 5042);
        vm.etch(address(0xC4C4), hex"600160005d00"); // TSTORE probe: the PoolManager needs cancun
        (bool cancun,) = address(0xC4C4).call("");
        vm.skip(!cancun); // run with FOUNDRY_PROFILE=execnew
        assertGt(PM.code.length, 20_000, "real v4 PoolManager");
        assertGt(UR.code.length, 20_000, "real Universal Router");
        uint256 t0 = vm.getBlockTimestamp();
        emit log_named_uint("Arc fork block", block.number);
        vm.etch(ARC_USDC, address(new MockERC20("USD Coin", "USDC", 6, 0)).code);
        deal(ARC_USDC, CREATOR, 10_000e6, true);
        deal(ARC_USDC, TRADER, 10_000e6, true);

        uint256 g = gasleft();
        ArcV4Launcher launcher = new ArcV4Launcher(ARC_USDC, TREASURY, 100, 0);
        emit log_named_uint("deploy gas: launcher (+ locker + allocation vault)", g - gasleft());
        g = gasleft();
        IVenueF venue = IVenueF(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), PM)));
        emit log_named_uint("deploy gas: PadV4Venue", g - gasleft());
        address impl = deployCode("ArcFeeHook.sol:ArcFeeHook", abi.encode(PM, address(venue), TREASURY));
        vm.etch(HOOK, impl.code);
        assertTrue(IHookF(HOOK).flagsOk());
        venue.setHook(HOOK);
        launcher.wireVenue(address(venue));
        launcher.setAllocSigner(vm.addr(SIGNER_PK));
        ArcAllocationVault vault = launcher.allocVault();

        ArcV4Launcher.LaunchParams memory p = ArcV4Launcher.LaunchParams("Arc V4 Fork", "AV4F", "", 100, 5_000e6);
        ArcV4Launcher.Allocation[] memory a = new ArcV4Launcher.Allocation[](3);
        a[0] = ArcV4Launcher.Allocation(TEAM, 500, 0, 0, 0);
        a[1] = ArcV4Launcher.Allocation(CLIFF, 700, 1, uint64(t0 + 180 days), 0);
        a[2] = ArcV4Launcher.Allocation(VEST, 800, 2, uint64(t0 + 30 days), 365 days);
        uint256 dl = t0 + 10 minutes;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, launcher.permitDigest(CREATOR, a, bytes32("fork"), p.name, p.symbol, 1, dl));
        vm.startPrank(CREATOR);
        IERC20(ARC_USDC).approve(address(launcher), 50e6);
        g = gasleft();
        (address token, uint256 opened) = launcher.launchWithAllocations(
            p, a, ArcV4Launcher.AllocationPermit(bytes32("fork"), 1, dl, abi.encodePacked(r, s, v)), 50e6, 1, dl
        );
        emit log_named_uint("launch gas (3 allocations + 50 USDC opening buy)", g - gasleft());
        vm.stopPrank();
        emit log_named_address("token", token);
        assertGt(opened, 0);
        assertEq(IERC20(token).balanceOf(TEAM), (S * 500) / 10_000);
        assertEq(IERC20(token).balanceOf(address(vault)), (S * 1_500) / 10_000);

        ArcPoolKey memory key = venue.keyOf(token);
        bytes32 id = keccak256(abi.encode(key));
        uint128 liq0 = IStateViewF(STATEVIEW).getLiquidity(id);
        assertGt(liq0, 0, "real StateView sees the seeded pool");

        // platform fee through Uniswap's Universal Router (the path aggregators use): a USDC sell of
        // tokens pays the platform 1% of gross in USDC, in kind.
        vm.startPrank(TRADER);
        IERC20(ARC_USDC).approve(address(venue), 200e6);
        uint256 bought = venue.buy(token, 200e6, 0, TRADER, type(uint256).max);
        IERC20(token).approve(PERMIT2, type(uint256).max);
        IPermit2F(PERMIT2).approve(token, UR, type(uint160).max, type(uint48).max);
        vm.stopPrank();
        uint256 p0 = IERC20(ARC_USDC).balanceOf(TREASURY);
        uint256 c0 = IERC20(ARC_USDC).balanceOf(CREATOR);
        uint256 u0 = IERC20(ARC_USDC).balanceOf(TRADER);
        bool z = key.currency0 == token;
        uint128 sellAmt = uint128(bought / 2);
        bytes memory actions = abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x0f));
        bytes[] memory params = new bytes[](3);
        params[1] = abi.encode(token, uint256(sellAmt));
        params[2] = abi.encode(ARC_USDC, uint256(0));
        bytes[] memory inputs = new bytes[](1);
        params[0] = abi.encode(ExactInSingle21(key, z, sellAmt, 0, 0, ""));
        inputs[0] = abi.encode(actions, params);
        vm.prank(TRADER);
        (bool ok,) = UR.call(abi.encodeWithSelector(IURF.execute.selector, abi.encodePacked(uint8(0x10)), inputs, type(uint256).max));
        string memory urVersion = "2.1 (minHopPriceX36)";
        if (!ok) {
            params[0] = abi.encode(ExactInSingle20(key, z, sellAmt, 0, ""));
            inputs[0] = abi.encode(actions, params);
            vm.prank(TRADER);
            IURF(UR).execute(abi.encodePacked(uint8(0x10)), inputs, type(uint256).max);
            urVersion = "2.0";
        }
        emit log_named_string("Universal Router params", urVersion);
        uint256 out = IERC20(ARC_USDC).balanceOf(TRADER) - u0;
        uint256 toP = IERC20(ARC_USDC).balanceOf(TREASURY) - p0 + IHookF(HOOK).escrowedOf(TREASURY, uint256(uint160(ARC_USDC)));
        uint256 toC = IERC20(ARC_USDC).balanceOf(CREATOR) - c0 + IHookF(HOOK).escrowedOf(CREATOR, uint256(uint160(ARC_USDC)));
        emit log_named_decimal_uint("UR sell: trader got (USDC)", out, 6);
        emit log_named_decimal_uint("UR sell: platform got (USDC)", toP, 6);
        assertGt(toP, 0);
        assertEq(toP, ((out + toP + toC) * 100) / 10_000, "platform = 1% of gross on the Universal Router route");

        // claims over time; the LP never moves
        vm.warp(t0 + 121 days);
        vm.prank(VEST);
        uint256 v1 = vault.claim(token, 2);
        vm.warp(t0 + 180 days);
        vm.prank(CLIFF);
        assertEq(vault.claim(token, 1), (S * 700) / 10_000);
        vm.prank(TRADER);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 2);
        vm.warp(t0 + 400 days);
        vm.prank(VEST);
        uint256 v2 = vault.claim(token, 2);
        assertEq(v1 + v2, (S * 800) / 10_000);
        emit log_named_decimal_uint("day 121 vest claim", v1, 18);
        emit log_named_decimal_uint("day 400 vest claim", v2, 18);
        TimelockLocker lock = launcher.locker();
        vm.expectRevert();
        lock.unlock(token);
        (,,, bool exists,,) = lock.lockInfo(token);
        assertFalse(exists, "no unlockable LP anywhere");
        assertEq(IERC20(token).balanceOf(address(vault)), 0);
        assertEq(IStateViewF(STATEVIEW).getLiquidity(id), liq0, "pool liquidity unchanged: nothing ever removed");
        assertEq(LaunchToken(token).platformFeeBps(), 100);
    }
}
