// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {OFT} from "@layerzerolabs/oft-evm/contracts/OFT.sol";
import {OFTAdapter} from "@layerzerolabs/oft-evm/contracts/OFTAdapter.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {UniLzRateLimit} from "./UniLzRateLimit.sol";

/// What a route contract reads from UniLzFactory while it is being created. The route contracts take NO constructor
/// arguments, so their creation code (and with it their CREATE2 address for a given salt) is the same on every chain.
interface IUniLzParams {
    function pToken() external view returns (address); // adapter: the existing home token
    function pName() external view returns (string memory);
    function pSymbol() external view returns (string memory);
    function pEndpoint() external view returns (address);
    function pSupply() external view returns (uint256); // native OFT home only: minted ONCE, here, to pMintTo
    function pMintTo() external view returns (address);
    function pLimit() external view returns (uint256);
    function pWindow() external view returns (uint256);
}

/// @title UniLzOFT - the token on a LayerZero route's non-lock chains (and the home of a native LayerZero launch)
/// @notice Mint/burn OFT (LayerZero V2 oft-evm 4.0.1). The ONLY mint paths are: the constructor (a native launch's home
/// supply, once) and `_credit`, which only the chain's EndpointV2 reaches, for a message from an enrolled peer that the
/// route's own DVNs (LayerZero Labs + Twinstake, 2 of 2) verified. Owner and delegate are the factory only until the end
/// of the creating call, which renounces both: nobody can change a peer, a DVN, a library or a limit afterwards.
contract UniLzOFT is OFT, UniLzRateLimit {
    constructor()
        OFT(IUniLzParams(msg.sender).pName(), IUniLzParams(msg.sender).pSymbol(), IUniLzParams(msg.sender).pEndpoint(), msg.sender)
        Ownable(msg.sender)
        UniLzRateLimit(IUniLzParams(msg.sender).pLimit(), IUniLzParams(msg.sender).pWindow())
    {
        uint256 s = IUniLzParams(msg.sender).pSupply();
        if (s > 0) _mint(IUniLzParams(msg.sender).pMintTo(), s);
    }

    function _debit(address _from, uint256 _amountLD, uint256 _minAmountLD, uint32 _dstEid)
        internal
        override
        returns (uint256 amountSentLD, uint256 amountReceivedLD)
    {
        (amountSentLD, amountReceivedLD) = super._debit(_from, _amountLD, _minAmountLD, _dstEid);
        _spendOut(_dstEid, amountSentLD);
    }

    function _credit(address _to, uint256 _amountLD, uint32 _srcEid) internal override returns (uint256) {
        _spendIn(_srcEid, _amountLD);
        return super._credit(_to, _amountLD, _srcEid);
    }
}

/// @title UniLzAdapter - the lock of a LayerZero route whose home token already exists (a UniPad launch on Arc)
/// @notice Lock/unlock OFTAdapter. It differs from LayerZero's stock adapter in one way that matters: the destination is
/// credited with what this contract actually RECEIVED (balance delta, rounded down to the 6-decimal shared grid), not with
/// what was asked for. A fee-on-transfer (pad v3 tax) token therefore never leaves the lock short of the supply minted on
/// the other chains. The sub-grid remainder of what arrived is returned to the sender (`minAmountLD` is checked against
/// the credited amount). A re-entrancy lock keeps a token with transfer hooks from nesting two balance measurements.
/// Invariant: innerToken.balanceOf(adapter) >= total UniLzOFT supply on every other chain of the route (== unless someone
/// sends tokens to the adapter directly, which only over-collateralises it).
contract UniLzAdapter is OFTAdapter, UniLzRateLimit {
    using SafeERC20 for IERC20;

    uint256 private _entered = 1;

    error Reentered();
    error LockOverdrawn();

    constructor()
        OFTAdapter(IUniLzParams(msg.sender).pToken(), IUniLzParams(msg.sender).pEndpoint(), msg.sender)
        Ownable(msg.sender)
        UniLzRateLimit(IUniLzParams(msg.sender).pLimit(), IUniLzParams(msg.sender).pWindow())
    {}

    function _debit(address _from, uint256 _amountLD, uint256 _minAmountLD, uint32 _dstEid)
        internal
        override
        returns (uint256 amountSentLD, uint256 amountReceivedLD)
    {
        if (_entered != 1) revert Reentered();
        _entered = 2;
        amountSentLD = _removeDust(_amountLD);
        uint256 held = innerToken.balanceOf(address(this));
        innerToken.safeTransferFrom(_from, address(this), amountSentLD);
        uint256 got = innerToken.balanceOf(address(this)) - held;
        amountReceivedLD = _removeDust(got);
        if (amountReceivedLD < _minAmountLD) revert SlippageExceeded(amountReceivedLD, _minAmountLD);
        if (got != amountReceivedLD) innerToken.safeTransfer(_from, got - amountReceivedLD);
        _spendOut(_dstEid, amountReceivedLD);
        _entered = 1;
    }

    /// Unlock. A token that charges its fee to the SENDER on top of the amount (or rebases down) would make the lock pay
    /// more than the remote side burned and leave the last holders unbacked: such a transfer is refused, so the lock can
    /// never go short of the remote supply (the message stays retriable; the token is simply not LayerZero-compatible).
    function _credit(address _to, uint256 _amountLD, uint32 _srcEid) internal override returns (uint256) {
        _spendIn(_srcEid, _amountLD);
        uint256 held = innerToken.balanceOf(address(this));
        uint256 r = super._credit(_to, _amountLD, _srcEid);
        uint256 left = innerToken.balanceOf(address(this));
        if (left < held && held - left > _amountLD) revert LockOverdrawn();
        return r;
    }
}
