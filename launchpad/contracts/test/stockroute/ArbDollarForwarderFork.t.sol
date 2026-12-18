// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    ArbDollarForwarder, ReturnPocket, IMessageTransmitterV2, ITokenMessengerV2, IAcrossSpokePool
} from "../../src/stockroute/ArbDollarForwarder.sol";

/// ArbDollarForwarder on an Arbitrum mainnet fork, against the REAL Circle CCTP V2 contracts and the REAL Across
/// SpokePool. The one stand-in: Circle's attesters. The fork enables a test attester (as the real attesterManager, an
/// EOA) and lowers the threshold to 1, so the real MessageTransmitterV2 verifies a real signature over a real V2
/// message whose sender is the real Starknet TokenMessenger (domain 25). Everything after that is unmodified mainnet.
interface IAttesterAdmin {
    function attesterManager() external view returns (address);
    function enableAttester(address) external;
    function setSignatureThreshold(uint256) external;
}

interface ITokenMessengerRemote {
    function remoteTokenMessengers(uint32) external view returns (bytes32);
}

contract ArbDollarForwarderForkTest is Test {
    IERC20 constant USDC = IERC20(0xaf88d065e77c8cC2239327C5EDb3A432268e5831);
    address constant USDG_RH = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant TRANSMITTER = 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64;
    address constant MESSENGER = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address constant SPOKE = 0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A;
    bytes32 constant SN_USDC = 0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb;
    bytes32 constant SN_USER = 0x00123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde;
    address constant BOX = 0x00000000000000000000000000000000000b0c5a;

    ArbDollarForwarder fwd;
    Vm.Wallet attester;
    bool forked;

    function setUp() public {
        string memory rpc = vm.envOr("ARB_FORK_RPC", string("https://arb1.arbitrum.io/rpc"));
        try vm.createSelectFork(rpc) returns (uint256) { forked = true; } catch { return; }
        if (block.chainid != 42161) { forked = false; return; }
        // Across's live SpokePool implementation uses post-berlin opcodes (PUSH0, MCOPY); Arbitrum runs them, forge's
        // project default (berlin) does not: without this every call into the pool dies NotActivated (run 49008293189)
        vm.setEvmVersion("cancun");
        fwd = new ArbDollarForwarder(USDC, USDG_RH, IMessageTransmitterV2(TRANSMITTER), ITokenMessengerV2(MESSENGER), IAcrossSpokePool(SPOKE));
        attester = vm.createWallet("cctp-test-attester");
        address mgr = IAttesterAdmin(TRANSMITTER).attesterManager();
        vm.startPrank(mgr);
        IAttesterAdmin(TRANSMITTER).enableAttester(attester.addr);
        IAttesterAdmin(TRANSMITTER).setSignatureThreshold(1);
        vm.stopPrank();
    }

    modifier onFork() {
        if (!forked) { vm.skip(true, "Arbitrum RPC unreachable: forwarder fork tests NOT run"); return; }
        _;
    }

    // ───────────── helpers: a real CCTP V2 burn message from Starknet, signed by the test attester ─────────────

    function _msg(bytes32 nonce, uint256 amount, uint256 feeExecuted, bytes memory hook, address caller) internal view returns (bytes memory) {
        bytes32 snMessenger = ITokenMessengerRemote(MESSENGER).remoteTokenMessengers(25);
        bytes memory body = abi.encodePacked(
            uint32(1), SN_USDC, bytes32(uint256(uint160(address(fwd)))), amount, SN_USER, feeExecuted /* maxFee */, feeExecuted,
            uint256(0) /* expirationBlock */, hook
        );
        return abi.encodePacked(
            uint32(1), uint32(25), uint32(3), nonce, snMessenger, bytes32(uint256(uint160(MESSENGER))),
            bytes32(uint256(uint160(caller))), uint32(1000), uint32(1000), body
        );
    }

    function _sign(bytes memory m) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(attester, keccak256(m));
        return abi.encodePacked(r, s, v);
    }

    function _hook(address box, uint256 minOut, uint256 deadline) internal pure returns (bytes memory) {
        return abi.encode(bytes32(uint256(uint160(box))), minOut, deadline, SN_USER);
    }

    // ───────────────────────────── BUY ─────────────────────────────

    function test_fork_buy_cctp_from_starknet_forwards_to_across_for_the_box() public onFork {
        uint256 amt = 1_000e6;
        uint256 fee = 1_200_000; // Circle's measured 12 bps fast fee from Starknet
        bytes memory m = _msg(keccak256("n1"), amt, fee, _hook(BOX, 997e6, block.timestamp + 30 minutes), address(fwd));
        uint256 spokeBefore = USDC.balanceOf(SPOKE);
        vm.recordLogs();
        fwd.relay(m, _sign(m));
        assertEq(USDC.balanceOf(SPOKE) - spokeBefore, amt - fee, "Across holds exactly the minted USDC");
        assertEq(USDC.balanceOf(address(fwd)), 0, "forwarder keeps nothing");
        address pocket = fwd.pocketOf(SN_USER, keccak256("n1"));
        assertEq(USDC.balanceOf(pocket), 0, "pocket empty (nothing to refund)");
        // the Across deposit names our box as recipient, USDG on Robinhood as output, the pocket as depositor
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != SPOKE) continue;
            bytes memory d = logs[i].data;
            if (_has(d, bytes32(uint256(uint160(BOX)))) && _has(d, bytes32(uint256(uint160(USDG_RH)))) && _has(d, bytes32(uint256(997e6)))) {
                seen = true;
                assertTrue(_has(abi.encode(logs[i].topics), bytes32(uint256(uint160(pocket)))) || _has(d, bytes32(uint256(uint160(pocket)))), "depositor = pocket");
            }
        }
        assertTrue(seen, "Across FundsDeposited for the box");
        // a replay of the same burn is refused by Circle (nonce used)
        vm.expectRevert();
        fwd.relay(m, _sign(m));
    }

    function test_fork_buy_bad_hook_goes_straight_back_to_starknet() public onFork {
        uint256 amt = 50e6;
        // expired deadline, impossible minimum, and a box with dirty high bits: each returns the money to Starknet
        bytes[3] memory hooks = [
            _hook(BOX, 49e6, block.timestamp + 10),
            _hook(BOX, 51e6, block.timestamp + 30 minutes),
            abi.encode(bytes32(uint256(uint160(BOX)) | (uint256(1) << 200)), uint256(49e6), block.timestamp + 30 minutes, SN_USER)
        ];
        for (uint256 i; i < 3; i++) {
            bytes32 nonce = keccak256(abi.encode("bad", i));
            bytes memory m = _msg(nonce, amt, 0, hooks[i], address(fwd));
            uint256 minterBefore = USDC.totalSupply();
            fwd.relay(m, _sign(m));
            assertEq(USDC.balanceOf(address(fwd)), 0);
            assertEq(USDC.balanceOf(fwd.pocketOf(SN_USER, nonce)), 0, "pocket burned it home");
            assertEq(USDC.totalSupply(), minterBefore, "minted then burned back to Starknet: supply unchanged");
        }
    }

    function test_fork_buy_unreadable_or_blank_refund_hook_never_strands_pays_the_burner() public onFork {
        // relay must never revert on a message Circle accepts: only this contract can submit it, so a revert = lost forever
        bytes[3] memory hooks = [
            bytes(""),                                                       // no hook at all
            abi.encode(bytes32(uint256(uint160(BOX))), uint256(9e6)),        // short hook
            abi.encode(bytes32(uint256(uint160(BOX))), uint256(9e6), block.timestamp + 10, bytes32(0)) // blank refund + bad deadline
        ];
        for (uint256 i; i < 3; i++) {
            bytes32 nonce = keccak256(abi.encode("unreadable", i));
            bytes memory m = _msg(nonce, 10e6, 0, hooks[i], address(fwd));
            uint256 supply = USDC.totalSupply();
            fwd.relay(m, _sign(m));
            assertEq(USDC.balanceOf(address(fwd)), 0, "nothing left in the forwarder");
            assertEq(USDC.totalSupply(), supply, "minted then burned back: refunded");
            assertEq(ReturnPocket(fwd.pocketOf(SN_USER, nonce)).REFUND_TO(), SN_USER, "refund to the Starknet burner (messageSender)");
        }
    }

    function test_fork_buy_refuses_wrong_recipient_caller_or_source() public onFork {
        bytes memory hook = _hook(BOX, 9e6, block.timestamp + 30 minutes);
        // destinationCaller someone else: Circle refuses our call
        bytes memory m1 = _msg(keccak256("c1"), 10e6, 0, hook, address(0xBEEF));
        vm.expectRevert();
        fwd.relay(m1, _sign(m1));
        // source domain not Starknet
        bytes memory m2 = _msg(keccak256("c2"), 10e6, 0, hook, address(fwd));
        m2[7] = bytes1(uint8(6)); // sourceDomain 25 -> 6 (byte 4..8)
        vm.expectRevert(ArbDollarForwarder.BadMessage.selector);
        fwd.relay(m2, _sign(m2));
        // a forged attestation
        bytes memory m3 = _msg(keccak256("c3"), 10e6, 0, hook, address(fwd));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(vm.createWallet("not-circle"), keccak256(m3));
        vm.expectRevert();
        fwd.relay(m3, abi.encodePacked(r, s, v));
    }

    function test_fork_unfilled_across_refund_lands_in_the_pocket_and_only_goes_home() public onFork {
        bytes32 nonce = keccak256("refund");
        address pocket = fwd.pocketOf(SN_USER, nonce);
        deal(address(USDC), pocket, 25e6); // what Across pays the depositor for an expired deposit
        uint256 supply = USDC.totalSupply();
        assertEq(fwd.flush(SN_USER, nonce), 25e6);
        assertEq(USDC.balanceOf(pocket), 0);
        assertEq(USDC.totalSupply(), supply - 25e6, "burned over CCTP to the Starknet user");
        assertEq(ReturnPocket(pocket).REFUND_TO(), SN_USER);
        assertEq(fwd.flush(SN_USER, nonce), 0, "second flush: nothing, no revert");
    }

    // ───────────────────────────── SALE ─────────────────────────────

    function test_fork_sale_across_fill_burns_to_the_seller_on_starknet() public onFork {
        deal(address(USDC), address(fwd), 500e6); // Across pays the recipient, then calls it
        uint256 supply = USDC.totalSupply();
        vm.prank(SPOKE);
        fwd.handleV3AcrossMessage(address(USDC), 500e6, address(0xBEEF), abi.encode(SN_USER, uint256(70_000)));
        assertEq(USDC.balanceOf(address(fwd)), 0);
        assertEq(USDC.totalSupply(), supply - 500e6, "burned to Starknet");
    }

    function test_fork_sale_refuses_strangers_wrong_token_and_greedy_fee() public onFork {
        deal(address(USDC), address(fwd), 100e6);
        vm.expectRevert(ArbDollarForwarder.NotSpoke.selector);
        fwd.handleV3AcrossMessage(address(USDC), 100e6, address(0), abi.encode(SN_USER, uint256(0)));
        vm.startPrank(SPOKE);
        vm.expectRevert(ArbDollarForwarder.BadSale.selector);
        fwd.handleV3AcrossMessage(USDG_RH, 100e6, address(0), abi.encode(SN_USER, uint256(0)));
        vm.expectRevert(ArbDollarForwarder.BadSale.selector);
        fwd.handleV3AcrossMessage(address(USDC), 100e6, address(0), abi.encode(SN_USER, uint256(100_001))); // > 10 bps
        vm.expectRevert(ArbDollarForwarder.BadSale.selector);
        fwd.handleV3AcrossMessage(address(USDC), 100e6, address(0), abi.encode(bytes32(0), uint256(0)));
        vm.stopPrank();
    }

    function _has(bytes memory hay, bytes32 needle) internal pure returns (bool) {
        if (hay.length < 32) return false;
        for (uint256 i; i + 32 <= hay.length; i += 32) {
            bytes32 w;
            assembly ("memory-safe") { w := mload(add(add(hay, 0x20), i)) }
            if (w == needle) return true;
        }
        return false;
    }
}
