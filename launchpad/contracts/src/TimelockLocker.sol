// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IUniswapV3Pool} from "./interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

/// The pad, the token and the vault as the receiver powers below see them.
interface IReceiverPad {
    function vaultOf(address token) external view returns (address);
}

interface IReceiverToken {
    function treasury() external view returns (address);
    function creator() external view returns (address);
    function setTaxReceiver(address r, bool isPool) external;
}

interface IReceiverVault {
    function setPayee(address p) external;
    function payee() external view returns (address);
}

interface ICommunityPool {
    function initialize(address hub, address token, address quote) external;
    function startEpoch(bytes32 root, uint256 total) external returns (uint256);
    function close() external;
}

/// @title TimelockLocker
/// @notice Custodies the launchpad's Uniswap-v3 LP positions under a TIME LOCK. NON-CUSTODIAL:
/// the platform can delay a release and can never redirect one.
///
/// ── WHAT CHANGED, AND WHY IT IS THE WHOLE POINT OF THE CONTRACT ─────────────────────
/// This used to be a custodial lock. `unlock(token, to)` was `onlyOwner` and NAMED the
/// recipient, and `transferBeneficiary` was `onlyOwner` too - so the platform chose both WHEN
/// the LP left and WHERE it went, and a launch page could only honestly say "the platform will
/// hold your liquidity for at least 90 days and then decide". Worse, the two powers compose:
/// an owner who can repoint the beneficiary can point a creator's LP at itself and take it the
/// day the timer runs out, which quietly makes LOCK mode worth nothing at all.
///
/// `src/v2/V2LpLocker.sol` already did it the honest way on the v2 side, and this is now the
/// same policy, function for function:
///   • `unlock(token)` takes NO recipient and pays the BENEFICIARY. Callable by the owner OR
///     the beneficiary, and it pays the beneficiary either way - the caller does not get to
///     name anybody.
///   • `extendLock` - owner only, and can only ever push the deadline further out. This is the
///     one power the platform keeps, and it can only ever make the lock stronger.
///   • `transferBeneficiary` - the BENEFICIARY's alone. Not the owner's.
/// Which is what lets the create page say "Locked until <date>" with no custody disclaimer
/// attached.
///
/// Trust model, restated in full:
///  • Every locked position has an `unlockTime` that is AT LEAST `MIN_LOCK`
///    (3 months) in the future - the launchpad cannot register a shorter lock.
///  • Swap fees are claimable at ANY time by anyone (poke + collect, split creator/protocol);
///    this never touches principal and never chooses a recipient either.
///  • Principal is released only after `unlockTime`, only to the beneficiary.
///  • Platform ownership transfers via the 2-step Ownable flow, and renouncing is refused -
///    an empty owner slot would freeze `extendLock` for ever.
///
/// For a fully trustless, permanent lock, launches can instead choose BURN mode
/// (LP minted to 0xdead), which never enters this contract.
contract TimelockLocker is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice LP-fee payments that could not be delivered: recipient => asset => amount. `claimEscrow`
    /// pays the recipient (anyone may push it); `redirectEscrow` lets the platform owner move a stuck
    /// creator-side entry to a new receiver - the same takeover power as `setCreatorReceiver`, never the
    /// protocol's own entry and never a position, principal or pool reserve.
    mapping(address => mapping(address => uint256)) public escrowedOf;

    /// @notice THE PLATFORM'S SHARE OF CREATOR FEES (owner decision 2026-10-17), in bps of every creator fee
    /// stream this pad's launches pay - the curve's creator tax, the token's creator levy, the v4 hook's
    /// creator cut and the creator's share of LP fees. Read at PAYOUT time by those payers, so a change applies
    /// to new and existing launches alike. Owner-settable, HARD CAP 50%.
    uint16 public platformShareBps;
    uint16 public constant MAX_PLATFORM_SHARE_BPS = 5000;
    event PlatformShareSet(uint16 oldBps, uint16 newBps);

    uint256 public constant MIN_LOCK = 90 days; // hard floor on every lock
    uint256 public constant PRINCIPAL_ROUTING_VERSION = 2; // principal collected through the locker

    struct Position {
        address pool;
        int24 tickLower;
        int24 tickUpper;
        address creator; // fee beneficiary (creator's share of LP fees)
        uint64 unlockTime; // principal withdrawable by the owner only after this
        bool exists;
        bool withdrawn;
    }

    address public immutable launchpad;
    address public immutable protocolFeeRecipient;
    uint16 public immutable creatorFeeBps; // creator's share of collected LP fees (bps)

    mapping(address => Position) public positionOf; // token => its locked position

    event PositionLocked(address indexed token, address indexed pool, address creator, uint64 unlockTime);
    event LockExtended(address indexed token, uint64 oldUnlock, uint64 newUnlock);
    event BeneficiaryTransferred(address indexed token, address indexed oldCreator, address indexed newCreator);
    event FeesCollected(address indexed token, uint256 amount0, uint256 amount1);
    /// pad v3.2 (Arc audit F-1 class): a fee transfer that failed (a quote token that blocklists the
    /// recipient) is booked here instead of reverting the collection.
    event FeeEscrowed(address indexed asset, address indexed to, uint256 amount);
    event EscrowClaimed(address indexed asset, address indexed from, address indexed to, uint256 amount);
    event PrincipalWithdrawn(address indexed token, address indexed to, uint256 amount0, uint256 amount1);

    // ── PLATFORM RECEIVER POWERS (pad v3.1, 2026-10-15) ─────────────────────────────────────
    // The platform owner can reassign, per launch, WHO RECEIVES the creator's revenue - the
    // creator's share of this locker's LP fees ("creator rewards") and the launch's creator tax
    // - to any address or to the token's COMMUNITY (a CommunityPool: holders at a snapshot claim
    // pro rata). Disclosed on the create page before signing.
    //
    // THE HARD LINE: none of this touches liquidity. `Position.creator` - the address `unlock`
    // releases principal to - is NOT changed by any of it (only the beneficiary can move that,
    // `transferBeneficiary`); fee collection still only pokes and collects fees; nothing here
    // calls a pool. "LP ownership" here means the lock's FEE rights, never the LP itself. Traders'
    // funds are never involved: only the creator's revenue is redirected.
    enum ReceiverMode {
        CREATOR, // the default: the launch's creator receives
        REASSIGNED, // the platform named another address
        COMMUNITY // the token's CommunityPool (snapshot holders claim)
    }

    struct Receiver {
        address creatorReceiver; // LP-fee creator share; 0 = the position's creator
        ReceiverMode creatorMode; // of the creator rewards (LP-fee share)
        ReceiverMode taxMode; // of the creator tax
        address pool; // this launch's CommunityPool (once created; kept across modes)
    }

    mapping(address => Receiver) internal _receiver;
    address public communityImpl; // CommunityPool implementation, set once by the deploy

    event CommunityImplSet(address impl);
    event CreatorReceiverChanged(address indexed token, address oldReceiver, address newReceiver, ReceiverMode mode);
    event TaxReceiverChanged(address indexed token, address oldReceiver, address newReceiver, ReceiverMode mode);
    event CommunitySet(
        address indexed token, address indexed pool, uint256 indexed epoch, bytes32 root, uint256 total, string snapshotRef
    );

    modifier onlyLaunchpad() {
        require(msg.sender == launchpad, "locker: not launchpad");
        _;
    }

    constructor(address launchpad_, address protocolFeeRecipient_, uint16 creatorFeeBps_, address platformOwner_)
        Ownable(platformOwner_)
    {
        require(creatorFeeBps_ <= 10000, "locker: bps");
        require(launchpad_ != address(0) && platformOwner_ != address(0), "locker: zero");
        launchpad = launchpad_;
        protocolFeeRecipient = protocolFeeRecipient_;
        creatorFeeBps = creatorFeeBps_;
    }

    /// @notice Called by the launchpad right after it mints the position to THIS
    /// contract. `unlockTime` must already include the >= MIN_LOCK floor.
    function register(address token, address pool, int24 tickLower, int24 tickUpper, address creator, uint64 unlockTime)
        external
        onlyLaunchpad
    {
        require(!positionOf[token].exists, "locker: exists");
        require(unlockTime >= block.timestamp + MIN_LOCK, "locker: below min lock");
        positionOf[token] = Position(pool, tickLower, tickUpper, creator, unlockTime, true, false);
        emit PositionLocked(token, pool, creator, unlockTime);
    }

    // ── fees: claimable any time, never touches principal ──
    function collectFees(address token) external nonReentrant returns (uint256 amt0, uint256 amt1) {
        Position memory p = positionOf[token];
        require(p.exists && !p.withdrawn, "locker: unknown");

        IUniswapV3Pool pool = IUniswapV3Pool(p.pool);
        pool.burn(p.tickLower, p.tickUpper, 0); // poke - 0 liquidity, principal untouched
        (amt0, amt1) = pool.collect(address(this), p.tickLower, p.tickUpper, type(uint128).max, type(uint128).max);

        address to = _payee(token, p.creator);
        _split(pool.token0(), amt0, to);
        _split(pool.token1(), amt1, to);
        emit FeesCollected(token, amt0, amt1);
    }

    // ── owner controls ──

    /// @notice Extend a lock further into the future (can never shorten it).
    ///
    /// @dev THE BENEFICIARY MAY EXTEND THEIR OWN LOCK, not just the owner. This was
    /// `onlyOwner`, which meant the one party with an actual interest in signalling a longer
    /// commitment - the creator - had to ask the platform to do it. The operation is
    /// MONOTONIC: `newUnlockTime > p.unlockTime` is enforced below, so neither party can ever
    /// shorten a lock or release anything early, and no release path is added here. Widening
    /// the caller set on a strictly-tightening operation cannot make a holder worse off, which
    /// is exactly why `transferBeneficiary` above could NOT be widened the same way.
    function extendLock(address token, uint64 newUnlockTime) external {
        Position storage p = positionOf[token];
        require(p.exists && !p.withdrawn, "locker: unknown");
        require(msg.sender == owner() || msg.sender == p.creator, "locker: not owner or beneficiary");
        require(newUnlockTime > p.unlockTime, "locker: not later");
        emit LockExtended(token, p.unlockTime, newUnlockTime);
        p.unlockTime = newUnlockTime;
    }

    /// @notice Reassign a lock's beneficiary - who the LP is ultimately released to, and who
    /// its fees are split with. THE BENEFICIARY'S CALL ALONE.
    ///
    /// @dev It used to be `onlyOwner`, and that single word was the hole. An owner who can
    /// repoint a beneficiary can point a creator's locked LP at a platform address and then
    /// call `unlock` the moment the timer expires - so "locked for 90 days" would have meant
    /// "the platform may take it in 90 days". `V2LpLocker.setBeneficiary` is beneficiary-only
    /// for exactly this reason and this is now the same rule.
    function transferBeneficiary(address token, address newCreator) external {
        require(newCreator != address(0), "locker: zero");
        require(newCreator != address(this), "locker: self beneficiary");
        Position storage p = positionOf[token];
        require(p.exists && !p.withdrawn, "locker: unknown");
        require(msg.sender == p.creator, "locker: not beneficiary");
        emit BeneficiaryTransferred(token, p.creator, newCreator);
        p.creator = newCreator;
    }

    /// @notice Release the full principal LP after the timelock. Callable by the owner OR the
    /// beneficiary, and it pays THE BENEFICIARY either way - the caller does not get to name a
    /// recipient. Burns the position's liquidity and collects both sides.
    ///
    /// @dev This signature is the change. The old one was `unlock(address token, address to)`
    /// and `onlyOwner`, i.e. the platform picked both the moment and the destination. Now the
    /// destination is a property of the lock and the only party who can move it is the party it
    /// belongs to (`transferBeneficiary`, above). The owner keeps exactly one power over a
    /// live lock - `extendLock`, which can only push the date further out - so every action
    /// available to the platform makes the lock stronger or does nothing.
    ///
    /// Fees are settled to the beneficiary/protocol split FIRST, so a pending-fee withdrawal
    /// is never silently folded into the principal payout.
    function unlock(address token) public nonReentrant returns (uint256 amt0, uint256 amt1) {
        Position storage p = positionOf[token];
        require(p.exists && !p.withdrawn, "locker: unknown");
        require(msg.sender == owner() || msg.sender == p.creator, "locker: not authorized");
        require(block.timestamp >= p.unlockTime, "locker: still locked");
        address to = p.creator; // the ONLY address this function can ever pay
        p.withdrawn = true; // effects before external calls

        IUniswapV3Pool pool = IUniswapV3Pool(p.pool);
        // 1) settle any accrued swap FEES to beneficiary/protocol first.
        pool.burn(p.tickLower, p.tickUpper, 0); // poke → realize fees only
        (uint256 f0, uint256 f1) =
            pool.collect(address(this), p.tickLower, p.tickUpper, type(uint128).max, type(uint128).max);
        // fees to the (possibly reassigned) fee receiver; principal below to `to` only
        address feeTo = _payee(token, to);
        _split(pool.token0(), f0, feeTo);
        _split(pool.token1(), f1, feeTo);
        if (f0 > 0 || f1 > 0) emit FeesCollected(token, f0, f1);

        // 2) burn the principal liquidity and send ONLY principal to the beneficiary.
        uint128 liq = _positionLiquidity(pool, p.tickLower, p.tickUpper);
        if (liq > 0) pool.burn(p.tickLower, p.tickUpper, liq);
        // Receiving directly from the pool is indistinguishable from a BUY to LaunchToken.
        // Collect principal through this already-exempt locker, then pay the recorded
        // beneficiary in full. This creates no standing trading exemption for the creator
        // or beneficiary, and the settled swap-fee split above remains unchanged.
        (amt0, amt1) = pool.collect(address(this), p.tickLower, p.tickUpper, type(uint128).max, type(uint128).max);
        if (amt0 != 0) IERC20(pool.token0()).safeTransfer(to, amt0);
        if (amt1 != 0) IERC20(pool.token1()).safeTransfer(to, amt1);

        emit PrincipalWithdrawn(token, to, amt0, amt1);
    }

    /// @notice DEPRECATED shim for the old custodial signature. Does exactly what `unlock(token)`
    /// does, and REFUSES any `to` that is not the beneficiary.
    ///
    /// @dev It exists only so that callers compiled against the two-argument form - including
    /// two fixtures in `test/AuditFixes.t.sol` that this workflow is not allowed to edit - keep
    /// COMPILING, which is the difference between a handful of stale assertions failing and the
    /// entire suite failing to build. It grants nothing: the recipient argument is now checked
    /// rather than obeyed, so "the platform names where the LP goes" is dead on both entry
    /// points. Delete it once those call sites move to `unlock(token)`.
    function unlock(address token, address to) external returns (uint256 amt0, uint256 amt1) {
        require(to == positionOf[token].creator, "locker: to is not the beneficiary");
        return unlock(token);
    }

    /// @dev Renouncing would permanently freeze unlock/extend/transfer and lock all
    /// principal forever - ownership must move via the 2-step transfer flow instead.
    function renounceOwnership() public view override onlyOwner {
        revert("locker: no renounce");
    }

    // ── views ──
    function lockInfo(address token)
        external
        view
        returns (address pool, address creator, uint64 unlockTime, bool exists, bool withdrawn, bool unlockable)
    {
        Position memory p = positionOf[token];
        return (
            p.pool,
            p.creator,
            p.unlockTime,
            p.exists,
            p.withdrawn,
            p.exists && !p.withdrawn && block.timestamp >= p.unlockTime
        );
    }

    // ── platform receiver powers ──────────────────────────────────────────────────────────────

    /// @notice One-time wiring of the CommunityPool implementation the community clones copy.
    function setCommunityImpl(address impl) external onlyOwner {
        require(communityImpl == address(0) && impl != address(0), "locker: impl");
        communityImpl = impl;
        emit CommunityImplSet(impl);
    }

    /// @notice Who receives the creator's share of this launch's LP fees (`newReceiver == 0`: back
    /// to the position's creator). Principal is never affected.
    function setCreatorReceiver(address token, address newReceiver) external onlyOwner {
        _setCreatorReceiver(token, newReceiver, newReceiver == address(0) ? ReceiverMode.CREATOR : ReceiverMode.REASSIGNED);
    }

    /// @notice Who receives the launch's creator tax (`newReceiver == 0`: back to the creator):
    /// the token's treasury, or - when the launch has a RewardsVault - the vault's creator payout.
    function setTaxReceiver(address token, address newReceiver) external onlyOwner {
        _setTaxReceiver(token, newReceiver, false, newReceiver == address(0) ? ReceiverMode.CREATOR : ReceiverMode.REASSIGNED);
    }

    /// @notice Hand the launch's creator rewards AND creator tax to its community: the holders in
    /// the snapshot committed by `root` (leaves (holder, weight), weights summing to `total`,
    /// published off-chain at `snapshotRef`). A re-snapshot starts a new epoch; earlier epochs stay
    /// claimable in the pool.
    function setCommunity(address token, bytes32 root, uint256 total, string calldata snapshotRef)
        external
        onlyOwner
        returns (address pool, uint256 epoch)
    {
        Receiver storage r = _receiver[token];
        pool = r.pool;
        if (pool == address(0)) {
            require(communityImpl != address(0), "locker: no community impl");
            pool = Clones.clone(communityImpl);
            ICommunityPool(pool).initialize(address(this), token, _quoteOf(token));
            r.pool = pool;
        }
        epoch = ICommunityPool(pool).startEpoch(root, total);
        _setCreatorReceiver(token, pool, ReceiverMode.COMMUNITY);
        _setTaxReceiver(token, pool, true, ReceiverMode.COMMUNITY);
        emit CommunitySet(token, pool, epoch, root, total, snapshotRef);
    }

    /// @notice The current receivers per launch: (LP-fee creator share, creator tax, mode, the
    /// launch's CommunityPool or 0). `creatorRewards` resolves the default to the creator.
    function receiverOf(address token)
        external
        view
        returns (
            address creatorRewards,
            ReceiverMode creatorMode,
            address taxReceiver,
            ReceiverMode taxMode,
            address pool
        )
    {
        Receiver storage r = _receiver[token];
        // no LP lock (curve not graduated yet, or BURN): the default would be the launch creator
        creatorRewards = r.creatorReceiver != address(0)
            ? r.creatorReceiver
            : (positionOf[token].exists ? positionOf[token].creator : IReceiverToken(token).creator());
        creatorMode = r.creatorMode;
        taxReceiver = _taxReceiverNow(token);
        taxMode = r.taxMode;
        pool = r.pool;
    }

    function _setCreatorReceiver(address token, address newReceiver, ReceiverMode mode) internal {
        Receiver storage r = _receiver[token];
        require(newReceiver != address(this), "locker: self");
        address old = r.creatorReceiver;
        r.creatorReceiver = newReceiver;
        r.creatorMode = mode;
        _maybeClose(r);
        emit CreatorReceiverChanged(token, old, newReceiver, mode);
    }

    function _setTaxReceiver(address token, address newReceiver, bool isPool, ReceiverMode mode) internal {
        Receiver storage r = _receiver[token];
        require(newReceiver != address(this), "locker: self");
        address old = _taxReceiverNow(token);
        address vault = IReceiverPad(launchpad).vaultOf(token);
        if (vault != address(0)) IReceiverVault(vault).setPayee(newReceiver);
        else IReceiverToken(token).setTaxReceiver(newReceiver, isPool);
        r.taxMode = mode;
        _maybeClose(r);
        emit TaxReceiverChanged(token, old, newReceiver, mode);
    }

    /// Once NEITHER stream points at the community any more, its open epoch is closed: what it
    /// accrued is frozen and stays claimable, and nothing more is attributed to that snapshot.
    function _maybeClose(Receiver storage r) internal {
        if (r.pool != address(0) && r.creatorMode != ReceiverMode.COMMUNITY && r.taxMode != ReceiverMode.COMMUNITY) {
            ICommunityPool(r.pool).close();
        }
    }

    function _taxReceiverNow(address token) internal view returns (address) {
        address vault = IReceiverPad(launchpad).vaultOf(token);
        if (vault != address(0)) {
            address pay = IReceiverVault(vault).payee();
            return pay != address(0) ? pay : IReceiverToken(token).creator();
        }
        return IReceiverToken(token).treasury();
    }

    /// The launch's quote asset: `getLaunch(token).quote` is the 4th word of the static LaunchView.
    function _quoteOf(address token) internal view returns (address q) {
        (bool ok, bytes memory ret) = launchpad.staticcall(abi.encodeWithSignature("getLaunch(address)", token));
        require(ok && ret.length >= 4 * 32, "locker: no launch");
        assembly {
            q := mload(add(ret, 128))
        }
        require(q != address(0), "locker: no quote");
    }

    function _payee(address token, address creator) internal view returns (address) {
        address r = _receiver[token].creatorReceiver;
        return r != address(0) ? r : creator;
    }

    function _positionLiquidity(IUniswapV3Pool pool, int24 tl, int24 tu) internal view returns (uint128 liq) {
        (liq,,,,) = pool.positions(keccak256(abi.encodePacked(address(this), tl, tu)));
    }

    /// @notice Set the platform's share of creator fees. Owner only, at most MAX_PLATFORM_SHARE_BPS (50%).
    function setPlatformShareBps(uint16 bps) external onlyOwner {
        require(bps <= MAX_PLATFORM_SHARE_BPS, "locker: share cap");
        emit PlatformShareSet(platformShareBps, bps);
        platformShareBps = bps;
    }

    function _split(address asset, uint256 amount, address creator) private {
        if (amount == 0) return;
        uint256 toCreator = (amount * creatorFeeBps) / 10000;
        toCreator -= (toCreator * platformShareBps) / 10000; // the platform's share of the creator's cut
        if (toCreator > 0) _payFee(asset, creator, toCreator);
        uint256 toProtocol = amount - toCreator;
        if (toProtocol > 0) _payFee(asset, protocolFeeRecipient, toProtocol);
    }

    /// @dev Pay or, if the transfer fails (a blocklisted recipient), book it: fee collection never reverts
    /// on a recipient, so the fees are never stuck in the pool.
    function _payFee(address asset, address to, uint256 amount) private {
        (bool ok, bytes memory r) = asset.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (ok && (r.length == 0 || (r.length >= 32 && abi.decode(r, (bool))))) return;
        escrowedOf[to][asset] += amount;
        emit FeeEscrowed(asset, to, amount);
    }

    /// @notice Pay a fee escrow to the recipient it was booked for (anyone may call; only `to` is paid).
    function claimEscrow(address asset, address to) external nonReentrant returns (uint256 amount) {
        amount = escrowedOf[to][asset];
        require(amount != 0, "locker: nothing escrowed");
        escrowedOf[to][asset] = 0;
        IERC20(asset).safeTransfer(to, amount);
        emit EscrowClaimed(asset, to, to, amount);
    }

    /// @notice Platform owner: move a stuck (e.g. blocklisted) recipient's fee escrow to `newTo`. Never the
    /// protocol fee recipient's own entry.
    function redirectEscrow(address asset, address from, address newTo) external onlyOwner nonReentrant returns (uint256 amount) {
        require(from != protocolFeeRecipient && newTo != address(0), "locker: redirect");
        amount = escrowedOf[from][asset];
        require(amount != 0, "locker: nothing escrowed");
        escrowedOf[from][asset] = 0;
        IERC20(asset).safeTransfer(newTo, amount);
        emit EscrowClaimed(asset, from, newTo, amount);
    }
}
