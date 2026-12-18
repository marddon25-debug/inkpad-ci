// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title HookMiner
/// @notice Finds a CREATE2 salt whose resulting address carries the hook permission bits
/// v4 requires.
///
/// In v4 a hook does not declare its permissions in storage - they ARE the low 14 bits of
/// its address. PoolManager reads them straight off `address(hook)`, so the contract has to
/// be deployed to an address that already spells out what it is allowed to do. That means
/// grinding a CREATE2 salt until the resulting address matches.
///
/// The failure mode is nasty and worth stating: deploying to a wrong address does NOT
/// revert. The contract exists and looks fine. The pool simply rejects it the first time it
/// is used, which is after the token has launched. Always assert `flagsOk()` post-deploy.
library HookMiner {
    /// v4 uses the low 14 bits; everything above them is free for grinding.
    uint160 internal constant FLAG_MASK = uint160((1 << 14) - 1);

    /// Give up rather than spin forever. ~160k iterations is far beyond what a 14-bit
    /// target needs in practice (expected ≈ 2^14 tries for an exact match).
    uint256 internal constant MAX_LOOP = 160_000;

    error NoSaltFound();

    /// @notice Grind a salt so `CREATE2(deployer, salt, creationCode)` lands on an address
    /// whose low 14 bits equal `flags` exactly.
    /// @param deployer the account/contract that will run CREATE2 (its address is part of the preimage)
    /// @param flags the required permission bits, e.g. TaxHook.REQUIRED_FLAGS
    /// @param creationCode `type(TaxHook).creationCode` concatenated with the ABI-encoded constructor args
    function find(address deployer, uint160 flags, bytes memory creationCode)
        internal
        pure
        returns (address hook, bytes32 salt)
    {
        bytes32 initCodeHash = keccak256(creationCode);
        for (uint256 i; i < MAX_LOOP; ++i) {
            salt = bytes32(i);
            hook = computeAddress(deployer, salt, initCodeHash);
            if (uint160(hook) & FLAG_MASK == flags) return (hook, salt);
        }
        revert NoSaltFound();
    }

    /// @notice The standard CREATE2 address derivation, kept here so callers need no extra import.
    function computeAddress(address deployer, bytes32 salt, bytes32 initCodeHash) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xFF), deployer, salt, initCodeHash)))));
    }
}
