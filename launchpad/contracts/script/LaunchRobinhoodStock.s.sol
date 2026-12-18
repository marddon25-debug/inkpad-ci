// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";

interface IUniV3Factory {
    function getPool(address, address, uint24) external view returns (address);
}

/// @notice Launches a token PAIRED AGAINST tokenized SPY (the S&P 500 · Robinhood Token) in
/// V3LP mode - seeded single-sided (zero SPY needed, just gas) - to prove stock pairing works.
contract LaunchRobinhoodStock is Script {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant SPY = 0x117cc2133c37B721F49dE2A7a74833232B3B4C0C; // S&P 500 tokenized
    address constant FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Launchpad pad = Launchpad(PAD);

        vm.startBroadcast(pk);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "SP500 Paired",
                "SP500V",
                "ipfs://sp500-paired-test",
                Launchpad.Mode.V3LP,
                Launchpad.Category.MEME,
                0, // no tax (simplest V3LP seed)
                Launchpad.LpMode.LOCK,
                0,
                0,
                SPY, // <-- pair against tokenized SPY, not the base WETH
                0,
                0,
                0,
                address(0)
            )
        );
        console2.log("TOKEN", token);
        vm.stopBroadcast();

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        console2.log("mode(0=V3LP)", uint256(v.mode));
        console2.log("quote", v.quote);
        address pool3000 = IUniV3Factory(FACTORY).getPool(token, SPY, 3000);
        console2.log("token/SPY pool", pool3000);
    }
}
