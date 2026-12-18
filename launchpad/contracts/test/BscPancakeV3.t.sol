// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWBNB {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice THE V3LP MODE, ON PANCAKESWAP'S OWN V3, ON A FORK OF BNB CHAIN. Everything about the
/// single-sided instant-LP path is otherwise proved against a port of Uniswap v3-core or against
/// Base's real Uniswap v3 (BaseForkTax); this runs the SAME launch against PancakeSwap's OWN v3
/// factory and PancakeSwap's OWN pool code, with real WBNB. Nothing here is a mock except the
/// launchpad, and the launchpad is unchanged bytecode from the one that serves Uniswap.
///
/// It exists because PancakeSwap v3 renames every pool callback (`pancakeV3MintCallback`,
/// `pancakeV3SwapCallback`) and enables a different fee ladder (0.25%, never 0.3%). A pad that
/// only spoke Uniswap's names and only opened 0.3% pools was dead on arrival here. This proves
/// the adapted pad:
///   • auto-detects the 0.25% tier off Pancake's factory (FEE_TIER == 2500);
///   • opens and single-sided-seeds a real Pancake v3 pool at launch (pancakeV3MintCallback);
///   • trades in and out of it through LaunchRouter (pancakeV3SwapCallback), tax intact.
///
/// Chain-guarded, so a normal `forge test` skips it:
///
///   ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8555 --silent &
///   ~/.foundry/bin/forge test --match-contract BscPancakeV3 --rpc-url http://127.0.0.1:8555 -vv
contract BscPancakeV3Test is Test {
    uint256 constant DL = type(uint256).max;
    address constant PANCAKE_V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;

    Launchpad pad;
    LaunchRouter router;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    bool onBsc;

    function setUp() public {
        onBsc = block.chainid == 56;
        if (!onBsc) return;
        // The pad is handed PANCAKE's v3 factory - the very thing the pad used to refuse.
        pad = new Launchpad(PANCAKE_V3_FACTORY, WBNB, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 1.35 ether);
        router = new LaunchRouter(PANCAKE_V3_FACTORY, WBNB, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    function _wbnbTo(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWBNB(WBNB).deposit{value: amt}();
    }

    /// The pad picked 0.25% off Pancake's factory (not the 0.3% it opens on Uniswap), and there
    /// is a real pool at that tier once a V3LP token launches.
    function test_pad_auto_detects_pancake_quarter_percent_tier() public {
        if (!onBsc) return;
        assertEq(pad.FEE_TIER(), 2500, "a pad on Pancake's factory opens 0.25% pools");
        assertEq(IUniswapV3Factory(PANCAKE_V3_FACTORY).feeAmountTickSpacing(3000), 0, "Pancake has no 0.3% tier");

        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("PancakeInstant", "PCI", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        address pool = pad.getLaunch(token).pool;
        assertEq(pool, IUniswapV3Factory(PANCAKE_V3_FACTORY).getPool(token, WBNB, 2500), "the launch pool is Pancake's 0.25% pool");
        assertEq(IUniswapV3Pool(pool).fee(), 2500, "and it really is a 0.25% pool");
    }

    /// A 2% meme tax buy and sell both survive on PancakeSwap's real v3 - which means the mint
    /// callback seeded the pool and the swap callback settled the trades under Pancake's names.
    function test_v3lp_launch_buy_and_sell_on_REAL_pancake_v3() public {
        if (!onBsc) return;
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams("PancakeInstant", "PCI", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );

        // BUY: exercises pancakeV3SwapCallback on LaunchRouter against a pool the pad seeded via
        // pancakeV3MintCallback. If either name were wrong, this reverts instead of filling.
        _wbnbTo(alice, 2 ether);
        vm.startPrank(alice);
        IWBNB(WBNB).approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 1 ether, 0, alice, DL);
        vm.stopPrank();

        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 tax = IERC20(token).balanceOf(creator);
        console2.log("REAL Pancake v3 - pool sent:", got);
        console2.log("REAL Pancake v3 - buyer got:", aliceBal);
        console2.log("REAL Pancake v3 - creator 2% tax:", tax);
        assertGt(aliceBal, 0, "buy filled on real PancakeSwap v3");
        // The creator tax is 2% of the pool's GROSS output; `got` is the router's net return
        // (gross minus tax), so tax/got lands a hair above 2%. Assert it is there within
        // tolerance - the exact-2%-of-gross identity is not what a naive got*bps/10000 measures.
        assertApproxEqRel(tax, (got * 200) / 10000, 0.03e18, "creator got ~2% tax on real Pancake v3");
        assertGt(tax, 0, "the tax was actually siphoned");

        // SELL: back out through the router, tax on the way.
        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 baseBack = router.sell(token, IERC20(token).balanceOf(alice), 0, alice, DL);
        vm.stopPrank();
        assertGt(baseBack, 0, "sell filled on real PancakeSwap v3");
    }
}
