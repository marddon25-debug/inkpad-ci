// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IQuorum {
    function check(bytes32 digest, bytes calldata sigs) external view returns (bool);
}

/// @title MirrorQuorum
/// @notice The signer set every instant path trusts (owner's call 2026-10-30: "no single signer can breach the safety").
///         A voucher is valid only with `threshold` signatures from DISTINCT members over the same digest: the app
///         server's key and an independent cosigner (its own host, its own key, re-reading the chains itself). So one
///         stolen key, or one broken server, can't mint, deliver, release or sell anything.
///
///         The hub (fast mint), the courier, the vault (fast release) and the sell router call `check`. Changing the
///         set or the threshold waits DELAY in public (applyPending); the guardian (or owner) can only REMOVE a member,
///         at once, which can switch instant paths off but never lets fewer keys sign. A removed member comes back at
///         once only when the owner AND the guardian both ask (`restore`).
contract MirrorQuorum {
    uint256 public constant DELAY = 2 days;
    uint256 public constant MIN_THRESHOLD = 2;
    uint256 public constant MAX_SIGNERS = 5;

    address public owner;
    address public pendingOwner;
    address public guardian;
    address[] internal signers;
    uint256 public threshold;
    mapping(address => bool) public isSigner;

    address[] internal pendingSigners;
    uint256 public pendingThreshold;
    uint256 public pendingAt;
    address public pendingGuardian;
    uint256 public pendingGuardianAt;
    /// @notice Anyone who has been a member (a revoked one can come back at once, but only with TWO keys: below).
    mapping(address => bool) public wasSigner;
    address public restoreByOwner;
    address public restoreByGuardian;

    event SignersSet(address[] signers, uint256 threshold);
    event SignersQueued(address[] signers, uint256 threshold, uint256 at);
    event SignerRevoked(address signer);
    event SignerRestored(address signer);
    event GuardianSet(address guardian);
    event OwnershipTransferred(address indexed from, address indexed to);

    error OnlyOwner();
    error BadSet();
    error NotYet(uint256 at);

    constructor(address owner_, address guardian_, address[] memory signers_, uint256 threshold_) {
        if (owner_ == address(0)) revert OnlyOwner();
        owner = owner_;
        guardian = guardian_;
        _set(signers_, threshold_);
        emit OwnershipTransferred(address(0), owner_);
        emit GuardianSet(guardian_);
    }

    // ------------------------------------------------------------------ verify

    /// @notice True when `sigs` (65-byte signatures, concatenated, signers in strictly increasing address order) carry
    ///         at least `threshold` distinct members' signatures over `digest`.
    function check(bytes32 digest, bytes calldata sigs) external view returns (bool) {
        uint256 t = threshold;
        if (t < MIN_THRESHOLD || sigs.length != t * 65) return false;
        address last;
        for (uint256 i; i < t; i++) {
            (address s, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sigs[i * 65:(i + 1) * 65]);
            if (err != ECDSA.RecoverError.NoError || s <= last || !isSigner[s]) return false;
            last = s;
        }
        return true;
    }

    function members() external view returns (address[] memory) {
        return signers;
    }

    // ------------------------------------------------------------------ admin

    /// @notice Queue a new set (owner). Applies after DELAY via applyPending; anyone can watch it in public.
    function queue(address[] calldata signers_, uint256 threshold_) external {
        if (msg.sender != owner) revert OnlyOwner();
        _validate(signers_, threshold_);
        delete pendingSigners;
        for (uint256 i; i < signers_.length; i++) pendingSigners.push(signers_[i]);
        pendingThreshold = threshold_;
        pendingAt = block.timestamp + DELAY;
        emit SignersQueued(signers_, threshold_, pendingAt);
    }

    function applyPending() external {
        if (pendingAt == 0 || block.timestamp < pendingAt) revert NotYet(pendingAt);
        pendingAt = 0;
        _set(pendingSigners, pendingThreshold);
        delete pendingSigners;
    }

    /// @notice Remove a member at once (guardian or owner). With fewer members than the threshold every voucher fails:
    ///         instant paths stop, nothing else does. Also cancels any queued change.
    function revoke(address signer) external {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyOwner();
        if (!isSigner[signer]) revert BadSet();
        isSigner[signer] = false;
        for (uint256 i; i < signers.length; i++) {
            if (signers[i] == signer) {
                signers[i] = signers[signers.length - 1];
                signers.pop();
                break;
            }
        }
        pendingAt = 0;
        restoreByOwner = address(0); // a revoke also drops any half-made restore
        restoreByGuardian = address(0);
        emit SignerRevoked(signer);
    }

    /// @notice The first guardian at once; replacing it waits DELAY and the current guardian can veto (cancelPending).
    function setGuardian(address g) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (guardian == address(0)) {
            guardian = g;
            emit GuardianSet(g);
            return;
        }
        pendingGuardian = g;
        pendingGuardianAt = block.timestamp + DELAY;
    }

    function applyGuardian() external {
        if (pendingGuardianAt == 0 || block.timestamp < pendingGuardianAt) revert NotYet(pendingGuardianAt);
        pendingGuardianAt = 0;
        guardian = pendingGuardian;
        emit GuardianSet(guardian);
    }

    /// @notice The guardian's veto on anything queued (signer set, guardian change). Audit L-2.
    function cancelPending() external {
        if (msg.sender != guardian) revert OnlyOwner();
        pendingAt = 0;
        pendingGuardianAt = 0;
    }

    function transferOwnership(address to) external {
        if (msg.sender != owner) revert OnlyOwner();
        pendingOwner = to;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert OnlyOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @notice Put a REVOKED member back at once (owner 2026-10-30: a false alarm must not freeze sales for 2 days). Takes
    ///         two keys: the owner and the guardian each call it with the same signer, in either order; one key alone
    ///         only records its half. Only a former member can return (never a new key), and the threshold is unchanged.
    function restore(address signer) external {
        if ((msg.sender != owner && msg.sender != guardian) || owner == guardian) revert OnlyOwner(); // two DIFFERENT keys
        if (!wasSigner[signer] || isSigner[signer] || signers.length >= MAX_SIGNERS) revert BadSet();
        if (msg.sender == owner) restoreByOwner = signer;
        if (msg.sender == guardian) restoreByGuardian = signer;
        if (restoreByOwner != signer || restoreByGuardian != signer) return;
        restoreByOwner = address(0);
        restoreByGuardian = address(0);
        signers.push(signer);
        isSigner[signer] = true;
        emit SignerRestored(signer);
    }

    function _validate(address[] memory s, uint256 t) internal pure {
        if (t < MIN_THRESHOLD || t > s.length || s.length > MAX_SIGNERS) revert BadSet();
        for (uint256 i; i < s.length; i++) {
            if (s[i] == address(0)) revert BadSet();
            for (uint256 j; j < i; j++) if (s[j] == s[i]) revert BadSet();
        }
    }

    function _set(address[] memory s, uint256 t) internal {
        _validate(s, t);
        for (uint256 i; i < signers.length; i++) isSigner[signers[i]] = false;
        delete signers;
        for (uint256 i; i < s.length; i++) {
            signers.push(s[i]);
            isSigner[s[i]] = true;
            wasSigner[s[i]] = true;
        }
        threshold = t;
        emit SignersSet(s, t);
    }
}
