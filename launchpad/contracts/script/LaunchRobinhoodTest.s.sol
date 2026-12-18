// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";

interface IWETH {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Launches a bonding-curve test token on Robinhood + a few tiny buys/sell so the trades
/// history has real data. Amounts are minimal (tight deployer gas).
contract LaunchRobinhoodTest is Script {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    uint256 constant DL = type(uint256).max;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        Launchpad pad = Launchpad(PAD);

        vm.startBroadcast(pk);

        address token = pad.launch(
            Launchpad.LaunchParams(
                "Robinhood Test", "RHTEST", "ipfs://rh-test",
                Launchpad.Mode.CURVE, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK,
                0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        console2.log("TOKEN", token);

        IWETH(WETH).deposit{value: 0.0004 ether}();
        IWETH(WETH).approve(PAD, type(uint256).max);
        IERC20(token).approve(PAD, type(uint256).max);

        pad.buy(token, 0.00010 ether, 0, DL);
        pad.buy(token, 0.00008 ether, 0, DL);
        pad.buy(token, 0.00012 ether, 0, DL);
        uint256 bal = IERC20(token).balanceOf(me);
        pad.sell(token, bal / 5, 0, DL);

        vm.stopBroadcast();

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        console2.log("graduated", v.graduated);
        console2.log("mode(1=CURVE)", uint256(v.mode));
    }
}
