// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import {ReferralPool} from "../src/ReferralPool.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title DeployReferralPool
/// @notice Deploys the referral payout pool on Arc mainnet. The owner funds it with USDC and
/// publishes a Merkle root of each referrer's cumulative earnings; referrers withdraw their own
/// share (>= the $10 minimum). Owner defaults to the platform fee wallet; override with OWNER.
///
///   PRIVATE_KEY=<deployer> OWNER=0xa6274c9b22C127143B201294EDdc51C344444444 \
///     forge script script/DeployReferralPool.s.sol \
///     --rpc-url https://rpc.mainnet.arc.io --broadcast --slow
///
/// After it prints the address, set NEXT_PUBLIC_REFERRAL_POOL=<address> in fly/starkpad.build.env
/// and redeploy the web app, then Fund + Publish from /owner.
contract DeployReferralPool is Script {
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000; // 6-dp ERC-20 view
    uint256 constant MIN_CLAIM = 10_000_000; // 10 USDC

    function run() external {
        require(block.chainid == 5042, "Arc mainnet (5042) only");
        address owner = vm.envOr("OWNER", 0xa6274c9b22C127143B201294EDdc51C344444444);
        require(owner != address(0), "OWNER required");
        require(ARC_USDC.code.length > 0, "Arc USDC not found at 0x3600");

        vm.startBroadcast();
        ReferralPool pool = new ReferralPool(IERC20(ARC_USDC), owner, MIN_CLAIM);
        vm.stopBroadcast();

        console.log("ReferralPool:", address(pool));
        console.log("  token (USDC):", ARC_USDC);
        console.log("  owner:", owner);
        console.log("  minClaim (6dp):", MIN_CLAIM);
        console.log("Next: set NEXT_PUBLIC_REFERRAL_POOL to the address above, redeploy web, then Fund + Publish from /owner.");
    }
}
