// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Stand-in for a Safe in fork rehearsals: answers the two calls ops/dao-mainnet/deploy.sh uses
/// to confirm the guardian is a multisig (>= 2 owners, threshold >= 2).
contract MockSafe {
    address[] internal owners;
    uint256 internal threshold;

    constructor(address[] memory owners_, uint256 threshold_) {
        owners = owners_;
        threshold = threshold_;
    }

    function getOwners() external view returns (address[] memory) {
        return owners;
    }

    function getThreshold() external view returns (uint256) {
        return threshold;
    }
}
