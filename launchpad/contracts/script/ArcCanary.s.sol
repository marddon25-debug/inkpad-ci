// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice The capped canary for Arc: launch ONE real token on the live pad, make the very
/// first buy on its fresh pool, then immediately sell the whole position back and measure
/// what came out.
///
/// The point is not that a launch "works". It is the one property this platform has to be
/// able to promise and cannot walk back: THE FIRST BUYER ON AN EMPTY POOL CAN GET OUT. A v3
/// launch seeds single-sided token liquidity, so the opening buy is the only quote in the
/// pool - if any path levies twice, or the exit is taxed on both legs, the first buyer is the
/// one who eats it, and they would find out with their own money. This proves it on mainnet,
/// with a capped amount, before anyone is invited.
///
/// SPEND is hard-capped. Everything is asserted before a single token is created: the chain,
/// the pad, that the pad is the V3LP-only build, and that the router belongs to this pad.
contract ArcCanary is Script {
    address constant PAD = 0x7d8089cb104325656f28D40aEa8CF309866Bf167;
    address constant ROUTER = 0x47C00317Cc8ca7358223215497165Dca7F0E44D4;
    address constant USDC = 0x3600000000000000000000000000000000000000;
    uint256 constant DL = type(uint256).max;
    /// 6-decimal USDC. 5 USDC: enough that fees and rounding are not the whole signal,
    /// small enough that a total loss is not an event.
    uint256 constant MAX_SPEND = 5e6;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        uint256 spend = vm.envOr("CANARY_SPEND", MAX_SPEND);
        require(spend <= MAX_SPEND, "canary: spend above the hard cap");

        Launchpad pad = Launchpad(PAD);
        LaunchRouter router = LaunchRouter(ROUTER);

        // ---- refuse to spend on the wrong chain or the wrong contracts -----------------
        require(block.chainid == 5042, "canary: not Arc");
        require(PAD.code.length > 0, "canary: no pad at PAD");
        require(address(pad.base()) == USDC, "canary: pad base is not Arc USDC");
        require(!pad.BASE_IS_18(), "canary: pad is not the 6-decimal V3LP-only build");
        require(address(pad.router()) == ROUTER, "canary: pad does not point at ROUTER");
        require(address(router.launchpad()) == PAD, "canary: router does not point back at the pad");

        uint256 usdcBefore = IERC20(USDC).balanceOf(me);
        require(usdcBefore >= spend, "canary: not enough USDC");
        console2.log("canary wallet          ", me);
        console2.log("USDC before (6dp)      ", usdcBefore);
        console2.log("spend (6dp)            ", spend);

        vm.startBroadcast(pk);

        address token = pad.launch(
            Launchpad.LaunchParams(
                "Pad Canary",
                "CANARY",
                "ipfs://pad-canary",
                Launchpad.Mode.V3LP,
                Launchpad.Category.MEME,
                100,                      // 1% creator tax, under the 2% meme cap
                Launchpad.LpMode.LOCK,    // LP -> TimelockLocker, floored to 90 days
                0,                        // no elevated launch tax: keep the exit measurement clean
                0,                        // no decay window
                address(0),               // pair against the canonical base (USDC)
                0,                        // lockDuration floored to MIN_LOCK
                0,                        // holdersBps
                0,                        // marketingBps
                address(0)                // marketing wallet
            )
        );
        console2.log("TOKEN                  ", token);

        // THE FIRST BUY on a pool that has never held quote.
        IERC20(USDC).approve(ROUTER, type(uint256).max);
        uint256 bought = router.buy(token, spend, 0, me, DL);
        console2.log("bought (18dp)          ", bought);
        require(bought > 0, "canary: the first buy filled nothing");
        require(IERC20(token).balanceOf(me) == bought, "canary: wallet does not hold what the router reported");

        // THE EXIT, immediately, same block-state, whole position.
        IERC20(token).approve(ROUTER, type(uint256).max);
        uint256 back = router.sell(token, bought, 0, me, DL);
        console2.log("returned (6dp)         ", back);

        vm.stopBroadcast();

        require(IERC20(token).balanceOf(me) == 0, "canary: position did not fully leave the wallet");
        require(back > 0, "canary: THE FIRST BUYER COULD NOT EXIT");

        uint256 bps = (back * 10000) / spend;
        console2.log("round trip, bps of principal returned:", bps);
        require(bps > 8500, "canary: first buyer recovered less than 85% - investigate before announcing");
        require(bps < 10000, "canary: round trip PROFITED with no price move - something is mispriced");

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        console2.log("mode (0=V3LP)          ", uint256(v.mode));
        console2.log("USDC after (6dp)       ", IERC20(USDC).balanceOf(me));
        console2.log("CANARY OK");
    }
}
