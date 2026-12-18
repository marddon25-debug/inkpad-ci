// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title V2LpLocker
/// @notice Custodies the LP behind a Uniswap-v2 launch. The v2 counterpart of
/// `TimelockLocker`, offering the same two dispositions the v3 path offers - LOCK for at
/// least 90 days, or BURN permanently - but it is NOT a port, because the thing being held
/// is a different kind of object and two of `TimelockLocker`'s guarantees do not survive
/// the change.
///
/// ── DIFFERENCE 1: LP IS FUNGIBLE, SO CUSTODY MUST BE ACCOUNTED, NOT ASSERTED ─────────
/// A v3 position is an ERC-721: `ownerOf(tokenId) == address(this)` is a complete proof of
/// custody, and `V4Locker` uses exactly that. A v2 LP token is an ERC-20, so this contract
/// holds ONE pooled balance per pair covering EVERY launch on it. Checking
/// `balanceOf(this) >= amount` would therefore let a second launch on the same pair
/// "register" a lock backed by the FIRST launch's tokens - two locks, one balance, and the
/// first withdrawal empties both. `heldOf[pair]` is the running total this contract has
/// already promised, and `register` requires the balance to cover promises PLUS the new
/// amount. Every payout decrements it. That is what makes `isSecured` mean something.
///
/// ── DIFFERENCE 2: THERE ARE NO CLAIMABLE FEES, AND THAT IS NOT AN OMISSION ──────────
/// `TimelockLocker.collectFees` exists because Uniswap v3 accrues swap fees OUTSIDE the
/// position, where `collect` can take them without touching principal. Uniswap v2 has no
/// such thing: the 0.3% fee is retained by the pair, so it grows the reserves backing every
/// LP token. There is no way to withdraw the fees of a v2 position without withdrawing
/// liquidity. So on v2:
///   • LOCK means the accrued fees are locked with the principal, and both are released
///     together when the timelock expires.
///   • BURN means the fees are earned forever by an address nobody controls. That is a
///     STRONGER guarantee than v3 BURN, not a weaker one - on v3 a burned position keeps
///     accruing fees that are likewise unclaimable, but here they compound into the price
///     floor every holder trades against.
/// A launch page must say this plainly rather than reuse the v3 copy.
///
/// ── WHO CAN DO WHAT ─────────────────────────────────────────────────────────────────
/// A lock is worth what the worst-behaved privileged party can do to it, so the owner is
/// left with no power that can move value:
///   • `extend` - owner only, and can only ever push the deadline further out.
///   • `unlock` - owner OR beneficiary, and can only ever pay the BENEFICIARY. An owner
///     calling it cannot name a recipient.
///   • `setBeneficiary` - the beneficiary's alone. This is `V4Locker`'s corrected policy
///     rather than `TimelockLocker`'s: an owner who can repoint the beneficiary can point
///     a creator's LP at itself and collect it the day the timer runs out, which quietly
///     makes LOCK mode worth nothing.
///
/// ── PLATFORM CUSTODY, AND WHY IT IS A FLAG AND NOT JUST A BENEFICIARY ───────────────
/// A launch may choose to have the PLATFORM, rather than the creator, receive the LP when
/// the timer expires (`V2Launcher.LpMode.TIMED_PLATFORM`). Mechanically that is nothing
/// more than a lock whose beneficiary happens to be the platform wallet, and every rule
/// above still applies to it unchanged - same 90-day floor, same custody accounting, same
/// "the owner cannot repoint the beneficiary".
///
/// It is nevertheless recorded explicitly, in `platformCustody`, for one reason: an observer
/// must be able to tell the two apart WITHOUT already knowing which address the platform
/// was using at launch. Comparing `beneficiary` against `owner()` does not answer it - the
/// owner can change, and a creator is perfectly entitled to nominate any address they like.
/// So the flag is written once, by the launcher, at registration, and `unlock` emits a
/// distinct `PlatformWithdrawn` alongside the ordinary `Withdrawn` when it is set. A
/// platform retrieving LP is a thing the market is entitled to see happen, and a log line
/// that can only be recognised by someone who already knew what to look for is not a
/// disclosure.
///
/// Nothing here is a burn. Burned LP goes to 0x…dEaD from the launcher and never reaches
/// this contract at all.
contract V2LpLocker is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// Burn target. NEVER `address(0)`: some LP implementations revert on a transfer there,
    /// and `address(0)` is also where the pair's own MINIMUM_LIQUIDITY already sits.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// Hard floor on every lock. A "locked" LP that unlocks next week is not a guarantee.
    uint64 public constant MIN_LOCK = 90 days;

    struct Lock {
        address pair; // the v2 LP token held
        address beneficiary; // the only address a withdrawal can ever pay
        uint256 amount; // LP still held for this launch
        uint64 unlockTime;
        bool exists;
        bool withdrawn;
    }

    address public immutable launchpad;

    mapping(address => Lock) public lockOf; // launch token => its lock
    mapping(address => uint256) public heldOf; // LP token => total promised across all locks
    /// @notice Was this lock registered as PLATFORM custody? Kept as its own mapping rather
    /// than a field on `Lock` so the existing `lockOf` / `lockInfo` tuples are unchanged -
    /// every caller that already decodes them keeps working, and this is one more read.
    mapping(address => bool) public platformCustody;

    event Locked(address indexed token, address indexed pair, address beneficiary, uint256 amount, uint64 unlockTime);
    event Extended(address indexed token, uint64 oldUnlock, uint64 newUnlock);
    event BeneficiaryChanged(address indexed token, address indexed oldBeneficiary, address indexed newBeneficiary);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    /// @notice A lock was registered as PLATFORM custody at launch: the platform, not the
    /// creator, is who this LP is released to when the timer runs out.
    event PlatformCustodyLocked(address indexed token, address indexed pair, address indexed beneficiary, uint256 amount, uint64 unlockTime);
    /// @notice PLATFORM-CUSTODY LP HAS BEEN WITHDRAWN. The loud one. Emitted in addition to
    /// `Withdrawn`, never instead of it, so an indexer that only knows the ordinary event
    /// still sees the movement and one that knows this event can single out every platform
    /// retrieval without a list of platform addresses.
    event PlatformWithdrawn(address indexed token, address indexed pair, address indexed to, uint256 amount);

    error NotLaunchpad();
    error AlreadyLocked();
    error NoLock();
    error StillLocked();
    error AlreadyWithdrawn();
    error BelowMinLock();
    error NotLater();
    error NotBeneficiary();
    error NotAuthorized();
    error ZeroBeneficiary();
    error ZeroAmount();
    error NotHeld();
    error NoRenounce();

    constructor(address launchpad_, address owner_) Ownable(owner_) {
        if (launchpad_ == address(0) || owner_ == address(0)) revert ZeroBeneficiary();
        launchpad = launchpad_;
    }

    modifier onlyLaunchpad() {
        if (msg.sender != launchpad) revert NotLaunchpad();
        _;
    }

    /// @notice Record LP this contract ALREADY holds as locked until `unlockTime`. The
    /// launcher transfers the LP here first, then calls this.
    /// @dev The custody check is the whole point (see the fungibility note above): it is
    /// what stops this from being a write-only ledger of promises the balance cannot keep.
    function register(address token, address pair, uint256 amount, address beneficiary, uint64 unlockTime)
        external
        onlyLaunchpad
    {
        _register(token, pair, amount, beneficiary, unlockTime);
    }

    /// @notice Register a lock the PLATFORM, not the creator, is the beneficiary of.
    ///
    /// @dev A separate entry point rather than `register(..., owner(), ...)` for two reasons
    /// that both come down to not being able to reconstruct intent later. First, it is what
    /// sets `platformCustody`, which is the only way `unlock` can know to emit
    /// `PlatformWithdrawn` - and inferring it at withdrawal time by comparing the
    /// beneficiary against `owner()` would be wrong in both directions (ownership moves; a
    /// creator may legitimately nominate any address). Second, it makes the launcher's call
    /// site self-documenting: the disposition is named at the point it is chosen instead of
    /// hidden in an argument.
    ///
    /// The beneficiary is snapshotted as `owner()` AT LAUNCH, not resolved dynamically at
    /// withdrawal. A dynamic beneficiary would mean the party a lock pays could change
    /// without any transaction touching the lock, which is precisely the property
    /// `setBeneficiary` is restricted to prevent. The platform moves it deliberately, with
    /// `setBeneficiary`, and that emits.
    function registerPlatform(address token, address pair, uint256 amount, uint64 unlockTime)
        external
        onlyLaunchpad
    {
        address beneficiary = owner();
        // After `_register`, which is what rejects a duplicate or an unbacked promise: the
        // flag is only ever written for a lock that actually exists.
        _register(token, pair, amount, beneficiary, unlockTime);
        platformCustody[token] = true;
        emit PlatformCustodyLocked(token, pair, beneficiary, amount, unlockTime);
    }

    function _register(address token, address pair, uint256 amount, address beneficiary, uint64 unlockTime)
        private
    {
        if (lockOf[token].exists) revert AlreadyLocked();
        if (beneficiary == address(0)) revert ZeroBeneficiary();
        if (amount == 0) revert ZeroAmount();
        // The floor is enforced, not applied: the launcher already floors `lockDuration` to
        // MIN_LOCK, so a shorter value here means the two have drifted and the honest
        // response is to fail rather than silently mint a weaker guarantee than the UI shows.
        if (unlockTime < block.timestamp + MIN_LOCK) revert BelowMinLock();
        if (IERC20(pair).balanceOf(address(this)) < heldOf[pair] + amount) revert NotHeld();

        heldOf[pair] += amount;
        lockOf[token] = Lock(pair, beneficiary, amount, unlockTime, true, false);
        emit Locked(token, pair, beneficiary, amount, unlockTime);
    }

    /// @notice Push the unlock further out. Never shortens - that is the entire point.
    function extend(address token, uint64 newUnlockTime) external onlyOwner {
        Lock storage l = lockOf[token];
        if (!l.exists) revert NoLock();
        if (l.withdrawn) revert AlreadyWithdrawn();
        if (newUnlockTime <= l.unlockTime) revert NotLater();
        emit Extended(token, l.unlockTime, newUnlockTime);
        l.unlockTime = newUnlockTime;
    }

    /// @notice Reassign who the LP is ultimately released to. The BENEFICIARY's call alone.
    function setBeneficiary(address token, address newBeneficiary) external {
        Lock storage l = lockOf[token];
        if (!l.exists) revert NoLock();
        if (l.withdrawn) revert AlreadyWithdrawn();
        if (msg.sender != l.beneficiary) revert NotBeneficiary();
        if (newBeneficiary == address(0)) revert ZeroBeneficiary();
        emit BeneficiaryChanged(token, l.beneficiary, newBeneficiary);
        l.beneficiary = newBeneficiary;
    }

    /// @notice Release the LP after the timelock. Callable by the owner or the beneficiary,
    /// and it pays the BENEFICIARY either way - the caller does not get to name a recipient.
    function unlock(address token) external nonReentrant returns (uint256 amount) {
        Lock storage l = lockOf[token];
        if (!l.exists) revert NoLock();
        if (l.withdrawn) revert AlreadyWithdrawn();
        if (msg.sender != owner() && msg.sender != l.beneficiary) revert NotAuthorized();
        if (block.timestamp < l.unlockTime) revert StillLocked();

        amount = l.amount;
        address to = l.beneficiary;
        address pair = l.pair;
        l.withdrawn = true; // effects before the external call
        l.amount = 0;
        heldOf[pair] -= amount;

        IERC20(pair).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
        // The loud one, on top of - never instead of - the ordinary event. Keyed off the
        // flag written at registration rather than off who `to` happens to be, so it fires
        // for every platform-custody release even if the platform has since moved the
        // beneficiary onward, and never fires for a creator lock that happens to name a
        // platform-looking address.
        if (platformCustody[token]) emit PlatformWithdrawn(token, pair, to, amount);
    }

    /// @notice Everything a launch page needs to state the LP's status honestly.
    /// @param secured true while this contract still demonstrably holds the LP it promised.
    function lockInfo(address token)
        external
        view
        returns (
            address pair,
            address beneficiary,
            uint256 amount,
            uint64 unlockTime,
            bool exists,
            bool withdrawn,
            bool unlockable,
            bool secured
        )
    {
        Lock memory l = lockOf[token];
        bool live = l.exists && !l.withdrawn;
        return (
            l.pair,
            l.beneficiary,
            l.amount,
            l.unlockTime,
            l.exists,
            l.withdrawn,
            live && block.timestamp >= l.unlockTime,
            live && IERC20(l.pair).balanceOf(address(this)) >= heldOf[l.pair]
        );
    }

    /// @dev Renouncing would freeze `extend` forever while leaving the ownership slot empty.
    /// Ownership moves through the 2-step transfer instead.
    function renounceOwnership() public view override onlyOwner {
        revert NoRenounce();
    }
}
