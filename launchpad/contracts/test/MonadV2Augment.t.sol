// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {IUniswapV2Factory} from "../src/v2/interfaces/IUniswapV2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWMON {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice Proves the Monad V2 augment (script/AddMonadV2.s.sol) against the LIVE Monad pad on a
/// fork: deploy a CurveGraduator on Monad's real PancakeSwap v2 factory, wire it, allow the
/// stables, then launch a bonding curve and buy it to graduation - and see it land on a real
/// PancakeSwap v2 PAIR, exactly like BSC. Impersonates the pad admin (no key needed on a fork).
///
///   anvil --fork-url https://rpc.monad.xyz --port 8555 --silent &
///   forge test --match-contract MonadV2Augment --rpc-url http://127.0.0.1:8555 -vv
contract MonadV2AugmentTest is Test {
    uint256 constant DL = type(uint256).max;
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant PANCAKE_V2_FACTORY = 0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603;
    uint256 constant GRAD_LP_SUPPLY = 200_000_000 ether;

    Launchpad pad;
    address admin;
    address alice = address(0xA11CE);
    bool onMonad;

    function setUp() public {
        onMonad = block.chainid == 143;
        if (!onMonad) return;
        pad = Launchpad(PAD);
        admin = pad.admin();
    }

    function _wmonTo(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWMON(WMON).deposit{value: amt}();
    }

    function test_augment_wires_pancake_v2_graduation_and_stables() public {
        if (!onMonad) return;

        vm.startPrank(admin);
        CurveGraduator grad = new CurveGraduator(PAD, PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, admin);
        pad.setGraduator(address(grad));
        pad.setQuote(USDC, true);
        vm.stopPrank();

        assertEq(pad.graduator(), address(grad), "graduator wired");
        assertEq(address(grad.factory()), PANCAKE_V2_FACTORY, "graduator on Pancake v2");
        assertTrue(pad.quoteAllowed(USDC), "USDC allow-listed");

        // A curve launched now records the v2 venue (gradV2), not v3.
        vm.prank(alice);
        address token = pad.launch(
            Launchpad.LaunchParams("MonadCurve", "MCV", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        assertTrue(pad.getLaunch(token).gradV2, "curve records the PancakeSwap v2 venue");

        // Buy it across the graduation target and see it graduate onto a REAL Pancake v2 pair.
        _wmonTo(alice, 12 ether);
        vm.startPrank(alice);
        IWMON(WMON).approve(PAD, type(uint256).max);
        pad.buy(token, 10 ether, 0, DL);
        vm.stopPrank();

        assertTrue(pad.getLaunch(token).graduated, "curve graduated");
        address pair = IUniswapV2Factory(PANCAKE_V2_FACTORY).getPair(token, WMON);
        assertTrue(pair != address(0) && pair.code.length > 0, "graduated onto a real PancakeSwap v2 pair");
        console2.log("graduated PancakeSwap v2 pair", pair);
    }
}
