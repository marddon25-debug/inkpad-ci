// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

/// @title UniLzRateLimit - per-lane leaky-bucket caps, fixed for ever at construction
/// @notice OUTBOUND: at most `RATE_LIMIT` (local decimals) may leave towards one endpoint id within any `RATE_WINDOW`;
/// the bucket drains linearly, so the cap refills continuously. A send over the cap reverts at the source (nothing moves).
/// INBOUND: at most 2 x `RATE_LIMIT` may arrive from one endpoint id per window. Honest traffic is already capped at 1x by
/// the sender's outbound bucket, so the inbound cap only bites on a burst no honest sender can produce - for instance a
/// message forged by a compromised verifier set. It does not refuse such a message for ever: `lzReceive` reverts, the
/// message stays verified at the endpoint, and anyone can execute it again (EndpointV2.lzReceive is permissionless) once
/// the bucket has room. What it buys is TIME and a bounded loss per window instead of an instant unlimited mint/unlock.
abstract contract UniLzRateLimit {
    struct Bucket {
        uint192 inFlight;
        uint64 last;
    }

    uint256 public immutable RATE_LIMIT;
    uint256 public immutable RATE_WINDOW;

    mapping(uint32 eid => Bucket) internal _out;
    mapping(uint32 eid => Bucket) internal _in;

    error RateLimited(uint32 eid, bool inbound, uint256 available, uint256 wanted);

    constructor(uint256 limit, uint256 window) {
        require(limit > 0 && limit <= type(uint128).max && window > 0 && window <= 30 days, "UniLzRateLimit: params");
        RATE_LIMIT = limit;
        RATE_WINDOW = window;
    }

    function inboundLimit() public view returns (uint256) {
        return RATE_LIMIT * 2;
    }

    /// What can still leave towards `eid` right now.
    function outboundAvailable(uint32 eid) external view returns (uint256) {
        return _room(_out[eid], RATE_LIMIT);
    }

    /// What can still arrive from `eid` right now.
    function inboundAvailable(uint32 eid) external view returns (uint256) {
        return _room(_in[eid], inboundLimit());
    }

    function _room(Bucket memory b, uint256 limit) private view returns (uint256) {
        uint256 f = _drained(b, limit);
        return f >= limit ? 0 : limit - f;
    }

    function _drained(Bucket memory b, uint256 limit) private view returns (uint256) {
        uint256 decay = (block.timestamp - b.last) * limit / RATE_WINDOW;
        return b.inFlight > decay ? b.inFlight - decay : 0;
    }

    function _spend(Bucket storage b, uint256 limit, uint256 amount, uint32 eid, bool inbound) private {
        uint256 f = _drained(b, limit);
        if (f + amount > limit) revert RateLimited(eid, inbound, f >= limit ? 0 : limit - f, amount);
        b.inFlight = uint192(f + amount);
        b.last = uint64(block.timestamp);
    }

    function _spendOut(uint32 eid, uint256 amount) internal {
        _spend(_out[eid], RATE_LIMIT, amount, eid, false);
    }

    function _spendIn(uint32 eid, uint256 amount) internal {
        _spend(_in[eid], inboundLimit(), amount, eid, true);
    }
}
