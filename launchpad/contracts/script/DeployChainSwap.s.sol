// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {MiniQuoterV2} from "../src/MiniQuoterV2.sol";
import {ArcSwapRouter} from "../src/ArcSwapRouter.sol";
import {CappedSwapRouter} from "../src/CappedSwapRouter.sol";

interface IFactoryProbe {
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

/// The whole swap layer for ANY chain with a Uniswap v3 factory: quoter, router, capped
/// router. Named for the job rather than for Arc, because none of the three is Arc-specific -
/// each takes the factory address and nothing else about the chain.
///
/// The quoter ships too, unlike on Arc where the chain already had one. A router with no
/// quoter can execute a trade nobody could price first, which is how someone signs a swap
/// whose output they were never shown.
contract DeployChainSwap is Script {
    function run() external {
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        // Or a wallet forge was given on its command line (--browser, --ledger, --unlocked) signs.
        address signer = vm.envOr("SIGNER_ADDRESS", address(0));
        require(pk != 0 || signer != address(0), "set PRIVATE_KEY, or SIGNER_ADDRESS with --browser/--ledger/--unlocked");
        address factory = vm.envAddress("V3_FACTORY");
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint16 feeBps = uint16(vm.envOr("SWAP_FEE_BPS", uint256(50)));

        require(block.chainid == vm.envUint("EXPECT_CHAIN_ID"), "wrong chain");
        require(factory.code.length > 0, "V3_FACTORY holds no code here");
        require(feeRecipient != address(0), "FEE_RECIPIENT is zero");
        require(feeBps > 0 && feeBps <= 100, "SWAP_FEE_BPS must be 1..100");
        // AT LEAST ONE ROUTABLE TIER MUST EXIST, and which ones exist is NOT universal.
        // Hardcoding 0.3% here refused BSC outright: PancakeSwap v3 enables 100/500/2500/
        // 10000 and has no 0.3% tier at all, where Uniswap v3 enables 100/500/3000/10000 and
        // has no 0.25%. Probing a fixed tier tests our assumption, not the chain.
        uint24[6] memory known = [uint24(100), 500, 2500, 3000, 10000, 20000];
        uint256 found;
        for (uint256 i; i < known.length; ++i) {
            if (IFactoryProbe(factory).feeAmountTickSpacing(known[i]) != 0) found++;
        }
        require(found > 0, "factory enables no known fee tier");

        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast(signer);
        MiniQuoterV2 quoter = new MiniQuoterV2(factory);
        ArcSwapRouter router = new ArcSwapRouter(factory, feeRecipient, feeBps);
        CappedSwapRouter capped = new CappedSwapRouter(factory, feeRecipient, feeBps);
        vm.stopBroadcast();

        require(address(quoter.factory()) == factory, "quoter factory mismatch");
        require(address(router.factory()) == factory, "router factory mismatch");
        require(address(capped.factory()) == factory, "capped factory mismatch");
        require(capped.MAX_IMPACT_BPS() == 500, "deployed cap is not 5%");
        require(router.feeBps() == feeBps && capped.feeBps() == feeBps, "fee mismatch");
        require(router.feeRecipient() == feeRecipient && capped.feeRecipient() == feeRecipient, "recipient mismatch");

        console2.log("MiniQuoterV2    ", address(quoter));
        console2.log("ArcSwapRouter   ", address(router));
        console2.log("CappedSwapRouter", address(capped));
        console2.log("  factory       ", factory);
        console2.log("  feeBps        ", feeBps);
    }
}
