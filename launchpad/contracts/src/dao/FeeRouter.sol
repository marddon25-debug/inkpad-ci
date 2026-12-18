// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IReferrals {
    function referrerOf(address trader) external view returns (address);
}

interface IStakingRewards {
    function rewardToken() external view returns (address);
    function totalSupply() external view returns (uint256);
    function notifyRewardAmount(uint256 reward) external;
}

/// @title FeeRouter
/// @notice The launchpad's `feeRecipient`, and the place every platform fee is split.
///
/// TWO WAYS MONEY ARRIVES
///  1. ATTRIBUTED, through `collect` - the pad's LaunchRouter calls it on every buy and sell
///     with the launch token and the trader. The fee is split immediately into:
///       creator   → claimable by the launch token's creator, forever
///       holders   → that token's holder pool, paid out per epoch by `EpochDistributor`
///       referrer  → claimable by the trader's referrer (ReferralRegistry); with no
///                   referrer it goes to the airdrop pool instead
///       airdrop   → the airdrop pool, paid out per epoch by `EpochDistributor`
///       stakers   → streamed to DaoStaking on the next `distribute`
///       treasury  → the DAO timelock on the next `distribute`
///  2. UNATTRIBUTED, as a plain transfer - LP fees from the locker, creation fees, anything a
///     trader sent straight to a pool. Nobody can be credited for it, so `distribute` splits it
///     between the three pools that need no attribution (stakers / treasury / airdrop) in
///     proportion to their bps.
///
/// THE INVARIANT THAT MAKES FARMING UNPROFITABLE
///  `stakers + treasury >= MIN_PROTOCOL_BPS` (25%), enforced on every `setSplit`. Everything
///  a trader, creator, referrer or holder can ever get back is carved out of a fee somebody
///  already paid, and at least a quarter of every fee always leaves to people who are not the
///  trader. So wash trading your own token through your own referral link, as its only holder,
///  is always a loss of at least 25% of the fee - there is no split the DAO can vote in that
///  turns trading volume into a money printer.
///
/// SOLVENCY
///  `owed[asset]` is the sum of every liability this contract has booked in that asset. Only
///  `balance - owed` (unattributed) can ever be split or swept, so no admin action and no
///  distribution can touch a creator's, referrer's or holder pool's money.
contract FeeRouter is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// Read by LaunchRouter's constructor to switch from plain transfers to `collect`.
    uint256 public constant FEE_COLLECTOR_VERSION = 1;

    uint16 public constant BPS = 10_000;
    uint16 public constant MIN_PROTOCOL_BPS = 2_500;
    uint16 public constant MAX_CREATOR_BPS = 5_000;
    uint16 public constant MAX_HOLDERS_BPS = 5_000;
    uint16 public constant MAX_REFERRER_BPS = 2_000;
    uint16 public constant MAX_AIRDROP_BPS = 2_000;
    /// A notify re-spreads the remaining stream over a fresh 7 days, so a permissionless
    /// `distribute` called every block would keep pushing stakers' rewards out. One per hour.
    uint256 public constant MIN_NOTIFY_INTERVAL = 1 hours;

    struct Split {
        uint16 creator;
        uint16 holders;
        uint16 referrer;
        uint16 airdrop;
        uint16 stakers;
        uint16 treasury;
    }

    Split public split;

    IReferrals public referrals;
    IStakingRewards public staking;
    address public treasury;
    address public distributor;
    mapping(address => bool) public isCollector;

    // ── liabilities, per asset ──
    mapping(address => mapping(address => uint256)) public claimable; // asset => account (creators, referrers)
    mapping(address => mapping(address => uint256)) public holderPool; // asset => launch token
    mapping(address => uint256) public airdropPool;
    mapping(address => uint256) public stakerPending;
    mapping(address => uint256) public treasuryPending;
    mapping(address => uint256) public owed;
    uint256 public lastNotify;

    // ── lifetime stats (for the dashboard; never read by logic) ──
    mapping(address => uint256) public totalCollected; // asset => attributed fees
    mapping(address => mapping(address => uint256)) public tokenFees; // asset => token => fees

    event FeeCollected(
        address indexed token, address indexed trader, address indexed asset, uint256 amount, address creator, address referrer
    );
    event Claimed(address indexed asset, address indexed account, uint256 amount);
    event Distributed(address indexed asset, uint256 unattributed, uint256 toStakers, uint256 toTreasury);
    event Drawn(address indexed asset, uint256 holders, uint256 airdrop);
    event Refunded(address indexed asset, uint256 holders, uint256 airdrop);
    event SplitSet(Split split);
    event CollectorSet(address collector, bool allowed);
    event WiringSet(address referrals, address staking, address treasury, address distributor);
    event Swept(address indexed asset, address to, uint256 amount);

    error BadSplit();
    error NotCollector();
    error NotDistributor();
    error Zero();
    error Insufficient();
    error LengthMismatch();

    constructor(address owner_, address treasury_, Split memory split_) Ownable(owner_) {
        if (treasury_ == address(0)) revert Zero();
        treasury = treasury_;
        _setSplit(split_);
    }

    // ───────────────────────────── inflow ─────────────────────────────

    /// Pull `amount` of `asset` from the calling router and book it against `token`/`trader`.
    /// The amount booked is what actually ARRIVED (balance delta), never the argument.
    function collect(address asset, address token, address trader, uint256 amount) external nonReentrant {
        if (!isCollector[msg.sender]) revert NotCollector();
        uint256 before = IERC20(asset).balanceOf(address(this));
        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(asset).balanceOf(address(this)) - before;
        if (received == 0) return;

        Split memory s = split;
        address creator = _creatorOf(token);
        address ref = address(referrals) == address(0) ? address(0) : _referrerOf(trader);

        uint256 c = (received * s.creator) / BPS;
        uint256 h = (received * s.holders) / BPS;
        uint256 rf = (received * s.referrer) / BPS;
        uint256 a = (received * s.airdrop) / BPS;
        uint256 st = (received * s.stakers) / BPS;
        uint256 t = received - c - h - rf - a - st; // treasury takes the rounding dust

        if (ref == address(0)) {
            a += rf;
            rf = 0;
        }
        if (creator == address(0)) {
            t += c;
            c = 0;
        }

        if (c != 0) claimable[asset][creator] += c;
        if (rf != 0) claimable[asset][ref] += rf;
        if (h != 0) holderPool[asset][token] += h;
        if (a != 0) airdropPool[asset] += a;
        if (st != 0) stakerPending[asset] += st;
        if (t != 0) treasuryPending[asset] += t;
        owed[asset] += received;
        totalCollected[asset] += received;
        tokenFees[asset][token] += received;

        emit FeeCollected(token, trader, asset, received, creator, ref);
    }

    /// A token that answers `creator()` with a 32-byte address. Anything else (an EOA, a
    /// contract without the getter, a getter that reverts) sends the creator's slice to the
    /// treasury instead of reverting the trade that paid it.
    function _creatorOf(address token) internal view returns (address) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("creator()"));
        if (!ok || data.length < 32) return address(0);
        uint256 w = abi.decode(data, (uint256));
        return w > type(uint160).max ? address(0) : address(uint160(w));
    }

    function _referrerOf(address trader) internal view returns (address) {
        (bool ok, bytes memory data) =
            address(referrals).staticcall(abi.encodeCall(IReferrals.referrerOf, (trader)));
        if (!ok || data.length < 32) return address(0);
        uint256 w = abi.decode(data, (uint256));
        return w > type(uint160).max ? address(0) : address(uint160(w));
    }

    // ───────────────────────────── claims (creators, referrers) ─────────────────────────────

    function claim(address asset) external returns (uint256) {
        return _claim(asset, msg.sender);
    }

    /// Anyone may pay the gas; the money only ever goes to `account`.
    function claimFor(address asset, address account) external returns (uint256) {
        return _claim(asset, account);
    }

    function _claim(address asset, address account) internal nonReentrant returns (uint256 amt) {
        amt = claimable[asset][account];
        if (amt == 0) return 0;
        claimable[asset][account] = 0;
        owed[asset] -= amt;
        IERC20(asset).safeTransfer(account, amt);
        emit Claimed(asset, account, amt);
    }

    // ───────────────────────────── distribution ─────────────────────────────

    /// Unattributed money of `asset` (balance minus everything booked).
    function unattributed(address asset) public view returns (uint256) {
        uint256 bal = IERC20(asset).balanceOf(address(this));
        uint256 o = owed[asset];
        return bal > o ? bal - o : 0;
    }

    /// Permissionless. Books any unattributed balance, then streams the stakers' slice to
    /// DaoStaking and sends the treasury's slice to the treasury.
    ///
    /// The stakers' slice can only be paid in the staking contract's reward asset. For any
    /// other asset it is re-booked to the treasury, which decides what to do with it.
    function distribute(address asset) external nonReentrant {
        Split memory s = split;
        uint256 u = unattributed(asset);
        if (u != 0) {
            uint256 pool = uint256(s.stakers) + s.treasury + s.airdrop;
            uint256 toStakers = (u * s.stakers) / pool;
            uint256 toAirdrop = (u * s.airdrop) / pool;
            stakerPending[asset] += toStakers;
            airdropPool[asset] += toAirdrop;
            treasuryPending[asset] += u - toStakers - toAirdrop;
            owed[asset] += u;
        }

        uint256 st = stakerPending[asset];
        uint256 sentStakers;
        if (st != 0) {
            IStakingRewards stk = staking;
            bool isReward = address(stk) != address(0) && stk.rewardToken() == asset;
            if (!isReward) {
                treasuryPending[asset] += st;
                stakerPending[asset] = 0;
            } else if (stk.totalSupply() != 0 && block.timestamp >= lastNotify + MIN_NOTIFY_INTERVAL) {
                stakerPending[asset] = 0;
                owed[asset] -= st;
                lastNotify = block.timestamp;
                IERC20(asset).forceApprove(address(stk), st);
                stk.notifyRewardAmount(st);
                sentStakers = st;
            }
            // else: nobody staked yet, or notified within the hour - it waits, still booked.
        }

        uint256 t = treasuryPending[asset];
        if (t != 0) {
            // A treasury the asset refuses (USDC can blocklist an address) must not block the
            // stakers' half of this call: the slice simply stays booked for the next distribute.
            (bool ok, bytes memory r) = asset.call(abi.encodeWithSelector(IERC20.transfer.selector, treasury, t));
            if (ok && (r.length == 0 || (r.length >= 32 && abi.decode(r, (bool))))) {
                treasuryPending[asset] = 0;
                owed[asset] -= t;
            } else {
                t = 0;
            }
        }
        emit Distributed(asset, u, sentStakers, t);
    }

    // ───────────────────────────── epoch pools (EpochDistributor only) ─────────────────────────────

    /// Move `amounts[i]` of each token's holder pool plus `airdropAmount` of the airdrop pool
    /// to the distributor for an epoch. Each token's draw is bounded by THAT token's pool, so
    /// an epoch can never pay one launch's holders out of another launch's fees.
    function draw(address asset, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount)
        external
        nonReentrant
        returns (uint256 total)
    {
        if (msg.sender != distributor) revert NotDistributor();
        if (tokens.length != amounts.length) revert LengthMismatch();
        uint256 holders;
        for (uint256 i; i < tokens.length; ++i) {
            uint256 have = holderPool[asset][tokens[i]];
            if (amounts[i] > have) revert Insufficient();
            holderPool[asset][tokens[i]] = have - amounts[i];
            holders += amounts[i];
        }
        if (airdropAmount > airdropPool[asset]) revert Insufficient();
        airdropPool[asset] -= airdropAmount;
        total = holders + airdropAmount;
        owed[asset] -= total;
        IERC20(asset).safeTransfer(msg.sender, total);
        emit Drawn(asset, holders, airdropAmount);
    }

    /// The exact inverse of `draw`, used when an epoch is vetoed: pulls the money back and
    /// re-credits the same pools it came from.
    function refund(address asset, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount)
        external
        nonReentrant
    {
        if (msg.sender != distributor) revert NotDistributor();
        if (tokens.length != amounts.length) revert LengthMismatch();
        uint256 holders;
        for (uint256 i; i < tokens.length; ++i) {
            holderPool[asset][tokens[i]] += amounts[i];
            holders += amounts[i];
        }
        airdropPool[asset] += airdropAmount;
        uint256 total = holders + airdropAmount;
        owed[asset] += total;
        IERC20(asset).safeTransferFrom(msg.sender, address(this), total);
        emit Refunded(asset, holders, airdropAmount);
    }

    // ───────────────────────────── governance (timelock) ─────────────────────────────

    function setSplit(Split calldata s) external onlyOwner {
        _setSplit(s);
    }

    function _setSplit(Split memory s) internal {
        uint256 sum = uint256(s.creator) + s.holders + s.referrer + s.airdrop + s.stakers + s.treasury;
        if (
            sum != BPS || s.creator > MAX_CREATOR_BPS || s.holders > MAX_HOLDERS_BPS || s.referrer > MAX_REFERRER_BPS
                || s.airdrop > MAX_AIRDROP_BPS || uint256(s.stakers) + s.treasury < MIN_PROTOCOL_BPS
        ) revert BadSplit();
        split = s;
        emit SplitSet(s);
    }

    function setCollector(address c, bool allowed) external onlyOwner {
        isCollector[c] = allowed;
        emit CollectorSet(c, allowed);
    }

    function setWiring(address referrals_, address staking_, address treasury_, address distributor_) external onlyOwner {
        if (treasury_ == address(0)) revert Zero();
        referrals = IReferrals(referrals_);
        staking = IStakingRewards(staking_);
        treasury = treasury_;
        distributor = distributor_;
        emit WiringSet(referrals_, staking_, treasury_, distributor_);
    }

    /// Only UNATTRIBUTED balance can leave this way (e.g. launch tokens from the token-level
    /// levy, which the DAO may decide to sell or burn). Booked money is untouchable.
    function sweep(address asset, address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount > unattributed(asset)) revert Insufficient();
        IERC20(asset).safeTransfer(to, amount);
        emit Swept(asset, to, amount);
    }
}
