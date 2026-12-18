// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

interface IMirrorControls {
    function transfersAllowed(address token, address from, address to) external view returns (bool);
}

/// @title MirrorToken
/// @notice A UniPad mirror ("UniTSLA"): a 1:1 claim, in RAW units, on one real token locked in a UniPad
///         vault on its home chain. Only the hub mints (on a CCIP-attested vault deposit) and burns
///         (on a redemption that releases the underlying).
///
///         IDENTICAL TO THE REAL TOKEN: same decimals, and the same UI multiplier. Tokenized stocks
///         pay dividends and apply splits by changing a multiplier (xStocks: Token-2022 scaled UI
///         amount; Robinhood Stock Tokens: uiMultiplier()), never by minting. The hub syncs that
///         multiplier here from the home chain over CCIP, including a scheduled future change, so
///         `uiMultiplier()` reads exactly what the real token reads, and a holder's mirror converts
///         1:1 back into a real balance worth the same number of shares. Dividends reach mirror
///         holders automatically; nothing has to be staked or claimed.
///
///         A plain ERC-20 with EIP-2612 permit: it pairs in AMM pools, works as a reward or launch
///         pairing asset, and integrates with anything that takes an ERC-20. The hub carries the
///         issuer-mirroring controls (per-stock pause, frozen addresses); every transfer asks it.
contract MirrorToken is ERC20, ERC20Permit {
    address public immutable hub;
    /// @notice The real token this mirrors, as 32 bytes (a Solana mint, or an EVM address left-padded).
    bytes32 public immutable underlying;
    uint8 private immutable _dec;

    /// @dev 1e18 = 1.0. The multiplier in force, and an optional scheduled one.
    uint256 private _multiplier = 1e18;
    uint256 private _nextMultiplier;
    uint64 private _nextMultiplierAt;
    /// @notice Source-chain time of the reading in force: CCIP may deliver syncs out of order, and an
    ///         older reading never replaces a newer one.
    uint64 public uiMultiplierAsOf;

    event UiMultiplierSet(uint256 multiplier, uint256 nextMultiplier, uint64 nextAt, uint64 asOf);

    error OnlyHub();
    error TransferBlocked(address from, address to);
    error BadMultiplier();

    constructor(string memory name_, string memory symbol_, uint8 decimals_, bytes32 underlying_, address hub_)
        ERC20(name_, symbol_)
        ERC20Permit(name_)
    {
        hub = hub_;
        underlying = underlying_;
        _dec = decimals_;
    }

    modifier onlyHub() {
        if (msg.sender != hub) revert OnlyHub();
        _;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    /// @notice Shares per raw whole token, 1e18-scaled (Robinhood Stock Token interface).
    function uiMultiplier() public view returns (uint256) {
        return _nextMultiplierAt != 0 && block.timestamp >= _nextMultiplierAt ? _nextMultiplier : _multiplier;
    }

    /// @notice The scheduled change, if any (0, 0 when none).
    function nextUiMultiplier() external view returns (uint256 multiplier, uint64 effectiveAt) {
        return (_nextMultiplier, _nextMultiplierAt);
    }

    /// @notice A raw amount as the shares the real token's issuer would show for it.
    function toUiAmount(uint256 raw) external view returns (uint256) {
        return (raw * uiMultiplier()) / 1e18;
    }

    /// @notice `balanceOf` in shares.
    function uiBalanceOf(address a) external view returns (uint256) {
        return (balanceOf(a) * uiMultiplier()) / 1e18;
    }

    function mint(address to, uint256 amount) external onlyHub {
        _mint(to, amount);
    }

    /// @notice Burn `amount` of `from`'s balance. The hub only calls this with `from == msg.sender`
    ///         of its own redeem call, so no allowance is needed.
    function burn(address from, uint256 amount) external onlyHub {
        _burn(from, amount);
    }

    /// @notice Set from the home chain's real token (hub, on a CCIP message from the vault), as read
    ///         at source time `asOf`. Returns false (and changes nothing) for a reading older than the
    ///         one in force.
    function setUiMultiplier(uint256 multiplier, uint256 next, uint64 nextAt, uint64 asOf) external onlyHub returns (bool) {
        // A multiplier of 0 would read every balance as nothing; a scheduled change needs both parts.
        if (multiplier == 0 || (nextAt != 0 && next == 0)) revert BadMultiplier();
        if (asOf <= uiMultiplierAsOf) return false;
        uiMultiplierAsOf = asOf;
        _multiplier = multiplier;
        (_nextMultiplier, _nextMultiplierAt) = nextAt == 0 ? (0, 0) : (next, nextAt);
        emit UiMultiplierSet(multiplier, next, nextAt, asOf);
        return true;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (!IMirrorControls(hub).transfersAllowed(address(this), from, to)) revert TransferBlocked(from, to);
        super._update(from, to, value);
    }
}
