// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RateLimit
/// @notice A token bucket that bounds how much can move per window, whatever the caller proves.
///         Mirrors use it on every path that creates value out of a cross-chain message (a mint on
///         Arc, a release from a vault), so even a forged message (a compromised lane or DON) can
///         only move `capacity` now plus `rate` per second after that. A message over the limit
///         reverts and stays re-executable in CCIP, so nothing is lost: it lands once the bucket refills.
///
///         Tightening applies at once. Loosening waits `DELAY`, in public, so a stolen owner key
///         can't open the bucket and drain it in the same block: the guardian sees the queued change
///         and pauses first.
library RateLimit {
    uint256 internal constant DELAY = 2 days;

    struct Bucket {
        uint128 capacity; // most that can move at once
        uint128 tokens; // available now (as of `last`)
        uint96 rate; // refill per second
        uint64 last;
        bool set;
        // a queued loosening
        uint128 pendingCapacity;
        uint96 pendingRate;
        uint64 pendingAt;
    }

    error RateLimited(uint256 available);
    error NoPendingLimit();
    error NotYet(uint64 at);
    error NotTighter();

    function available(Bucket storage b) internal view returns (uint256) {
        if (!b.set) return 0;
        uint256 t = uint256(b.tokens) + (block.timestamp - b.last) * uint256(b.rate);
        return t > b.capacity ? b.capacity : t;
    }

    /// @dev An unset bucket allows nothing (fail closed).
    function consume(Bucket storage b, uint256 amount) internal {
        uint256 a = available(b);
        if (amount > a) revert RateLimited(a);
        b.tokens = uint128(a - amount);
        b.last = uint64(block.timestamp);
    }

    /// @notice The first setting applies at once (nothing could move before it). Afterwards a change
    ///         that lowers both parts applies at once; anything else is queued for DELAY.
    /// @return applied whether it took effect now
    function configure(Bucket storage b, uint128 capacity, uint96 rate) internal returns (bool applied) {
        if (!b.set || (capacity <= b.capacity && rate <= b.rate)) {
            _apply(b, capacity, rate);
            return true;
        }
        b.pendingCapacity = capacity;
        b.pendingRate = rate;
        b.pendingAt = uint64(block.timestamp + DELAY);
        return false;
    }

    /// @notice Tighten only (the guardian's lever): both parts must not rise. Drops any queued loosening.
    function tighten(Bucket storage b, uint128 capacity, uint96 rate) internal {
        if (!b.set || capacity > b.capacity || rate > b.rate) revert NotTighter();
        _apply(b, capacity, rate);
    }

    function applyPending(Bucket storage b) internal returns (uint128 capacity, uint96 rate) {
        if (b.pendingAt == 0) revert NoPendingLimit();
        if (block.timestamp < b.pendingAt) revert NotYet(b.pendingAt);
        (capacity, rate) = (b.pendingCapacity, b.pendingRate);
        _apply(b, capacity, rate);
    }

    function _apply(Bucket storage b, uint128 capacity, uint96 rate) private {
        uint256 a = b.set ? available(b) : capacity; // a new bucket starts full
        b.tokens = uint128(a > capacity ? capacity : a);
        b.last = uint64(block.timestamp);
        b.capacity = capacity;
        b.rate = rate;
        b.set = true;
        b.pendingCapacity = 0;
        b.pendingRate = 0;
        b.pendingAt = 0;
    }
}
