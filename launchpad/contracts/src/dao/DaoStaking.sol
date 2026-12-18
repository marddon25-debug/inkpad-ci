// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title DaoStaking
/// @notice Stake the platform token, earn the stakers' slice of every launchpad fee (in the
/// fee asset, USDC on Arc), and govern. The receipt (`st<SYMBOL>`) is a NON-TRANSFERABLE
/// ERC20Votes token, and it is what `PadGovernor` counts - so voting power is exactly the
/// staked balance, checkpointed by timestamp.
///
/// ── WHY REWARDS STREAM INSTEAD OF LANDING ──────────────────────────────────────────────
/// A reward that is credited the instant it arrives can be sniped: stake right before
/// `FeeRouter.distribute`, collect, leave. Every notify here is spread over `REWARD_DURATION`
/// (7 days), Synthetix-style, so a deposit earns only for the seconds it actually sits in the
/// pool - and the cooldown below means it cannot leave the moment it has earned.
///
/// ── WHY THERE IS A COOLDOWN ────────────────────────────────────────────────────────────
/// `requestUnstake` burns the receipt immediately (votes and rewards stop that second) and
/// the tokens are withdrawable `cooldown` later. Without it, a flash-loaned stake could be
/// used for anything that reads the CURRENT balance. Governance reads past checkpoints and is
/// already flash-proof; the cooldown is what makes holding the receipt cost something.
///
/// ── WHY THE STREAM PAUSES WHEN NOBODY IS STAKED ────────────────────────────────────────
/// In the stock Synthetix contract, seconds that pass with zero stake still consume the
/// period, and the reward for them is stranded in the contract forever. Here those seconds
/// push `periodFinish` out instead, so every unit notified is eventually paid to someone.
contract DaoStaking is ERC20, ERC20Votes, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant REWARD_DURATION = 7 days;
    uint256 public constant MAX_COOLDOWN = 30 days;
    uint256 private constant PRECISION = 1e36;

    IERC20 public immutable stakeToken;
    IERC20 public immutable rewardToken;
    uint256 public immutable cooldown;

    address public rewardsDistributor;

    uint256 public periodFinish;
    /// reward units per second, scaled by 1e18 (6-dp USDC over 7 days would otherwise
    /// truncate to a rate that drops up to 0.6 USDC per notify)
    uint256 public rewardRateX18;
    uint256 public lastUpdateTime;
    /// cumulative reward per staked wei, scaled by PRECISION
    uint256 public rewardPerTokenStored;

    mapping(address => uint256) public userRewardPerTokenPaid;
    mapping(address => uint256) public rewards;

    struct Cooling {
        uint128 amount;
        uint64 readyAt;
    }

    mapping(address => Cooling) public cooling;

    event Staked(address indexed user, address indexed onBehalfOf, uint256 amount);
    event UnstakeRequested(address indexed user, uint256 amount, uint64 readyAt);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, uint256 reward);
    event RewardNotified(uint256 reward, uint256 periodFinish);
    event RewardsDistributorSet(address distributor);

    error Zero();
    error NotDistributor();
    error NonTransferable();
    error CoolingDown();
    error BadCooldown();

    constructor(IERC20 stakeToken_, IERC20 rewardToken_, uint256 cooldown_, address owner_, string memory name_, string memory symbol_)
        ERC20(name_, symbol_)
        EIP712(name_, "1")
        Ownable(owner_)
    {
        if (address(stakeToken_) == address(0) || address(rewardToken_) == address(0)) revert Zero();
        if (cooldown_ > MAX_COOLDOWN) revert BadCooldown();
        stakeToken = stakeToken_;
        rewardToken = rewardToken_;
        cooldown = cooldown_;
    }

    // ───────────────────────────── clock (timestamps) ─────────────────────────────

    function clock() public view override returns (uint48) {
        return uint48(block.timestamp);
    }

    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    // ───────────────────────────── reward math ─────────────────────────────

    function lastTimeRewardApplicable() public view returns (uint256) {
        return Math.min(block.timestamp, periodFinish);
    }

    function rewardPerToken() public view returns (uint256) {
        uint256 supply = totalSupply();
        if (supply == 0) return rewardPerTokenStored;
        uint256 dt = lastTimeRewardApplicable() - Math.min(lastUpdateTime, lastTimeRewardApplicable());
        return rewardPerTokenStored + Math.mulDiv(rewardRateX18 * dt, PRECISION / 1e18, supply);
    }

    function earned(address account) public view returns (uint256) {
        return rewards[account] + Math.mulDiv(balanceOf(account), rewardPerToken() - userRewardPerTokenPaid[account], PRECISION);
    }

    /// Remaining reward still to stream (rounded down to whole units).
    function pendingStream() public view returns (uint256) {
        if (block.timestamp >= periodFinish) return 0;
        return (rewardRateX18 * (periodFinish - block.timestamp)) / 1e18;
    }

    function _updateReward(address account) internal {
        if (totalSupply() == 0) {
            // Pause the stream: push the finish out by the WHOLE stake-less stretch (not just
            // the part before the old finish - an idle gap that runs past it would otherwise
            // count the unstreamed remainder as paid and strand it here for good).
            if (lastUpdateTime < periodFinish && block.timestamp > lastUpdateTime) {
                periodFinish += block.timestamp - lastUpdateTime;
            }
        } else {
            rewardPerTokenStored = rewardPerToken();
        }
        lastUpdateTime = lastTimeRewardApplicable();
        if (account != address(0)) {
            rewards[account] = earned(account);
            userRewardPerTokenPaid[account] = rewardPerTokenStored;
        }
    }

    // ───────────────────────────── user actions ─────────────────────────────

    function stake(uint256 amount) external {
        stakeFor(msg.sender, amount);
    }

    /// Stake `amount` of the caller's tokens for `onBehalfOf` (vesting/airdrop helpers).
    function stakeFor(address onBehalfOf, uint256 amount) public nonReentrant {
        if (amount == 0 || onBehalfOf == address(0)) revert Zero();
        _updateReward(onBehalfOf);
        stakeToken.safeTransferFrom(msg.sender, address(this), amount);
        _mint(onBehalfOf, amount);
        emit Staked(msg.sender, onBehalfOf, amount);
    }

    /// Start the cooldown on `amount`. Votes and rewards stop now. Adding to an existing
    /// request restarts its timer for the whole amount.
    function requestUnstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert Zero();
        _updateReward(msg.sender);
        _burn(msg.sender, amount);
        Cooling storage c = cooling[msg.sender];
        c.amount += uint128(amount);
        c.readyAt = uint64(block.timestamp + cooldown);
        emit UnstakeRequested(msg.sender, c.amount, c.readyAt);
    }

    function withdraw() external nonReentrant {
        Cooling memory c = cooling[msg.sender];
        if (c.amount == 0) revert Zero();
        if (block.timestamp < c.readyAt) revert CoolingDown();
        delete cooling[msg.sender];
        stakeToken.safeTransfer(msg.sender, c.amount);
        emit Withdrawn(msg.sender, c.amount);
    }

    function getReward() external nonReentrant returns (uint256 reward) {
        _updateReward(msg.sender);
        reward = rewards[msg.sender];
        if (reward > 0) {
            rewards[msg.sender] = 0;
            rewardToken.safeTransfer(msg.sender, reward);
            emit RewardPaid(msg.sender, reward);
        }
    }

    // ───────────────────────────── funding ─────────────────────────────

    /// PULLS `reward` from the distributor and streams it (plus whatever is still streaming)
    /// over the next `REWARD_DURATION`. Pulling rather than trusting a prior transfer is what
    /// guarantees every promised unit is actually here.
    function notifyRewardAmount(uint256 reward) external nonReentrant {
        if (msg.sender != rewardsDistributor) revert NotDistributor();
        if (reward == 0) revert Zero();
        _updateReward(address(0));
        rewardToken.safeTransferFrom(msg.sender, address(this), reward);
        uint256 leftoverX18 = block.timestamp < periodFinish ? (periodFinish - block.timestamp) * rewardRateX18 : 0;
        rewardRateX18 = (reward * 1e18 + leftoverX18) / REWARD_DURATION;
        lastUpdateTime = block.timestamp;
        periodFinish = block.timestamp + REWARD_DURATION;
        emit RewardNotified(reward, periodFinish);
    }

    function setRewardsDistributor(address d) external onlyOwner {
        rewardsDistributor = d;
        emit RewardsDistributorSet(d);
    }

    // ───────────────────────────── receipt plumbing ─────────────────────────────

    /// Non-transferable, and a new holder is auto-delegated to themselves so a stake counts
    /// as votes without a second transaction. An explicit delegation is never overwritten.
    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes) {
        if (from != address(0) && to != address(0)) revert NonTransferable();
        super._update(from, to, value);
        if (to != address(0) && delegates(to) == address(0)) _delegate(to, to);
    }
}
