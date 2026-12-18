// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MirrorOracle
/// @notice The on-chain USD price of every Uni mirror on Arc (8 decimals, per whole token, the way
///         the real token trades where its liquidity is: Jupiter on Solana, KyberSwap on Robinhood
///         Chain). Pools, lending, launch pairing and the desk read it; each mirror also gets a
///         Chainlink-shaped feed (`MirrorPriceFeed`) so anything built for AggregatorV3 just works.
///
///         A pushed price is bounded, so a stolen reporter key can't print a price:
///           - a feed's FIRST price comes from the guardian (`confirmPrice`), never a reporter;
///           - a push may move at most `maxMoveBps` from BOTH the current window's anchor and the
///             previous one's (so no double move across a window boundary), and at most
///             `maxDayMoveBps` from the day's anchor; a bigger move needs the guardian
///             (`confirmPrice`), which a real gap (earnings, a split) gets within minutes;
///           - it must be newer than the one in force, and not from the future;
///           - the guardian can freeze any feed, and a frozen or stale feed reads as unusable
///             (`fresh` false) to every consumer that checks, the desk included.
///         A push that breaks a rule is SKIPPED with an event, never reverted: one bad or frozen
///         token can't leave every other feed in the batch to go stale.
contract MirrorOracle {
    struct Feed {
        uint128 price; // 1e8 USD per whole token
        uint64 updatedAt; // source time of the price
        uint64 round;
        uint128 anchor; // price when the current window began
        uint64 anchorAt;
        uint32 heartbeat; // older than this = stale
        bool frozen;
        uint128 prevAnchor; // the previous window's anchor
        uint128 dayAnchor; // price when the current day began
        uint64 dayAnchorAt;
    }

    /// @dev Why a push entry was skipped (PushSkipped.reason).
    uint8 internal constant SKIP_UNKNOWN = 1;
    uint8 internal constant SKIP_FROZEN = 2;
    uint8 internal constant SKIP_BAD = 3;
    uint8 internal constant SKIP_NO_FIRST_PRICE = 4;
    uint8 internal constant SKIP_MOVE = 5;
    uint8 internal constant SKIP_DAY_MOVE = 6;

    address public owner;
    address public pendingOwner;
    address public guardian;
    mapping(address => bool) public reporter;
    /// @notice Largest move from the window anchor a reporter may push (bps).
    uint16 public maxMoveBps = 1500;
    uint32 public window = 1 hours;
    /// @notice Largest move from the day's anchor a reporter may push (bps).
    uint16 public maxDayMoveBps = 3000;

    mapping(address => Feed) public feeds;
    mapping(address => address) public feedOf; // token => MirrorPriceFeed

    event PushSkipped(address indexed token, uint256 price, uint8 reason);
    event PriceSet(address indexed token, uint256 price, uint64 updatedAt, uint64 round, address by);
    event FeedConfigured(address indexed token, uint32 heartbeat, address feed);
    event FeedFrozen(address indexed token, bool frozen);
    event ReporterSet(address indexed reporter, bool enabled);
    event GuardianSet(address guardian);
    event BoundsSet(uint16 maxMoveBps, uint32 window, uint16 maxDayMoveBps);
    event OwnershipTransferred(address indexed from, address indexed to);

    error OnlyOwner();
    error OnlyGuardian();
    error OnlyReporter();
    error UnknownFeed();
    error BadPrice();
    error LengthMismatch();

    constructor(address owner_, address guardian_, address reporter_) {
        owner = owner_;
        guardian = guardian_;
        reporter[reporter_] = true;
        emit OwnershipTransferred(address(0), owner_);
        emit GuardianSet(guardian_);
        emit ReporterSet(reporter_, true);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyGuardian();
        _;
    }

    // ------------------------------------------------------------------ reads

    /// @notice Price (1e8 USD / whole token), its source time, and whether it's usable now
    ///         (set, not frozen, within the heartbeat).
    function priceOf(address token) public view returns (uint256 price, uint256 updatedAt, bool fresh) {
        Feed storage f = feeds[token];
        price = f.price;
        updatedAt = f.updatedAt;
        fresh = f.price != 0 && !f.frozen && f.heartbeat != 0 && block.timestamp <= uint256(f.updatedAt) + f.heartbeat;
    }

    function roundOf(address token) external view returns (uint64) {
        return feeds[token].round;
    }

    // ------------------------------------------------------------------ writes

    /// @notice Push prices. Each must be newer than the one in force (an older one is ignored, so
    ///         two reporters racing never roll a price back) and within the move bounds; an entry
    ///         that isn't is skipped (PushSkipped) and the rest still land.
    function push(address[] calldata tokens, uint128[] calldata prices, uint64[] calldata times) external {
        if (!reporter[msg.sender]) revert OnlyReporter();
        if (tokens.length != prices.length || tokens.length != times.length) revert LengthMismatch();
        for (uint256 i; i < tokens.length; i++) {
            Feed storage f = feeds[tokens[i]];
            uint128 p = prices[i];
            uint64 t = times[i];
            uint8 skip;
            if (f.heartbeat == 0) skip = SKIP_UNKNOWN;
            else if (f.frozen) skip = SKIP_FROZEN;
            else if (p == 0 || t > block.timestamp) skip = SKIP_BAD;
            else if (f.price == 0) skip = SKIP_NO_FIRST_PRICE;
            if (skip != 0) {
                emit PushSkipped(tokens[i], p, skip);
                continue;
            }
            if (t <= f.updatedAt) continue;
            if (block.timestamp >= uint256(f.anchorAt) + window) {
                f.prevAnchor = f.anchor;
                f.anchor = f.price;
                f.anchorAt = uint64(block.timestamp);
            }
            if (block.timestamp >= uint256(f.dayAnchorAt) + 1 days) {
                f.dayAnchor = f.price;
                f.dayAnchorAt = uint64(block.timestamp);
            }
            if (!_within(p, f.anchor, maxMoveBps) || !_within(p, f.prevAnchor, maxMoveBps)) skip = SKIP_MOVE;
            else if (!_within(p, f.dayAnchor, maxDayMoveBps)) skip = SKIP_DAY_MOVE;
            if (skip != 0) {
                emit PushSkipped(tokens[i], p, skip);
                continue;
            }
            _set(tokens[i], f, p, t);
        }
    }

    function _within(uint256 p, uint256 anchor, uint256 bps) private pure returns (bool) {
        if (anchor == 0) return true;
        uint256 d = p > anchor ? p - anchor : anchor - p;
        return d * 10_000 <= anchor * bps;
    }

    /// @notice The guardian sets a feed's first price, or accepts one outside the bounds (a real
    ///         gap), and re-anchors every bound on it.
    function confirmPrice(address token, uint128 price, uint64 time) external onlyGuardian {
        _confirm(token, price, time);
    }

    /// @notice `confirmPrice` for many feeds (e.g. their first prices at listing).
    function confirmPrices(address[] calldata tokens, uint128[] calldata prices, uint64[] calldata times) external onlyGuardian {
        if (tokens.length != prices.length || tokens.length != times.length) revert LengthMismatch();
        for (uint256 i; i < tokens.length; i++) _confirm(tokens[i], prices[i], times[i]);
    }

    function _confirm(address token, uint128 price, uint64 time) private {
        Feed storage f = feeds[token];
        if (f.heartbeat == 0) revert UnknownFeed();
        if (price == 0 || time > block.timestamp || time <= f.updatedAt) revert BadPrice();
        (f.anchor, f.prevAnchor, f.dayAnchor) = (price, price, price);
        (f.anchorAt, f.dayAnchorAt) = (uint64(block.timestamp), uint64(block.timestamp));
        _set(token, f, price, time);
    }

    function _set(address token, Feed storage f, uint128 p, uint64 t) private {
        f.price = p;
        f.updatedAt = t;
        f.round += 1;
        emit PriceSet(token, p, t, f.round, msg.sender);
    }

    // ------------------------------------------------------------------ admin

    /// @notice Start (or retune) mirrors' feeds: a price older than `heartbeat` reads as stale.
    function configure(address[] calldata tokens, uint32 heartbeat) external onlyOwner {
        if (heartbeat == 0) revert BadPrice();
        for (uint256 i; i < tokens.length; i++) {
            feeds[tokens[i]].heartbeat = heartbeat;
            emit FeedConfigured(tokens[i], heartbeat, feedOf[tokens[i]]);
        }
    }

    /// @notice Deploy a configured mirror's AggregatorV3 adapter (once; anyone may pay for it).
    function deployFeed(address token, string calldata description) external returns (address feed) {
        if (feeds[token].heartbeat == 0) revert UnknownFeed();
        feed = feedOf[token];
        if (feed != address(0)) return feed;
        feed = address(new MirrorPriceFeed(this, token, description));
        feedOf[token] = feed;
        emit FeedConfigured(token, feeds[token].heartbeat, feed);
    }

    function setFrozen(address token, bool frozen) external onlyGuardian {
        if (feeds[token].heartbeat == 0) revert UnknownFeed();
        feeds[token].frozen = frozen;
        emit FeedFrozen(token, frozen);
    }

    function setReporter(address r, bool enabled) external onlyOwner {
        reporter[r] = enabled;
        emit ReporterSet(r, enabled);
    }

    /// @notice The guardian can revoke a reporter at once (a leaked key), never add one.
    function revokeReporter(address r) external onlyGuardian {
        reporter[r] = false;
        emit ReporterSet(r, false);
    }

    function setBounds(uint16 maxMoveBps_, uint32 window_, uint16 maxDayMoveBps_) external onlyOwner {
        if (maxMoveBps_ == 0 || maxMoveBps_ > 5000 || window_ == 0 || maxDayMoveBps_ < maxMoveBps_ || maxDayMoveBps_ > 9000) revert BadPrice();
        maxMoveBps = maxMoveBps_;
        window = window_;
        maxDayMoveBps = maxDayMoveBps_;
        emit BoundsSet(maxMoveBps_, window_, maxDayMoveBps_);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert OnlyOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }
}

/// @title MirrorPriceFeed
/// @notice Chainlink AggregatorV3-shaped view of one mirror's MirrorOracle price (8 decimals).
///         `latestRoundData` reverts while the feed is frozen or stale, so a consumer that forgets
///         to check `updatedAt` still can't act on a bad price.
contract MirrorPriceFeed {
    MirrorOracle public immutable oracle;
    address public immutable token;
    string public description;
    uint256 public constant version = 1;

    error StalePrice();

    constructor(MirrorOracle oracle_, address token_, string memory description_) {
        oracle = oracle_;
        token = token_;
        description = description_;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) {
        (uint256 p, uint256 t, bool fresh) = oracle.priceOf(token);
        if (!fresh) revert StalePrice();
        roundId = uint80(oracle.roundOf(token));
        return (roundId, int256(p), t, t, roundId);
    }

    function latestAnswer() external view returns (int256) {
        (uint256 p,, bool fresh) = oracle.priceOf(token);
        if (!fresh) revert StalePrice();
        return int256(p);
    }
}
