// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArcV3Launcher} from "../src/arc/ArcV3Launcher.sol";
import {ArcAllocationVault} from "../src/arc/ArcAllocationVault.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";

/// Arc mainnet fork proof: a launch on the REAL Uniswap v3 factory and the REAL 0x3600 USDC with
/// three allocations (unlocked, cliff, vesting), then claims over two years. Nothing is broadcast.
///
/// Run against a local anvil fork (serial reads; Arc RPCs drop concurrent fork reads):
///   anvil --fork-url https://arc.gateway.tenderly.co --port 8771 --compute-units-per-second 50 \
///     --retries 12 --fork-retry-backoff 2000 --prune-history 4000 --silent &
///   forge test --fork-url http://127.0.0.1:8771 --match-contract ArcAllocationsFork -j 1 -vv \
///     --skip 'lib/v3-core/**' --skip 'src/vendor/**'
/// Without --fork-url (and without ARC_FORK_RPC) it skips. No USDC moves here (no opening buy, no creation fee): a stock
/// anvil cannot run Arc USDC's debit precompile, so the USDC-moving half of the proof runs on the
/// real node through eth_simulateV1 (ops/arc-alloc-2026-10-16/sim-arc-alloc.mjs).
contract ArcAllocationsForkTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address internal constant TREASURY = address(0xFEE5042);
    address internal constant CREATOR = address(0xA11CE5042);
    address internal constant TEAM = address(0x7EA15042);
    address internal constant CLIFF = address(0xC11FF5042);
    address internal constant VEST = address(0x7E575042);
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant SIGNER_PK = 0x5161A11C; // throwaway

    function test_fork_threeAllocationsThenClaimsOverTime() public {
        // Preferred: `--fork-url` (the linked LaunchTokenDeployer then lives on the fork too).
        if (block.chainid != 5042) {
            string memory rpc = vm.envOr("ARC_FORK_RPC", string(""));
            vm.skip(bytes(rpc).length == 0);
            vm.createSelectFork(rpc);
        }
        assertEq(block.chainid, 5042);
        assertGt(ARC_V3_FACTORY.code.length, 0, "real factory");
        uint256 t0 = vm.getBlockTimestamp();
        emit log_named_uint("Arc fork block", block.number);

        uint256 g = gasleft();
        ArcV3Launcher launcher = new ArcV3Launcher(ARC_V3_FACTORY, ARC_USDC, TREASURY, 10, 10, 0, 5_000);
        emit log_named_uint("deploy gas: launcher (+ locker + allocation vault)", g - gasleft());
        g = gasleft();
        LaunchRouter router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, launcher.FEE_TIER(), address(launcher));
        emit log_named_uint("deploy gas: router", g - gasleft());
        launcher.wireRouter(address(router));
        launcher.setAllocSigner(vm.addr(SIGNER_PK));
        ArcAllocationVault vault = launcher.allocVault();

        ArcV3Launcher.LaunchParams memory p = ArcV3Launcher.LaunchParams({
            name: "Arc Allocation Fork",
            symbol: "AAF",
            metadataURI: "",
            taxBps: 100,
            launchTaxBps: 0,
            launchTaxDuration: 0,
            lpMode: ArcV3Launcher.LpMode.LOCK,
            lockDuration: 0,
            startMarketCapUsdc: 5_000e6,
            endMarketCapUsdc: 69_000e6
        });
        ArcV3Launcher.Allocation[] memory a = new ArcV3Launcher.Allocation[](3);
        a[0] = ArcV3Launcher.Allocation(TEAM, 500, 0, 0, 0);
        a[1] = ArcV3Launcher.Allocation(CLIFF, 700, 1, uint64(t0 + 180 days), 0);
        a[2] = ArcV3Launcher.Allocation(VEST, 800, 2, uint64(t0 + 30 days), 365 days);
        uint256 dl = t0 + 10 minutes;
        bytes32 digest = launcher.permitDigest(CREATOR, a, keccak256("fork"), p.name, p.symbol, 1, dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        ArcV3Launcher.AllocationPermit memory permit =
            ArcV3Launcher.AllocationPermit(keccak256("fork"), 1, dl, abi.encodePacked(r, s, v));

        vm.prank(CREATOR);
        g = gasleft();
        (address token, address pool,) = launcher.launchWithAllocations(p, a, permit, 0, 0, dl);
        emit log_named_uint("launch gas (3 allocations)", g - gasleft());
        emit log_named_address("token", token);
        emit log_named_address("pool", pool);
        assertEq(IUniswapV3Factory(ARC_V3_FACTORY).getPool(token, ARC_USDC, 10_000), pool, "real factory pool");

        IERC20 t = IERC20(token);
        uint256 S = 1_000_000_000 ether;
        assertEq(t.balanceOf(TEAM), (S * 500) / 10_000);
        assertEq(t.balanceOf(address(vault)), (S * 1_500) / 10_000);
        assertEq(t.balanceOf(pool) + t.balanceOf(DEAD) + t.balanceOf(TEAM) + t.balanceOf(address(vault)), S);
        ArcV3Launcher.Launch memory info = launcher.getLaunch(token);
        assertEq(info.allocatedBps, 2_000);
        bytes32 key = keccak256(abi.encodePacked(address(launcher.locker()), info.tickLower, info.tickUpper));
        (uint128 posLiq,,,,) = IUniswapV3Pool(pool).positions(key);
        assertGt(posLiq, 0);

        // replay refused on the real chain state too
        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.PermitUsed.selector);
        launcher.launchWithAllocations(p, a, permit, 0, 0, dl);

        // day 29: nothing claimable
        vm.warp(t0 + 29 days);
        assertEq(vault.claimable(token, 1), 0);
        assertEq(vault.claimable(token, 2), 0);
        // day 120: vesting a quarter of the way, cliff still shut
        vm.warp(t0 + 30 days + 365 days / 4);
        vm.prank(VEST);
        uint256 v1 = vault.claim(token, 2);
        emit log_named_decimal_uint("day 121 vest claim (tokens)", v1, 18);
        assertEq(v1, (S * 800) / 10_000 / 4);
        vm.prank(CLIFF);
        vm.expectRevert(ArcAllocationVault.NothingToClaim.selector);
        vault.claim(token, 1);
        // day 180: the cliff opens in full
        vm.warp(t0 + 180 days);
        vm.prank(CLIFF);
        uint256 c1 = vault.claim(token, 1);
        emit log_named_decimal_uint("day 180 cliff claim (tokens)", c1, 18);
        assertEq(c1, (S * 700) / 10_000);
        // a stranger, the creator and the platform owner cannot claim anyone's grant
        vm.prank(CREATOR);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 2);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 2);
        // day 400: vesting complete
        vm.warp(t0 + 400 days);
        vm.prank(VEST);
        uint256 v2 = vault.claim(token, 2);
        emit log_named_decimal_uint("day 400 vest claim (tokens)", v2, 18);
        assertEq(v1 + v2, (S * 800) / 10_000);
        assertEq(t.balanceOf(address(vault)), 0);
        assertEq(vault.outstanding(token), 0);

        (uint128 posLiq2,,,,) = IUniswapV3Pool(pool).positions(key);
        assertEq(posLiq2, posLiq, "LP untouched by allocations and claims");
        (,,, bool exists, bool withdrawn,) = launcher.locker().lockInfo(token);
        assertTrue(exists);
        assertFalse(withdrawn);
    }
}
