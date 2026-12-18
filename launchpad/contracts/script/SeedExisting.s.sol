// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {Launchpad} from "../src/Launchpad.sol";

/// @notice Launch a chain's themed demo tokens onto an ALREADY-DEPLOYED launchpad
/// (launch() is permissionless), reading seeds/<CHAIN_KEY>.json. Reusable for topping
/// up any chain's lineup without redeploying infra. The web feed reads tokens on-chain
/// via allTokens, so new launches appear immediately with no app redeploy.
///
///   LAUNCHPAD=0x… CHAIN_KEY=ethereum-sepolia SEED_OFFSET=0 SEED_MAX=2 \
///   USDC=<addr-or-unset> RPC_URL=<rpc> PRIVATE_KEY=$PK \
///   forge script script/SeedExisting.s.sol --rpc-url $RPC_URL --private-key $PK --broadcast --slow
contract SeedExisting is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(vm.envAddress("LAUNCHPAD"));
        address usdc = vm.envOr("USDC", address(0));
        string memory chainKey = vm.envString("CHAIN_KEY");
        uint256 offset = vm.envOr("SEED_OFFSET", uint256(0));

        string memory json = vm.readFile(string.concat("seeds/", chainKey, ".json"));
        uint256 count = vm.parseJsonUint(json, ".count");
        uint256 max = vm.envOr("SEED_MAX", count);
        uint256 end = offset + max > count ? count : offset + max;

        vm.startBroadcast(pk);
        for (uint256 i = offset; i < end; i++) {
            _launchAt(pad, json, i, usdc);
        }
        vm.stopBroadcast();
    }

    /// @dev Isolated frame (keeps the LaunchParams build off the loop's stack).
    function _launchAt(Launchpad pad, string memory json, uint256 i, address usdc) internal {
        string memory p = string.concat(".tokens[", vm.toString(i), "].");
        bool usdcQuote = vm.parseJsonBool(json, string.concat(p, "quoteUsdc"));
        pad.launch(
            Launchpad.LaunchParams({
                name: vm.parseJsonString(json, string.concat(p, "name")),
                symbol: vm.parseJsonString(json, string.concat(p, "symbol")),
                metadataURI: string.concat(
                    'data:application/json;utf8,{"description":"',
                    vm.parseJsonString(json, string.concat(p, "description")),
                    '","sector":"',
                    vm.parseJsonString(json, string.concat(p, "sector")),
                    '","utilityUrl":"',
                    vm.parseJsonString(json, string.concat(p, "utilityUrl")),
                    '"}'
                ),
                mode: Launchpad.Mode(vm.parseJsonUint(json, string.concat(p, "mode"))),
                category: Launchpad.Category(vm.parseJsonUint(json, string.concat(p, "category"))),
                taxBps: uint16(vm.parseJsonUint(json, string.concat(p, "taxBps"))),
                lpMode: Launchpad.LpMode(vm.parseJsonUint(json, string.concat(p, "lpMode"))),
                launchTaxBps: uint16(vm.parseJsonUint(json, string.concat(p, "launchTaxBps"))),
                launchTaxDuration: uint32(vm.parseJsonUint(json, string.concat(p, "launchTaxDurationSec"))),
                quote: (usdcQuote && usdc != address(0)) ? usdc : address(0),
                lockDuration: 0,
                holdersBps: uint16(vm.parseJsonUint(json, string.concat(p, "holdersBps"))),
                marketingBps: uint16(vm.parseJsonUint(json, string.concat(p, "marketingBps"))),
                marketing: address(0)
            })
        );
    }
}
