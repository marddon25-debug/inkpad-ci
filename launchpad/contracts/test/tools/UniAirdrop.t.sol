// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {UniAirdrop} from "../../src/tools/UniAirdrop.sol";
import {MockToken, FeeToken, ReentrantToken} from "./ToolsMocks.sol";

contract UniAirdropTest is Test {
    UniAirdrop drop;
    MockToken token;
    address alice = makeAddr("alice"); // creator
    address eve = makeAddr("eve");
    address[4] accts;
    uint256[4] amts = [uint256(10 ether), 20 ether, 30 ether, 40 ether];
    bytes32[4] leaves;
    bytes32 root;
    uint64 t0;

    function _leaf(uint256 i, address a, uint256 amt) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(i, a, amt))));
    }

    function _hp(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function _proof(uint256 i) internal view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = leaves[i ^ 1];
        p[1] = i < 2 ? _hp(leaves[2], leaves[3]) : _hp(leaves[0], leaves[1]);
    }

    function setUp() public {
        vm.warp(1_700_000_000);
        vm.roll(1234);
        t0 = uint64(block.timestamp);
        drop = new UniAirdrop();
        token = new MockToken();
        token.mint(alice, 1_000 ether);
        vm.prank(alice);
        token.approve(address(drop), type(uint256).max);
        for (uint256 i; i < 4; ++i) {
            accts[i] = makeAddr(string(abi.encodePacked("acct", vm.toString(i))));
            leaves[i] = _leaf(i, accts[i], amts[i]);
        }
        root = _hp(_hp(leaves[0], leaves[1]), _hp(leaves[2], leaves[3]));
    }

    function _create() internal returns (uint256 id) {
        vm.prank(alice);
        id = drop.create(address(token), 100 ether, root, t0 + 1 days);
    }

    function test_create_records() public {
        uint256 id = _create();
        UniAirdrop.Pool memory p = drop.pool(id);
        assertEq(p.token, address(token));
        assertEq(p.creator, alice);
        assertEq(p.root, root);
        assertEq(p.total, 100 ether);
        assertEq(p.claimed, 0);
        assertEq(p.end, t0 + 1 days);
        assertEq(p.createdBlock, 1234);
        assertEq(drop.poolCount(), 1);
        assertEq(token.balanceOf(address(drop)), 100 ether);
    }

    function test_create_validation() public {
        vm.startPrank(alice);
        vm.expectRevert(UniAirdrop.ZeroAmount.selector);
        drop.create(address(token), 0, root, t0 + 1);
        vm.expectRevert(UniAirdrop.BadEnd.selector);
        drop.create(address(token), 1, root, t0);
        vm.expectRevert(UniAirdrop.ZeroAddress.selector);
        drop.create(address(0), 1, root, t0 + 1);
        vm.stopPrank();
    }

    function test_claim_allFour_anyoneCanSubmit() public {
        uint256 id = _create();
        for (uint256 i; i < 4; ++i) {
            vm.prank(eve); // a relayer pays gas, the account gets the tokens
            drop.claim(id, i, accts[i], amts[i], _proof(i));
            assertEq(token.balanceOf(accts[i]), amts[i]);
            assertTrue(drop.isClaimed(id, i));
        }
        assertEq(token.balanceOf(eve), 0);
        assertEq(drop.pool(id).claimed, 100 ether);
    }

    function test_doubleClaim_reverts() public {
        uint256 id = _create();
        drop.claim(id, 1, accts[1], amts[1], _proof(1));
        vm.expectRevert(UniAirdrop.AlreadyClaimed.selector);
        drop.claim(id, 1, accts[1], amts[1], _proof(1));
    }

    function test_badProof_reverts() public {
        uint256 id = _create();
        vm.expectRevert(UniAirdrop.BadProof.selector);
        drop.claim(id, 0, accts[0], amts[0] + 1, _proof(0)); // wrong amount
        vm.expectRevert(UniAirdrop.BadProof.selector);
        drop.claim(id, 0, eve, amts[0], _proof(0)); // wrong account
        vm.expectRevert(UniAirdrop.BadProof.selector);
        drop.claim(id, 1, accts[0], amts[0], _proof(0)); // wrong index
        vm.expectRevert(UniAirdrop.BadProof.selector);
        drop.claim(id, 0, accts[0], amts[0], _proof(2)); // wrong path
        assertFalse(drop.isClaimed(id, 0));
    }

    function test_claimAfterEnd_reverts() public {
        uint256 id = _create();
        vm.warp(t0 + 1 days);
        vm.expectRevert(UniAirdrop.Ended.selector);
        drop.claim(id, 0, accts[0], amts[0], _proof(0));
    }

    function test_reclaim() public {
        uint256 id = _create();
        drop.claim(id, 3, accts[3], amts[3], _proof(3));
        vm.prank(alice);
        vm.expectRevert(UniAirdrop.NotEnded.selector);
        drop.reclaim(id);
        vm.warp(t0 + 1 days);
        vm.prank(eve);
        vm.expectRevert(UniAirdrop.NotCreator.selector);
        drop.reclaim(id);
        uint256 before = token.balanceOf(alice);
        vm.prank(alice);
        assertEq(drop.reclaim(id), 60 ether);
        assertEq(token.balanceOf(alice) - before, 60 ether);
        vm.prank(alice);
        vm.expectRevert(UniAirdrop.AlreadyReclaimed.selector);
        drop.reclaim(id);
        assertTrue(drop.pool(id).reclaimed);
    }

    function test_publish_creatorOnly_emitsChunk() public {
        uint256 id = _create();
        bytes memory packed;
        for (uint256 i; i < 4; ++i) packed = bytes.concat(packed, abi.encodePacked(accts[i], uint128(amts[i])));
        assertEq(packed.length, 144);
        vm.prank(eve);
        vm.expectRevert(UniAirdrop.NotCreator.selector);
        drop.publish(id, packed);
        vm.prank(alice);
        vm.expectRevert(UniAirdrop.BadChunk.selector);
        drop.publish(id, hex"0102");
        vm.recordLogs();
        vm.prank(alice);
        drop.publish(id, packed);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], UniAirdrop.ListChunk.selector);
        assertEq(uint256(logs[0].topics[1]), id);
        bytes memory got = abi.decode(logs[0].data, (bytes));
        assertEq(keccak256(got), keccak256(packed));
        // rebuild the leaves from the published bytes
        for (uint256 i; i < 4; ++i) {
            address a;
            uint128 amt;
            assembly {
                let p := add(add(got, 32), mul(i, 36))
                a := shr(96, mload(p))
                amt := shr(128, mload(add(p, 20)))
            }
            assertEq(_leaf(i, a, amt), leaves[i]);
        }
    }

    function test_poolCannotSpendAnotherPool() public {
        // pool 0 root says index 0 gets 10, but fund only 5 (so claim must fail, not dip into pool 1)
        bytes32 r = _leaf(0, accts[0], 10 ether);
        vm.startPrank(alice);
        uint256 id0 = drop.create(address(token), 5 ether, r, t0 + 1 days);
        drop.create(address(token), 100 ether, root, t0 + 1 days);
        vm.stopPrank();
        vm.expectRevert(UniAirdrop.PoolExhausted.selector);
        drop.claim(id0, 0, accts[0], 10 ether, new bytes32[](0));
    }

    function test_feeOnTransfer_poolHoldsReceived() public {
        FeeToken ft = new FeeToken();
        ft.mint(alice, 100 ether);
        vm.startPrank(alice);
        ft.approve(address(drop), type(uint256).max);
        uint256 id = drop.create(address(ft), 100 ether, bytes32(0), t0 + 1);
        vm.stopPrank();
        assertEq(drop.pool(id).total, 90 ether);
    }

    function test_poolsOf_paging() public {
        for (uint256 i; i < 3; ++i) _create();
        assertEq(drop.poolsOfCount(alice), 3);
        uint256[] memory p = drop.poolsOf(alice, 1, 5);
        assertEq(p.length, 2);
        assertEq(p[0], 1);
        assertEq(drop.poolsOf(alice, 3, 5).length, 0);
        vm.expectRevert(UniAirdrop.UnknownPool.selector);
        drop.pool(3);
    }

    function test_bitmap_highIndices() public {
        bytes32 r = _leaf(1000, accts[0], 1 ether);
        vm.prank(alice);
        uint256 id = drop.create(address(token), 1 ether, r, t0 + 1 days);
        drop.claim(id, 1000, accts[0], 1 ether, new bytes32[](0));
        assertTrue(drop.isClaimed(id, 1000));
        assertFalse(drop.isClaimed(id, 999));
        assertFalse(drop.isClaimed(id, 1001));
    }

    function test_reentrancy_claim_blocked() public {
        ReentrantToken rt = new ReentrantToken();
        rt.mint(alice, 100 ether);
        bytes32 l0 = _leaf(0, accts[0], 10 ether);
        bytes32 l1 = _leaf(1, accts[1], 10 ether);
        bytes32 r = _hp(l0, l1);
        vm.startPrank(alice);
        rt.approve(address(drop), type(uint256).max);
        uint256 id = drop.create(address(rt), 100 ether, r, t0 + 1 days);
        vm.stopPrank();
        bytes32[] memory p1 = new bytes32[](1);
        p1[0] = l0;
        rt.arm(address(drop), address(drop), abi.encodeCall(UniAirdrop.claim, (id, 1, accts[1], 10 ether, p1)));
        bytes32[] memory p0 = new bytes32[](1);
        p0[0] = l1;
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        drop.claim(id, 0, accts[0], 10 ether, p0);
        assertFalse(drop.isClaimed(id, 0));
    }

    function test_publish_unknownPool() public {
        vm.expectRevert(UniAirdrop.UnknownPool.selector);
        drop.publish(5, new bytes(36));
    }
}
