// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhBoxBase} from "./RhBoxBase.sol";
import {BoxConfig, Felt} from "./lib/Types.sol";

/// @title RhHomeBox: one per Starknet user, the Layerswap refund address of every sell (design §5.5)
/// @notice It can only ever pay the one Starknet user it was made for: `flush` sends a whole balance home over the
///         token's collateral route; a rescue (the user's own Starknet message, after RESCUE_DELAY) is the only other way.
contract RhHomeBox is RhBoxBase {
    event Flushed(bytes32 indexed snUser, address indexed token, uint256 amount, bytes32 messageId);

    constructor(BoxConfig memory c) RhBoxBase(c) {}

    function snUser() external view returns (bytes32) {
        return key;
    }

    /// @notice Through the factory (a keeper at any time; anyone for what a public notice has covered for EXIT_GRACE):
    ///         up to `max` of a routed token's balance to the user on Starknet.
    function flush(address token, address router, address caller, uint256 max)
        external
        payable
        onlyFactory
        returns (bytes32 id)
    {
        bytes32 user = key;
        if (!Felt.ok(user)) revert BadOrder();
        uint256 own = address(this).balance - msg.value;
        uint256 bal = _min(IERC20(token).balanceOf(address(this)), max);
        if (bal == 0) revert Nothing();
        id = _bridge(token, router, user, bal, msg.value);
        emit Flushed(user, token, bal, id);
        _refundEth(own, caller);
    }
}
