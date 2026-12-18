// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title PlatformLocker
/// @notice A PUBLIC lock-up vault for liquidity: anyone may lock a Uniswap-v2 style LP token
/// (ERC-20) or a Uniswap-v3 position (ERC-721), whether or not it came from this launchpad.
/// It is deliberately a different product from `V2LpLocker` and `TimelockLocker`, which are
/// launcher-only and trustless-ish. Here the platform owner CAN retrieve a lock. That is the
/// point of the variant, and the three things below are what stop it from being a rug with a
/// progress bar.
///
/// ── 1. CUSTODY IS A CHOICE THE DEPOSITOR MAKES, AND IT IS IMMUTABLE ──────────────────
/// Every lock carries a `custodial` flag set BY THE DEPOSITOR at lock time and settable by
/// nobody afterwards, not even the platform owner. This is the load-bearing decision in the
/// whole contract. A flag the platform could flip would make `lockInfo(...).custodial` a
/// number that means whatever the platform needs it to mean this week, and every scanner
/// reading it would be quoting a promise with no expiry. Immutable in BOTH directions on
/// purpose: letting the DEPOSITOR downgrade custodial -> non-custodial afterwards would let a
/// creator collect the platform's endorsement and then quietly leave, and letting them
/// upgrade would let a project advertise "non-custodial" while handing the platform a key.
/// So `custodial == false` here is a real guarantee, not a default: a compromised platform
/// key cannot withdraw, extend, repoint, freeze or otherwise touch a single non-custodial
/// lock. The only asset at risk from platform key loss is the set of locks whose depositors
/// explicitly opted into custody.
///
/// ── 2. CUSTODY IS DELAYED, ANNOUNCED, AND EXPIRES ───────────────────────────────────
/// Platform retrieval is a two-step: `announcePlatformWithdrawal` then, after
/// `PLATFORM_DELAY`, `executePlatformWithdrawal`. The delay is not there to prevent the
/// withdrawal, which the depositor already consented to; it is there to convert an
/// instantaneous invisible action into an observable one. Specifics that make it worth
/// having rather than theatre:
///   • The RECIPIENT is named in the announcement and is the only address execution can pay.
///     An announcement that did not fix the destination would tell a reader nothing.
///   • A depositor whose lock has MATURED can simply withdraw it themselves during the
///     window, which voids the pending claim. That is a real right of first refusal, and it
///     is why `_release` clears `pendingOf`.
///   • The claim EXPIRES `PLATFORM_WINDOW` after it ripens. Without expiry the owner would
///     pre-announce against every custodial lock on day one and sit on a permanently armed,
///     no-longer-newsworthy claim. With it, staying armed means re-announcing in public.
///   • `PLATFORM_DELAY` is a constant, not a setter. A settable delay is a delay of zero:
///     the owner sets it to zero, then withdraws. The cost of that rigidity is that a genuine
///     emergency (lost creator key, court order, migration) takes two days longer, which is
///     accepted, because a custody path that can fire instantly is indistinguishable from no
///     lock at all.
/// Note what is NOT gated: platform retrieval does not wait for `unlockTime`. Gating it would
/// read better and mean less, since custody is exactly the power to act before the timer.
/// The disclosure lives in the `custodial` flag, which is why that flag is immutable.
///
/// ── 3. THE FUNGIBILITY TRAP, WHICH IS FAR MORE REACHABLE HERE THAN ON V2LpLocker ────
/// A v3 position is an ERC-721 and `ownerOf` proves custody outright. A v2 LP token is an
/// ERC-20, so this contract holds ONE pooled balance per pair covering EVERY lock on it, and
/// `balanceOf(this) >= amount` proves nothing: with Alice's 100 LP sitting here, that check
/// passes for a second "lock" of 100 backed by Alice's coins, and the first withdrawal empties
/// both. `V2LpLocker` solves it with `heldOf[pair]` plus a register-time balance check, which
/// works because only the launchpad can register. A PUBLIC locker cannot rely on a trusted
/// caller, so this contract goes further: deposits are PULL-ONLY (there is no "register LP I
/// already sent" entry point at all) and the credited amount is the MEASURED delta of this
/// contract's own balance across the pull, never the requested amount and never the token's
/// return value. A liar whose `transferFrom` returns true and moves nothing credits zero and
/// reverts; a fee-on-transfer LP credits what arrived; a direct donation credits nobody
/// because no lock was ever opened for it. `heldOf[asset]` is the running total of what is
/// already promised, and it is what makes `secured` and `sweepERC20` safe.
///
/// ── WHAT REBASING AND LYING TOKENS ACTUALLY GET ─────────────────────────────────────
/// A rebase DOWN leaves the pool short of `heldOf`. There is no honest fix from inside: the
/// shortfall is real and somebody eats it. So the contract does three things instead of
/// pretending. It refuses NEW deposits into an asset whose pooled balance is already below
/// what is promised (enrolling another depositor into a first-come-first-served shortfall is
/// worse than turning them away). It pays `min(owed, balance)` on withdrawal, because a
/// locker that reverts forever is worse than one that pays what is left. And it emits
/// `Shortfall` when that happens, because the one thing a shortfall must never be is quiet.
/// A token whose `balanceOf` is simply a lie cannot be defended against from inside any
/// contract; what is offered is internal consistency plus the `secured` flag, which a UI
/// should render as loudly as the lock itself.
contract PlatformLocker is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// ERC721 rides in the same records as ERC20 so custody, delay and audit trail have ONE
    /// implementation. Divergent copies of a release path are how one of them ends up wrong.
    enum Kind {
        ERC20,
        ERC721
    }

    struct Lock {
        address asset; // the LP token (ERC-20) or position manager (ERC-721)
        uint64 unlockTime;
        Kind kind;
        bool custodial; // set once, by the depositor, forever
        bool withdrawn;
        address owner; // the only address a depositor withdrawal can ever pay
        uint256 amount; // ERC20: units MEASURED on arrival. ERC721: 1
        uint256 tokenId; // ERC721 only
    }

    /// One struct instead of a dozen return values so a scanner reads a lock in a single
    /// eth_call and cannot silently drift out of positional sync with a later field.
    struct LockView {
        bool locked; // exists and not yet released
        bool custodial; // THE disclosure: the platform can retrieve this
        bool secured; // this contract demonstrably still holds what it promised
        bool withdrawable; // the depositor can take it right now
        Kind kind;
        address asset;
        address owner;
        uint256 amount;
        uint256 tokenId;
        uint64 unlockTime;
        address pendingRecipient; // non-zero while a platform retrieval is announced
        uint64 pendingReadyAt;
        uint64 pendingExpiresAt;
    }

    struct Pending {
        address recipient;
        uint64 readyAt;
    }

    /// Absolute, not proportional. A bps cut of a v2 LP would make the platform a co-LP in
    /// every pair it locks, holding dust it cannot sell without moving the very price the lock
    /// exists to protect, and it has no meaning at all for a single ERC-721 position. One flat
    /// native fee covers both kinds, is quoted before the depositor signs, and cannot scale
    /// itself with the size of what they lock.
    uint256 public constant MAX_LOCK_FEE = 1 ether;
    uint64 public constant PLATFORM_DELAY = 2 days;
    uint64 public constant PLATFORM_WINDOW = 7 days;

    uint256 public lockCount; // ids start at 1; 0 is the "no lock" sentinel
    mapping(uint256 => Lock) private _locks;
    /// ERC-20 asset => total already promised across every live lock. See trap note 3.
    mapping(address => uint256) public heldOf;
    /// ERC-721 asset => tokenId => the live lock id, 0 if none. The ERC-721 shape of the same
    /// trap: two records over one NFT and the first release empties both.
    mapping(address => mapping(uint256 => uint256)) public positionLockId;
    mapping(uint256 => Pending) public pendingOf;
    mapping(uint256 => address) public proposedLockOwner;

    uint256[] private _allLocks; // index space for the asset/owner lists below
    mapping(address => uint256[]) private _locksOfAsset;
    mapping(address => uint256[]) private _locksOfOwner;

    uint256 public lockFee; // native, per lock, <= MAX_LOCK_FEE
    address public feeRecipient;
    uint256 public collectedFees; // tracked, so a forced native donation is never paid out as fees
    /// Pauses NEW locks only. There is deliberately no switch anywhere in this contract that
    /// can stop a depositor withdrawing a matured lock: a pause that reaches withdrawal is a
    /// hostage lever, and a locker with one is not a locker.
    bool public locksPaused;

    event Locked(
        uint256 indexed lockId,
        address indexed asset,
        address indexed owner,
        Kind kind,
        uint256 amount,
        uint256 tokenId,
        uint64 unlockTime,
        bool custodial
    );
    event Extended(uint256 indexed lockId, uint64 oldUnlock, uint64 newUnlock);
    event LockOwnerProposed(uint256 indexed lockId, address indexed currentOwner, address indexed proposedOwner);
    event LockOwnerChanged(uint256 indexed lockId, address indexed oldOwner, address indexed newOwner);
    event Withdrawn(uint256 indexed lockId, address indexed asset, address indexed to, uint256 amount, uint256 tokenId);
    /// Paid less than owed. Only reachable through a rebasing or lying asset, and the reason
    /// this contract pays out `min` instead of reverting forever.
    event Shortfall(uint256 indexed lockId, address indexed asset, uint256 owed, uint256 paid);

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
    /// The audit trail that makes custody defensible instead of silent: WHO took it (`caller`)
    /// and on whose behalf (`recipient`), WHAT (`asset`, `tokenId`), HOW MUCH (`amount`), from
    /// WHOM (`lockOwner`), and WHEN (`takenAt`, plus the `readyAt` it was announced for, so a
    /// reader can confirm the delay was served without joining against the earlier log).
    /// `takenAt` duplicates the block header on purpose: a consumer decoding only the data
    /// blob should not have to go and fetch the block to answer "when".
    event PlatformWithdrawal(
        uint256 indexed lockId,
        address indexed asset,
        address indexed recipient,
        address caller,
        address lockOwner,
        Kind kind,
        uint256 amount,
        uint256 tokenId,
        uint64 announcedReadyAt,
        uint64 takenAt
    );

    event LockFeeChanged(uint256 oldFee, uint256 newFee);
    event FeeRecipientChanged(address indexed oldRecipient, address indexed newRecipient);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event LocksPausedSet(bool paused);
    event SweptERC20(address indexed asset, address indexed to, uint256 amount);
    event SweptERC721(address indexed asset, address indexed to, uint256 tokenId);

    error ZeroAddress();
    error ZeroAmount();
    error NotInFuture();
    error NoLock();
    error AlreadyWithdrawn();
    error NotLockOwner();
    error NotProposedOwner();
    error StillLocked();
    error NotLater();
    error NothingReceived();
    error NotHeld();
    error AlreadyLocked();
    error Insolvent();
    error FeeTooHigh();
    error FeeUnpaid();
    error NotCustodial();
    error NoPending();
    error TooEarly();
    error Expired();
    error Paused();
    error NoRenounce();
    error NativeSendFailed();
    error NothingToSweep();
    error WrongKind();

    constructor(address owner_, address feeRecipient_, uint256 lockFee_) Ownable(owner_) {
        if (owner_ == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();
        if (lockFee_ > MAX_LOCK_FEE) revert FeeTooHigh();
        feeRecipient = feeRecipient_;
        lockFee = lockFee_;
    }

    // ── depositing ──────────────────────────────────────────────────────────────────────

    /// @notice Lock `amount` of a fungible LP token until `unlockTime`.
    /// @dev PULL-ONLY and MEASURED. The lock records what this contract's own balance grew by,
    /// which is the only number that survives a fee-on-transfer LP, a rebase mid-call, or an
    /// LP whose `transferFrom` returns true and moves nothing. There is no floor on the
    /// duration: a floor would be false comfort next to a custodial flag, and the exact
    /// timestamp is what the UI should be rendering anyway.
    function lockERC20(address asset, uint256 amount, uint64 unlockTime, bool custodial)
        external
        payable
        nonReentrant
        returns (uint256 lockId)
    {
        if (locksPaused) revert Paused();
        if (asset == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (unlockTime <= block.timestamp) revert NotInFuture();
        if (msg.value < lockFee) revert FeeUnpaid();
        // ERC-721 shares `transferFrom(address,address,uint256)`'s selector with ERC-20, so a
        // position pushed through the fungible door deposits perfectly and is then
        // unwithdrawable forever: the exit calls `transfer(address,uint256)`, which no ERC-721
        // has. A spoofable interface probe is worth nothing against an attacker and is exactly
        // right against a mistake, and a mistake is the only way anyone arrives here.
        try IERC165(asset).supportsInterface(type(IERC721).interfaceId) returns (bool is721) {
            if (is721) revert WrongKind();
        } catch {}

        uint256 before = IERC20(asset).balanceOf(address(this));
        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        uint256 nowHeld = IERC20(asset).balanceOf(address(this));
        // Underflows, and therefore reverts, if the balance went DOWN across the pull. That is
        // the correct answer for an asset that burns from its own recipient, not a case to
        // paper over with a zero.
        uint256 received = nowHeld - before;
        if (received == 0) revert NothingReceived();

        uint256 promised = heldOf[asset] + received;
        // Reduces to `before >= heldOf[asset]`, i.e. the pool was solvent before this deposit.
        // It only ever fails after a rebase DOWN, where the pool is already short of what it
        // owes; turning this depositor away beats enrolling them in a first-come shortfall.
        if (nowHeld < promised) revert Insolvent();
        heldOf[asset] = promised;

        lockId = _record(asset, msg.sender, Kind.ERC20, received, 0, unlockTime, custodial);
        _settleFee();
    }

    /// @notice Lock a single position NFT (a Uniswap-v3 LP position) until `unlockTime`.
    /// @dev Pulled with `transferFrom`, not `safeTransferFrom`: pulling INTO ourselves does not
    /// need a receiver hook, and not invoking one denies a hostile NFT a reentrancy callback on
    /// the way in. `ownerOf` is then re-read, which is the ERC-721 spelling of "measure what
    /// arrived" and catches a token whose transfer silently no-ops. This contract also does not
    /// implement `onERC721Received`, on purpose: a bare `safeTransferFrom` straight to the
    /// locker reverts instead of stranding a position here with no lock attached to it.
    function lockERC721(address asset, uint256 tokenId, uint64 unlockTime, bool custodial)
        external
        payable
        nonReentrant
        returns (uint256 lockId)
    {
        if (locksPaused) revert Paused();
        if (asset == address(0)) revert ZeroAddress();
        if (unlockTime <= block.timestamp) revert NotInFuture();
        if (msg.value < lockFee) revert FeeUnpaid();
        if (positionLockId[asset][tokenId] != 0) revert AlreadyLocked();

        IERC721(asset).transferFrom(msg.sender, address(this), tokenId);
        if (IERC721(asset).ownerOf(tokenId) != address(this)) revert NotHeld();

        lockId = _record(asset, msg.sender, Kind.ERC721, 1, tokenId, unlockTime, custodial);
        positionLockId[asset][tokenId] = lockId;
        _settleFee();
    }

    // ── depositor controls ──────────────────────────────────────────────────────────────

    /// @notice Push a lock's unlock further out. Never shortens.
    /// @dev The depositor's alone, which is a deliberate divergence from `V2LpLocker.extend`
    /// (owner-only). There the launchpad is the only depositor so the distinction is empty.
    /// Here, an owner who can extend a NON-custodial lock can freeze it forever and rent the
    /// key back, which turns "we cannot touch your LP" into "we can bury it". Extension looks
    /// like a pure strengthening right up until you ask who it can be used against.
    function extend(uint256 lockId, uint64 newUnlockTime) external {
        Lock storage l = _live(lockId);
        if (msg.sender != l.owner) revert NotLockOwner();
        if (newUnlockTime <= l.unlockTime) revert NotLater();
        emit Extended(lockId, l.unlockTime, newUnlockTime);
        l.unlockTime = newUnlockTime;
    }

    /// @notice Hand a lock to a new depositor address. Two-step, because a mistyped address
    /// here is a total loss and the destination is unrecoverable. The platform owner has no
    /// part in this: an owner who can repoint a lock's beneficiary makes every non-custodial
    /// lock custodial in disguise, which is `V4Locker`'s corrected policy and the reason
    /// `TimelockLocker.transferBeneficiary` is not copied here.
    function proposeLockOwner(uint256 lockId, address newOwner) external {
        Lock storage l = _live(lockId);
        if (msg.sender != l.owner) revert NotLockOwner();
        if (newOwner == address(0)) revert ZeroAddress();
        proposedLockOwner[lockId] = newOwner;
        emit LockOwnerProposed(lockId, l.owner, newOwner);
    }

    function acceptLockOwner(uint256 lockId) external {
        Lock storage l = _live(lockId);
        if (msg.sender != proposedLockOwner[lockId]) revert NotProposedOwner();
        address old = l.owner;
        l.owner = msg.sender;
        delete proposedLockOwner[lockId];
        _locksOfOwner[msg.sender].push(lockId); // the old owner's list keeps the id; `lockInfo` is the source of truth
        emit LockOwnerChanged(lockId, old, msg.sender);
    }

    /// @notice Release a matured lock to its depositor.
    /// @dev Only the depositor may call it, and it can only ever pay the depositor, so the
    /// caller never names a destination. A permissionless "settle for them" variant was
    /// considered, since a fixed destination makes it harmless and it would let a watcher
    /// rescue a sleeping depositor during a platform announcement window. It is left out
    /// because "a non-owner cannot withdraw" is a rule worth being able to state without a
    /// clause, and a depositor who wants that can transfer the lock to an address that acts.
    function withdraw(uint256 lockId) external nonReentrant returns (uint256 paid) {
        Lock storage l = _live(lockId);
        if (msg.sender != l.owner) revert NotLockOwner();
        if (block.timestamp < l.unlockTime) revert StillLocked();

        address asset = l.asset;
        uint256 tokenId = l.tokenId;
        paid = _release(lockId, l, l.owner);
        emit Withdrawn(lockId, asset, msg.sender, paid, tokenId);
    }

    // ── platform custody ────────────────────────────────────────────────────────────────

    /// @notice Start the clock on a platform retrieval. Custodial locks only.
    /// @dev The recipient is fixed here and read back from storage at execution, so the
    /// announcement is a complete statement of what will happen rather than a heads-up that
    /// something might. Re-announcing to a different recipient restarts the full delay, which
    /// is the price of changing the story.
    function announcePlatformWithdrawal(uint256 lockId, address recipient) external onlyOwner {
        Lock storage l = _live(lockId);
        if (!l.custodial) revert NotCustodial();
        if (recipient == address(0)) revert ZeroAddress();

        uint64 readyAt = uint64(block.timestamp) + PLATFORM_DELAY;
        pendingOf[lockId] = Pending(recipient, readyAt);
        emit PlatformWithdrawalAnnounced(
            lockId,
            l.asset,
            recipient,
            l.owner,
            l.amount,
            l.tokenId,
            readyAt,
            readyAt + PLATFORM_WINDOW,
            uint64(block.timestamp)
        );
    }

    function cancelPlatformWithdrawal(uint256 lockId) external onlyOwner {
        Pending memory p = pendingOf[lockId];
        if (p.recipient == address(0)) revert NoPending();
        delete pendingOf[lockId];
        emit PlatformWithdrawalCancelled(lockId, p.recipient, uint64(block.timestamp));
    }

    /// @notice Execute an announced retrieval, in the window `[readyAt, readyAt + WINDOW]`.
    /// @dev The window is not tidiness. Without it the owner pre-announces against every
    /// custodial lock once and then holds a loaded, stale, unremarkable claim indefinitely;
    /// with it, staying armed costs a fresh public announcement every week.
    function executePlatformWithdrawal(uint256 lockId) external onlyOwner nonReentrant returns (uint256 paid) {
        Lock storage l = _live(lockId);
        Pending memory p = pendingOf[lockId];
        if (p.recipient == address(0)) revert NoPending();
        if (block.timestamp < p.readyAt) revert TooEarly();
        if (block.timestamp > uint256(p.readyAt) + PLATFORM_WINDOW) revert Expired();
        // Re-checked rather than assumed: `custodial` is immutable, but reading it here means
        // the guarantee holds even if a future edit ever made it settable.
        if (!l.custodial) revert NotCustodial();

        address asset = l.asset;
        address from = l.owner;
        uint256 tokenId = l.tokenId;
        Kind kind = l.kind;
        paid = _release(lockId, l, p.recipient);

        emit PlatformWithdrawal(
            lockId, asset, p.recipient, msg.sender, from, kind, paid, tokenId, p.readyAt, uint64(block.timestamp)
        );
    }

    // ── platform admin ──────────────────────────────────────────────────────────────────

    function setLockFee(uint256 newFee) external onlyOwner {
        if (newFee > MAX_LOCK_FEE) revert FeeTooHigh();
        emit LockFeeChanged(lockFee, newFee);
        lockFee = newFee;
    }

    function setFeeRecipient(address newRecipient) external onlyOwner {
        if (newRecipient == address(0)) revert ZeroAddress();
        emit FeeRecipientChanged(feeRecipient, newRecipient);
        feeRecipient = newRecipient;
    }

    function setLocksPaused(bool paused) external onlyOwner {
        locksPaused = paused;
        emit LocksPausedSet(paused);
    }

    /// @notice Pay accrued lock fees to `feeRecipient`. Permissionless: the destination is
    /// fixed in storage, so there is nothing for a caller to redirect, and forwarding fees at
    /// lock time instead would let a recipient that reverts on receipt brick every new lock.
    /// Pays exactly `collectedFees`, never `address(this).balance`, so native forced in by
    /// selfdestruct is never laundered into a fee payout.
    function withdrawFees() external nonReentrant returns (uint256 amount) {
        amount = collectedFees;
        if (amount == 0) revert ZeroAmount();
        collectedFees = 0;
        address to = feeRecipient;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert NativeSendFailed();
        emit FeesWithdrawn(to, amount);
    }

    /// @notice Recover an ERC-20 that reached this contract without a lock behind it, which on
    /// a public locker is a matter of time, not an if.
    /// @dev Bounded by construction to `balance - heldOf`, so it can never reach a single unit
    /// that a lock is standing on, and it is deliberately NOT behind the announcement delay:
    /// the delay exists to make a claim on someone's property visible, and by definition this
    /// touches property nobody was ever promised. The post-check re-reads the balance so a
    /// token that moves more than it was told to cannot leave the pool short.
    function sweepERC20(address asset, address to) external onlyOwner nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        uint256 held = heldOf[asset];
        uint256 bal = IERC20(asset).balanceOf(address(this));
        if (bal <= held) revert NothingToSweep();
        amount = bal - held;
        IERC20(asset).safeTransfer(to, amount);
        if (IERC20(asset).balanceOf(address(this)) < held) revert Insolvent();
        emit SweptERC20(asset, to, amount);
    }

    /// @notice Recover a position NFT that arrived here with no lock attached. Guarded on
    /// `positionLockId`, which every live ERC-721 lock sets, so a locked position is
    /// unreachable through this path regardless of who owns the platform.
    function sweepERC721(address asset, uint256 tokenId, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (positionLockId[asset][tokenId] != 0) revert AlreadyLocked();
        IERC721(asset).transferFrom(address(this), to, tokenId);
        emit SweptERC721(asset, to, tokenId);
    }

    /// @dev Renouncing would strand every custodial lock: the retrieval those depositors were
    /// sold could never be executed, and fees could never be swept. Ownership moves through
    /// the 2-step transfer instead.
    function renounceOwnership() public view override onlyOwner {
        revert NoRenounce();
    }

    // ── views ───────────────────────────────────────────────────────────────────────────

    /// @notice Everything a UI or a scanner needs to state a lock honestly, in one call.
    /// Returns a zeroed record for an unknown id rather than reverting, because a scanner
    /// probing ids should not have to distinguish "absent" from "node error".
    function lockInfo(uint256 lockId) external view returns (LockView memory v) {
        Lock memory l = _locks[lockId];
        if (l.asset == address(0)) return v;
        Pending memory p = pendingOf[lockId];
        bool live = !l.withdrawn;
        v = LockView({
            locked: live,
            custodial: l.custodial,
            secured: live && _secured(l),
            withdrawable: live && block.timestamp >= l.unlockTime,
            kind: l.kind,
            asset: l.asset,
            owner: l.owner,
            amount: l.amount,
            tokenId: l.tokenId,
            unlockTime: l.unlockTime,
            pendingRecipient: p.recipient,
            pendingReadyAt: p.readyAt,
            pendingExpiresAt: p.recipient == address(0) ? 0 : p.readyAt + PLATFORM_WINDOW
        });
    }

    /// @notice The one bit a token page must never get wrong. Separate from `lockInfo` so a
    /// caller that only wants the disclosure cannot fumble a tuple index to get it.
    function isCustodial(uint256 lockId) external view returns (bool) {
        return _locks[lockId].custodial;
    }

    function totalLocks() external view returns (uint256) {
        return _allLocks.length;
    }

    function lockCountOfAsset(address asset) external view returns (uint256) {
        return _locksOfAsset[asset].length;
    }

    function lockCountOfOwner(address who) external view returns (uint256) {
        return _locksOfOwner[who].length;
    }

    /// @dev Paged rather than "return the array": on a public locker a popular pair's list is
    /// unbounded, and a view that eventually exceeds the node's eth_call gas budget is a view
    /// that breaks precisely once the product is working.
    function locksOfAsset(address asset, uint256 start, uint256 n) external view returns (uint256[] memory ids) {
        return _slice(_locksOfAsset[asset], start, n);
    }

    function locksOfOwner(address who, uint256 start, uint256 n) external view returns (uint256[] memory ids) {
        return _slice(_locksOfOwner[who], start, n);
    }

    // ── internals ───────────────────────────────────────────────────────────────────────

    function _live(uint256 lockId) private view returns (Lock storage l) {
        l = _locks[lockId];
        if (l.asset == address(0)) revert NoLock();
        if (l.withdrawn) revert AlreadyWithdrawn();
    }

    function _record(
        address asset,
        address owner_,
        Kind kind,
        uint256 amount,
        uint256 tokenId,
        uint64 unlockTime,
        bool custodial
    ) private returns (uint256 lockId) {
        lockId = ++lockCount;
        _locks[lockId] = Lock({
            asset: asset,
            unlockTime: unlockTime,
            kind: kind,
            custodial: custodial,
            withdrawn: false,
            owner: owner_,
            amount: amount,
            tokenId: tokenId
        });
        _allLocks.push(lockId);
        _locksOfAsset[asset].push(lockId);
        _locksOfOwner[owner_].push(lockId);
        emit Locked(lockId, asset, owner_, kind, amount, tokenId, unlockTime, custodial);
    }

    /// @dev The ONLY path that moves a locked asset out, shared by the depositor and platform
    /// routes so their accounting cannot drift apart. Clearing `pendingOf` here is what gives
    /// a matured depositor their right of first refusal during an announcement window: taking
    /// their own lock back leaves the platform's claim pointing at nothing.
    function _release(uint256 lockId, Lock storage l, address to) private returns (uint256 paid) {
        l.withdrawn = true; // effects before the external call
        delete pendingOf[lockId];
        delete proposedLockOwner[lockId];

        address asset = l.asset;
        if (l.kind == Kind.ERC20) {
            uint256 owed = l.amount;
            heldOf[asset] -= owed; // the promise is retired in full even if the pool is short
            uint256 bal = IERC20(asset).balanceOf(address(this));
            paid = owed > bal ? bal : owed;
            if (paid < owed) emit Shortfall(lockId, asset, owed, paid);
            if (paid > 0) IERC20(asset).safeTransfer(to, paid);
        } else {
            positionLockId[asset][l.tokenId] = 0;
            paid = l.amount; // 1
            // Plain transfer, not `safeTransferFrom`: a recipient without the receiver hook
            // would otherwise brick a matured lock permanently, and a locker must never have
            // an exit that cannot be taken. Stranding is the named recipient's to avoid.
            IERC721(asset).transferFrom(address(this), to, l.tokenId);
        }
    }

    /// @dev Charged last, after every state write, so the refund's callback lands on a settled
    /// contract even before `nonReentrant` is considered. Excess is REFUNDED rather than kept:
    /// a fee raise that front-runs a deposit then costs the depositor a revert, never a silent
    /// overcharge, and the flat cap bounds the worst case either way.
    function _settleFee() private {
        uint256 fee = lockFee;
        if (fee > 0) collectedFees += fee;
        uint256 refund = msg.value - fee; // msg.value >= fee was checked by the caller
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            if (!ok) revert NativeSendFailed();
        }
    }

    /// @dev Every external read is wrapped: a scanner asks this question about assets it did
    /// not choose, and a `secured` that reverts on one hostile token takes the whole page with
    /// it. An asset that cannot answer is not secured.
    function _secured(Lock memory l) private view returns (bool) {
        if (l.kind == Kind.ERC20) {
            try IERC20(l.asset).balanceOf(address(this)) returns (uint256 bal) {
                return bal >= heldOf[l.asset];
            } catch {
                return false;
            }
        }
        try IERC721(l.asset).ownerOf(l.tokenId) returns (address who) {
            return who == address(this);
        } catch {
            return false;
        }
    }

    function _slice(uint256[] storage src, uint256 start, uint256 n) private view returns (uint256[] memory ids) {
        uint256 len = src.length;
        if (start >= len) return new uint256[](0);
        uint256 avail = len - start;
        if (n > avail) n = avail;
        ids = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            ids[i] = src[start + i];
        }
    }
}
