// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {BuyOrder, KIND_BUY, KIND_HOME, ACTION_PAY_TO_EVM, ACTION_LAYERSWAP} from "../../src/stockroute/lib/Types.sol";

/// T-F7 with REAL Cairo-emitted messages: test/stockroute/fixtures/sn-rescue-vectors.json is what Starknet's Hyperlane
/// mailbox emitted on a local Starknet mainnet fork when a user account dispatched rescue requests
/// (script/stockroute/sn-devnet-routeb.mjs, T-S4). Here the exact message bytes (only the recipient spliced to this
/// test's RhStockRoute) go through the mailbox's message parsing into RhStockRoute.handle.
contract RhStockRouteVectorsTest is StockRouteBase {
    string constant FIX = "test/stockroute/fixtures/sn-rescue-vectors.json";

    function _load() internal returns (string memory j, bool have) {
        try vm.readFile(FIX) returns (string memory s) {
            return (s, bytes(s).length != 0);
        } catch {
            return ("", false);
        }
    }

    /// The real message with the recipient (bytes 45..77) replaced by this test's route.
    function _toRoute(bytes memory m) internal view returns (bytes memory out) {
        out = m;
        bytes32 r = bytes32(uint256(uint160(address(route))));
        for (uint256 i; i < 32; ++i) {
            out[45 + i] = r[i];
        }
    }

    function _origin(bytes memory m) internal pure returns (uint32 o) {
        o = uint32(uint8(m[5])) << 24 | uint32(uint8(m[6])) << 16 | uint32(uint8(m[7])) << 8 | uint32(uint8(m[8]));
    }

    function test_vector_home_rescue_from_a_cairo_account_lands_and_executes() public {
        (string memory j, bool have) = _load();
        if (!have) {
            vm.skip(true, "fixture missing: run script/stockroute/sn-devnet-routeb.mjs on a Starknet fork");
            return;
        }
        bytes memory m = vm.parseJsonBytes(j, ".message");
        bytes32 sender = vm.parseJsonBytes32(j, ".sender");
        address payTo = vm.parseJsonAddress(j, ".payTo");
        assertEq(keccak256(m), vm.parseJsonBytes32(j, ".messageId"), "fixture id");
        assertEq(_origin(m), SN, "origin = Starknet");

        mailbox.process("", _toRoute(m));
        address home = route.homeBoxOf(sender);
        (uint8 kind, uint8 action, address to,,,,, uint64 notBefore, bool vetoed) = route.rescueOf(home);
        assertEq(kind, KIND_HOME);
        assertEq(action, ACTION_PAY_TO_EVM);
        assertEq(to, payTo);
        // a PAY_TO_EVM rescue waits RESCUE_DELAY_EVM (equal to RESCUE_DELAY in this test world: round 2 L-7)
        assertEq(notBefore, block.timestamp + route.RESCUE_DELAY_EVM());
        assertFalse(vetoed);
        assertEq(route.rescueSeq(home), 1);

        _fund(home, 7e6);
        vm.warp(notBefore);
        route.executeRescue(KIND_HOME, abi.encode(sender), new address[](0));
        assertEq(usdg.balanceOf(payTo), 7e6, "the user's EVM address got the home box's USDG");
    }

    function test_vector_buy_layerswap_rescue_from_a_cairo_account_decodes_exactly() public {
        (string memory j, bool have) = _load();
        if (!have) {
            vm.skip(true, "fixture missing: run script/stockroute/sn-devnet-routeb.mjs on a Starknet fork");
            return;
        }
        bytes memory m = vm.parseJsonBytes(j, ".buyMessage");
        bytes32 sender = vm.parseJsonBytes32(j, ".sender");
        bytes memory body = vm.parseJsonBytes(j, ".buyBody");
        (, bytes memory order,,, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, uint64 seq) =
            abi.decode(body, (uint8, bytes, uint8, address, bytes32, address, uint256, uint64, uint64));
        BuyOrder memory o = abi.decode(order, (BuyOrder));
        assertEq(o.snUser, sender, "the order is the sender's");

        mailbox.process("", _toRoute(m));
        address box = route.buyBoxOf(o);
        (uint8 kind, uint8 action,, bytes32 gotId, address gotRecv, uint256 gotAmt, uint64 gotExp,,) = route.rescueOf(box);
        assertEq(kind, KIND_BUY);
        assertEq(action, ACTION_LAYERSWAP);
        assertEq(gotId, lsId);
        assertEq(gotId, bytes32(uint256(30_264_583)), "lsId = Layerswap sequence_number, left-padded");
        assertEq(gotRecv, lsReceiver);
        assertEq(gotAmt, lsAmount);
        assertEq(gotExp, lsExpiry);
        assertEq(route.rescueSeq(box), seq);
    }

    function test_vector_a_cairo_message_from_another_account_is_not_your_order() public {
        (string memory j, bool have) = _load();
        if (!have) {
            vm.skip(true, "fixture missing: run script/stockroute/sn-devnet-routeb.mjs on a Starknet fork");
            return;
        }
        bytes memory m = _toRoute(vm.parseJsonBytes(j, ".message"));
        m[40] = bytes1(uint8(m[40]) ^ 1); // another Starknet sender, same body
        vm.expectRevert(RhStockRoute.NotYourOrder.selector);
        mailbox.process("", m);
    }
}
