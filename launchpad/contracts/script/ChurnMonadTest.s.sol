// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";

interface IWMON {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Churns many buys + sells on the existing MCHART curve token so the trades history has
/// a rich tape to verify. Net spend stays low (sells return most of each buy) so it does NOT
/// graduate.
contract ChurnMonadTest is Script {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant TOKEN = 0x1a9dF4a21328B6feb9B39eD20D31AA66083c47CF;
    uint256 constant DL = type(uint256).max;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(PAD);

        vm.startBroadcast(pk);

        IWMON(WMON).deposit{value: 6 ether}();
        IWMON(WMON).approve(PAD, type(uint256).max);
        IERC20(TOKEN).approve(PAD, type(uint256).max);

        for (uint256 i = 0; i < 12; i++) {
            uint256 buyAmt = 0.10 ether + (i % 4) * 0.05 ether; // 0.10 .. 0.25
            pad.buy(TOKEN, buyAmt, 0, DL);
            pad.sell(TOKEN, 2_000_000 ether, 0, DL); // 2e24 tokens, safely < balance
        }

        vm.stopBroadcast();

        Launchpad.LaunchView memory v = pad.getLaunch(TOKEN);
        console2.log("graduated", v.graduated);
    }
}
