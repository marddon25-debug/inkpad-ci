// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice TESTNET ONLY. Stands in for a Robinhood Stock Token on Robinhood testnet: 18 dp and the
///         issuer's uiMultiplier() (dividends/splits), which the deployer can move to exercise the
///         mirror's multiplier sync. Never deploy to a mainnet.
contract TestStockToken is ERC20 {
    address public immutable issuer;
    uint256 public uiMultiplier = 1e18;

    constructor(string memory name_, string memory symbol_, uint256 supply) ERC20(name_, symbol_) {
        issuer = msg.sender;
        _mint(msg.sender, supply);
    }

    function setUiMultiplier(uint256 m) external {
        require(msg.sender == issuer, "issuer");
        uiMultiplier = m;
    }

    function mint(address to, uint256 a) external {
        require(msg.sender == issuer, "issuer");
        _mint(to, a);
    }
}
