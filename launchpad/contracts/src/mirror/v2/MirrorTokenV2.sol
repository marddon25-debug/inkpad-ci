// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title MirrorTokenV2 (UniPad "Uni stock", v2)
/// @notice A 1:1 claim, in raw units, on one real stock token locked in a UniPad vault on its home chain.
///
///         Deliberately plain, so its whole behaviour is readable at a glance:
///         - stock OpenZeppelin ERC20 + EIP-2612 permit + ERC20Burnable; no proxy, no owner, nothing upgradeable;
///         - NO transfer hook: `_update` is not overridden; transfers never call another contract and can't be
///           paused, taxed or blocked for any address;
///         - NO blacklist / freeze;
///         - burning: only `burn` (your own balance) and `burnFrom` (with your allowance). Nobody, the hub included,
///           can burn a holder's tokens without that holder's approval;
///         - minting: only the hub (`hub`, immutable), which mints only against a CCIP-attested vault deposit, a
///           2-of-2 quorum voucher capped per stock, or a 1:1 lock of the v1 token;
///         - `setUiMultiplier` (hub only) changes a display ratio for dividends/splits, never a balance.
contract MirrorTokenV2 is ERC20, ERC20Permit, ERC20Burnable {
    address public immutable hub;
    /// @notice The real token this mirrors (an EVM address left-padded, or a Solana mint).
    bytes32 public immutable underlying;
    uint8 private immutable _dec;

    uint256 private _multiplier = 1e18;
    uint256 private _nextMultiplier;
    uint64 private _nextMultiplierAt;
    uint64 public uiMultiplierAsOf;

    event UiMultiplierSet(uint256 multiplier, uint256 nextMultiplier, uint64 nextAt, uint64 asOf);

    error OnlyHub();
    error BadMultiplier();

    constructor(string memory name_, string memory symbol_, uint8 decimals_, bytes32 underlying_, address hub_)
        ERC20(name_, symbol_)
        ERC20Permit(name_)
    {
        hub = hub_;
        underlying = underlying_;
        _dec = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != hub) revert OnlyHub();
        _mint(to, amount);
    }

    function uiMultiplier() public view returns (uint256) {
        return _nextMultiplierAt != 0 && block.timestamp >= _nextMultiplierAt ? _nextMultiplier : _multiplier;
    }

    function nextUiMultiplier() external view returns (uint256 multiplier, uint64 effectiveAt) {
        return (_nextMultiplier, _nextMultiplierAt);
    }

    function toUiAmount(uint256 raw) external view returns (uint256) {
        return (raw * uiMultiplier()) / 1e18;
    }

    function uiBalanceOf(address a) external view returns (uint256) {
        return (balanceOf(a) * uiMultiplier()) / 1e18;
    }

    /// @notice Display multiplier synced from the home chain (hub only, on a CCIP message). Never moves a balance.
    function setUiMultiplier(uint256 multiplier, uint256 next, uint64 nextAt, uint64 asOf) external returns (bool) {
        if (msg.sender != hub) revert OnlyHub();
        if (multiplier == 0 || (nextAt != 0 && next == 0)) revert BadMultiplier();
        if (asOf <= uiMultiplierAsOf) return false;
        uiMultiplierAsOf = asOf;
        _multiplier = multiplier;
        (_nextMultiplier, _nextMultiplierAt) = nextAt == 0 ? (0, 0) : (next, nextAt);
        emit UiMultiplierSet(multiplier, next, nextAt, asOf);
        return true;
    }
}

/// @title MirrorTokenV2Deployer
/// @notice Keeps the token's creation code out of the hub (EIP-170). The deployed token's `hub` is always the
///         CALLER, so a token made here can only ever be minted by whoever asked for it.
contract MirrorTokenV2Deployer {
    function deploy(string calldata name_, string calldata symbol_, uint8 decimals_, bytes32 underlying_) external returns (address) {
        return address(new MirrorTokenV2(name_, symbol_, decimals_, underlying_, msg.sender));
    }
}
