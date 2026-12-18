// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Proves the multi-wallet opening bundle on a REAL Monad curve launch: one creator tx
/// spreads the opening supply across N burner wallets and pays the platform fee.
/// forge test --fork-url https://rpc.monad.xyz --match-contract LaunchBundlerCurve -vv
contract LaunchBundlerCurveTest is Test {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    uint256 constant DL = type(uint256).max;
    bool on;

    function setUp() public {
        on = block.chainid == 143;
    }

    function test_multi_wallet_opening_bundle() public {
        if (!on) return;
        Launchpad pad = Launchpad(PAD);
        LaunchBundler bundler = new LaunchBundler(PAD);
        address feeRecipient = pad.feeRecipient();

        // creator launches a CURVE token (creator = this test's caller, NOT the bundler)
        address creator = address(0xC0FFEE);
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "Bundle Me", "BNDL", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 0,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        // creator is the user's EOA (it called launch directly); the bundler only buys.

        // 4 burner wallets, varied opening sizes
        address[] memory recips = new address[](4);
        uint256[] memory amts = new uint256[](4);
        recips[0] = address(0xB1); amts[0] = 0.5 ether;
        recips[1] = address(0xB2); amts[1] = 0.3 ether;
        recips[2] = address(0xB3); amts[2] = 0.8 ether;
        recips[3] = address(0xB4); amts[3] = 0.2 ether;
        uint256 total = 1.8 ether;
        uint16 feeBps = 100; // 1%
        uint256 fee = (total * feeBps) / 10000;

        uint256 feeBalBefore = _bal(pad, feeRecipient);
        vm.deal(creator, total + fee + 0.01 ether);
        vm.prank(creator);
        bundler.bundleBuyCurve{value: total + fee}(token, recips, amts, feeBps, DL);

        // every recipient got tokens; later (bigger-price) buys still non-zero
        for (uint256 i; i < 4; i++) {
            uint256 b = IERC20(token).balanceOf(recips[i]);
            assertGt(b, 0, "recipient got tokens");
            console2.log("recipient", i, b);
        }
        // curve price rose across the bundle: recip[0] (0.5) got more per-wei than recip[2] (0.8)?
        // just assert distribution spread the supply and the platform earned its fee.
        // feeRecipient earns the bundle fee PLUS the curve's own 0.1% trade fee on each buy, so
        // the delta is >= the bundle fee (never less).
        assertGe(_bal(pad, feeRecipient) - feeBalBefore, fee, "platform earned at least the bundle fee");
        // bundler holds nothing after (no dangling tokens or base or allowance)
        assertEq(IERC20(token).balanceOf(address(bundler)), 0, "bundler holds no token");
        assertEq(_bal(pad, address(bundler)), 0, "bundler holds no base");
        console2.log("fee to platform (wei)", fee);
    }

    function _bal(Launchpad pad, address who) internal view returns (uint256) {
        return IERC20(pad.base()).balanceOf(who);
    }
}
