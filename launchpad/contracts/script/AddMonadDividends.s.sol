// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";

/// @title AddMonadDividends
/// @notice The custom-dividend "pay holders in ANY token" venue on Monad, matching BSC: a
/// standalone PancakeSwap-v2 launch venue (V2Launcher, which carries the per-token dividendToken)
/// plus the V2DividendRouter that funds those dividends. Reuses the live Monad VaultFactory. Does
/// NOT touch the existing bonding-curve pad - the v2 venue is standalone.
///
///   PRIVATE_KEY=<deployer> forge script script/AddMonadDividends.s.sol \
///     --rpc-url https://rpc.monad.xyz --broadcast --slow
contract AddMonadDividends is Script {
    address constant PANCAKE_V2_FACTORY = 0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E;
    address constant PANCAKE_V2_ROUTER = 0xB1Bc24c34e88f7D43D5923034E3a14B24DaACfF9; // the pricer
    address constant VAULT_FACTORY = 0x57eE13493991b1C83F89C84aB85A491ccCEDb451; // reuse the live one
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603; // 6dp
    address constant USDT0 = 0xe7cd86e13AC4309349F30B3435a9d337750fC82D; // 6dp

    function run() external {
        require(block.chainid == 143, "Monad mainnet (143) only");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);

        vm.startBroadcast(pk);
        // 1. The v2 launch venue. Its constructor deploys its own V2LpLocker (owner = deployer).
        V2Launcher launcher = new V2Launcher(PANCAKE_V2_FACTORY, deployer, 10, VAULT_FACTORY, deployer);
        // 2. Allow-list the pairing assets, with minimum opening liquidity in each quote's OWN units
        //    (USDC/USDT0 are 6dp - mins are in 1e6, not 1e18).
        launcher.setQuote(WMON, true, 1e18, 0); // 1 WMON floor
        launcher.setQuote(USDC, true, 100e6, 0); // 100 USDC
        launcher.setQuote(USDT0, true, 100e6, 0); // 100 USDT0
        // 3. The dividend funder. Its constructor proves the pricer (PancakeSwap v2 router) shares
        //    the launcher's factory and passes a live getAmountOut probe.
        V2DividendRouter router = new V2DividendRouter(address(launcher), PANCAKE_V2_ROUTER);
        vm.stopBroadcast();

        // Post-conditions - all reads.
        require(address(launcher.factory()) == PANCAKE_V2_FACTORY, "launcher on the wrong factory");
        require(launcher.quoteAllowed(WMON) && launcher.quoteAllowed(USDC) && launcher.quoteAllowed(USDT0), "quotes not allow-listed");
        require(address(router.launcher()) == address(launcher), "router names a different launcher");

        console2.log("V2Launcher       ", address(launcher));
        console2.log("V2LpLocker       ", address(launcher.locker()));
        console2.log("V2DividendRouter ", address(router));
    }
}
