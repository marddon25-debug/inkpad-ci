// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorSellRouter} from "../src/mirror/MirrorSellRouter.sol";
import {OneKey} from "./QuorumKit.sol";

/// Robinhood Chain fork: a v3 vault holding real TSLA fast-releases a burn to the sell router, which sells it on the
/// real KyberSwap route (built live for router 0x…C0C0C0C0 at test time, needs node + the keyless Kyber API) and
/// deposits the signed minimum into Relay's real depository.
contract MirrorSellRouteRhForkTest is Test {
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant KYBER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5;
    address constant TSLA = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d;
    address constant DEPOSITORY = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;
    address constant CCIP_RH = 0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9;
    address constant AT = 0x00000000000000000000000000000000c0C0C0C0;
    uint64 constant BASE = 15971525489660198786;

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

    function test_fork_fast_release_sells_real_tsla_and_pays_relay() public {
        vm.createSelectFork(vm.envOr("RH_RPC_URL", string("https://rpc.mainnet.chain.robinhood.com")));
        uint256 key = 0x5157;
        address owner = makeAddr("owner");
        MirrorVaultEvm vault = new MirrorVaultEvm(CCIP_RH, BASE, owner);
        address q = address(new OneKey(vm.addr(key)));
        deployCodeTo("MirrorSellRouter.sol:MirrorSellRouter", abi.encode(USDG, KYBER, address(vault), DEPOSITORY, q, owner, owner, uint128(1_000_000e6)), AT);
        vm.startPrank(owner);
        vault.listToken(TSLA, 0.001e18);
        vault.setReleaseLimit(TSLA, 100e18, 1e18);
        vault.setFast(q, AT);
        vault.setFastCap(TSLA, 1e18);
        vm.stopPrank();
        deal(TSLA, address(vault), 0.1e18); // locked real TSLA backing 0.1 UniTSLA (burned on Arc)
        uint64 nonce = 0;
        uint64 dl = uint64(block.timestamp + 10 minutes);
        // live route first: its quote sets the signed minimum (was a fixed 39e6, TSLA price on 2026-10-30)
        bytes memory swap;
        uint256 minUsdg;
        {
            uint256 quoted;
            (swap, quoted) = _kyber(TSLA, USDG, 0.1e18, AT);
            minUsdg = quoted * 95 / 100;
        }
        bytes32 rid = keccak256("relay request id");
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(key, vault.fastDigest(TSLA, 0.1e18, nonce, dl));
        bytes memory rel = abi.encodePacked(rr, s, v);
        // the router's storage lives at AT (etched): its digest is computed for AT
        (v, rr, s) = vm.sign(key, MirrorSellRouter(AT).digest(TSLA, 0.1e18, nonce, address(0xA11CE), minUsdg, rid, keccak256(swap), dl));
        bytes memory sell = abi.encodePacked(rr, s, v);
        uint256 d0 = IERC20(USDG).balanceOf(DEPOSITORY);
        MirrorSellRouter(AT).sellFast(TSLA, 0.1e18, nonce, dl, rel, swap, minUsdg, rid, address(0xA11CE), sell);
        assertEq(IERC20(USDG).balanceOf(DEPOSITORY) - d0, minUsdg); // the seller's USDC is with Relay
        assertEq(IERC20(TSLA).balanceOf(address(vault)), 0);
        emit log_named_decimal_uint("surplus kept (USDG)", IERC20(USDG).balanceOf(AT), 6);
    }
}
