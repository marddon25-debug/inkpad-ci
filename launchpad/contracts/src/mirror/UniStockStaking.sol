// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title UniStockStaking
/// @notice Stake a listed Uni stock (UniTSLA, UniNVDA…) on Arc for 30 days, 90 days or a year and earn USDC on top
///         (owner's call 2026-10-31). The Uni token keeps carrying the stock's own dividends and splits through its
///         uiMultiplier (raw units never change), so a stake returns the same raw amount, now worth whatever the
///         multiplier says; the USDC stream is extra, topped up by the platform from its fees.
///
///         Rewards: one Synthetix-style stream per staked token. A position earns by its WEIGHT = amount x the tier's
///         multiplier (longer lock, bigger share of that token's stream).
///
///         What nobody can do:
///         - The owner can never take staked principal: `rescue` moves only what is ABOVE what the contract owes
///           (staked principal per token, promised USDC rewards), and `release` sends a principal only to its staker.
///         - The guardian can pause new stakes and top-ups, nothing else. Claims, withdrawals after the lock, and
///           (after EMERGENCY_DELAY of continuous pause) early exits all keep working while paused.
///         No proxy, no upgrade path, no admin path to principal.
contract UniStockStaking is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Paused this long without a break, any staker may take principal out before the lock ends (rewards forfeited).
    uint256 public constant EMERGENCY_DELAY = 7 days;
    uint256 public constant MIN_STREAM = 1 days;
    uint256 public constant MAX_STREAM = 400 days;
    uint256 public constant MAX_TOKENS = 64;
    uint256 internal constant SCALE = 1e18; // reward rate and reservations are kept in USDC raw x 1e18
    uint256 internal constant ACC = 1e36; // reward per weight: USDC raw x 1e36 per weight unit

    IERC20 public immutable usdc;
    uint256 public immutable lock0;
    uint256 public immutable lock1;
    uint256 public immutable lock2;
    uint256 public immutable weight0; // bps, 10_000 = 1x
    uint256 public immutable weight1;
    uint256 public immutable weight2;

    address public guardian;
    mapping(address => bool) public isFunder;
    bool public paused;
    uint64 public pausedAt;

    struct Pool {
        bool listed;
        bool open; // takes new stakes
        uint64 finish; // stream end
        uint64 last; // last accrual
        uint256 rate; // USDC raw x 1e18 per second
        uint256 rpw; // reward per weight, x 1e36
        uint256 staked; // principal held for stakers (raw units)
        uint256 totalWeight;
    }

    struct Position {
        address owner;
        address token;
        uint8 tier;
        bool open;
        uint64 start;
        uint64 unlockAt;
        uint256 amount;
        uint256 weight;
        uint256 rpwPaid;
        uint256 rewards; // settled, unclaimed USDC raw
    }

    mapping(address => Pool) public pools;
    address[] internal tokenList;
    mapping(uint256 => Position) public positions;
    uint256 public nextId = 1;
    mapping(address => uint256[]) internal idsOf;
    /// @notice USDC promised to stakers (streamed-but-unclaimed + still to stream), raw x 1e18. Never rescuable.
    uint256 public reservedScaled;

    event Listed(address indexed token);
    event StakeOpen(address indexed token, bool open);
    event Staked(uint256 indexed id, address indexed owner, address indexed token, uint256 amount, uint8 tier, uint256 weight, uint64 unlockAt);
    event Withdrawn(uint256 indexed id, address indexed owner, uint256 amount);
    event EmergencyExit(uint256 indexed id, address indexed owner, uint256 amount, uint256 forfeited);
    event Released(uint256 indexed id, address indexed owner, uint256 amount);
    event Claimed(uint256 indexed id, address indexed owner, uint256 amount);
    event RewardAdded(address indexed token, uint256 amount, uint256 duration, uint256 rate, uint64 finish);
    event Paused(address indexed by);
    event Unpaused();
    event GuardianSet(address guardian);
    event FunderSet(address funder, bool allowed);
    event Rescued(address indexed token, address to, uint256 amount);

    error IsPaused();
    error NotGuardian();
    error NotFunder();
    error NotListed();
    error Closed();
    error BadTier();
    error BadAmount();
    error BadToken();
    error BadDuration();
    error NotYours();
    error NotOpen();
    error Locked();
    error NoEmergency();
    error OverOwed();
    error TooMany();

    constructor(IERC20 usdc_, address owner_, address guardian_, uint256[3] memory locks, uint256[3] memory weights) Ownable(owner_) {
        if (address(usdc_) == address(0)) revert BadToken();
        for (uint256 i; i < 3; i++) {
            if (locks[i] == 0 || weights[i] < 10_000 || weights[i] > 100_000) revert BadTier();
            if (i > 0 && (locks[i] <= locks[i - 1] || weights[i] < weights[i - 1])) revert BadTier();
        }
        usdc = usdc_;
        (lock0, lock1, lock2) = (locks[0], locks[1], locks[2]);
        (weight0, weight1, weight2) = (weights[0], weights[1], weights[2]);
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    // ------------------------------------------------------------------ views

    function tiers() external view returns (uint256[3] memory locks, uint256[3] memory weights) {
        return ([lock0, lock1, lock2], [weight0, weight1, weight2]);
    }

    function tokens() external view returns (address[] memory) {
        return tokenList;
    }

    function positionsOf(address user) external view returns (uint256[] memory) {
        return idsOf[user];
    }

    /// @notice USDC raw a position can claim right now (settled + accrued since).
    function earned(uint256 id) public view returns (uint256) {
        Position storage q = positions[id];
        if (!q.open) return q.rewards;
        return q.rewards + Math.mulDiv(q.weight, _rpwNow(pools[q.token]) - q.rpwPaid, ACC);
    }

    /// @notice USDC raw per second the stream pays the whole token pool right now (0 once it has ended).
    function rewardRate(address token) external view returns (uint256) {
        Pool storage p = pools[token];
        return block.timestamp < p.finish ? p.rate / SCALE : 0;
    }

    /// @notice USDC the contract owes stakers, rounded up (raw). Stream time that ran with nobody staked is owed to
    ///         no one, whether or not a transaction has touched that pool since.
    function usdcOwed() public view returns (uint256) {
        uint256 r = reservedScaled;
        for (uint256 i; i < tokenList.length; i++) r -= _idle(pools[tokenList[i]]);
        return Math.ceilDiv(r, SCALE);
    }

    /// @notice Paused for EMERGENCY_DELAY without a break: early exits are open.
    function emergencyOpen() public view returns (bool) {
        return paused && block.timestamp >= uint256(pausedAt) + EMERGENCY_DELAY;
    }

    /// @notice What `rescue` may move of `token` (balance above what the contract owes).
    function rescuable(address token) public view returns (uint256) {
        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 owed = token == address(usdc) ? usdcOwed() : pools[token].staked;
        return bal > owed ? bal - owed : 0;
    }

    // ------------------------------------------------------------------ staker

    /// @notice Stake `amount` of a listed Uni token for tier 0 / 1 / 2 (30 d / 90 d / 365 d by default).
    ///         The position records what actually arrived (a fee-on-transfer token stakes the net amount).
    function stake(address token, uint256 amount, uint8 tier) external nonReentrant returns (uint256 id) {
        if (paused) revert IsPaused();
        Pool storage p = pools[token];
        if (!p.listed) revert NotListed();
        if (!p.open) revert Closed();
        if (tier > 2) revert BadTier();
        if (amount == 0) revert BadAmount();
        _accrue(p);
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = IERC20(token).balanceOf(address(this)) - before;
        uint256 w = (got * _weight(tier)) / 10_000;
        if (got == 0 || w == 0) revert BadAmount();
        p.staked += got;
        p.totalWeight += w;
        id = nextId++;
        uint64 unlockAt = uint64(block.timestamp + _lock(tier));
        positions[id] = Position({
            owner: msg.sender, token: token, tier: tier, open: true, start: uint64(block.timestamp), unlockAt: unlockAt,
            amount: got, weight: w, rpwPaid: p.rpw, rewards: 0
        });
        idsOf[msg.sender].push(id);
        emit Staked(id, msg.sender, token, got, tier, w, unlockAt);
    }

    /// @notice After the lock: principal back (works while paused). `claim` false leaves the USDC claimable later
    ///         (e.g. if a reward transfer to this wallet would fail, principal still comes out).
    function withdraw(uint256 id, bool claim) external nonReentrant {
        Position storage q = positions[id];
        if (q.owner != msg.sender) revert NotYours();
        if (!q.open) revert NotOpen();
        if (block.timestamp < q.unlockAt) revert Locked();
        uint256 amt = _close(q);
        IERC20(q.token).safeTransfer(msg.sender, amt);
        emit Withdrawn(id, msg.sender, amt);
        if (claim) _pay(id, q);
    }

    /// @notice Pay the USDC earned by these positions (open or closed). Works while paused.
    function claim(uint256[] calldata ids) external nonReentrant {
        for (uint256 i; i < ids.length; i++) {
            Position storage q = positions[ids[i]];
            if (q.owner != msg.sender) revert NotYours();
            if (q.open) _settle(q);
            _pay(ids[i], q);
        }
    }

    /// @notice Paused for EMERGENCY_DELAY: principal back before the lock ends; its unclaimed USDC is forfeited
    ///         (and returns to the platform's rescuable balance).
    function emergencyExit(uint256 id) external nonReentrant {
        if (!emergencyOpen()) revert NoEmergency();
        Position storage q = positions[id];
        if (q.owner != msg.sender) revert NotYours();
        if (!q.open) revert NotOpen();
        uint256 amt = _close(q);
        uint256 lost = q.rewards;
        q.rewards = 0;
        reservedScaled -= lost * SCALE;
        IERC20(q.token).safeTransfer(msg.sender, amt);
        emit EmergencyExit(id, msg.sender, amt, lost);
    }

    // ------------------------------------------------------------------ platform

    /// @notice Add USDC to `token`'s stream, paid out evenly over `duration` from now (what is left of a running
    ///         stream rolls into the new one). Owner or an allowed funder; blocked while paused.
    function notifyReward(address token, uint256 amount, uint256 duration) external nonReentrant {
        if (msg.sender != owner() && !isFunder[msg.sender]) revert NotFunder();
        if (paused) revert IsPaused();
        Pool storage p = pools[token];
        if (!p.listed) revert NotListed();
        if (duration < MIN_STREAM || duration > MAX_STREAM) revert BadDuration();
        _accrue(p);
        uint256 before = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = usdc.balanceOf(address(this)) - before;
        if (got == 0) revert BadAmount();
        uint256 leftover = block.timestamp < p.finish ? p.rate * (p.finish - block.timestamp) : 0;
        uint256 rate = (got * SCALE + leftover) / duration;
        // the old future was already reserved; reserve the new one (minus the rounding dust that won't stream)
        reservedScaled = reservedScaled + rate * duration - leftover;
        p.rate = rate;
        p.last = uint64(block.timestamp);
        p.finish = uint64(block.timestamp + duration);
        emit RewardAdded(token, got, duration, rate / SCALE, p.finish);
    }

    function listTokens(address[] calldata ts) external onlyOwner {
        for (uint256 i; i < ts.length; i++) {
            address t = ts[i];
            if (t == address(0) || t == address(usdc) || t.code.length == 0) revert BadToken();
            Pool storage p = pools[t];
            if (p.listed) continue;
            if (tokenList.length >= MAX_TOKENS) revert TooMany();
            p.listed = true;
            p.open = true;
            p.last = uint64(block.timestamp);
            tokenList.push(t);
            emit Listed(t);
            emit StakeOpen(t, true);
        }
    }

    /// @notice Stop (or restart) new stakes in one token. Existing positions, rewards and withdrawals are untouched.
    function setStakeOpen(address token, bool open) external onlyOwner {
        if (!pools[token].listed) revert NotListed();
        pools[token].open = open;
        emit StakeOpen(token, open);
    }

    /// @notice Guardian or owner: stop new stakes and top-ups everywhere.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        if (paused) return;
        paused = true;
        pausedAt = uint64(block.timestamp);
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        pausedAt = 0;
        emit Unpaused();
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    function setFunder(address f, bool allowed) external onlyOwner {
        isFunder[f] = allowed;
        emit FunderSet(f, allowed);
    }

    /// @notice Backup for a stuck position (a staker who never comes back, a token being wound down): ends it and
    ///         sends the principal to ITS STAKER, never anywhere else. Rewards earned so far stay claimable.
    function release(uint256 id) external onlyOwner nonReentrant {
        Position storage q = positions[id];
        if (!q.open) revert NotOpen();
        uint256 amt = _close(q);
        IERC20(q.token).safeTransfer(q.owner, amt);
        emit Released(id, q.owner, amt);
    }

    /// @notice Move only what is above what the contract owes: stray tokens, USDC above the promised rewards
    ///         (streams that ran with nobody staked, forfeited rewards), Uni tokens above staked principal.
    function rescue(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(usdc)) for (uint256 i; i < tokenList.length; i++) _accrue(pools[tokenList[i]]);
        if (amount > rescuable(token)) revert OverOwed();
        IERC20(token).safeTransfer(to, amount);
        emit Rescued(token, to, amount);
    }

    // ------------------------------------------------------------------ internals

    function _lock(uint8 tier) internal view returns (uint256) {
        return tier == 0 ? lock0 : tier == 1 ? lock1 : lock2;
    }

    function _weight(uint8 tier) internal view returns (uint256) {
        return tier == 0 ? weight0 : tier == 1 ? weight1 : weight2;
    }

    function _rpwNow(Pool storage p) internal view returns (uint256) {
        uint256 t = Math.min(block.timestamp, p.finish);
        if (t <= p.last || p.totalWeight == 0) return p.rpw;
        return p.rpw + Math.mulDiv(p.rate * (t - p.last), SCALE, p.totalWeight);
    }

    /// @dev Streamed-to-no-one USDC (x 1e18) not yet un-reserved: time since `last` with zero weight.
    function _idle(Pool storage p) internal view returns (uint256) {
        uint256 t = Math.min(block.timestamp, p.finish);
        return p.totalWeight == 0 && t > p.last ? p.rate * (t - p.last) : 0;
    }

    /// @dev Bring the stream up to now. Time with nobody staked streams to no one: its USDC is un-reserved.
    function _accrue(Pool storage p) internal {
        uint256 t = Math.min(block.timestamp, p.finish);
        if (t <= p.last) return;
        uint256 amt = p.rate * (t - p.last);
        if (p.totalWeight == 0) reservedScaled -= amt;
        else p.rpw += Math.mulDiv(amt, SCALE, p.totalWeight);
        p.last = uint64(t);
    }

    function _settle(Position storage q) internal {
        Pool storage p = pools[q.token];
        _accrue(p);
        q.rewards += Math.mulDiv(q.weight, p.rpw - q.rpwPaid, ACC);
        q.rpwPaid = p.rpw;
    }

    function _close(Position storage q) internal returns (uint256 amt) {
        _settle(q);
        Pool storage p = pools[q.token];
        amt = q.amount;
        p.staked -= amt;
        p.totalWeight -= q.weight;
        q.open = false;
    }

    function _pay(uint256 id, Position storage q) internal {
        uint256 r = q.rewards;
        if (r == 0) return;
        q.rewards = 0;
        reservedScaled -= r * SCALE;
        usdc.safeTransfer(q.owner, r);
        emit Claimed(id, q.owner, r);
    }
}
