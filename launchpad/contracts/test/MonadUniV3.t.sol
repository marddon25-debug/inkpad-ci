// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWMON {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice THE FULL STACK, ON MONAD'S OWN UNISWAP V3, ON A FORK OF MONAD MAINNET. Monad's v3 is
/// a standard Uniswap v3 deployment (it enables the 0.3% tier), so the pad's Uniswap path - the
/// one every unit test and the Base fork already prove - is what runs here. This asserts that
/// the SAME bytecode, handed Monad's real factory and real WMON, opens a real pool and trades
/// through it: the "things working there" proof before a single MON is spent.
///
/// Chain-guarded (chainid 143), so a normal `forge test` skips it:
///
///   ~/.foundry/bin/anvil --fork-url https://rpc.monad.xyz --port 8555 --silent &
///   ~/.foundry/bin/forge test --match-contract MonadUniV3 --rpc-url http://127.0.0.1:8555 -vv
contract MonadUniV3Test is Test {
    uint256 constant DL = type(uint256).max;
    address constant MONAD_V3_FACTORY = 0x204FAca1764B154221e35c0d20aBb3c525710498;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;

    Launchpad pad;
    LaunchRouter router;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    bool onMonad;

    function setUp() public {
        onMonad = block.chainid == 143;
        if (!onMonad) return;
        pad = new Launchpad(MONAD_V3_FACTORY, WMON, feeRecipient, 10, 0, 5000, address(new VaultFactory()), 40_000 ether);
        router = new LaunchRouter(MONAD_V3_FACTORY, WMON, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    function _wmonTo(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWMON(WMON).deposit{value: amt}();
    }

    function test_pad_opens_on_monad_uniswap_v3_at_the_third_percent_tier() public {
        if (!onMonad) return;
        assertEq(pad.FEE_TIER(), 3000, "Monad's v3 is Uniswap-shaped: 0.3% tier");

        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("MonadInstant", "MON1", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        address pool = pad.getLaunch(token).pool;
        assertEq(pool, IUniswapV3Factory(MONAD_V3_FACTORY).getPool(token, WMON, 3000), "launch pool is Monad's 0.3% pool");
        assertEq(IUniswapV3Pool(pool).fee(), 3000, "and it really is a 0.3% pool");
    }

    function test_v3lp_launch_buy_and_sell_on_REAL_monad_uniswap_v3() public {
        if (!onMonad) return;
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("MonadInstant", "MON1", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );

        _wmonTo(alice, 2 ether);
        vm.startPrank(alice);
        IWMON(WMON).approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();

        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 tax = IERC20(token).balanceOf(creator);
        console2.log("REAL Monad v3 - pool sent:", got);
        console2.log("REAL Monad v3 - buyer got:", aliceBal);
        console2.log("REAL Monad v3 - creator 2% tax:", tax);
        assertGt(aliceBal, 0, "buy filled on real Monad Uniswap v3");
        assertApproxEqRel(tax, (got * 200) / 10000, 0.03e18, "creator got ~2% tax on real Monad v3");

        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 baseBack = router.sell(token, IERC20(token).balanceOf(alice), 0, alice, DL);
        vm.stopPrank();
        assertGt(baseBack, 0, "sell filled on real Monad Uniswap v3");
    }
}
