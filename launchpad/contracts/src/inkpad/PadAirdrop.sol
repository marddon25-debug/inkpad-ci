// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title PadAirdrop
/// @notice Sends one token from the caller to many wallets in a single transaction. No owner, no fee, no settings,
/// and it never holds a balance between calls: every amount is moved straight from the caller to its recipient with
/// the caller's own allowance, so there is nothing here to withdraw, pause or take.
///
/// A token that takes a tax on transfers delivers less than the amount named (the token's rule, not this contract's);
/// `Sent` records the amounts asked for.
contract PadAirdrop {
    using SafeERC20 for IERC20;

    /// The most wallets one call may name (a full batch stays far under Ink's block gas limit).
    uint256 public constant MAX_RECIPIENTS = 500;

    error LengthMismatch();
    error Empty();
    error TooMany();
    error ZeroRecipient(uint256 index);
    error ZeroAmount(uint256 index);
    error TotalMismatch();

    event Sent(address indexed token, address indexed from, uint256 wallets, uint256 total);

    /// @notice Send `amounts[i]` of `token` from the caller to `to[i]`, for every i. Reverts as a whole (nothing sent)
    /// if any wallet is the zero address, any amount is zero, or the amounts do not add up to `total`.
    /// @param total What the caller expects to spend in all: a wrong list cannot spend more than this.
    function send(IERC20 token, address[] calldata to, uint256[] calldata amounts, uint256 total) external {
        uint256 n = to.length;
        if (n != amounts.length) revert LengthMismatch();
        if (n == 0) revert Empty();
        if (n > MAX_RECIPIENTS) revert TooMany();
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            if (to[i] == address(0)) revert ZeroRecipient(i);
            if (amounts[i] == 0) revert ZeroAmount(i);
            sum += amounts[i];
        }
        if (sum != total) revert TotalMismatch();
        for (uint256 i; i < n; ++i) token.safeTransferFrom(msg.sender, to[i], amounts[i]);
        emit Sent(address(token), msg.sender, n, total);
    }

    /// @notice The same amount to every wallet.
    function sendEqual(IERC20 token, address[] calldata to, uint256 each) external {
        uint256 n = to.length;
        if (n == 0) revert Empty();
        if (n > MAX_RECIPIENTS) revert TooMany();
        if (each == 0) revert ZeroAmount(0);
        for (uint256 i; i < n; ++i) {
            if (to[i] == address(0)) revert ZeroRecipient(i);
        }
        for (uint256 i; i < n; ++i) token.safeTransferFrom(msg.sender, to[i], each);
        emit Sent(address(token), msg.sender, n, each * n);
    }
}
