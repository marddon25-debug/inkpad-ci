// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

interface IEpochVeto {
    function veto(uint256 id, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount) external;
    function setRoles(address poster, address guardian) external;
}

/// @title Guardian
/// @notice The ONLY holder of the timelock's CANCELLER role besides the governor, and the
/// EpochDistributor's guardian. A multisig (`signer`) acts through it. It exists so the
/// guardian's power has two limits a raw multisig role would not:
///
///  1. IT EXPIRES. Cancelling queued DAO proposals works until `sunset` and never after - a
///     bootstrap safety net against a cheap governance takeover while staked supply is thin,
///     not a permanent veto over the community.
///  2. IT CANNOT PROTECT ITSELF. `cancel` takes the full batch (not just its id), recomputes
///     the id, and refuses any batch that would remove or replace the guardian: revoking this
///     contract's CANCELLER role, calling this contract, or re-pointing the EpochDistributor's
///     roles. So the DAO can always fire the guardian, and the guardian cannot stop it.
///
/// Epoch vetoes do NOT expire: the 24-hour challenge window is the only check on a bad Merkle
/// root, and the DAO (through the timelock) is too slow to use it. The DAO replaces the signer
/// with `setSigner` or the whole guardian with `EpochDistributor.setRoles`, neither of which
/// this contract can cancel.
contract Guardian {
    TimelockController public immutable timelock;
    IEpochVeto public immutable epochs;
    uint64 public immutable sunset;
    address public signer;

    event SignerSet(address signer);

    error NotSigner();
    error NotTimelock();
    error Expired();
    error SelfProtection();

    constructor(TimelockController timelock_, IEpochVeto epochs_, address signer_, uint64 sunset_) {
        timelock = timelock_;
        epochs = epochs_;
        signer = signer_;
        sunset = sunset_;
    }

    modifier onlySigner() {
        if (msg.sender != signer) revert NotSigner();
        _;
    }

    /// Cancel a queued timelock batch (a governor proposal is always queued as a batch).
    function cancel(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) external onlySigner {
        if (block.timestamp >= sunset) revert Expired();
        for (uint256 i; i < targets.length; ++i) {
            if (_touchesGuardian(targets[i], payloads[i])) revert SelfProtection();
        }
        timelock.cancel(timelock.hashOperationBatch(targets, values, payloads, predecessor, salt));
    }

    function vetoEpoch(uint256 id, address[] calldata tokens, uint256[] calldata amounts, uint256 airdropAmount)
        external
        onlySigner
    {
        epochs.veto(id, tokens, amounts, airdropAmount);
    }

    function setSigner(address s) external {
        if (msg.sender != address(timelock)) revert NotTimelock();
        signer = s;
        emit SignerSet(s);
    }

    function _touchesGuardian(address target, bytes calldata payload) internal view returns (bool) {
        if (target == address(this)) return true;
        if (payload.length < 4) return false;
        bytes4 sel = bytes4(payload[:4]);
        if (target == address(epochs) && sel == IEpochVeto.setRoles.selector) return true;
        if (target == address(timelock) && sel == AccessControl.revokeRole.selector) {
            (bytes32 role, address account) = abi.decode(payload[4:], (bytes32, address));
            if (role == timelock.CANCELLER_ROLE() && account == address(this)) return true;
        }
        return false;
    }
}
