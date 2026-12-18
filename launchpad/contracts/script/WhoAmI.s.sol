// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";

/// @notice Prints the account forge was given (--browser, --ledger, --unlocked, --private-key)
/// and its balance on --rpc-url. Sends nothing: the owner connects a wallet once and the deploy
/// learns which address will sign (ops/pad-v3-2026-09-27-six-chains, SIGNER=browser).
contract WhoAmI is Script {
    function run() external view {
        console2.log("SIGNER", msg.sender);
        console2.log("BALANCE", msg.sender.balance);
        console2.log("CHAIN", block.chainid);
    }
}
