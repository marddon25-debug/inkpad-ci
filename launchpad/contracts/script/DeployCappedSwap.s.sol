// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {CappedSwapRouter} from "../src/CappedSwapRouter.sol";

interface IFactoryProbe {
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

/// Deploys the impact-capped Arc router. Standalone, like DeployArcSwap: it adds a venue and
/// changes nothing already live. The cap is a constant with no setter, so the only place it
/// can be got wrong is here - hence the post-deploy assertion on the deployed bytecode.
contract DeployCappedSwap is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address factory = vm.envAddress("V3_FACTORY");
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint16 feeBps = uint16(vm.envOr("SWAP_FEE_BPS", uint256(50))); // 0.5%

        require(block.chainid == vm.envOr("EXPECT_CHAIN_ID", uint256(5042)), "wrong chain");
        require(factory.code.length > 0, "V3_FACTORY holds no code here");
        require(feeRecipient != address(0), "FEE_RECIPIENT is zero");
        require(feeBps > 0 && feeBps <= 100, "SWAP_FEE_BPS must be 1..100");
        address owner = vm.envOr("ROUTER_OWNER", vm.addr(pk));
        require(IFactoryProbe(factory).feeAmountTickSpacing(3000) != 0, "0.3% tier not enabled");

        vm.startBroadcast(pk);
        CappedSwapRouter dex = new CappedSwapRouter(factory, feeRecipient, feeBps);
        if (owner != vm.addr(pk)) dex.transferOwnership(owner); // Ownable2Step: owner must acceptOwnership()
        vm.stopBroadcast();
        require(dex.MAX_FEE_BPS() == 100, "deployed fee cap is not 1%");

        // Read the cap back OFF CHAIN CODE, not off the local artifact. This is the whole
        // point of the contract; a deploy that shipped a different number must not print
        // a success line.
        require(dex.MAX_IMPACT_BPS() == 500, "deployed cap is not 5%");
        require(address(dex.factory()) == factory, "factory mismatch");
        require(dex.feeRecipient() == feeRecipient, "fee recipient mismatch");
        require(dex.feeBps() == feeBps, "fee mismatch");

        console2.log("CappedSwapRouter", address(dex));
        console2.log("  factory       ", factory);
        console2.log("  feeRecipient  ", feeRecipient);
        console2.log("  feeBps        ", feeBps);
        console2.log("  MAX_IMPACT_BPS", dex.MAX_IMPACT_BPS());
    }
}
