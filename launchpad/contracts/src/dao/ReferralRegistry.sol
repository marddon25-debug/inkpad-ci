// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title ReferralRegistry
/// @notice Who referred whom, on-chain and permanent. `FeeRouter` reads `referrerOf(trader)`
/// on every collected fee and pays the referrer's slice to whoever is bound here.
///
/// Rules (same as the off-chain programme it replaces, see REFERRALS.md):
///  • First binding wins and is permanent - there is no re-binding and no admin override.
///  • Only the TRADER can create their own binding: directly, or by signing an EIP-712
///    message that anyone (the app's relayer) may submit. Trade hashes are public, so a
///    binding that did not need the trader's consent could be planted by a stranger.
///  • No self-referral and no 2-cycles (A refers B, B refers A). Longer cycles are harmless:
///    payouts are ONE level deep, so a cycle cannot compound anything.
///
/// Self-referral through a second wallet is NOT preventable on-chain and does not need to
/// be: the referrer's slice is carved out of a fee the trader already paid, so a sybil
/// referrer just turns the fee into a 10% rebate. That bound is enforced by FeeRouter.
contract ReferralRegistry is EIP712 {
    bytes32 public constant BIND_TYPEHASH = keccak256("Bind(address trader,address referrer,uint256 deadline)");

    mapping(address => address) public referrerOf;
    mapping(address => uint256) public referredCount;

    event Bound(address indexed trader, address indexed referrer);

    error AlreadyBound();
    error SelfReferral();
    error Cycle();
    error Zero();
    error Expired();
    error BadSignature();

    constructor() EIP712("Pad Referrals", "1") {}

    function bind(address referrer) external {
        _bind(msg.sender, referrer);
    }

    /// Relayed binding. `signature` may be an EOA signature or an ERC-1271 smart-wallet one.
    function bindFor(address trader, address referrer, uint256 deadline, bytes calldata signature) external {
        if (block.timestamp > deadline) revert Expired();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(BIND_TYPEHASH, trader, referrer, deadline)));
        if (!SignatureChecker.isValidSignatureNow(trader, digest, signature)) revert BadSignature();
        _bind(trader, referrer);
    }

    function _bind(address trader, address referrer) internal {
        if (referrer == address(0) || trader == address(0)) revert Zero();
        if (referrer == trader) revert SelfReferral();
        if (referrerOf[trader] != address(0)) revert AlreadyBound();
        if (referrerOf[referrer] == trader) revert Cycle();
        referrerOf[trader] = referrer;
        unchecked {
            ++referredCount[referrer];
        }
        emit Bound(trader, referrer);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
