// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Launchpad} from "../Launchpad.sol";
import {PoolSnapper} from "../PoolSnapper.sol";
import {TimelockLocker} from "../TimelockLocker.sol";
import {PadSplitKit} from "../lib/PadSplitKit.sol";

/// @title LaunchpadSplit - `Launchpad` for a chain whose block cannot hold its constructor (DogeOS: 10M gas).
///
/// The same pad, deployed in TWO transactions instead of one:
///   1. this constructor: everything `Launchpad`'s does except creating the three children. It records the
///      addresses they will have instead (this contract's CREATE nonces 1, 2, 3), so `snapper` and `locker`
///      stay immutables and every hot path is byte-for-byte the standard pad's.
///   2. `finish()`: the pad's admin has the linked `PadSplitKit` create the three children AS the pad and
///      check they landed on the recorded addresses.
/// Between the two every launch reverts (the children hold no code), so there is no half-built state to use.
/// See `PadSplitKit` for why that holds and why `finish` can only ever succeed once.
contract LaunchpadSplit is Launchpad {
    /// The creator's share of LP fees the locker is built with. Kept here because `finish` runs after the
    /// constructor's arguments are gone, and it must not become something the caller picks.
    uint16 internal immutable CREATOR_LP_FEE_BPS;

    constructor(
        address factory_,
        address base_,
        address feeRecipient_,
        uint16 tradeFeeBps_,
        uint256 creationFee_,
        uint16 creatorLpFeeBps_,
        address vaultFactory_,
        uint256 minCurveVirtualBase_
    )
        Launchpad(
            factory_,
            base_,
            feeRecipient_,
            tradeFeeBps_,
            creationFee_,
            creatorLpFeeBps_,
            vaultFactory_,
            minCurveVirtualBase_
        )
    {
        // The locker's own bound (`TimelockLocker`: "locker: bps"), checked while a revert is still a deploy
        // that did not happen rather than a pad `finish` can never complete.
        if (!(creatorLpFeeBps_ <= 10000)) revert Cfg();
        CREATOR_LP_FEE_BPS = creatorLpFeeBps_;
    }

    /// @dev Creates nothing: names where `finish` will create them.
    function _children(address, uint16)
        internal
        view
        override
        returns (PoolSnapper s, TimelockLocker l, address supply)
    {
        s = PoolSnapper(_childAt(1));
        l = TimelockLocker(_childAt(2));
        supply = _childAt(3);
    }

    /// @dev The address of this contract's CREATE at `nonce` (1..127): keccak256(rlp([address, nonce]))[12:].
    function _childAt(uint8 nonce) private view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xd6), bytes1(0x94), address(this), bytes1(nonce)))))
        );
    }

    /// @notice Second and last deployment transaction: create the snapper, the LP locker and the
    /// `PlatformSupply` vault. Admin only, and it can only ever succeed once (see `PadSplitKit`).
    function finish() external {
        PadSplitKit.build(CREATOR_LP_FEE_BPS);
    }
}
