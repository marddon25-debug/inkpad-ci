// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IQuorum} from "./MirrorQuorum.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

interface ICourierHub {
    function fastMintWithRef(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes calldata sig, address ref) external;
    function landed(uint64 depositId) external view returns (bool);
    function listed(address token) external view returns (bool);
    function fastSigner() external view returns (address);
    function mintedOf(uint64 depositId) external view returns (address token, address to, uint128 amount);
}

/// @title MirrorCourier (Arc)
/// @notice Delivers on-demand buys (MirrorBuyRouter on the home chain locks the real stock FOR this contract).
///         The hub's quorum (2+ distinct signers, each checking the chains itself) checks the home-chain transaction (the vault's Deposited to here, and the router's
///         Routed naming the buyer) and signs who a deposit is for. Anyone (UniPad's relayer) submits it:
///         the hub fast-mints the deposit here and it goes straight on to the buyer, in one Arc transaction,
///         with no step for them. Past the hub's fast cap, the CCIP mint lands here ~40 min later and the
///         same voucher delivers it. Each deposit is delivered once, only to the address signed for it.
contract MirrorCourier is ReentrancyGuard {
    using SafeERC20 for IERC20;

    ICourierHub public immutable hub;
    /// @notice Its own signer quorum, fixed (audit 2026-10-30 H-2): switching the hub's instant minting off never strands
    ///         a delivery, and only the 2-of-2 quorum (never the owner alone) can pay a stuck deposit anywhere.
    IQuorum public immutable quorum;
    address public owner;
    mapping(uint64 => bool) public delivered;
    /// @notice A landed deposit nobody can deliver (it reached here without a route buy naming its owner):
    ///         flagged by the owner in public, rescuable after RESCUE_DELAY unless delivered first.
    uint256 public constant RESCUE_DELAY = 7 days;
    mapping(uint64 => uint256) public rescueAt;

    event Delivered(uint64 indexed depositId, address indexed token, address indexed to, uint256 amount, bool fast);
    event RescueFlagged(uint64 indexed depositId, uint256 at);
    event Rescued(uint64 indexed depositId, address token, address to, uint256 amount);

    error BadVoucher();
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

    /// @notice What the signer signs (EIP-191): deposit `depositId` of `amount` `token` is for `to`.
    function digest(address token, uint256 amount, uint64 depositId, address to, address ref) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad courier v1", block.chainid, address(this), token, amount, depositId, to, ref)));
    }

    /// @notice Deliver deposit `depositId` to `to`. With a hub voucher (`hubSig`) it is fast-minted here first
    ///         (the hub's fast fee goes to UniPad, 20% of it to `ref`); without one, the CCIP mint must have landed.
    function deliver(address token, uint256 amount, uint64 depositId, address to, address ref, bytes calldata sig, uint64 deadline, bytes calldata hubSig)
        external
        nonReentrant
    {
        if (delivered[depositId]) revert AlreadyDelivered();
        if (to == address(0) || !quorum.check(digest(token, amount, depositId, to, ref), sig)) revert BadVoucher();
        delivered[depositId] = true;
        if (ref == to) ref = address(0); // never your own referrer
        uint256 out;
        bool fast = hubSig.length > 0;
        if (fast) {
            uint256 b0 = IERC20(token).balanceOf(address(this));
            hub.fastMintWithRef(token, address(this), amount, depositId, deadline, hubSig, ref);
            out = IERC20(token).balanceOf(address(this)) - b0; // the deposit less the hub's fast fee
        } else {
            // only what CCIP minted HERE for this very deposit: never other deliveries' tokens
            (address t, address mt, uint128 a) = hub.mintedOf(depositId);
            if (mt != address(this) || t != token || a != amount) revert NotLanded();
            out = amount;
        }
        IERC20(token).safeTransfer(to, out);
        emit Delivered(depositId, token, to, out, fast);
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

    /// @notice After the public delay, the stuck deposit's own tokens go where the 2-of-2 quorum signs (`sig` over
    ///         rescueDigest): the owner alone can never pick the recipient (audit H-2).
    function rescueDigest(uint64 depositId, address to) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("UniPad courier rescue v1", block.chainid, address(this), depositId, to)));
    }

    function rescue(uint64 depositId, address token, uint256 amount, address to, bytes calldata sig) external nonReentrant {
        if (msg.sender != owner) revert OnlyOwner();
        if (!quorum.check(rescueDigest(depositId, to), sig)) revert BadVoucher();
        uint256 at = rescueAt[depositId];
        if (at == 0 || block.timestamp < at) revert NotYet(at);
        if (delivered[depositId]) revert AlreadyDelivered();
        (address t, address mt, uint128 a) = hub.mintedOf(depositId);
        if (mt != address(this) || t != token || a != amount) revert NotLanded(); // only that deposit's own tokens
        delivered[depositId] = true;
        IERC20(token).safeTransfer(to, amount);
        emit Rescued(depositId, token, to, amount);
    }

    function setOwner(address o) external {
        if (msg.sender != owner || o == address(0)) revert OnlyOwner();
        owner = o;
    }
}
