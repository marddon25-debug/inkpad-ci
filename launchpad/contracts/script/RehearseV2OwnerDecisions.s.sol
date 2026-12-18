// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWrapped {
    function deposit() external payable;
}

interface IV2RouterR {
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) external view returns (uint256);
}

interface IPairR {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
}

/// @title RehearseV2OwnerDecisions - FORK-ONLY rehearsal of the 2026-10-17 V2Launcher.
/// Deploys a NEW V2Launcher on an anvil fork, launches with the web's call (lpMode 3, 90 days),
/// buys and sells through PadFeeRouter, and asserts the owner decisions on the chain's real v2
/// venue. Refuses to run anywhere but a local anvil (chain must answer `anvil_nodeInfo`).
///
///   anvil --fork-url <rpc> --auto-impersonate --port <p>
///   V2_FACTORY=… V2_ROUTER=… QUOTE=<wrapped native> QUOTE_MIN=… VAULT_FACTORY=… \
///   FEE_RECIPIENT=… forge script script/RehearseV2OwnerDecisions.s.sol \
///     --rpc-url http://127.0.0.1:<p> --broadcast --unlocked --sender <any funded address>
contract RehearseV2OwnerDecisions is Script {
    uint16 constant TAX = 600;
    uint16 constant PFEE = 10;

    address router;
    address quote;
    uint256 qmin;
    address feeRecipient;
    address me;
    address trader;
    address constant APP_FEE_TO = address(0xA99A99);
    V2Launcher launcher;
    PadFeeRouter fixedR; // src/PadFeeRouter.sol (v2 swap sides fixed, review V2-1)
    address token;
    address pair;

    function run() external {
        // Local anvil only: a mainnet RPC does not implement anvil_nodeInfo.
        vm.rpc("anvil_nodeInfo", "[]");
        router = vm.envAddress("V2_ROUTER");
        quote = vm.envAddress("QUOTE");
        qmin = vm.envUint("QUOTE_MIN");
        feeRecipient = vm.envAddress("FEE_RECIPIENT");
        trader = vm.envAddress("TRADER"); // a second unlocked, funded address
        me = msg.sender;
        _deployAndLaunch();
        _checkLaunch();
        uint256 out = _buy();
        _sell(out);
        console2.log("REHEARSAL OK");
    }

    function _deployAndLaunch() internal {
        vm.startBroadcast();
        launcher = new V2Launcher(vm.envAddress("V2_FACTORY"), feeRecipient, PFEE, vm.envAddress("VAULT_FACTORY"), me);
        launcher.setQuote(quote, true, qmin, 0);
        fixedR = new PadFeeRouter(APP_FEE_TO, 30);
        launcher.setPlatformShareBps(2500);
        IWrapped(quote).deposit{value: qmin}();
        IERC20(quote).approve(address(launcher), qmin);

        V2Launcher.LaunchParams memory p;
        p.name = "Rehearsal";
        p.symbol = "RHS";
        p.metadataURI = "ipfs://rehearsal";
        p.quote = quote;
        p.quoteAmount = qmin;
        p.category = V2Launcher.Category.UTILITY;
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM; // the web's call
        p.lockDuration = 90 days; // the web's call (ignored: always exactly 90 days)
        p.taxBps = TAX;
        p.salt = keccak256("rehearsal-2026-10-17");
        (token, pair) = launcher.launch(p);
        vm.stopBroadcast();
        console2.log("launcher", address(launcher));
        console2.log("locker  ", address(launcher.locker()));
        console2.log("token   ", token);
        console2.log("pair    ", pair);
    }

    function _checkLaunch() internal view {
        // ── 1. LP: 90 days, platform ──
        V2LpLocker locker = launcher.locker();
        (, address ben, uint256 amt, uint64 ut, bool exists,,, bool secured) = locker.lockInfo(token);
        require(exists && secured && ben == me && amt == launcher.getLaunch(token).lpMinted, "lock");
        require(ut == block.timestamp + 90 days, "exactly 90 days");
        require(locker.platformCustody(token), "platform custody");
        require(IERC20(pair).balanceOf(address(locker)) == amt, "locker holds LP");
        // ── 3. 1% to the platform, stamped, no exemption ──
        require(IERC20(token).balanceOf(feeRecipient) == 10_000_000 ether, "exactly 1%");
        require(launcher.platformSupplyOf(token) == 100, "stamped");
        require(!V2LaunchToken(token).taxExempt(feeRecipient), "no exemption");
        require(V2LaunchToken(token).platformShareBps() == 2500, "share read live");
        (uint256 rT,) = _res(pair, token);
        require(rT == 990_000_000 ether, "pair seeded with 99%");
    }

    function _buy() internal returns (uint256 out) {
        uint256 amountIn = qmin / 100;
        (uint256 rT, uint256 rQ) = _res(pair, token);
        uint256 fee = (amountIn * 30) / 10000;
        uint256 poolOut = IV2RouterR(router).getAmountOut(amountIn - fee, rQ, rT);
        uint256 expOut = poolOut - (poolOut * TAX) / 10000 - (poolOut * PFEE) / 10000;
        uint256 cr0 = IERC20(token).balanceOf(me);
        vm.startBroadcast(trader);
        IERC20(quote).approve(address(fixedR), type(uint256).max);
        out = fixedR.v2Buy(router, token, quote, amountIn, expOut, trader, block.timestamp + 600);
        vm.stopBroadcast();
        require(IERC20(token).balanceOf(trader) == out, "buy: delivered");
        require(out == expOut, "buy: net min-out exact, levy applied");
        require(IERC20(quote).balanceOf(APP_FEE_TO) == fee, "buy: app fee 30 bps exact");
        uint256 c = (poolOut * TAX) / 10000;
        require(IERC20(token).balanceOf(me) - cr0 == c - (c * 2500) / 10000, "buy: creator part less 25%");
        console2.log("buy  in/out", amountIn, out);
    }

    function _sell(uint256 out) internal {
        uint256 sellIn = out / 2;
        (uint256 rT, uint256 rQ) = _res(pair, token);
        uint256 arrived = sellIn - (sellIn * TAX) / 10000 - (sellIn * PFEE) / 10000;
        uint256 gross = IV2RouterR(router).getAmountOut(arrived, rT, rQ);
        uint256 expNet = gross - (gross * 30) / 10000;
        uint256 app0 = IERC20(quote).balanceOf(APP_FEE_TO);
        uint256 q0 = IERC20(quote).balanceOf(trader);
        vm.startBroadcast(trader);
        IERC20(token).approve(address(fixedR), type(uint256).max);
        uint256 net = fixedR.v2Sell(router, token, quote, sellIn, expNet, trader, block.timestamp + 600);
        vm.stopBroadcast();
        require(net == expNet && IERC20(quote).balanceOf(trader) - q0 == expNet, "sell: net exact");
        require(IERC20(quote).balanceOf(APP_FEE_TO) - app0 == (gross * 30) / 10000, "sell: app fee exact");
        require(
            IERC20(token).balanceOf(address(fixedR)) == 0 && IERC20(quote).balanceOf(address(fixedR)) == 0,
            "router empty"
        );
        console2.log("sell in/net", sellIn, net);
    }

    function _res(address pr, address tk) internal view returns (uint256 rT, uint256 rQ) {
        (uint112 r0, uint112 r1,) = IPairR(pr).getReserves();
        return IPairR(pr).token0() == tk ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }
}
