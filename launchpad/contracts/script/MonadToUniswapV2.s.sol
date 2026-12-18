// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";

/// @title MonadToUniswapV2
/// @notice Move EVERYTHING v2 on Monad from PancakeSwap onto UNISWAP v2 - the chain's deeper v2
/// venue (21,253 pairs vs Pancake's 13,051) and, crucially, the SAME brand as the Uniswap-v3
/// launchpad Monad already runs on, so nothing on Monad is mislabelled "PancakeSwap". Rewires the
/// curve graduation onto Uniswap v2 and stands up the any-token dividend venue there too. The old
/// PancakeSwap graduator is simply unwired (setGraduator replaces it); it holds no funds.
///
///   PRIVATE_KEY=<deployer> forge script script/MonadToUniswapV2.s.sol \
///     --rpc-url https://rpc.monad.xyz --broadcast --slow
contract MonadToUniswapV2 is Script {
    uint256 internal constant GRAD_LP_SUPPLY = 200_000_000 ether;

    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant UNI_V2_FACTORY = 0x182a927119D56008d921126764bF884221b10f59; // 21,253 pairs
    address constant UNI_V2_ROUTER = 0x4B2ab38DBF28D31D467aA8993f6c2585981D6804; // the pricer
    address constant VAULT_FACTORY = 0x57eE13493991b1C83F89C84aB85A491ccCEDb451; // reuse
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603; // 6dp
    address constant USDT0 = 0xe7cd86e13AC4309349F30B3435a9d337750fC82D; // 6dp

    function run() external {
        require(block.chainid == 143, "Monad mainnet (143) only");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        Launchpad pad = Launchpad(PAD);
        require(pad.admin() == deployer, "deployer is not the pad admin");

        vm.startBroadcast(pk);
        // 1. Curve graduation onto Uniswap v2 (replaces the PancakeSwap graduator).
        CurveGraduator grad = new CurveGraduator(PAD, UNI_V2_FACTORY, GRAD_LP_SUPPLY, deployer);
        pad.setGraduator(address(grad));
        // 2. The any-token dividend venue on Uniswap v2 (V2Launcher carries dividendToken; the
        //    router funds it). Pricer = Uniswap v2 router (its factory() == UNI_V2_FACTORY).
        V2Launcher launcher = new V2Launcher(UNI_V2_FACTORY, deployer, 10, VAULT_FACTORY, deployer);
        launcher.setQuote(WMON, true, 1e18, 0);
        launcher.setQuote(USDC, true, 100e6, 0);
        launcher.setQuote(USDT0, true, 100e6, 0);
        V2DividendRouter router = new V2DividendRouter(address(launcher), UNI_V2_ROUTER);
        vm.stopBroadcast();

        require(pad.graduator() == address(grad), "graduator not rewired");
        require(address(grad.factory()) == UNI_V2_FACTORY, "graduator on the wrong factory");
        require(address(launcher.factory()) == UNI_V2_FACTORY, "launcher on the wrong factory");
        require(address(router.launcher()) == address(launcher), "router names a different launcher");

        console2.log("CurveGraduator (Uniswap v2)", address(grad));
        console2.log("V2LpLocker                 ", address(grad.locker()));
        console2.log("V2Launcher                 ", address(launcher));
        console2.log("V2Launcher LpLocker        ", address(launcher.locker()));
        console2.log("V2DividendRouter           ", address(router));
    }
}
