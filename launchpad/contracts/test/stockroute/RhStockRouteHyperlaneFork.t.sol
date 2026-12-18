// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";

interface IIsmV {
    function verify(bytes calldata metadata, bytes calldata message) external returns (bool);
}

interface IMailboxV {
    function defaultIsm() external view returns (address);
    function localDomain() external view returns (uint32);
    function process(bytes calldata metadata, bytes calldata message) external payable;
    function delivered(bytes32 id) external view returns (bool);
}

/// T-H2: a REAL Starknet-origin Hyperlane message (nonce 8555, Starknet tx 0x006ec7da…8fe9, 2026-11-17) and REAL
/// signatures of Starknet's validators (Zee Prime, Abacus Works, Staked), fetched from their public checkpoint buckets
/// and assembled by script/stockroute/hl-metadata.mjs (fixtures in test/stockroute/fixtures/).
///
/// No Starknet -> Robinhood message has ever been sent (Hyperlane explorer, 2026-12-09), so the replay is split:
///   1. Robinhood fork: the live default ISM and our SStockGuardIsm (a test instance with the message's recipient
///      registered) accept the real message + real signatures, and refuse every mutation. Checkpoints sign
///      (origin, merkle hook, root, index, id), not the destination, so this is exactly what an S- burn will need.
///   2. Ethereum fork, one block BEFORE the real delivery (26,436,070): Mailbox.process with OUR metadata delivers it,
///      proving the builder produces what the production Hyperlane stack accepts end to end.
/// Env: RH_FORK_RPC (default robinhood.drpc.org), ETH_FORK_RPC (default eth.drpc.org). Unreachable -> skipped, and a
/// skipped test is NOT a pass. Run this file alone (public RPCs throttle parallel forks).
contract RhStockRouteHyperlaneForkTest is Test {
    using stdJson for string;

    address constant RH_MAILBOX = 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7;
    address constant ETH_MAILBOX = 0xc005dc82818d67AF737725bD4bf75435d065D239;
    uint32 constant SN = 358974494;
    uint256 constant BODY = 77;

    function _fx(string memory name) internal view returns (string memory) {
        return vm.readFile(string.concat("test/stockroute/fixtures/", name));
    }

    function _fork(string memory env, string memory dflt, uint256 blockNo) internal returns (bool) {
        string memory rpc = vm.envOr(env, dflt);
        try vm.createSelectFork(rpc, blockNo) returns (uint256) {
            return true;
        } catch {
            vm.skip(true, string.concat(env, " unreachable: T-H2 fork test NOT run"));
            return false;
        }
    }

    /// Robinhood fork for part 1. Robinhood's public RPC keeps no old state ("historical state ... is not available" at
    /// the fixture's destRpcBlock 134,297,375 on 2026-12-11, ~1.8M blocks back), so these fork the LATEST block unless
    /// RH_FORK_BLOCK pins one (an archive RPC can). Nothing here depends on the block: the checkpoint signatures sign the
    /// origin side only, and each test first asserts the live default ISM is still the fixture's ISM (a validator-set
    /// change fails that assert loudly instead of passing silently).
    function _forkRh() internal returns (bool) {
        string memory rpc = vm.envOr("RH_FORK_RPC", string("https://robinhood.drpc.org"));
        uint256 blockNo = vm.envOr("RH_FORK_BLOCK", uint256(0));
        if (blockNo == 0) {
            try vm.createSelectFork(rpc) returns (uint256) {
                return true;
            } catch {
                vm.skip(true, "RH_FORK_RPC unreachable: T-H2 fork test NOT run");
                return false;
            }
        }
        return _fork("RH_FORK_RPC", "https://robinhood.drpc.org", blockNo);
    }

    /// Flip one byte inside the first signature (after merkle hook 32 + root 32 + index 4 of the message-id part).
    function _corruptFirstSig(bytes memory meta) internal pure returns (bytes memory m) {
        m = bytes.concat(meta);
        uint256 n = m.length;
        m[n - 65 - 65 + 10] = bytes1(uint8(m[n - 65 - 65 + 10]) ^ 0x01);
    }

    /// Swap the two 65-byte signatures (validator order matters in Hyperlane's multisig ISMs).
    function _swapSigs(bytes memory meta) internal pure returns (bytes memory m) {
        m = bytes.concat(meta);
        uint256 a = m.length - 130;
        for (uint256 i; i < 65; ++i) {
            (m[a + i], m[a + 65 + i]) = (m[a + 65 + i], m[a + i]);
        }
    }

    // ───────────────────────────── 1. Robinhood: live default ISM + our guard ─────────────────────────────

    function test_fork_TH2_robinhood_default_ism_accepts_real_starknet_signatures() public {
        string memory j = _fx("sn-msg-rh-ism.json");
        if (!_forkRh()) return;
        bytes memory message = j.readBytes(".message");
        bytes memory meta = j.readBytes(".metadata");
        address ism = j.readAddress(".ism");
        assertEq(keccak256(message), j.readBytes32(".messageId"), "fixture message rebuilt byte-exact");
        assertEq(IMailboxV(RH_MAILBOX).defaultIsm(), ism, "Robinhood's default ISM is still the fixture's");
        assertTrue(IIsmV(ism).verify(meta, message), "real message + real Starknet validator signatures");

        // a corrupted r usually has no curve point: OpenZeppelin ECDSA reverts "invalid signature" before the count
        vm.expectRevert();
        IIsmV(ism).verify(_corruptFirstSig(meta), message);
        vm.expectRevert(bytes("!threshold"));
        IIsmV(ism).verify(_swapSigs(meta), message);
        bytes memory tampered = bytes.concat(message);
        tampered[tampered.length - 1] = bytes1(uint8(tampered[tampered.length - 1]) ^ 0x01); // amount + 1 wei
        vm.expectRevert(bytes("!threshold"));
        IIsmV(ism).verify(meta, tampered);
    }

    function test_fork_TH2_our_guard_accepts_it_once_registered_and_refuses_mutations() public {
        string memory j = _fx("sn-msg-rh-ism.json");
        if (!_forkRh()) return;
        bytes memory message = j.readBytes(".message");
        bytes memory meta = j.readBytes(".metadata");
        address recipient = address(uint160(uint256(j.readBytes32(".recipient"))));
        assertEq(IMailboxV(RH_MAILBOX).defaultIsm(), j.readAddress(".ism"), "Robinhood's default ISM is still the fixture's");
        uint256 amount = uint256(bytes32(_slice(message, BODY + 32, 32)));

        // this test contract is the guard's FACTORY (the deployer), as RhStockRoute is in production
        SStockGuardIsm g = new SStockGuardIsm(RH_MAILBOX, address(this), makeAddr("guardian"), makeAddr("pauser"), 3 days, 2 days);
        vm.prank(RH_MAILBOX);
        assertFalse(g.verify(meta, message), "an unregistered recipient is refused before any signature check");

        g.registerRouter(recipient, uint128(amount * 3), 1 hours);
        vm.prank(RH_MAILBOX);
        uint256 g0 = gasleft();
        bool okv = g.verify(meta, message);
        emit log_named_uint("guard.verify gas with the live default ISM (2-of-3 real signatures + bucket)", g0 - gasleft());
        assertTrue(okv, "the guard routes to the live default ISM, which accepts");
        assertEq(g.available(recipient), amount * 2, "and the release consumed the hourly bucket");

        vm.expectRevert(SStockGuardIsm.OnlyMailbox.selector);
        g.verify(meta, message); // anyone else could drain buckets

        vm.prank(RH_MAILBOX);
        vm.expectRevert(); // "ECDSA: invalid signature" (see above); either way the release is refused
        g.verify(_corruptFirstSig(meta), message);

        bytes memory otherOrigin = bytes.concat(message);
        otherOrigin[8] = bytes1(uint8(otherOrigin[8]) ^ 0x01); // origin 358974494 -> another domain
        vm.prank(RH_MAILBOX);
        assertFalse(g.verify(meta, otherOrigin), "only Starknet origin");

        vm.prank(makeAddr("pauser"));
        g.pause(uint64(block.timestamp + 1 hours));
        vm.prank(RH_MAILBOX);
        assertFalse(g.verify(meta, message), "paused");
    }

    function test_fork_TH2_robinhood_mailbox_refuses_a_message_for_another_destination() public {
        string memory j = _fx("sn-msg-rh-ism.json");
        if (!_forkRh()) return;
        vm.expectRevert(bytes("Mailbox: unexpected destination"));
        IMailboxV(RH_MAILBOX).process(j.readBytes(".metadata"), j.readBytes(".message"));
    }

    // ───────────────────────────── 2. Ethereum: replay before the real delivery block ─────────────────────────────

    function test_fork_TH2_replay_on_the_destination_one_block_before_its_real_delivery() public {
        string memory j = _fx("sn-msg-eth-replay.json");
        if (!_fork("ETH_FORK_RPC", "https://eth.drpc.org", j.readUint(".destRpcBlock"))) return;
        bytes memory message = j.readBytes(".message");
        bytes32 id = keccak256(message);
        assertEq(IMailboxV(ETH_MAILBOX).localDomain(), 1);
        assertFalse(IMailboxV(ETH_MAILBOX).delivered(id), "not yet delivered at the pinned block");
        bytes memory meta = j.readBytes(".metadata");

        uint256 snap = vm.snapshotState();
        vm.expectRevert(bytes("!threshold"));
        IMailboxV(ETH_MAILBOX).process(_swapSigs(meta), message);
        vm.revertToState(snap);

        vm.recordLogs();
        IMailboxV(ETH_MAILBOX).process(meta, message);
        assertTrue(IMailboxV(ETH_MAILBOX).delivered(id), "our metadata delivered the real message");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool processId;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == ETH_MAILBOX && logs[i].topics[0] == keccak256("ProcessId(bytes32)") && logs[i].topics[1] == id) {
                processId = true;
            }
        }
        assertTrue(processId, "ProcessId(id) emitted");
        vm.expectRevert(bytes("Mailbox: already delivered"));
        IMailboxV(ETH_MAILBOX).process(meta, message);
    }

    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory r) {
        r = new bytes(len);
        for (uint256 i; i < len; ++i) {
            r[i] = b[start + i];
        }
    }
}
