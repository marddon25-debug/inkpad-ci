// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title V4Locker
/// @notice Holds a Uniswap v4 liquidity position (a PositionManager ERC-721) so the LP
/// behind a launch cannot be pulled. The v4 counterpart of TimelockLocker, with the same
/// policy the v3 path offers: LOCK for at least MIN_LOCK, or BURN for a trustless
/// permanent lock. Trading fees stay claimable throughout - only the PRINCIPAL is held.
///
/// ⚠️ THE TRAP THIS CONTRACT EXISTS TO AVOID
/// In v4, PositionManager's `BURN_POSITION` does NOT mean "destroy the LP". It WITHDRAWS
/// the liquidity and hands the underlying tokens back to the owner - a full exit. Calling
/// it to signal "burned LP" would drain the pool it claims to protect. A burn here is
/// therefore an ERC-721 TRANSFER to 0x…dEaD: the position still exists and still earns,
/// but no key on earth controls it. (Not address(0) - solmate's ERC-721, which
/// PositionManager uses, reverts on a transfer there.)
///
/// A second v4-specific hazard: PositionManager.transferFrom is `onlyIfPoolManagerLocked`,
/// so the NFT cannot be moved while the PoolManager is unlocked. Every transfer here is a
/// top-level call, never inside an `unlock` callback.
///
/// WHO CAN DO WHAT, AND WHY THE OWNER'S POWERS ARE SHAPED THIS WAY
/// A lock is only worth what the WORST-BEHAVED privileged party can do to it, so the owner
/// is deliberately left with no power that can move value:
///   - `extend` is owner-only and can only ever push the deadline further out.
///   - `unlock` is owner OR beneficiary, and can only ever pay the beneficiary.
///   - `setBeneficiary` is the BENEFICIARY's alone. It used to be owner-only, which quietly
///     made LOCK mode worthless: the platform could point a creator's position at itself and
///     collect it the day the timer ran out, with no timelock and no consent.
contract V4Locker is Ownable2Step, IERC721Receiver {
    /// Burning means "nobody holds it", not "it was destroyed" - see the note above.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// Floor on any lock. A "locked" LP that unlocks next week is not a guarantee.
    uint64 public constant MIN_LOCK = 90 days;

    struct Lock {
        address positionManager; // the v4 PositionManager holding this position
        uint256 tokenId; // the position NFT
        address token; // the launched token, for lookups
        address beneficiary; // who receives the principal if it is ever unlocked
        uint64 unlockTime; // 0 = burned (never unlockable)
        bool withdrawn;
    }

    /// token => lock. One launch, one position.
    mapping(address => Lock) public locks;
    address public immutable launchpad;

    error NotLaunchpad();
    error AlreadyLocked();
    error NoLock();
    error StillLocked();
    error AlreadyWithdrawn();
    error Burned();
    error ShorterLock();
    error NotBeneficiary();
    error NotHeld();
    error ZeroBeneficiary();

    event Locked(address indexed token, uint256 indexed tokenId, address beneficiary, uint64 unlockTime);
    event LockBurned(address indexed token, uint256 indexed tokenId);
    event Extended(address indexed token, uint64 newUnlockTime);
    event Withdrawn(address indexed token, uint256 indexed tokenId, address to);
    event BeneficiaryChanged(address indexed token, address beneficiary);

    constructor(address launchpad_, address owner_) Ownable(owner_) {
        launchpad = launchpad_;
    }

    modifier onlyLaunchpad() {
        if (msg.sender != launchpad) revert NotLaunchpad();
        _;
    }

    /// @notice Record a position this contract already holds as LOCKED until `unlockTime`
    /// (floored to MIN_LOCK). The Launchpad transfers the NFT here, then calls this.
    function lock(address positionManager, uint256 tokenId, address token, address beneficiary, uint64 unlockTime)
        external
        onlyLaunchpad
    {
        if (locks[token].positionManager != address(0)) revert AlreadyLocked();
        // A zero beneficiary is a trap door, not a stricter lock: unlock() would transferFrom
        // to address(0), which solmate's ERC-721 rejects, and setBeneficiary now belongs to
        // the beneficiary, so no address on earth could unstick it.
        if (beneficiary == address(0)) revert ZeroBeneficiary();
        // burn() gets custody proof for free because its transferFrom would revert. lock()
        // only WRITES, so without this it would report isSecured=true for a position sitting
        // in the launcher, or anywhere else. That flag is what buyers check before they buy.
        if (IERC721(positionManager).ownerOf(tokenId) != address(this)) revert NotHeld();
        uint64 floor_ = uint64(block.timestamp) + MIN_LOCK;
        if (unlockTime < floor_) unlockTime = floor_;
        locks[token] = Lock(positionManager, tokenId, token, beneficiary, unlockTime, false);
        emit Locked(token, tokenId, beneficiary, unlockTime);
    }

    /// @notice Permanently relinquish a position: send the NFT to DEAD. Irreversible, and
    /// deliberately so - this is the trustless option a creator can point at.
    /// The position keeps earning fees; they simply accrue to an address nobody controls.
    function burn(address positionManager, uint256 tokenId, address token) external onlyLaunchpad {
        if (locks[token].positionManager != address(0)) revert AlreadyLocked();
        locks[token] = Lock(positionManager, tokenId, token, DEAD, 0, true);
        // A top-level transfer: never inside an unlock() callback, or PositionManager's
        // onlyIfPoolManagerLocked guard reverts.
        IERC721(positionManager).transferFrom(address(this), DEAD, tokenId);
        emit LockBurned(token, tokenId);
    }

    /// @notice Push the unlock further out. Never shortens - that is the whole point.
    function extend(address token, uint64 newUnlockTime) external onlyOwner {
        Lock storage l = locks[token];
        if (l.positionManager == address(0)) revert NoLock();
        if (l.unlockTime == 0) revert Burned();
        if (newUnlockTime <= l.unlockTime) revert ShorterLock();
        l.unlockTime = newUnlockTime;
        emit Extended(token, newUnlockTime);
    }

    /// @notice Hand your own claim on the principal to another address. Does not change the
    /// deadline. THE OWNER CANNOT CALL THIS, which is the point: "LP locked for 180 days" has
    /// to mean locked FOR THE CREATOR, so the right to redirect belongs to whoever the
    /// principal is owed to and to nobody else. Burned locks stay unreachable to everyone.
    function setBeneficiary(address token, address beneficiary) external {
        Lock storage l = locks[token];
        if (l.positionManager == address(0)) revert NoLock();
        if (l.unlockTime == 0) revert Burned();
        if (msg.sender != l.beneficiary) revert NotBeneficiary();
        // Zero is unrecoverable rather than merely wrong: after this write no address would
        // satisfy the check above, so the position could never be moved again.
        if (beneficiary == address(0)) revert ZeroBeneficiary();
        l.beneficiary = beneficiary;
        emit BeneficiaryChanged(token, beneficiary);
    }

    /// @notice After the lock expires, hand the position to the beneficiary. Transfers the
    /// NFT itself rather than withdrawing liquidity, so the pool is never drained by this
    /// contract - whoever ends up holding the position decides that separately.
    ///
    /// Open to the beneficiary as well as the owner. Once the platform can no longer redirect
    /// a lock, the only lever it would have left over a creator's LP is refusing to deliver
    /// it, and an expired lock that still needs the platform's cooperation is not a guarantee
    /// either. The deadline check below is untouched, so this releases nothing early.
    function unlock(address token) external {
        Lock storage l = locks[token];
        if (l.positionManager == address(0)) revert NoLock();
        if (l.unlockTime == 0) revert Burned();
        if (msg.sender != owner() && msg.sender != l.beneficiary) revert NotBeneficiary();
        if (l.withdrawn) revert AlreadyWithdrawn();
        if (block.timestamp < l.unlockTime) revert StillLocked();
        l.withdrawn = true;
        address to = l.beneficiary;
        IERC721(l.positionManager).transferFrom(address(this), to, l.tokenId);
        emit Withdrawn(token, l.tokenId, to);
    }

    /// @notice Renouncing would freeze `extend` forever, so it is disabled - the same guard
    /// TimelockLocker carries. `unlock` would survive it now that the beneficiary can call
    /// it, but a locker that can never be lengthened again is still a downgrade nobody asked
    /// for, and renounce is a one-way door.
    function renounceOwnership() public pure override {
        revert("no renounce");
    }

    /// @notice Is this token's LP genuinely beyond the creator's reach right now?
    function isSecured(address token) external view returns (bool locked_, bool burned_, uint64 unlockTime) {
        Lock storage l = locks[token];
        burned_ = l.unlockTime == 0 && l.positionManager != address(0);
        locked_ = !burned_ && !l.withdrawn && block.timestamp < l.unlockTime;
        unlockTime = l.unlockTime;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure override returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}
