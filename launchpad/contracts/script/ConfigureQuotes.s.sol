// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";

interface IPadQuotes {
    function admin() external view returns (address);
    function setQuotes(address[] calldata quotes, bool allowed, uint256[] calldata units) external;
}

/// @notice The pairing-assets call for a deploy signed by a wallet forge was given (--browser,
/// --ledger, --unlocked): the same setQuotes that web/scripts/configure-quotes.mjs sends with a
/// key. PAD, QUOTES, UNITS (comma-separated, same order), EXPECT_CHAIN_ID and SIGNER_ADDRESS come
/// from the environment. Read it back afterwards with `configure-quotes.mjs --verify-only`.
contract ConfigureQuotes is Script {
    function run() external {
        address pad = vm.envAddress("PAD");
        address[] memory quotes = vm.envAddress("QUOTES", ",");
        uint256[] memory units = vm.envUint("UNITS", ",");
        address signer = vm.envAddress("SIGNER_ADDRESS");
        require(block.chainid == vm.envUint("EXPECT_CHAIN_ID"), "wrong chain");
        require(quotes.length > 0 && quotes.length == units.length, "QUOTES and UNITS must pair up");
        require(IPadQuotes(pad).admin() == signer, "SIGNER_ADDRESS is not the pad admin");
        vm.startBroadcast(signer);
        IPadQuotes(pad).setQuotes(quotes, true, units);
        vm.stopBroadcast();
        console2.log("CONFIGURED", quotes.length);
    }
}
