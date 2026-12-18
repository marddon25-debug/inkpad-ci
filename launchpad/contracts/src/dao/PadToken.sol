// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title PadToken
/// @notice The Pad DAO's platform token. FIXED SUPPLY: every token that will ever exist
/// is minted in the constructor to the allocation addresses the deploy script names
/// (vesting wallets for the DAO treasury and team, the airdrop reserve, liquidity), and
/// there is no mint function, no owner and no pause. Voting power does NOT live here - it
/// lives on `DaoStaking`, so only tokens that are staked (and therefore earning, and
/// exposed to the unstake cooldown) can govern.
contract PadToken is ERC20, ERC20Permit {
    error LengthMismatch();
    error ZeroRecipient();

    constructor(string memory name_, string memory symbol_, address[] memory to, uint256[] memory amounts)
        ERC20(name_, symbol_)
        ERC20Permit(name_)
    {
        if (to.length != amounts.length || to.length == 0) revert LengthMismatch();
        for (uint256 i; i < to.length; ++i) {
            if (to[i] == address(0)) revert ZeroRecipient();
            _mint(to[i], amounts[i]);
        }
    }
}
