// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {PlatformLocker} from "../src/PlatformLocker.sol";

// ── assets a public locker will actually be handed ──────────────────────────────────────
// Not hypotheticals. Every one of these is a shipped LP token somewhere, and the point of the
// suite is that the locker's books stay right for all of them rather than only for the polite
// one it was written against.

/// A well-behaved v2 LP token.
contract LpToken is ERC20 {
    constructor() ERC20("Uni-V2", "UNI-V2") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

/// Deducts a cut on every transfer, so the recipient never gets what the sender named.
contract FeeOnTransferLp is ERC20 {
    address constant SINK = 0x000000000000000000000000000000000000dEaD;

    uint256 public feeBps;

    constructor(uint256 f) ERC20("FoT-LP", "FOT") {
        feeBps = f;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && feeBps > 0) {
            uint256 fee = (value * feeBps) / 10_000;
            if (fee > 0) {
                super._update(from, SINK, fee);
                value -= fee;
            }
        }
        super._update(from, to, value);
    }
}

/// `transferFrom` answers true and moves nothing. This is the fungibility attack in its
/// purest form: a locker that trusts the return value plus `balanceOf(this) >= amount` will
/// happily open a second lock backed by the FIRST depositor's coins.
contract LyingLp is ERC20 {
    bool public lying;

    constructor() ERC20("Liar-LP", "LIAR") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function setLying(bool v) external {
        lying = v;
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (lying) return true;
        return super.transferFrom(from, to, value);
    }
}

/// Share-based supply with a movable index, i.e. every balance changes without a transfer.
contract RebasingLp {
    string public name = "Rebase-LP";
    string public symbol = "RB";
    uint8 public decimals = 18;
    uint256 public index = 1e18;
    uint256 public totalShares;

    mapping(address => uint256) public sharesOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function totalSupply() external view returns (uint256) {
        return (totalShares * index) / 1e18;
    }

    function balanceOf(address a) public view returns (uint256) {
        return (sharesOf[a] * index) / 1e18;
    }

    function mint(address to, uint256 amount) external {
        uint256 s = (amount * 1e18) / index;
        sharesOf[to] += s;
        totalShares += s;
        emit Transfer(address(0), to, amount);
    }

    function rebase(uint256 newIndex) external {
        index = newIndex;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        emit Approval(msg.sender, s, v);
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        _move(msg.sender, to, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        _move(f, to, v);
        return true;
    }

    function _move(address f, address t, uint256 v) internal {
        uint256 s = (v * 1e18) / index;
        sharesOf[f] -= s;
        sharesOf[t] += s;
        emit Transfer(f, t, v);
    }
}

/// Reverts when asked what it holds, which is a thing a scanner must survive being handed.
contract BrokenBalanceLp is ERC20 {
    bool public broken;

    constructor() ERC20("Broken-LP", "BRK") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function setBroken(bool v) external {
        broken = v;
    }

    function balanceOf(address a) public view override returns (uint256) {
        if (broken) revert("balanceOf: nope");
        return super.balanceOf(a);
    }
}

/// A Uniswap-v3 position manager, reduced to the part a locker touches.
contract PositionNft is ERC721 {
    constructor() ERC721("Uni-V3-POS", "UNI-V3-POS") {}

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }
}

/// `transferFrom` silently declines to move the position.
contract LyingNft is ERC721 {
    bool public lying;

    constructor() ERC721("Liar-POS", "LPOS") {}

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }

    function setLying(bool v) external {
        lying = v;
    }

    function transferFrom(address from, address to, uint256 id) public override {
        if (lying) return;
        super.transferFrom(from, to, id);
    }
}

/// Refuses native currency, the way a fee recipient eventually will.
contract NativeRejector {
    receive() external payable {
        revert("no thanks");
    }
}

contract PlatformLockerTest is Test {
    // Mirrors of the events under assertion. Redeclared rather than referenced so the suite
    // does not silently start passing against a renamed or re-shaped event.
    event Locked(
        uint256 indexed lockId,
        address indexed asset,
        address indexed owner,
        PlatformLocker.Kind kind,
        uint256 amount,
        uint256 tokenId,
        uint64 unlockTime,
        bool custodial
    );
    event Shortfall(uint256 indexed lockId, address indexed asset, uint256 owed, uint256 paid);
    event Extended(uint256 indexed lockId, uint64 oldUnlock, uint64 newUnlock);
    event PlatformWithdrawalAnnounced(
        uint256 indexed lockId,
        address indexed asset,
        address indexed recipient,
        address lockOwner,
        uint256 amount,
        uint256 tokenId,
        uint64 readyAt,
        uint64 expiresAt,
        uint64 announcedAt
    );
    event PlatformWithdrawalCancelled(uint256 indexed lockId, address indexed recipient, uint64 cancelledAt);
    event PlatformWithdrawal(
        uint256 indexed lockId,
        address indexed asset,
        address indexed recipient,
        address caller,
        address lockOwner,
        PlatformLocker.Kind kind,
        uint256 amount,
        uint256 tokenId,
        uint64 announcedReadyAt,
        uint64 takenAt
    );

    PlatformLocker locker;
    LpToken lp;
    PositionNft nft;

    address platform = makeAddr("platform");
    address feeSink = makeAddr("feeSink");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address mallory = makeAddr("mallory");
    address stranger = makeAddr("stranger");
    address rescueDesk = makeAddr("rescueDesk");

    uint64 constant YEAR = 365 days;

    function setUp() public {
        vm.warp(1_700_000_000); // a plausible wall clock, so unlock times read like real ones
        locker = new PlatformLocker(platform, feeSink, 0);
        lp = new LpToken();
        nft = new PositionNft();
    }

    // ── helpers ─────────────────────────────────────────────────────────────────────────

    /// `block.timestamp` is genuinely constant inside a real transaction, so solc's IR
    /// pipeline is entitled to read TIMESTAMP once and reuse the value across an external
    /// call. `vm.warp` breaks that assumption, and the symptom is a test that silently
    /// compares against a stale clock. Reading through the cheatcode is the one spelling
    /// that cannot be hoisted.
    function _now() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp());
    }

    function _lockLp(address who, uint256 amount, uint64 dur, bool custodial) internal returns (uint256 id) {
        lp.mint(who, amount);
        vm.startPrank(who);
        lp.approve(address(locker), amount);
        id = locker.lockERC20(address(lp), amount, _now() + dur, custodial);
        vm.stopPrank();
    }

    function _lockNft(address who, uint256 tokenId, uint64 dur, bool custodial) internal returns (uint256 id) {
        nft.mint(who, tokenId);
        vm.startPrank(who);
        nft.approve(address(locker), tokenId);
        id = locker.lockERC721(address(nft), tokenId, _now() + dur, custodial);
        vm.stopPrank();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // A. THE FUNGIBILITY TRAP: two locks must never stand on one pile of coins
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// The whole reason `heldOf` and the measured delta exist. Mallory's `transferFrom`
    /// returns true and moves nothing; the locker's balance is 100 because Alice's 100 is
    /// sitting in it, so a locker that checked `balanceOf(this) >= amount` would register a
    /// second 100 LP lock over Alice's coins and hand the first withdrawal both.
    function test_a_second_lock_cannot_be_backed_by_the_first_locks_coins() public {
        LyingLp pair = new LyingLp();
        pair.mint(alice, 100e18);

        vm.startPrank(alice);
        pair.approve(address(locker), 100e18);
        uint256 aliceLock = locker.lockERC20(address(pair), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        assertEq(pair.balanceOf(address(locker)), 100e18, "locker holds Alice's LP");
        assertEq(locker.heldOf(address(pair)), 100e18, "and has promised exactly that");

        // Mallory owns nothing, but the pair now answers true to any transferFrom.
        pair.setLying(true);
        vm.startPrank(mallory);
        pair.approve(address(locker), 100e18);
        vm.expectRevert(PlatformLocker.NothingReceived.selector);
        locker.lockERC20(address(pair), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        assertEq(locker.heldOf(address(pair)), 100e18, "no second promise was written");
        assertEq(locker.lockCount(), 1, "and no second lock exists");

        pair.setLying(false);
        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        uint256 paid = locker.withdraw(aliceLock);
        assertEq(paid, 100e18, "Alice gets all of hers, undivided");
        assertEq(locker.heldOf(address(pair)), 0);
    }

    /// The other half of the trap: coins that arrive without a lock behind them. A public
    /// locker gets donations and misdirected transfers constantly, and none of them may ever
    /// become withdrawable by whoever notices first.
    function test_a_donation_is_never_credited_to_anybody_and_never_covers_a_lock() public {
        uint256 aliceLock = _lockLp(alice, 100e18, YEAR, false);

        lp.mint(mallory, 100e18);
        vm.prank(mallory);
        lp.transfer(address(locker), 100e18); // straight in, no lock opened

        assertEq(lp.balanceOf(address(locker)), 200e18);
        assertEq(locker.heldOf(address(lp)), 100e18, "a donation promises nobody anything");

        // Mallory now has nothing left to pull, so the pile he just gave away is unclaimable:
        // the locker only ever credits what moved on THIS call, never what is already sitting
        // in it. A locker checking `balanceOf(this) >= amount` would hand him a 100 LP lock.
        vm.startPrank(mallory);
        lp.approve(address(locker), 100e18);
        vm.expectRevert();
        locker.lockERC20(address(lp), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        assertEq(locker.lockCount(), 1);
        assertEq(locker.heldOf(address(lp)), 100e18);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(aliceLock), 100e18, "Alice is paid hers, not the donation too");
        assertEq(lp.balanceOf(address(locker)), 100e18, "which is still sitting there, promised to nobody");
    }

    /// The sweep is bounded by `balance - heldOf`, so it reaches an unowned donation and stops
    /// dead at the first unit a lock is standing on.
    function test_the_platform_sweep_cannot_reach_a_single_locked_unit() public {
        uint256 aliceLock = _lockLp(alice, 100e18, YEAR, false);

        lp.mint(address(locker), 30e18); // stray arrival, nobody's lock

        vm.prank(platform);
        uint256 swept = locker.sweepERC20(address(lp), rescueDesk);
        assertEq(swept, 30e18, "exactly the unpromised surplus");
        assertEq(lp.balanceOf(rescueDesk), 30e18);
        assertEq(lp.balanceOf(address(locker)), 100e18, "Alice's stake untouched");

        // Nothing left over means nothing to take.
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NothingToSweep.selector);
        locker.sweepERC20(address(lp), rescueDesk);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(aliceLock), 100e18, "and she is still paid in full");
    }

    /// The invariant the whole design exists to hold, driven over interleaved deposits and
    /// withdrawals by three unrelated depositors on ONE pair.
    function testFuzz_the_pool_never_owes_more_than_it_holds(uint96 a, uint96 b, uint96 c) public {
        uint256 amtA = uint256(bound(a, 1, 1e30));
        uint256 amtB = uint256(bound(b, 1, 1e30));
        uint256 amtC = uint256(bound(c, 1, 1e30));

        uint256 idA = _lockLp(alice, amtA, YEAR, false);
        assertGe(lp.balanceOf(address(locker)), locker.heldOf(address(lp)));
        uint256 idB = _lockLp(bob, amtB, YEAR, true);
        assertGe(lp.balanceOf(address(locker)), locker.heldOf(address(lp)));
        uint256 idC = _lockLp(mallory, amtC, YEAR, false);
        assertGe(lp.balanceOf(address(locker)), locker.heldOf(address(lp)));
        assertEq(locker.heldOf(address(lp)), amtA + amtB + amtC);

        vm.warp(vm.getBlockTimestamp() + YEAR);

        vm.prank(bob);
        assertEq(locker.withdraw(idB), amtB);
        assertGe(lp.balanceOf(address(locker)), locker.heldOf(address(lp)));
        vm.prank(alice);
        assertEq(locker.withdraw(idA), amtA);
        assertGe(lp.balanceOf(address(locker)), locker.heldOf(address(lp)));
        vm.prank(mallory);
        assertEq(locker.withdraw(idC), amtC);

        assertEq(locker.heldOf(address(lp)), 0);
        assertEq(lp.balanceOf(address(locker)), 0, "the pool empties exactly, with no dust stranded");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // B. MEASURED RECEIPTS: record what arrived, never what was asked for
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_a_fee_on_transfer_lp_locks_what_arrived_not_what_was_asked_for() public {
        FeeOnTransferLp pair = new FeeOnTransferLp(500); // 5%
        pair.mint(alice, 100e18);

        vm.startPrank(alice);
        pair.approve(address(locker), 100e18);
        // The log is what an indexer builds its "locked" figure from, so it has to carry the
        // receipt too. A `Locked` event quoting 100 would put a number on a token page that
        // this contract could never pay out.
        vm.expectEmit(true, true, true, true, address(locker));
        emit Locked(1, address(pair), alice, PlatformLocker.Kind.ERC20, 95e18, 0, _now() + YEAR, false);
        uint256 id = locker.lockERC20(address(pair), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        PlatformLocker.LockView memory v = locker.lockInfo(id);
        assertEq(v.amount, 95e18, "the record is the receipt, not the request");
        assertEq(locker.heldOf(address(pair)), 95e18);
        assertEq(pair.balanceOf(address(locker)), 95e18);
        assertTrue(v.secured);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(id), 95e18, "the locker pays out all 95 it actually held");
        // The remaining 5% haircut is the token taking its own cut on the way out, which is
        // the token's behaviour and not something a locker can or should paper over.
        assertEq(pair.balanceOf(alice), 90.25e18);
        assertEq(pair.balanceOf(address(locker)), 0);
        assertEq(locker.heldOf(address(pair)), 0);
    }

    function test_a_position_that_never_arrives_is_not_recorded_as_locked() public {
        LyingNft pos = new LyingNft();
        pos.mint(alice, 7);
        pos.setLying(true);

        vm.startPrank(alice);
        pos.approve(address(locker), 7);
        vm.expectRevert(PlatformLocker.NotHeld.selector);
        locker.lockERC721(address(pos), 7, _now() + YEAR, false);
        vm.stopPrank();

        assertEq(locker.lockCount(), 0);
        assertEq(locker.positionLockId(address(pos), 7), 0);
        assertEq(pos.ownerOf(7), alice, "and she still has it");
    }

    function test_a_zero_amount_lock_is_refused_outright() public {
        vm.prank(alice);
        vm.expectRevert(PlatformLocker.ZeroAmount.selector);
        locker.lockERC20(address(lp), 0, _now() + YEAR, false);
    }

    function test_a_lock_that_expires_in_the_past_is_refused() public {
        lp.mint(alice, 1e18);
        vm.startPrank(alice);
        lp.approve(address(locker), 1e18);
        vm.expectRevert(PlatformLocker.NotInFuture.selector);
        locker.lockERC20(address(lp), 1e18, _now(), false);
        vm.stopPrank();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // C. REBASING: the shortfall is real, so say so rather than pretend
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_a_rebase_down_stops_new_deposits_instead_of_enrolling_another_victim() public {
        RebasingLp pair = new RebasingLp();
        pair.mint(alice, 100e18);

        vm.startPrank(alice);
        pair.approve(address(locker), type(uint256).max);
        locker.lockERC20(address(pair), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        pair.rebase(0.5e18); // every balance halves, including the locker's
        assertEq(pair.balanceOf(address(locker)), 50e18);
        assertEq(locker.heldOf(address(pair)), 100e18, "still owed in full");

        pair.mint(bob, 40e18);
        vm.startPrank(bob);
        pair.approve(address(locker), type(uint256).max);
        vm.expectRevert(PlatformLocker.Insolvent.selector);
        locker.lockERC20(address(pair), 40e18, _now() + YEAR, false);
        vm.stopPrank();
    }

    function test_a_rebase_down_pays_out_what_is_left_and_says_so_out_loud() public {
        RebasingLp pair = new RebasingLp();
        pair.mint(alice, 100e18);

        vm.startPrank(alice);
        pair.approve(address(locker), type(uint256).max);
        uint256 id = locker.lockERC20(address(pair), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        pair.rebase(0.5e18);
        assertFalse(locker.lockInfo(id).secured, "the UI is told the promise is underwater");

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.expectEmit(true, true, false, true, address(locker));
        emit Shortfall(id, address(pair), 100e18, 50e18);
        vm.prank(alice);
        uint256 paid = locker.withdraw(id);

        assertEq(paid, 50e18, "a locker that reverts forever is worse than one that pays what is left");
        assertEq(pair.balanceOf(alice), 50e18);
        assertEq(locker.heldOf(address(pair)), 0, "the promise is retired in full either way");
    }

    function test_a_rebase_up_leaves_the_surplus_unpromised_and_the_lock_exact() public {
        RebasingLp pair = new RebasingLp();
        pair.mint(alice, 100e18);

        vm.startPrank(alice);
        pair.approve(address(locker), type(uint256).max);
        uint256 id = locker.lockERC20(address(pair), 100e18, _now() + YEAR, false);
        vm.stopPrank();

        pair.rebase(2e18);
        assertEq(pair.balanceOf(address(locker)), 200e18);
        assertTrue(locker.lockInfo(id).secured);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(id), 100e18, "the lock pays its recorded amount, not the windfall");

        vm.prank(platform);
        assertEq(locker.sweepERC20(address(pair), rescueDesk), 100e18, "the windfall was promised to nobody");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // D. EXTEND
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_extend_can_only_ever_push_the_unlock_further_out() public {
        uint256 id = _lockLp(alice, 10e18, YEAR, false);
        uint64 orig = locker.lockInfo(id).unlockTime;

        vm.prank(alice);
        vm.expectRevert(PlatformLocker.NotLater.selector);
        locker.extend(id, orig - 1);

        vm.prank(alice);
        vm.expectRevert(PlatformLocker.NotLater.selector);
        locker.extend(id, orig); // equal is not later

        vm.prank(alice);
        vm.expectRevert(PlatformLocker.NotLater.selector);
        locker.extend(id, _now()); // nor is "right now"

        vm.expectEmit(true, false, false, true, address(locker));
        emit Extended(id, orig, orig + 30 days);
        vm.prank(alice);
        locker.extend(id, orig + 30 days);
        assertEq(locker.lockInfo(id).unlockTime, orig + 30 days);

        // And the extension is binding: the old deadline no longer releases anything.
        vm.warp(orig);
        vm.prank(alice);
        vm.expectRevert(PlatformLocker.StillLocked.selector);
        locker.withdraw(id);
    }

    /// Extension reads like a pure strengthening until you ask who could use it against whom:
    /// a platform that can extend a non-custodial lock can bury it forever and rent the key back.
    function test_only_the_depositor_can_extend_not_the_platform() public {
        uint256 id = _lockLp(alice, 10e18, YEAR, false);
        uint64 orig = locker.lockInfo(id).unlockTime;

        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.extend(id, orig + 10 * YEAR);

        vm.prank(stranger);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.extend(id, orig + 10 * YEAR);

        assertEq(locker.lockInfo(id).unlockTime, orig);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // E. WITHDRAWAL AUTHORITY
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_a_non_owner_cannot_withdraw() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);
        vm.warp(vm.getBlockTimestamp() + YEAR);

        vm.prank(stranger);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.withdraw(id);

        vm.prank(mallory);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.withdraw(id);

        // Not even the platform, and not on a custodial lock either: the custody path is the
        // announced one, and it is the only one.
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.withdraw(id);

        uint256 custodial = _lockLp(bob, 5e18, 1, true);
        vm.warp(vm.getBlockTimestamp() + 10);
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.withdraw(custodial);

        vm.prank(alice);
        assertEq(locker.withdraw(id), 100e18);
        assertEq(lp.balanceOf(alice), 100e18);
    }

    function test_a_lock_cannot_be_withdrawn_before_it_matures() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);
        vm.warp(vm.getBlockTimestamp() + YEAR - 1);
        vm.prank(alice);
        vm.expectRevert(PlatformLocker.StillLocked.selector);
        locker.withdraw(id);

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(alice);
        assertEq(locker.withdraw(id), 100e18, "and lands exactly on the second");
    }

    function test_a_lock_cannot_be_withdrawn_twice() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);
        lp.mint(address(locker), 100e18); // surplus, so a double payout would be fundable
        vm.warp(vm.getBlockTimestamp() + YEAR);

        vm.prank(alice);
        locker.withdraw(id);
        vm.prank(alice);
        vm.expectRevert(PlatformLocker.AlreadyWithdrawn.selector);
        locker.withdraw(id);

        assertEq(lp.balanceOf(alice), 100e18);
        assertEq(locker.heldOf(address(lp)), 0);
    }

    function test_an_unknown_lock_id_reverts_rather_than_acting_on_a_zeroed_record() public {
        vm.prank(alice);
        vm.expectRevert(PlatformLocker.NoLock.selector);
        locker.withdraw(999);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // F. PLATFORM CUSTODY: the announced, delayed, expiring, loudly logged path
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_the_platform_withdrawal_emits_its_event() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, true);

        uint64 announcedAt = _now();
        uint64 readyAt = announcedAt + locker.PLATFORM_DELAY();

        vm.expectEmit(true, true, true, true, address(locker));
        emit PlatformWithdrawalAnnounced(
            id, address(lp), rescueDesk, alice, 100e18, 0, readyAt, readyAt + locker.PLATFORM_WINDOW(), announcedAt
        );
        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);

        vm.warp(readyAt);
        vm.expectEmit(true, true, true, true, address(locker));
        emit PlatformWithdrawal(
            id,
            address(lp),
            rescueDesk,
            platform, // who pulled the trigger
            alice, // who it was taken from
            PlatformLocker.Kind.ERC20,
            100e18, // how much
            0,
            readyAt,
            _now() // when
        );
        vm.prank(platform);
        assertEq(locker.executePlatformWithdrawal(id), 100e18);

        assertEq(lp.balanceOf(rescueDesk), 100e18);
        assertEq(locker.heldOf(address(lp)), 0, "and the books settle through the same path a depositor uses");
        assertFalse(locker.lockInfo(id).locked);
    }

    function test_platform_retrieval_cannot_be_instant() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, true);

        // With no announcement at all there is nothing to fire.
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NoPending.selector);
        locker.executePlatformWithdrawal(id);

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);

        // Same block, and every block up to the last one before it ripens.
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.TooEarly.selector);
        locker.executePlatformWithdrawal(id);

        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY() - 1);
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.TooEarly.selector);
        locker.executePlatformWithdrawal(id);

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(platform);
        locker.executePlatformWithdrawal(id);
        assertEq(lp.balanceOf(rescueDesk), 100e18);
    }

    /// Without expiry the owner arms every custodial lock on day one and then holds a loaded,
    /// stale, unremarkable claim forever. With it, staying armed costs a fresh announcement.
    function test_an_announced_claim_expires_and_must_be_made_again_in_public() public {
        uint256 id = _lockLp(alice, 100e18, 10 * YEAR, true);

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);
        uint64 readyAt = _now() + locker.PLATFORM_DELAY();

        vm.warp(uint256(readyAt) + locker.PLATFORM_WINDOW()); // last valid second
        assertEq(locker.lockInfo(id).pendingExpiresAt, readyAt + locker.PLATFORM_WINDOW());

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.Expired.selector);
        locker.executePlatformWithdrawal(id);

        // Re-arming is possible, but only by saying so again and serving the delay again.
        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.TooEarly.selector);
        locker.executePlatformWithdrawal(id);

        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY());
        vm.prank(platform);
        locker.executePlatformWithdrawal(id);
        assertEq(lp.balanceOf(rescueDesk), 100e18);
    }

    /// An announcement that did not fix the destination would tell a reader nothing, so the
    /// recipient is storage, not a parameter, and changing it restarts the whole delay.
    function test_the_announced_recipient_is_the_only_address_execution_can_pay() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, true);

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);
        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY());

        // Repointing at the last moment costs a fresh two days, so the ripe claim evaporates.
        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, mallory);
        assertEq(locker.lockInfo(id).pendingRecipient, mallory);
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.TooEarly.selector);
        locker.executePlatformWithdrawal(id);

        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY());
        vm.prank(platform);
        locker.executePlatformWithdrawal(id);
        assertEq(lp.balanceOf(mallory), 100e18);
        assertEq(lp.balanceOf(rescueDesk), 0, "the earlier destination is never paid");
    }

    /// The real protection the window buys a depositor whose lock has matured.
    function test_a_matured_depositor_can_take_their_lock_back_during_the_announcement_window() public {
        uint256 id = _lockLp(alice, 100e18, 30 days, true);
        vm.warp(vm.getBlockTimestamp() + 30 days); // matured

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);
        assertEq(locker.lockInfo(id).pendingRecipient, rescueDesk, "the claim is visible before it can fire");

        vm.prank(alice);
        assertEq(locker.withdraw(id), 100e18);

        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY());
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.AlreadyWithdrawn.selector);
        locker.executePlatformWithdrawal(id);

        assertEq(lp.balanceOf(alice), 100e18);
        assertEq(lp.balanceOf(rescueDesk), 0);
        assertEq(locker.lockInfo(id).pendingRecipient, address(0), "and the claim points at nothing");
    }

    function test_the_platform_cannot_announce_against_a_non_custodial_lock() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NotCustodial.selector);
        locker.announcePlatformWithdrawal(id, rescueDesk);
    }

    function test_only_the_platform_owner_can_announce_cancel_or_execute() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, true);

        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        locker.announcePlatformWithdrawal(id, mallory);

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);
        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY());

        // A ripe claim is still not a public button.
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        locker.executePlatformWithdrawal(id);

        vm.prank(alice); // not even the depositor can force it through
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        locker.cancelPlatformWithdrawal(id);
    }

    function test_cancelling_an_announcement_disarms_it() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, true);

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);

        vm.expectEmit(true, true, false, true, address(locker));
        emit PlatformWithdrawalCancelled(id, rescueDesk, _now());
        vm.prank(platform);
        locker.cancelPlatformWithdrawal(id);

        assertEq(locker.lockInfo(id).pendingRecipient, address(0));
        vm.warp(vm.getBlockTimestamp() + locker.PLATFORM_DELAY());
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NoPending.selector);
        locker.executePlatformWithdrawal(id);

        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NoPending.selector);
        locker.cancelPlatformWithdrawal(id);
    }

    function test_platform_retrieval_of_a_v3_position_follows_the_same_path() public {
        uint256 id = _lockNft(alice, 42, YEAR, true);
        assertEq(nft.ownerOf(42), address(locker));
        assertEq(locker.positionLockId(address(nft), 42), id);

        vm.prank(platform);
        locker.announcePlatformWithdrawal(id, rescueDesk);
        uint64 readyAt = _now() + locker.PLATFORM_DELAY();
        vm.warp(readyAt);

        vm.expectEmit(true, true, true, true, address(locker));
        emit PlatformWithdrawal(
            id, address(nft), rescueDesk, platform, alice, PlatformLocker.Kind.ERC721, 1, 42, readyAt, readyAt
        );
        vm.prank(platform);
        locker.executePlatformWithdrawal(id);

        assertEq(nft.ownerOf(42), rescueDesk);
        assertEq(locker.positionLockId(address(nft), 42), 0, "the slot is freed for a future lock");
        assertFalse(locker.lockInfo(id).locked);
    }

    /// The headline guarantee. Custody is opt-in, so a platform key in hostile hands must be
    /// able to do precisely nothing to a lock that did not opt in.
    function test_a_compromised_platform_key_cannot_touch_a_non_custodial_lock() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);
        uint256 posId = _lockNft(alice, 9, YEAR, false);
        uint64 orig = locker.lockInfo(id).unlockTime;

        vm.startPrank(platform);

        vm.expectRevert(PlatformLocker.NotCustodial.selector);
        locker.announcePlatformWithdrawal(id, mallory);
        vm.expectRevert(PlatformLocker.NotCustodial.selector);
        locker.announcePlatformWithdrawal(posId, mallory);

        vm.expectRevert(PlatformLocker.NoPending.selector);
        locker.executePlatformWithdrawal(id);

        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.extend(id, orig + 10 * YEAR); // no burying it either

        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.proposeLockOwner(id, mallory); // no repointing the beneficiary

        vm.expectRevert(PlatformLocker.NothingToSweep.selector);
        locker.sweepERC20(address(lp), mallory); // nothing is unpromised

        vm.expectRevert(PlatformLocker.AlreadyLocked.selector);
        locker.sweepERC721(address(nft), 9, mallory);

        locker.setLocksPaused(true); // the one lever that works, and it only stops NEW locks
        locker.setLockFee(locker.MAX_LOCK_FEE());
        locker.setFeeRecipient(mallory);

        vm.stopPrank();

        assertFalse(locker.isCustodial(id), "and the disclosure never moved");
        assertEq(locker.lockInfo(id).unlockTime, orig);
        assertEq(locker.lockInfo(id).owner, alice);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(id), 100e18);
        vm.prank(alice);
        locker.withdraw(posId);
        assertEq(lp.balanceOf(alice), 100e18);
        assertEq(nft.ownerOf(9), alice);
    }

    /// The custody flag is what a scanner quotes, so it must be a fact about the lock rather
    /// than a setting. Absence of a setter is not directly assertable, so this drives every
    /// state-changing entry point the platform has and checks the flag never moves.
    function test_custody_is_a_fact_about_the_lock_not_a_setting_anyone_can_change() public {
        uint256 open = _lockLp(alice, 10e18, YEAR, false);
        uint256 held = _lockLp(bob, 10e18, YEAR, true);

        vm.startPrank(platform);
        locker.setLockFee(0.5 ether);
        locker.setFeeRecipient(mallory);
        locker.setLocksPaused(true);
        locker.setLocksPaused(false);
        locker.announcePlatformWithdrawal(held, rescueDesk);
        locker.cancelPlatformWithdrawal(held);
        vm.stopPrank();

        vm.prank(alice);
        locker.extend(open, _now() + 2 * YEAR);
        vm.prank(alice);
        locker.proposeLockOwner(open, bob);
        vm.prank(bob);
        locker.acceptLockOwner(open);

        assertFalse(locker.isCustodial(open), "still nobody's to take");
        assertTrue(locker.isCustodial(held), "still opted in");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // G. THE FEE
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_the_lock_fee_is_charged_and_the_excess_refunded() public {
        vm.prank(platform);
        locker.setLockFee(0.05 ether);

        lp.mint(alice, 10e18);
        vm.deal(alice, 1 ether);

        vm.startPrank(alice);
        lp.approve(address(locker), 10e18);

        vm.expectRevert(PlatformLocker.FeeUnpaid.selector);
        locker.lockERC20{value: 0.04 ether}(address(lp), 10e18, _now() + YEAR, false);

        // Overpaying is refunded rather than kept, so a fee raise that front-runs a deposit
        // costs a revert and never a silent overcharge.
        uint256 id = locker.lockERC20{value: 0.3 ether}(address(lp), 10e18, _now() + YEAR, false);
        vm.stopPrank();

        assertEq(alice.balance, 0.95 ether, "only the quoted fee left her wallet");
        assertEq(locker.collectedFees(), 0.05 ether);
        assertEq(address(locker).balance, 0.05 ether);

        // Withdrawal is permissionless because the destination is fixed in storage.
        vm.prank(stranger);
        assertEq(locker.withdrawFees(), 0.05 ether);
        assertEq(feeSink.balance, 0.05 ether);
        assertEq(locker.collectedFees(), 0);

        vm.expectRevert(PlatformLocker.ZeroAmount.selector);
        locker.withdrawFees();

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(id), 10e18, "and the fee never touched the locked amount");
    }

    function test_the_fee_cannot_be_set_above_its_cap() public {
        uint256 cap = locker.MAX_LOCK_FEE();

        vm.prank(platform);
        vm.expectRevert(PlatformLocker.FeeTooHigh.selector);
        locker.setLockFee(cap + 1);

        vm.prank(platform);
        locker.setLockFee(cap);
        assertEq(locker.lockFee(), cap);

        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        locker.setLockFee(0);

        vm.expectRevert(PlatformLocker.FeeTooHigh.selector);
        new PlatformLocker(platform, feeSink, cap + 1);
    }

    function test_only_collected_fees_are_payable_never_whatever_native_happens_to_be_here() public {
        vm.prank(platform);
        locker.setLockFee(0.05 ether);

        lp.mint(alice, 1e18);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        lp.approve(address(locker), 1e18);
        locker.lockERC20{value: 0.05 ether}(address(lp), 1e18, _now() + YEAR, false);
        vm.stopPrank();

        vm.deal(address(locker), 5 ether); // as a selfdestruct would leave it

        assertEq(locker.withdrawFees(), 0.05 ether, "the forced native is not laundered into a fee payout");
        assertEq(feeSink.balance, 0.05 ether);
        assertEq(address(locker).balance, 4.95 ether);
    }

    function test_a_fee_recipient_that_rejects_native_reverts_the_sweep_not_the_locking() public {
        NativeRejector sink = new NativeRejector();
        vm.startPrank(platform);
        locker.setLockFee(0.05 ether);
        locker.setFeeRecipient(address(sink));
        vm.stopPrank();

        lp.mint(alice, 1e18);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        lp.approve(address(locker), 1e18);
        // Locking still works, which is the reason fees accrue here instead of being forwarded.
        locker.lockERC20{value: 0.05 ether}(address(lp), 1e18, _now() + YEAR, false);
        vm.stopPrank();

        vm.expectRevert(PlatformLocker.NativeSendFailed.selector);
        locker.withdrawFees();
        assertEq(locker.collectedFees(), 0.05 ether, "and the accrual survives the failed send");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // H. POSITIONS (ERC-721)
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// The ERC-721 shape of the fungibility trap: two records over one NFT, first release
    /// empties both.
    function test_one_position_cannot_back_two_locks() public {
        uint256 id = _lockNft(alice, 5, YEAR, false);

        vm.prank(mallory);
        vm.expectRevert(PlatformLocker.AlreadyLocked.selector);
        locker.lockERC721(address(nft), 5, _now() + YEAR, false);

        assertEq(locker.lockCount(), 1);
        assertEq(locker.positionLockId(address(nft), 5), id);

        // And once released, the slot is genuinely free again.
        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        locker.withdraw(id);
        assertEq(locker.positionLockId(address(nft), 5), 0);

        vm.startPrank(alice);
        nft.approve(address(locker), 5);
        uint256 id2 = locker.lockERC721(address(nft), 5, _now() + YEAR, false);
        vm.stopPrank();
        assertEq(locker.positionLockId(address(nft), 5), id2);
    }

    /// The two token standards share `transferFrom`'s selector, so this deposit would go
    /// through and then never come back out: the ERC-20 exit calls `transfer(address,uint256)`,
    /// which a position manager does not have.
    function test_a_position_pushed_through_the_fungible_door_is_turned_away() public {
        nft.mint(alice, 4);
        vm.startPrank(alice);
        nft.approve(address(locker), 4);
        vm.expectRevert(PlatformLocker.WrongKind.selector);
        locker.lockERC20(address(nft), 4, _now() + YEAR, false);
        vm.stopPrank();

        assertEq(nft.ownerOf(4), alice);
        assertEq(locker.lockCount(), 0);

        // The mirror image defends itself: `ownerOf` does not exist on an ERC-20, so the
        // measured-arrival check reverts the whole thing.
        lp.mint(alice, 5e18);
        vm.startPrank(alice);
        lp.approve(address(locker), 5e18);
        vm.expectRevert();
        locker.lockERC721(address(lp), 5e18, _now() + YEAR, false);
        vm.stopPrank();
        assertEq(lp.balanceOf(alice), 5e18);
    }

    /// No `onERC721Received`, on purpose: a bare safeTransferFrom bounces rather than
    /// stranding a position here with no lock attached to it.
    function test_a_position_pushed_in_with_safe_transfer_bounces_instead_of_stranding() public {
        nft.mint(alice, 11);
        vm.prank(alice);
        vm.expectRevert();
        nft.safeTransferFrom(alice, address(locker), 11);
        assertEq(nft.ownerOf(11), alice);
    }

    function test_a_stray_position_is_sweepable_but_a_locked_one_is_never() public {
        uint256 id = _lockNft(alice, 1, YEAR, false);

        nft.mint(bob, 2);
        vm.prank(bob);
        nft.transferFrom(bob, address(locker), 2); // plain transfer, no hook, no lock

        vm.prank(platform);
        vm.expectRevert(PlatformLocker.AlreadyLocked.selector);
        locker.sweepERC721(address(nft), 1, mallory);

        vm.prank(platform);
        locker.sweepERC721(address(nft), 2, rescueDesk);
        assertEq(nft.ownerOf(2), rescueDesk);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        locker.withdraw(id);
        assertEq(nft.ownerOf(1), alice);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // I. OWNERSHIP
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_lock_ownership_moves_in_two_steps_and_the_platform_has_no_say() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);

        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.proposeLockOwner(id, mallory);

        vm.prank(alice);
        locker.proposeLockOwner(id, bob);
        assertEq(locker.lockInfo(id).owner, alice, "a proposal is not a transfer");

        vm.prank(mallory);
        vm.expectRevert(PlatformLocker.NotProposedOwner.selector);
        locker.acceptLockOwner(id);

        vm.prank(bob);
        locker.acceptLockOwner(id);
        assertEq(locker.lockInfo(id).owner, bob);

        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        vm.expectRevert(PlatformLocker.NotLockOwner.selector);
        locker.withdraw(id);
        vm.prank(bob);
        assertEq(locker.withdraw(id), 100e18);
    }

    function test_the_platform_owner_cannot_renounce() public {
        vm.prank(platform);
        vm.expectRevert(PlatformLocker.NoRenounce.selector);
        locker.renounceOwnership();

        // Ownership still moves, but only through the two-step handover.
        vm.prank(platform);
        locker.transferOwnership(bob);
        assertEq(locker.owner(), platform);
        vm.prank(bob);
        locker.acceptOwnership();
        assertEq(locker.owner(), bob);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    // J. THE VIEW THE UI AND THE SCANNER READ
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_the_scanner_view_states_locked_until_when_and_whether_it_is_custodial() public {
        uint64 until = _now() + 180 days;
        uint256 open = _lockLp(alice, 100e18, 180 days, false);
        uint256 held = _lockNft(bob, 3, 180 days, true);

        PlatformLocker.LockView memory a = locker.lockInfo(open);
        assertTrue(a.locked);
        assertFalse(a.custodial, "the honest label for a lock the platform cannot take");
        assertTrue(a.secured);
        assertFalse(a.withdrawable);
        assertEq(a.unlockTime, until);
        assertEq(a.asset, address(lp));
        assertEq(a.owner, alice);
        assertEq(a.amount, 100e18);
        assertEq(uint8(a.kind), uint8(PlatformLocker.Kind.ERC20));

        PlatformLocker.LockView memory b = locker.lockInfo(held);
        assertTrue(b.custodial, "and the one that must be shouted");
        assertTrue(b.secured);
        assertEq(b.tokenId, 3);
        assertEq(uint8(b.kind), uint8(PlatformLocker.Kind.ERC721));

        // An unknown id answers, rather than reverting, so a scanner can probe.
        PlatformLocker.LockView memory none = locker.lockInfo(12345);
        assertFalse(none.locked);
        assertEq(none.asset, address(0));

        vm.warp(until);
        assertTrue(locker.lockInfo(open).withdrawable);
        vm.prank(alice);
        locker.withdraw(open);
        assertFalse(locker.lockInfo(open).locked, "and a released lock stops claiming to be one");
        assertFalse(locker.lockInfo(open).secured);
    }

    function test_the_view_survives_an_asset_that_reverts_when_asked_what_it_holds() public {
        BrokenBalanceLp pair = new BrokenBalanceLp();
        pair.mint(alice, 50e18);
        vm.startPrank(alice);
        pair.approve(address(locker), 50e18);
        uint256 id = locker.lockERC20(address(pair), 50e18, _now() + YEAR, false);
        vm.stopPrank();

        assertTrue(locker.lockInfo(id).secured);
        pair.setBroken(true);
        // A scanner asks this about assets it did not choose; one hostile token must not take
        // the whole page down with it.
        assertFalse(locker.lockInfo(id).secured, "an asset that cannot answer is not secured");
        assertTrue(locker.lockInfo(id).locked);
    }

    function test_the_lists_a_scanner_pages_through_track_every_lock() public {
        uint256 a1 = _lockLp(alice, 1e18, YEAR, false);
        uint256 b1 = _lockLp(bob, 2e18, YEAR, true);
        uint256 a2 = _lockLp(alice, 3e18, YEAR, false);
        uint256 n1 = _lockNft(alice, 77, YEAR, false);

        assertEq(locker.totalLocks(), 4);
        assertEq(locker.lockCountOfAsset(address(lp)), 3);
        assertEq(locker.lockCountOfAsset(address(nft)), 1);
        assertEq(locker.lockCountOfOwner(alice), 3);
        assertEq(locker.lockCountOfOwner(bob), 1);

        uint256[] memory page = locker.locksOfAsset(address(lp), 0, 2);
        assertEq(page.length, 2);
        assertEq(page[0], a1);
        assertEq(page[1], b1);

        page = locker.locksOfAsset(address(lp), 2, 50); // asking past the end clamps
        assertEq(page.length, 1);
        assertEq(page[0], a2);

        page = locker.locksOfAsset(address(lp), 99, 10); // starting past the end is empty
        assertEq(page.length, 0);

        page = locker.locksOfOwner(alice, 0, 10);
        assertEq(page.length, 3);
        assertEq(page[2], n1);
    }

    function test_pausing_stops_new_locks_and_never_stops_a_withdrawal() public {
        uint256 id = _lockLp(alice, 100e18, YEAR, false);

        vm.prank(platform);
        locker.setLocksPaused(true);

        lp.mint(bob, 1e18);
        vm.startPrank(bob);
        lp.approve(address(locker), 1e18);
        vm.expectRevert(PlatformLocker.Paused.selector);
        locker.lockERC20(address(lp), 1e18, _now() + YEAR, false);
        nft.mint(bob, 8);
        nft.approve(address(locker), 8);
        vm.expectRevert(PlatformLocker.Paused.selector);
        locker.lockERC721(address(nft), 8, _now() + YEAR, false);
        vm.stopPrank();

        // There is no switch anywhere in this contract that reaches a matured withdrawal.
        vm.warp(vm.getBlockTimestamp() + YEAR);
        vm.prank(alice);
        assertEq(locker.withdraw(id), 100e18);
    }
}
