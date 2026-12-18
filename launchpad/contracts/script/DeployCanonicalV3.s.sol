// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";

interface IV3FactoryMin {
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
    function owner() external view returns (address);
    function setOwner(address) external;
}

/// @notice A chain with NO Uniswap v3 (the 2026-11-07 testnet wave: GIWA, LitVM, DogeOS, Seismic,
/// Maroo, Push, Alpen): deploy the CANONICAL Uniswap v3 factory, byte-for-byte the creation code
/// Uniswap deployed on Ethereum mainnet (tx 0x1e20cd6d…4603, no constructor args; stored under
/// test/fixtures/univ3). The runtime is checked against mainnet's with the factory's OWN address masked (NoDelegateCall
/// bakes `address(this)` in as an immutable at byte 1373): keccak of the masked mainnet runtime is 0xc66c27d7…18af. Pool
/// init-code hash and every standard periphery/aggregator path work unchanged.
///
/// The factory's owner (fee tiers, protocol fee) is handed to 0x…dEaD in the same broadcast, the
/// same neutrality as DeployCanonicalV2's dead feeToSetter: nobody, us included, can switch the
/// protocol fee on or add tiers.
///
/// env: PRIVATE_KEY (or --sender with an unlocked account on a fork).
contract DeployCanonicalV3 is Script {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    bytes32 constant MASKED_RUNTIME_HASH = 0xc66c27d7d60725224552811cfb0e8148a15e914e0e31720daed102e61a0118af;
    uint256 constant SELF_OFFSET = 1373; // where the immutable address(this) sits in the runtime

    function maskedHash(address f) public view returns (bytes32) {
        bytes memory c = f.code;
        require(c.length == 24535, "v3 factory runtime size is not Uniswap's");
        require(address(bytes20(_slice20(c, SELF_OFFSET))) == f, "immutable self address not where expected");
        for (uint256 i; i < 20; i++) c[SELF_OFFSET + i] = 0;
        return keccak256(c);
    }

    function _slice20(bytes memory c, uint256 o) internal pure returns (bytes20 r) {
        assembly {
            r := mload(add(add(c, 0x20), o))
        }
    }

    function run() external returns (address factory) {
        bytes memory fc = vm.parseBytes(vm.readFile("test/fixtures/univ3/factory.creation.hex"));
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        assembly {
            factory := create(0, add(fc, 0x20), mload(fc))
        }
        require(factory != address(0), "v3 factory create failed");
        IV3FactoryMin(factory).setOwner(DEAD);
        vm.stopBroadcast();
        require(maskedHash(factory) == MASKED_RUNTIME_HASH, "v3 factory runtime is not Uniswap's");
        require(IV3FactoryMin(factory).feeAmountTickSpacing(3000) == 60, "0.3% tier missing");
        require(IV3FactoryMin(factory).feeAmountTickSpacing(10000) == 200, "1% tier missing");
        require(IV3FactoryMin(factory).owner() == DEAD, "owner not handed to dead");
        console2.log("UniswapV3Factory", factory);
    }
}
