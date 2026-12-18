// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {ArcSwapRouter} from "../src/ArcSwapRouter.sol";

interface IFactoryProbe {
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

/// Deploys the Arc DEX router. Standalone: it touches neither the pad nor the launch flow,
/// so it can ship without a pad migration.
contract DeployArcSwap is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address factory = vm.envAddress("V3_FACTORY");
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint16 feeBps = uint16(vm.envOr("SWAP_FEE_BPS", uint256(50))); // 0.5%

        require(block.chainid == vm.envOr("EXPECT_CHAIN_ID", uint256(5042)), "wrong chain");
        require(factory.code.length > 0, "V3_FACTORY holds no code here");
        require(feeRecipient != address(0), "FEE_RECIPIENT is zero");
        // Owner decision 2026-10-17: 50 bps at deploy, owner-settable later (`setFeeBps`), hard cap 100.
        require(feeBps > 0 && feeBps <= 100, "SWAP_FEE_BPS must be 1..100");
        address owner = vm.envOr("ROUTER_OWNER", vm.addr(pk));
        // A tier we will actually route through must exist, or the router is decorative.
        require(IFactoryProbe(factory).feeAmountTickSpacing(3000) != 0, "0.3% tier not enabled on this factory");

        vm.startBroadcast(pk);
        ArcSwapRouter dex = new ArcSwapRouter(factory, feeRecipient, feeBps);
        if (owner != vm.addr(pk)) dex.transferOwnership(owner); // Ownable2Step: owner must acceptOwnership()
        vm.stopBroadcast();
        require(dex.MAX_FEE_BPS() == 100, "deployed fee cap is not 1%");

        require(address(dex.factory()) == factory, "factory mismatch");
        require(dex.feeRecipient() == feeRecipient, "fee recipient mismatch");
        require(dex.feeBps() == feeBps, "fee mismatch");

        console2.log("ArcSwapRouter  ", address(dex));
        console2.log("  factory      ", factory);
        console2.log("  feeRecipient ", feeRecipient);
        console2.log("  feeBps       ", feeBps);
    }
}
