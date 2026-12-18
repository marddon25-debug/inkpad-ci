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

/// @notice Launches ONE bonding-curve token on Monad and trades it a handful of times so the
/// token page has a real curve chart + trade tape to verify (buys push the price up, a small
/// sell dips it). Buys total ~1.15 MON, well under the graduation threshold, so it stays on the
/// curve - which is exactly the CurveTrade-getLogs path the Monad logStep=100 fix restores.
contract LaunchMonadTest is Script {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    uint256 constant DL = type(uint256).max;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        Launchpad pad = Launchpad(PAD);

        vm.startBroadcast(pk);

        address token = pad.launch(
            Launchpad.LaunchParams(
                "Monad Chart Test",
                "MCHART",
                "ipfs://monad-chart-test",
                Launchpad.Mode.CURVE,
                Launchpad.Category.MEME,
                100, // 1% base tax (<= meme cap)
                Launchpad.LpMode.LOCK,
                0, // no elevated launch tax
                0, // no decay window
                address(0), // curve uses the canonical base
                0, // lock duration floored to MIN_LOCK at graduation (n/a here)
                0, // holdersBps
                0, // marketingBps
                address(0) // marketing wallet
            )
        );
        console2.log("TOKEN", token);

        // Fund WMON and let the pad pull it for buys.
        IWMON(WMON).deposit{value: 3 ether}();
        IWMON(WMON).approve(PAD, type(uint256).max);

        // Several small buys walk the curve up.
        pad.buy(token, 0.30 ether, 0, DL);
        pad.buy(token, 0.20 ether, 0, DL);
        pad.buy(token, 0.40 ether, 0, DL);
        pad.buy(token, 0.25 ether, 0, DL);

        // A small sell for a visible dip. Sell needs the pad to pull tokens.
        IERC20(token).approve(PAD, type(uint256).max);
        uint256 bal = IERC20(token).balanceOf(me);
        pad.sell(token, bal / 5, 0, DL);

        vm.stopBroadcast();

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        console2.log("graduated", v.graduated);
        console2.log("mode(0=V3LP,1=CURVE)", uint256(v.mode));
        console2.log("final token balance", IERC20(token).balanceOf(me));
    }
}
