// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MirrorQuorum} from "../src/mirror/MirrorQuorum.sol";

/// The signer set: 2 distinct members per voucher; changes wait 2 days in public; the guardian can only remove.
contract MirrorQuorumTest is Test {
    MirrorQuorum q;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    uint256 k1 = 0xA1;
    uint256 k2 = 0xB2;
    uint256 k3 = 0xC3;

    function setUp() public {
        address[] memory s = new address[](2);
        s[0] = vm.addr(k1);
        s[1] = vm.addr(k2);
        q = new MirrorQuorum(owner, guardian, s, 2);
    }

    function _sig(uint256 k, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, d);
        return abi.encodePacked(r, s, v);
    }

    /// both signatures, ascending signer address
    function _both(uint256 a, uint256 b, bytes32 d) internal pure returns (bytes memory) {
        return vm.addr(a) < vm.addr(b) ? bytes.concat(_sig(a, d), _sig(b, d)) : bytes.concat(_sig(b, d), _sig(a, d));
    }

    function test_two_distinct_members_needed() public view {
        bytes32 d = keccak256("voucher");
        assertTrue(q.check(d, _both(k1, k2, d)));
        assertFalse(q.check(d, _sig(k1, d))); // one key alone: nothing
        assertFalse(q.check(d, bytes.concat(_sig(k1, d), _sig(k1, d)))); // the same key twice
        assertFalse(q.check(d, _both(k1, k3, d))); // an outsider as the second
        assertFalse(q.check(keccak256("other"), _both(k1, k2, d))); // a different voucher
        // descending order (could hide a duplicate): refused
        bytes memory rev = vm.addr(k1) < vm.addr(k2) ? bytes.concat(_sig(k2, d), _sig(k1, d)) : bytes.concat(_sig(k1, d), _sig(k2, d));
        assertFalse(q.check(d, rev));
        assertFalse(q.check(d, bytes.concat(_both(k1, k2, d), _sig(k1, d)))); // extra bytes
    }

    function test_changes_wait_two_days_guardian_only_removes() public {
        address[] memory s = new address[](2);
        s[0] = vm.addr(k1);
        s[1] = vm.addr(k3); // swap in an attacker-held key
        vm.prank(guardian);
        vm.expectRevert(MirrorQuorum.OnlyOwner.selector);
        q.queue(s, 2);
        vm.prank(owner);
        q.queue(s, 2);
        vm.expectRevert();
        q.applyPending();
        // the guardian sees it and revokes a member: the queue is cancelled, vouchers stop
        vm.prank(guardian);
        q.revoke(vm.addr(k2));
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert();
        q.applyPending();
        bytes32 d = keccak256("voucher");
        assertFalse(q.check(d, _both(k1, k2, d)));
        // threshold can never be set below 2
        address[] memory one = new address[](1);
        one[0] = vm.addr(k1);
        vm.prank(owner);
        vm.expectRevert(MirrorQuorum.BadSet.selector);
        q.queue(one, 1);
    }

    function test_a_queued_set_applies_after_the_delay() public {
        address[] memory s = new address[](3);
        s[0] = vm.addr(k1);
        s[1] = vm.addr(k2);
        s[2] = vm.addr(k3);
        vm.prank(owner);
        q.queue(s, 2);
        vm.warp(block.timestamp + 2 days);
        q.applyPending();
        bytes32 d = keccak256("voucher");
        assertTrue(q.check(d, _both(k2, k3, d)));
        assertEq(q.members().length, 3);
    }

    // ---------------------------------------------------------------- instant two-key restore of a revoked member
    function test_revoked_member_restored_at_once_by_owner_and_guardian_together() public {
        bytes32 d = keccak256("voucher");
        vm.prank(guardian);
        q.revoke(vm.addr(k2));
        assertFalse(q.check(d, _both(k1, k2, d)), "revoked: instant paths stop");
        vm.prank(owner);
        q.restore(vm.addr(k2)); // one half: nothing yet
        assertFalse(q.isSigner(vm.addr(k2)));
        vm.prank(guardian);
        q.restore(vm.addr(k2)); // the second key: back at once
        assertTrue(q.isSigner(vm.addr(k2)));
        assertTrue(q.check(d, _both(k1, k2, d)));
        assertEq(q.threshold(), 2, "threshold unchanged");
    }

    function test_restore_never_admits_a_new_key_and_one_key_alone_never_restores() public {
        vm.prank(guardian);
        q.revoke(vm.addr(k2));
        vm.prank(owner);
        vm.expectRevert(MirrorQuorum.BadSet.selector);
        q.restore(vm.addr(k3)); // never a member: refused
        vm.prank(guardian);
        q.restore(vm.addr(k2));
        vm.prank(guardian);
        q.restore(vm.addr(k2)); // the same key twice: still only one half
        assertFalse(q.isSigner(vm.addr(k2)));
        vm.prank(makeAddr("mallory"));
        vm.expectRevert(MirrorQuorum.OnlyOwner.selector);
        q.restore(vm.addr(k2));
    }

    function test_a_revoke_drops_a_half_made_restore() public {
        vm.prank(guardian);
        q.revoke(vm.addr(k2));
        vm.prank(owner);
        q.restore(vm.addr(k2)); // owner's half
        vm.prank(guardian);
        q.revoke(vm.addr(k1)); // another revoke clears it
        vm.prank(guardian);
        q.restore(vm.addr(k2));
        assertFalse(q.isSigner(vm.addr(k2)), "the owner's old half no longer counts");
    }

    function test_restore_refused_when_owner_and_guardian_are_one_key() public {
        address[] memory s = new address[](2);
        s[0] = vm.addr(k1);
        s[1] = vm.addr(k2);
        MirrorQuorum solo = new MirrorQuorum(owner, owner, s, 2);
        vm.prank(owner);
        solo.revoke(vm.addr(k2));
        vm.prank(owner);
        vm.expectRevert(MirrorQuorum.OnlyOwner.selector);
        solo.restore(vm.addr(k2));
    }
}
