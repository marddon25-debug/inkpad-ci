// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";

/// @notice PAD v3.2 on a chain with NO Uniswap-v2 venue (Plasma): deploy the CANONICAL Uniswap v2
/// factory + Router02, byte-for-byte the creation code Uniswap deployed on Ethereum mainnet
/// (txs 0xc31d7e7e…8396 and 0x4fc1580e…bcd0, constructor args stripped; stored under
/// test/fixtures/univ2). Unmodified audited code, the standard v2 interface every aggregator
/// already speaks, pair init-code hash 0x96e8ac42…845f.
///
/// `feeToSetter` is 0x…dEaD, so the v2 protocol-fee switch can never be turned on: nobody, us
/// included, holds any power over the factory or its pairs.
///
/// env: PRIVATE_KEY (or --sender with an unlocked account on a fork), WRAPPED_NATIVE.
contract DeployCanonicalV2 is Script {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    bytes32 constant PAIR_INIT_HASH = 0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f;

    function run() external returns (address factory, address router) {
        address wnative = vm.envAddress("WRAPPED_NATIVE");
        require(wnative.code.length > 0, "WRAPPED_NATIVE holds no code");
        bytes memory fc = vm.parseBytes(vm.readFile("test/fixtures/univ2/factory.creation.hex"));
        bytes memory rc = vm.parseBytes(vm.readFile("test/fixtures/univ2/router02.creation.hex"));
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        bytes memory fInit = abi.encodePacked(fc, abi.encode(DEAD));
        assembly {
            factory := create(0, add(fInit, 0x20), mload(fInit))
        }
        require(factory != address(0), "factory create failed");
        bytes memory rInit = abi.encodePacked(rc, abi.encode(factory, wnative));
        assembly {
            router := create(0, add(rInit, 0x20), mload(rInit))
        }
        require(router != address(0), "router create failed");
        vm.stopBroadcast();
        // post-conditions: the canonical runtime, the dead setter, the router's wiring
        require(
            keccak256(factory.code) == 0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0,
            "factory runtime is not Uniswap's"
        );
        (bool ok, bytes memory r) = factory.staticcall(abi.encodeWithSignature("feeToSetter()"));
        require(ok && abi.decode(r, (address)) == DEAD, "feeToSetter is not dead");
        (ok, r) = router.staticcall(abi.encodeWithSignature("factory()"));
        require(ok && abi.decode(r, (address)) == factory, "router names another factory");
        (ok, r) = router.staticcall(abi.encodeWithSignature("WETH()"));
        require(ok && abi.decode(r, (address)) == wnative, "router names another wrapped native");
        console2.log("UniswapV2Factory (canonical)", factory);
        console2.log("UniswapV2Router02 (canonical)", router);
        console2.logBytes32(PAIR_INIT_HASH);
    }
}
