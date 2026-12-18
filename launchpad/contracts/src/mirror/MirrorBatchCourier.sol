// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IQuorum} from "./MirrorQuorum.sol";
import {ICourierHub} from "./MirrorCourier.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title MirrorBatchCourier (Arc), the v6 courier
/// @notice MirrorQueueRouter on Robinhood Chain locks the stock of every buy it runs in one transaction as ONE vault
///         deposit to this contract (one CCIP message instead of one per buy). This splits that deposit back into its
///         buys: the hub's quorum (2+ distinct signers, each reading the router's `Executed` events itself) signs the
///         deposit's legs (buyer, amount, referrer), the hub fast-mints the whole deposit here and every leg goes on to
///         its buyer in the same Arc transaction. Past the hub's fast cap, the CCIP mint lands here ~40 min later and
///         the same voucher delivers it. A deposit is delivered once, its legs summing exactly to it.
///
///         A buyer the Uni token refuses (frozen by the hub) doesn't block the others: their share is held here for
///         them to claim once allowed. The owner can only flag a deposit nobody can deliver for rescue, after which
///         the QUORUM (never the owner alone) names where it goes, 7 days later.
contract MirrorBatchCourier is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_LEGS = 32;
    uint256 public constant RESCUE_DELAY = 7 days;

    ICourierHub public immutable hub;
    IQuorum public immutable quorum;
    address public owner;

    struct Leg {
        uint64 buyId; // the router's queue id (for the record; the signers check it)
        address to;
        address ref;
        uint256 amount; // raw stock units of the deposit this leg bought
    }

    mapping(uint64 => bool) public delivered;
    mapping(address => mapping(address => uint256)) public held; // token => buyer => share the token refused to move
    mapping(uint64 => uint256) public rescueAt;

    event Delivered(uint64 indexed depositId, uint64 indexed buyId, address indexed to, address token, uint256 amount, bool fast);
    event BatchDelivered(uint64 indexed depositId, address indexed token, uint256 total, uint256 out, uint256 legs, bool fast);
    event Held(address indexed token, address indexed to, uint256 amount);
    event Claimed(address indexed token, address indexed to, uint256 amount);
    event RescueFlagged(uint64 indexed depositId, uint256 at);
    event Rescued(uint64 indexed depositId, address token, address to, uint256 amount);

    error BadVoucher();
    error BadLegs();
    error AlreadyDelivered();
    error NotLanded();
    error OnlyOwner();
    error NotYet(uint256 at);

    constructor(address hub_, address quorum_, address owner_) {
        if (hub_ == address(0) || quorum_ == address(0) || owner_ == address(0)) revert OnlyOwner();
        hub = ICourierHub(hub_);
        quorum = IQuorum(quorum_);
        owner = owner_;
    }

    /// @notice What the quorum signs (EIP-191): deposit `depositId` of `total` `token` is these legs.
    function digest(address token, uint64 depositId, uint256 total, Leg[] calldata legs) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            keccak256(abi.encode("UniPad batch courier v1", block.chainid, address(this), token, depositId, total, keccak256(abi.encode(legs))))
        );
    }

    /// @notice Deliver deposit `depositId` to its legs. With a hub voucher (`hubSig`) it is fast-minted here first (the
    ///         hub's instant fee, if any, comes off every leg pro rata); without one, the CCIP mint must have landed.
    function deliver(address token, uint64 depositId, uint256 total, Leg[] calldata legs, bytes calldata sig, uint64 deadline, bytes calldata hubSig)
        external
        nonReentrant
    {
        if (delivered[depositId]) revert AlreadyDelivered();
        uint256 n = legs.length;
        if (n == 0 || n > MAX_LEGS) revert BadLegs();
        uint256 sum;
        for (uint256 i; i < n; i++) {
            if (legs[i].to == address(0) || legs[i].amount == 0) revert BadLegs();
            sum += legs[i].amount;
        }
        if (sum != total) revert BadLegs();
        if (!quorum.check(digest(token, depositId, total, legs), sig)) revert BadVoucher();
        delivered[depositId] = true;
        uint256 out;
        bool fast = hubSig.length > 0;
        if (fast) {
            // one referrer per hub mint: the legs' own when they share one, else none
            address ref = legs[0].ref;
            for (uint256 i = 1; i < n && ref != address(0); i++) if (legs[i].ref != ref) ref = address(0);
            if (n == 1 && ref == legs[0].to) ref = address(0); // never your own referrer
            uint256 b0 = IERC20(token).balanceOf(address(this));
            hub.fastMintWithRef(token, address(this), total, depositId, deadline, hubSig, ref);
            out = IERC20(token).balanceOf(address(this)) - b0; // the deposit less the hub's instant fee
        } else {
            // only what CCIP minted HERE for this very deposit: never other deliveries' tokens
            (address t, address mt, uint128 a) = hub.mintedOf(depositId);
            if (mt != address(this) || t != token || a != total) revert NotLanded();
            out = total;
        }
        uint256 paid;
        for (uint256 i; i < n; i++) {
            uint256 share = i + 1 == n ? out - paid : (legs[i].amount * out) / total;
            paid += share;
            _pay(token, legs[i].to, share);
            emit Delivered(depositId, legs[i].buyId, legs[i].to, token, share, fast);
        }
        emit BatchDelivered(depositId, token, total, out, n, fast);
    }

    /// @dev A transfer the token refuses (the buyer is frozen) is held for them instead of failing everyone's delivery.
    function _pay(address token, address to, uint256 amount) internal {
        try IERC20(token).transfer(to, amount) returns (bool ok) {
            if (ok) return;
        } catch {}
        held[token][to] += amount;
        emit Held(token, to, amount);
    }

    /// @notice A held share, to its buyer (anyone may trigger it; it only ever goes to them).
    function claim(address token, address to) external nonReentrant {
        uint256 a = held[token][to];
        held[token][to] = 0;
        IERC20(token).safeTransfer(to, a);
        emit Claimed(token, to, a);
    }

    /// @notice Flag a landed, undelivered deposit for rescue (owner). Delivering it in the meantime cancels it.
    function flagRescue(uint64 depositId) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (delivered[depositId]) revert AlreadyDelivered();
        (, address mt,) = hub.mintedOf(depositId);
        if (mt != address(this)) revert NotLanded();
        rescueAt[depositId] = block.timestamp + RESCUE_DELAY;
        emit RescueFlagged(depositId, rescueAt[depositId]);
    }

    function rescueDigest(uint64 depositId, address to) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad batch courier rescue v1", block.chainid, address(this), depositId, to)));
    }

    /// @notice After the public delay, a stuck deposit's own tokens go where the 2-of-2 quorum signs.
    function rescue(uint64 depositId, address token, uint256 amount, address to, bytes calldata sig) external nonReentrant {
        if (msg.sender != owner) revert OnlyOwner();
        if (!quorum.check(rescueDigest(depositId, to), sig)) revert BadVoucher();
        uint256 at = rescueAt[depositId];
        if (at == 0 || block.timestamp < at) revert NotYet(at);
        if (delivered[depositId]) revert AlreadyDelivered();
        (address t, address mt, uint128 a) = hub.mintedOf(depositId);
        if (mt != address(this) || t != token || a != amount) revert NotLanded();
        delivered[depositId] = true;
        IERC20(token).safeTransfer(to, amount);
        emit Rescued(depositId, token, to, amount);
    }

    function setOwner(address o) external {
        if (msg.sender != owner || o == address(0)) revert OnlyOwner();
        owner = o;
    }
}
