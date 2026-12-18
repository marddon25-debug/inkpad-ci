// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {StarknetStockBox, StarknetStockBoxFactory} from "../src/mirror/StarknetStockBox.sol";

/// Where the factory lands: the deterministic CREATE2 deployer (0x4e59…, on Arc and Robinhood Chain) with a fixed salt,
/// so the address follows from the bytecode alone: any wallet, any nonce, and a re-run never makes a second factory.
library StarknetStockBoxAddress {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 internal constant SALT = keccak256("UniPad StarknetStockBoxFactory v1");

    function factory() internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(
            bytes1(0xff), CREATE2_DEPLOYER, SALT, keccak256(type(StarknetStockBoxFactory).creationCode)
        )))));
    }
}

/// Arc mainnet: deploys the ownerless StarknetStockBoxFactory (it deploys its own box implementation), then checks it.
///   dry run (sends nothing):  forge script script/StarknetStockBoxDeploy.s.sol --rpc-url https://arc.drpc.org
///   deploy:                   forge script script/StarknetStockBoxDeploy.s.sol --rpc-url https://arc.drpc.org --broadcast --private-key $DEPLOYER
/// Idempotent: if the factory is already at its address (anyone may deploy the same bytes there), nothing is sent.
/// Then STARKNET_STOCK_BOX_FACTORY=<factory> on the web server and NEXT_PUBLIC_STARKNET_STOCK_ROUTE=1 (see
/// STARKNET_STOCK_ROUTE_DEPLOY.md).
contract StarknetStockBoxDeploy is Script {
    function run() external {
        require(block.chainid == 5042, "Arc mainnet only: the box hardcodes Arc mainnet addresses");
        address want = StarknetStockBoxAddress.factory();
        console2.log("factory (predicted)", want);
        if (want.code.length == 0) {
            require(StarknetStockBoxAddress.CREATE2_DEPLOYER.code.length > 0, "no CREATE2 deployer on this chain");
            vm.startBroadcast();
            StarknetStockBoxFactory f = new StarknetStockBoxFactory{salt: StarknetStockBoxAddress.SALT}();
            vm.stopBroadcast();
            require(address(f) == want, "landed at another address");
        } else {
            console2.log("already deployed: nothing sent");
        }
        check(StarknetStockBoxFactory(want));
    }

    /// Read-only: the factory and its implementation are the code this tree builds, locked, with Arc's constants.
    function check(StarknetStockBoxFactory f) public view {
        address impl = f.implementation();
        require(impl == vm.computeCreateAddress(address(f), 1), "implementation is the factory's first CREATE");
        require(impl.code.length > 0, "no implementation code");
        require(keccak256(impl.code) == keccak256(type(StarknetStockBox).runtimeCode), "implementation bytecode differs from this build");
        StarknetStockBox b = StarknetStockBox(payable(impl));
        require(b.orderHash() == bytes32(uint256(1)), "implementation not locked");
        require(b.USDC() == 0x3600000000000000000000000000000000000000, "USDC");
        require(b.TOKEN_MESSENGER() == 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d, "CCTP");
        require(b.HUB() == 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49, "hub");
        require(b.SELL_ROUTER() == 0xB0e2f613448c893b6D92D18A3fe260069574fD4c, "sell router");
        require(b.RELAY_A() == 0x0729E2a4716d9f7dD17858d5d504426D228697f7 && b.RELAY_B() == 0x4cD00E387622C35bDDB9b4c962C136462338BC31, "relay");
        require(b.TOKEN_MESSENGER().code.length > 0 && b.HUB().code.length > 0 && b.RELAY_A().code.length > 0 && b.RELAY_B().code.length > 0, "a constant has no code on this chain");
        console2.log("factory", address(f));
        console2.log("implementation", impl);
        console2.log("checks: ok");
    }
}
