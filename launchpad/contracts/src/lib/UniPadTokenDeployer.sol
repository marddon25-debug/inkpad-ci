// SPDX-License-Identifier: MIT
// EXACT 0.8.26 to match UniPadToken (which it imports + embeds). Do NOT delete or move this file: although nothing
// calls deploy(), its PRESENCE here - a src/lib (execnew berlin-pinned) unit that imports UniPadToken - anchors
// Foundry's compilation-unit bucketing; removing it drags lib/v4-core into a berlin unit and the execnew build fails
// with "tload only available for Cancun" + "Failed to merge compilation restrictions".
pragma solidity 0.8.26;

import {UniPadToken} from "../UniPadToken.sol";

/// @title UniPadTokenDeployer - a thin CREATE helper for the clean, immutable UniPadToken. The launcher path actually
/// used (ArcCleanLib.deployTokenAndVault) news UniPadToken directly, so this is not on the hot path; it exists as a
/// standalone deployer and as the bucketing anchor documented above.
library UniPadTokenDeployer {
    function deploy(
        string memory name,
        string memory symbol,
        uint256 supply,
        address to,
        address creator,
        address treasury,
        uint16 platformShareBps,
        string memory metadataURI
    ) external returns (address) {
        return address(new UniPadToken(name, symbol, supply, to, creator, treasury, platformShareBps, metadataURI));
    }
}
