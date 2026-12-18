// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorBuyRouter} from "../src/mirror/MirrorBuyRouter.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";

/// Robinhood Chain fork: the real KyberSwap route (built live for router 0x…B0B0B0B0 at test time, needs node + the
/// keyless Kyber API), real TSLA, the live UniPad vault v2 and its real CCIP router.
contract MirrorBuyRouteRhForkTest is Test {
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant KYBER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5;
    address constant VAULT = 0xb1C38b1b3731E6405e5d228EdDD2690Be40EDce0;
    address constant TSLA = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d;
    address constant AT = 0x00000000000000000000000000000000B0b0b0B0;

    /// A live Kyber route (script/stockroute-kyber.mjs via ffi, as RhStockRouteFork) built at test time: captured
    /// calldata carries a ~20-min deadline and replays as SwapFailed on any later fork. Skips if the API is unreachable.
    function _kyber(address tokenIn, address tokenOut, uint256 amountIn, address recipient) internal returns (bytes memory data, uint256 out) {
        string[] memory cmd = new string[](6);
        (cmd[0], cmd[1], cmd[2]) = ("node", "script/stockroute-kyber.mjs", vm.toString(tokenIn));
        (cmd[3], cmd[4], cmd[5]) = (vm.toString(tokenOut), vm.toString(amountIn), vm.toString(recipient));
        Vm.FfiResult memory r = vm.tryFfi(cmd);
        if (r.exitCode != 0 || r.stdout.length == 0) vm.skip(true, string.concat("Kyber API unreachable: ", string(r.stderr)));
        address router;
        (data, out, router) = abi.decode(r.stdout, (bytes, uint256, address));
        assertEq(router, KYBER);
    }

    function test_fork_real_route_buys_tsla_and_locks_it_in_the_live_vault() public {
        vm.createSelectFork(vm.envOr("RH_RPC_URL", string("https://rpc.mainnet.chain.robinhood.com")));
        address courier = makeAddr("courierOnArc");
        // a fresh vault on the real CCIP router (the old live vaults are paused/retired)
        MirrorVaultEvm vault = new MirrorVaultEvm(0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9, 15971525489660198786, address(this));
        vault.listToken(TSLA, 0.001e18);
        vault.wireRelay(makeAddr("relayOnBase"));
        address VAULT_ = address(vault);
        MirrorBuyRouter r = new MirrorBuyRouter(USDG, KYBER, VAULT_, courier, address(this));
        vm.etch(AT, address(r).code); // the calldata names AT as recipient; immutables live in the code
        (bytes memory s, uint256 quoted) = _kyber(USDG, TSLA, 49e6, AT);
        (bytes memory e,) = _kyber(USDG, 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, 1e6, AT);
        uint256 minTsla = quoted * 95 / 100; // was a fixed 0.12e18 (TSLA price on 2026-10-30)
        address solver = makeAddr("relayMulticaller");
        deal(USDG, solver, 50e6);
        uint256 v0 = IERC20(TSLA).balanceOf(VAULT_);
        vm.startPrank(solver);
        IERC20(USDG).approve(AT, 50e6);
        uint64 id = MirrorBuyRouter(payable(AT)).buyAndLock(TSLA, 50e6, 1e6, s, e, minTsla, address(0xA11CE), address(0));
        vm.stopPrank();
        uint256 locked = IERC20(TSLA).balanceOf(VAULT_) - v0;
        emit log_named_uint("depositId", id);
        emit log_named_decimal_uint("TSLA locked for $49", locked, 18);
        assertGe(locked, minTsla);
        assertEq(IERC20(USDG).balanceOf(AT), 0);
        assertEq(IERC20(TSLA).balanceOf(AT), 0);
    }
}
