// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SN_DOMAIN, IHypMailboxLike, IInterchainSecurityModuleLike} from "./lib/Types.sol";

interface IRouteKeepers {
    function keeper(address) external view returns (bool);
}

/// @title SStockGuardIsm: the Robinhood ISM of every route-B collateral router and of RhStockRoute (design §5.4)
/// @notice A ROUTING ISM that always routes to the mailbox's default ISM, so Hyperlane keeps maintaining the Starknet
///         validator set, and that adds only restrictions on top of it:
///           - a pause with an expiry (at most MAX_PAUSE per call; a pause never shortens a running one);
///           - origin must be Starknet and the recipient one of our registered collateral routers or RhStockRoute;
///           - a per-router token bucket on the warp amount (linear refill over `window`). A router's hourly capacity
///             is ONE number (what `tighten` / `queueLoosen` set); the owner may reserve a share of it for sales
///             (`setSaleShare`): that part is used only by a release a keeper announced through RhStockRoute
///             (`expect`, keeper-only there; an announcement never expires, so a sale whose release lands late is
///             never locked out of the reserve: audit round 2 H-1; the guardian or owner can void every announcement
///             made so far with `voidExpected`, audit round 3 R3-1), or by ANY release once no keeper has announced
///             anything for KEEPERLESS (the reserve then opens to everyone, so no sale depends on the owner key for
///             ever). Everything else draws on the rest. The two parts always add up to the
///             capacity, so the cap on what can leave a router per window is the same with or without a reserve, and a
///             holder who cycles the same stock (release, lock again, release ...) can only empty the public part
///             (audit 2026-12-11 M-1 / Starknet M1). Locking stock again never gives room back: a forger could
///             otherwise mint unbacked S- without limit (docs/audit/STOCKS_AUDIT_EVM.md, "Fix status", M-1).
///         Tightening a bucket is instant; loosening waits LOOSEN_DELAY and the guardian can cancel it. No key here can
///         change what the message is verified against (always `MAILBOX.defaultIsm()`), so no UniPad key can release
///         collateral. Over the limit or paused, `verify` is false, `process` reverts and the message simply waits.
contract SStockGuardIsm {
    /// IInterchainSecurityModule.Types.ROUTING
    uint8 public constant moduleType = 1;
    uint32 public constant SN = SN_DOMAIN;
    /// Hyperlane message layout: version 1 | nonce 4 | origin 4 | sender 32 | destination 4 | recipient 32 | body
    uint256 private constant ORIGIN_OFFSET = 5;
    uint256 private constant RECIPIENT_OFFSET = 45;
    uint256 private constant BODY_OFFSET = 77;
    /// TokenMessage body: recipient 32 | amount 32 | metadata
    uint256 private constant AMOUNT_OFFSET = BODY_OFFSET + 32;
    uint64 public constant MIN_WINDOW = 1 minutes;
    uint64 public constant MAX_WINDOW = 30 days;
    /// No announcement (`expect`) for this long = no keeper: the sale reserve answers to every release (audit round 2
    /// H-1). Only the split between the two parts changes; the total per window is the same.
    uint64 public constant KEEPERLESS = 7 days;

    address public immutable MAILBOX;
    /// RhStockRoute, the only caller of `registerRouter` and the only non-router recipient allowed.
    address public immutable FACTORY;
    uint64 public immutable MAX_PAUSE;
    uint64 public immutable LOOSEN_DELAY;

    address public owner;
    address public pendingOwner;
    address public guardian;
    /// Watchdog hot key: may only pause.
    address public pauser;
    uint64 public pausedUntil;

    struct Bucket {
        uint128 capacity;
        uint128 level;
        uint64 window;
        uint64 updated;
    }

    struct Pending {
        uint128 capacity;
        uint64 window;
        uint64 notBefore;
    }

    mapping(address router => bool) public registered;
    /// the public part of a router's capacity (all of it while its sale share is 0)
    mapping(address router => Bucket) public bucket;
    /// the part reserved for announced sales; capacity = total * saleShareBps / 10_000
    mapping(address router => Bucket) public saleBucket;
    mapping(address router => uint16) public saleShareBps;
    /// keccak256(router, recipient, amount) => when a keeper announced this release (0 = not announced). One use; it
    ///         does not expire (audit round 2 H-1: an expiring announcement stranded a late release above the public part).
    mapping(bytes32 => uint64) public expectedAt;
    /// Last `expect` (or deploy). KEEPERLESS after it, the sale reserve opens to every release.
    uint64 public lastExpect;
    /// Announcements made at or before this time are void (audit round 3 R3-1: a keeper key that leaked once could
    ///         otherwise bank announcements for made-up orders and keep emptying the reserve after its removal). Set by
    ///         `voidExpected`; 0 = nothing voided. An honest announcement voided with them is simply made again by a
    ///         current keeper (any later second counts), so a void never strands a sale.
    uint64 public expectFloor;
    mapping(address router => Pending) public pending;

    event Paused(uint64 until);
    event Unpaused();
    event Consumed(address indexed router, uint256 amount, uint256 left);
    event ConsumedSale(address indexed router, uint256 amount, uint256 left);
    event Expected(address indexed router, address indexed recipient, uint256 amount);
    event ExpectedVoided(uint64 floor);
    event SaleShareSet(address indexed router, uint16 bps);
    event RouterRegistered(address indexed router, uint128 capacity, uint64 window);
    event Tightened(address indexed router, uint128 capacity);
    event LoosenQueued(address indexed router, uint128 capacity, uint64 window, uint64 notBefore);
    event LoosenApplied(address indexed router, uint128 capacity, uint64 window);
    event LoosenCancelled(address indexed router);
    event GuardianSet(address guardian);
    event PauserSet(address pauser);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error OnlyMailbox();
    error Unauthorized();
    error BadConfig();
    error WrongOrigin();
    error AlreadyRegistered();
    error NotRegistered();
    error NotTighter();
    error NoPending();
    error TooEarly();
    error PauseTooLong();

    /// @dev Deployed by RhStockRoute's constructor: FACTORY = msg.sender, so the two can never disagree.
    constructor(address mailbox, address owner_, address guardian_, address pauser_, uint64 maxPause, uint64 loosenDelay) {
        if (mailbox.code.length == 0 || owner_ == address(0) || guardian_ == address(0)) revert BadConfig();
        if (owner_ == guardian_) revert BadConfig(); // audit L-3
        if (pauser_ != address(0) && (pauser_ == owner_ || pauser_ == guardian_)) revert BadConfig(); // round 2 L-5
        if (maxPause == 0 || maxPause > 30 days || loosenDelay == 0 || loosenDelay > 30 days) revert BadConfig();
        MAILBOX = mailbox;
        FACTORY = msg.sender;
        MAX_PAUSE = maxPause;
        LOOSEN_DELAY = loosenDelay;
        owner = owner_;
        guardian = guardian_;
        pauser = pauser_;
        lastExpect = uint64(block.timestamp);
        emit OwnershipTransferred(address(0), owner_);
        emit GuardianSet(guardian_);
        emit PauserSet(pauser_);
    }

    // ───────────────────────────── ISM ─────────────────────────────

    /// @notice Always the mailbox's current default ISM; reverts for any origin but Starknet.
    function route(bytes calldata message) public view returns (address) {
        if (message.length < BODY_OFFSET || _origin(message) != SN) revert WrongOrigin();
        return IHypMailboxLike(MAILBOX).defaultIsm();
    }

    /// @notice Mailbox only (anyone else could drain buckets). Our restrictions first, then the default ISM.
    function verify(bytes calldata metadata, bytes calldata message) external returns (bool) {
        if (msg.sender != MAILBOX) revert OnlyMailbox();
        if (block.timestamp < pausedUntil) return false;
        if (message.length < BODY_OFFSET || _origin(message) != SN) return false;
        address r = address(uint160(uint256(bytes32(message[RECIPIENT_OFFSET:BODY_OFFSET]))));
        if (registered[r]) {
            if (message.length < AMOUNT_OFFSET + 32) return false;
            uint256 amount = uint256(bytes32(message[AMOUNT_OFFSET:AMOUNT_OFFSET + 32]));
            Bucket storage b = bucket[r];
            _refill(b);
            // an announced sale release (whenever it lands: round 2 H-1) draws on the reserve first; with no keeper for
            // KEEPERLESS, every release may
            bytes32 k = keccak256(abi.encode(r, bytes32(message[BODY_OFFSET:AMOUNT_OFFSET]), amount));
            uint64 at = expectedAt[k];
            if (at <= expectFloor) at = 0; // voided (R3-1); also covers "never announced" (at == 0)
            uint256 fromSale;
            Bucket storage s = saleBucket[r];
            if (at != 0 || block.timestamp > uint256(lastExpect) + KEEPERLESS) {
                _refill(s);
                fromSale = amount < s.level ? amount : s.level;
            }
            if (amount - fromSale > b.level) return false;
            if (at != 0) delete expectedAt[k]; // a voided leftover stays, void for ever (the floor only rises)
            if (fromSale != 0) {
                s.level -= uint128(fromSale);
                emit ConsumedSale(r, fromSale, s.level);
            }
            b.level -= uint128(amount - fromSale);
            emit Consumed(r, amount - fromSale, b.level);
        } else if (r != FACTORY) {
            return false;
        }
        // a later revert in `process` (the default ISM, the recipient's handle) reverts the consumption with it
        return IInterchainSecurityModuleLike(IHypMailboxLike(MAILBOX).defaultIsm()).verify(metadata, message);
    }

    /// @notice What `router` may release right now to anyone (the public part).
    function available(address router) external view returns (uint256) {
        Bucket memory b = bucket[router];
        if (b.window == 0) return 0;
        return _level(b);
    }

    /// @notice What is left of the sale reserve right now. An announced sale (or any release, once `reserveOpen`) may
    ///         use this plus `available`.
    function availableSale(address router) external view returns (uint256) {
        Bucket memory b = saleBucket[router];
        if (b.window == 0) return 0;
        return _level(b);
    }

    /// @notice A router's whole capacity per window (public part + sale reserve): the cap on what can leave it.
    function capacityOf(address router) public view returns (uint256) {
        return uint256(bucket[router].capacity) + saleBucket[router].capacity;
    }

    /// @notice True once no keeper has announced anything for KEEPERLESS: every release may use the sale reserve.
    function reserveOpen() external view returns (bool) {
        return block.timestamp > uint256(lastExpect) + KEEPERLESS;
    }

    /// @notice True when a release of exactly `amount` from `router` to `recipient` is announced and not voided: it may
    ///         use the sale reserve. The web keeper reads this (not `expectedAt` alone) to know whether to announce again.
    function isExpected(address router, address recipient, uint256 amount) external view returns (bool) {
        uint64 at = expectedAt[keccak256(abi.encode(router, bytes32(uint256(uint160(recipient))), amount))];
        return at != 0 && at > expectFloor;
    }

    function paused() external view returns (bool) {
        return block.timestamp < pausedUntil;
    }

    // ───────────────────────────── factory ─────────────────────────────

    /// @notice RhStockRoute registers each collateral router once, when it deploys it.
    function registerRouter(address router, uint128 capacity, uint64 window) external {
        if (msg.sender != FACTORY) revert Unauthorized();
        if (registered[router]) revert AlreadyRegistered();
        if (window < MIN_WINDOW || window > MAX_WINDOW) revert BadConfig();
        registered[router] = true;
        bucket[router] = Bucket(capacity, capacity, window, uint64(block.timestamp));
        saleBucket[router] = Bucket(0, 0, window, uint64(block.timestamp));
        emit RouterRegistered(router, capacity, window);
    }

    /// @notice RhStockRoute (for a keeper, for a sell order, before or after its deadline): the release of exactly
    ///         `amount` to `recipient` (the order's sell box) may use the sale reserve, whenever it lands. One use; it
    ///         only chooses WHICH part of the router's capacity the release draws on, never how much can leave in total.
    ///         Every call is also the keepers' heartbeat (`lastExpect`).
    function expect(address router, address recipient, uint256 amount) external {
        if (msg.sender != FACTORY) revert Unauthorized();
        if (!registered[router]) revert NotRegistered();
        expectedAt[keccak256(abi.encode(router, bytes32(uint256(uint160(recipient))), amount))] = uint64(block.timestamp);
        lastExpect = uint64(block.timestamp);
        emit Expected(router, recipient, amount);
    }

    // ───────────────────────────── guardian / pauser / owner ─────────────────────────────

    /// @notice Guardian or owner: void every announcement made so far (audit round 3 R3-1). Use it after a keeper key
    ///         is switched off as suspected: whatever that key banked can no longer reach the sale reserve. It moves
    ///         nothing and blocks nothing: a release that loses its announcement still draws on the public part, and a
    ///         current keeper announces honest in-flight sales again (from the next second on; an announcement in the
    ///         same second as the void is void too). `lastExpect` is not touched, so the reserve does not open early.
    function voidExpected() external {
        if (msg.sender != owner && msg.sender != guardian) revert Unauthorized();
        expectFloor = uint64(block.timestamp);
        emit ExpectedVoided(expectFloor);
    }

    /// @notice Pause until `until` (at most MAX_PAUSE from now). Never shortens a running pause.
    function pause(uint64 until) external {
        if (msg.sender != guardian && msg.sender != pauser && msg.sender != owner) revert Unauthorized();
        if (until <= block.timestamp) revert BadConfig();
        if (until > block.timestamp + MAX_PAUSE) revert PauseTooLong();
        if (until > pausedUntil) pausedUntil = until;
        emit Paused(pausedUntil);
    }

    function unpause() external {
        if (msg.sender != guardian && msg.sender != owner) revert Unauthorized();
        pausedUntil = 0;
        emit Unpaused();
    }

    /// @notice Lower a router's capacity now. Also cancels any queued loosen (the guardian has the last word).
    function tighten(address router, uint128 capacity) external {
        if (msg.sender != guardian && msg.sender != owner) revert Unauthorized();
        if (!registered[router]) revert NotRegistered();
        if (capacity > capacityOf(router)) revert NotTighter();
        _resize(router, capacity, bucket[router].window, saleShareBps[router], false);
        if (pending[router].notBefore != 0) {
            delete pending[router];
            emit LoosenCancelled(router);
        }
        emit Tightened(router, capacity);
    }

    /// @notice Owner: any new capacity/window, applied by anyone after LOOSEN_DELAY unless cancelled.
    function queueLoosen(address router, uint128 capacity, uint64 window) external {
        if (msg.sender != owner) revert Unauthorized();
        if (!registered[router]) revert NotRegistered();
        if (window < MIN_WINDOW || window > MAX_WINDOW) revert BadConfig();
        uint64 nb = uint64(block.timestamp) + LOOSEN_DELAY;
        pending[router] = Pending(capacity, window, nb);
        emit LoosenQueued(router, capacity, window, nb);
    }

    function applyLoosen(address router) external {
        Pending memory p = pending[router];
        if (p.notBefore == 0) revert NoPending();
        if (block.timestamp < p.notBefore) revert TooEarly();
        delete pending[router];
        _resize(router, p.capacity, p.window, saleShareBps[router], false);
        emit LoosenApplied(router, p.capacity, p.window);
    }

    /// @notice Owner: the share of `router`'s capacity reserved for announced sales (0 = none, 10_000 = all). Instant:
    ///         it moves room between the two parts and never adds any (the levels are re-split from their sum).
    function setSaleShare(address router, uint16 bps) external {
        if (msg.sender != owner) revert Unauthorized();
        if (!registered[router]) revert NotRegistered();
        if (bps > 10_000) revert BadConfig();
        saleShareBps[router] = bps;
        _resize(router, uint128(capacityOf(router)), bucket[router].window, bps, true);
        emit SaleShareSet(router, bps);
    }

    function cancelLoosen(address router) external {
        if (msg.sender != guardian && msg.sender != owner) revert Unauthorized();
        if (pending[router].notBefore == 0) revert NoPending();
        delete pending[router];
        emit LoosenCancelled(router);
    }

    function setGuardian(address g) external {
        if (msg.sender != owner) revert Unauthorized();
        if (g == address(0) || g == owner || g == pauser) revert BadConfig(); // audit L-3, round 2 L-5
        guardian = g;
        emit GuardianSet(g);
    }

    /// @notice Owner sets the pauser; the guardian may only revoke it (a leaked watchdog key). The pauser is its own key:
    ///         never the owner, the guardian or a keeper of the route (round 2 L-5).
    function setPauser(address p) external {
        if (msg.sender != owner && !(msg.sender == guardian && p == address(0))) revert Unauthorized();
        if (p != address(0) && (p == owner || p == guardian || IRouteKeepers(FACTORY).keeper(p))) revert BadConfig();
        pauser = p;
        emit PauserSet(p);
    }

    function transferOwnership(address to) external {
        if (msg.sender != owner) revert Unauthorized();
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert Unauthorized();
        if (msg.sender == guardian || msg.sender == pauser) revert BadConfig(); // audit L-3, round 2 L-5
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev Credits the time so far at the old rate, then sets the two parts of `total` (sale = total * bps / 10_000).
    ///      `resplit`: share the two levels' SUM by the new share (a share change); otherwise each level is only cut to
    ///      its new capacity. Neither ever raises the sum of the levels.
    function _resize(address router, uint128 total, uint64 window, uint16 bps, bool resplit) private {
        Bucket storage b = bucket[router];
        Bucket storage s = saleBucket[router];
        _refill(b);
        _refill(s);
        uint128 sc = uint128(uint256(total) * bps / 10_000);
        uint128 pc = total - sc;
        if (resplit) {
            uint256 sum = uint256(b.level) + s.level;
            uint256 sl = sum * bps / 10_000;
            if (sl > sc) sl = sc;
            s.level = uint128(sl);
            b.level = uint128(sum - sl);
        }
        (b.capacity, s.capacity, b.window, s.window) = (pc, sc, window, window);
        if (b.level > pc) b.level = pc;
        if (s.level > sc) s.level = sc;
    }

    function _origin(bytes calldata message) private pure returns (uint32) {
        return uint32(bytes4(message[ORIGIN_OFFSET:ORIGIN_OFFSET + 4]));
    }

    /// @dev Linear refill. Credits only whole units and moves `updated` only when it credits something, so frequent
    ///      calls never round the refill away (they can only under-credit, never over-credit).
    function _level(Bucket memory b) private view returns (uint256) {
        uint256 elapsed = block.timestamp - b.updated;
        uint256 lvl = uint256(b.level) + elapsed * b.capacity / b.window;
        return lvl > b.capacity ? b.capacity : lvl;
    }

    function _refill(Bucket storage b) private {
        if (b.level >= b.capacity) {
            b.updated = uint64(block.timestamp);
            return;
        }
        uint256 add = (block.timestamp - b.updated) * b.capacity / b.window;
        if (add == 0) return;
        uint256 lvl = uint256(b.level) + add;
        b.level = uint128(lvl > b.capacity ? b.capacity : lvl);
        b.updated = uint64(block.timestamp);
    }
}
