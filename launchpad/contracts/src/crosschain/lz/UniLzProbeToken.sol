// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title UniLzProbeToken - the throwaway token of the owner's dust round trip (/owner/layerzero, last step)
/// @notice A plain 18-decimal ERC20, 1,000,000 minted once to the deployer. Its only job: prove one real LayerZero
/// message each way (Arc -> Base -> Arc) through a UniLzFactory route before NEXT_PUBLIC_MULTICHAIN_LZ is switched on.
contract UniLzProbeToken is ERC20 {
    constructor() ERC20("UniPad LZ Probe", "ULZP") {
        _mint(msg.sender, 1_000_000e18);
    }
}
