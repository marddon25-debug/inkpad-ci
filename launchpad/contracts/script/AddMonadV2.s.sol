// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";

/// @title AddMonadV2
/// @notice Brings the LIVE Monad launchpad to full parity with BSC: a bonding curve there now
/// graduates into a PancakeSwap-v2 PAIR (deeper retail liquidity than a fresh v3 pool) instead
/// of a Uniswap-v3 pool, and USDC / USDT0 join WMON as pairing assets. Augments the existing pad
/// via its admin functions - no redeploy, the pad address and its verification stay put.
///
///   PRIVATE_KEY=<deployer> forge script script/AddMonadV2.s.sol \
///     --rpc-url https://rpc.monad.xyz --broadcast --slow
contract AddMonadV2 is Script {
    uint256 internal constant GRAD_LP_SUPPLY = 200_000_000 ether; // Launchpad.GRAD_LP_SUPPLY

    // The live Monad stack + venue, all verified on-chain before this script was written.
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant PANCAKE_V2_FACTORY = 0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E; // 13,051 pairs
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603; // 6dp
    address constant USDT0 = 0xe7cd86e13AC4309349F30B3435a9d337750fC82D; // 6dp

    function run() external {
        require(block.chainid == 143, "run against Monad mainnet (143)");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        Launchpad pad = Launchpad(PAD);
        require(pad.admin() == deployer, "deployer is not the pad admin");

        vm.startBroadcast(pk);
        // Curve graduation venue. The graduator deploys its own V2LpLocker in its constructor,
        // and setGraduator re-proves its lattice against the pad's ratio (reverts if it disagrees).
        CurveGraduator grad = new CurveGraduator(PAD, PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, deployer);
        pad.setGraduator(address(grad));
        // Stables as pairing assets (v3 pools open per-launch against these).
        pad.setQuote(USDC, true);
        pad.setQuote(USDT0, true);
        vm.stopBroadcast();

        // Post-conditions - all reads; a failure here means the augment did not take.
        require(pad.graduator() == address(grad), "graduator not wired");
        require(grad.pad() == PAD, "graduator names a different pad");
        require(address(grad.factory()) == PANCAKE_V2_FACTORY, "graduator on the wrong v2 factory");
        require(grad.agreesWithRatio(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY), "graduator lattice disagrees with the pad");
        require(pad.quoteAllowed(USDC), "USDC not allow-listed");
        require(pad.quoteAllowed(USDT0), "USDT0 not allow-listed");

        console2.log("CurveGraduator ", address(grad));
        console2.log("V2LpLocker     ", address(grad.locker()));
    }
}
