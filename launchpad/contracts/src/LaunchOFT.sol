// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {OFT} from "@layerzerolabs/oft-evm/contracts/OFT.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title LaunchOFT
/// @notice An OMNICHAIN launch token built on LayerZero V2's audited OFT standard.
/// Send it between any chains that have a LayerZero endpoint (Ethereum, Base, and their
/// testnets): the tokens are BURNED on the source chain and MINTED on the destination -
/// so total supply across chains is conserved and there is no wrapped/bridged IOU.
///
/// Model:
///  • Home chain: deployed with the full `initialSupply` minted to the owner.
///  • Every other chain: deployed with 0 supply; tokens only ever arrive by bridging.
///  • The owner wires the peers (`setPeer(dstEid, peerAddress)`) on each chain so the
///    OFTs recognize each other; after that anyone can `send(...)` to move their balance.
///
/// This is the safe way to do cross-chain: LayerZero's DVNs + executor relay the message;
/// we ship ZERO custom bridge/custody code (bridges built from scratch are the #1 hack
/// vector). Chains WITHOUT a LayerZero endpoint (e.g. brand-new L2s) simply can't be peers.
contract LaunchOFT is OFT {
    constructor(string memory _name, string memory _symbol, uint256 _initialSupply, address _lzEndpoint, address _owner)
        OFT(_name, _symbol, _lzEndpoint, _owner)
        Ownable(_owner)
    {
        if (_initialSupply > 0) _mint(_owner, _initialSupply);
    }
}
