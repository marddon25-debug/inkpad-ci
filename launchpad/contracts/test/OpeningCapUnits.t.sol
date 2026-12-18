// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {WETH9} from "../src/WETH9.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";

/// THE OPENING-CAP UNIT, per pairing asset.
///
/// MIN/MAX/DEFAULT_OPEN_MCAP are COUNTS of units. With the unit fixed at one whole token, a count
/// only means the same money when the token is worth about a dollar. Measured 2026-09-25 at
/// ETH $2,688, BNB $773.60, MON $0.02575:
///
///     base    floor (100 whole)   default (5,000 whole)
///     WETH    $268,800            $13.4M
///     WBNB    $77,360             $3.87M
///     WMON    $2.58               $129
///
/// Every number is wrong for a memecoin in one direction or the other, and the MON floor is the
/// exact bug the floor exists to prevent. These tests pin the fix: the admin sets what one unit
/// is worth per asset, the pool opens exactly there, and the floor moves with it.
contract OpeningCapUnitsTest is Test {
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchRouter router;
    MockERC20 usdc; // 6 dp
    MockERC20 wmonLike; // 18 dp, a coin worth cents

    address creator = address(0xC0FFEE);
    address stranger = address(0xBAD);
    uint256 constant DL = type(uint256).max;
    uint256 constant SUPPLY = 1_000_000_000e18;

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), address(0xFEE), 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        usdc = new MockERC20("USD Coin", "USDC", 6, 0);
        wmonLike = new MockERC20("Wrapped MON", "WMON", 18, 0);
        pad.setQuote(address(usdc), true);
        pad.setQuote(address(wmonLike), true);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    function _p(address quote) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "Cap", "CAP", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
            0, Launchpad.LpMode.LOCK, 0, 0, quote, 0, 0, 0, address(0)
        );
    }

    /// The pool's opening fully-diluted value in RAW quote, read straight off slot0.
    function _fdvRaw(address token) internal view returns (uint256) {
        IUniswapV3Pool pool = IUniswapV3Pool(pad.poolOf(token));
        (uint160 sqrtP,,,,,,) = pool.slot0();
        // price = token1 per token0, Q192
        uint256 priceX192 = uint256(sqrtP) * uint256(sqrtP);
        if (pool.token0() == token) {
            // quote per token
            return (priceX192 / (1 << 96)) * SUPPLY / (1 << 96);
        }
        // token per quote -> invert
        return SUPPLY * (1 << 96) / (priceX192 / (1 << 96));
    }

    function _assertNear(uint256 got, uint256 want, string memory why) internal pure {
        uint256 diff = got > want ? got - want : want - got;
        assertLe(diff * 10_000, want, why); // within 0.01%
    }

    function test_defaultUnitIsOneWholeToken() public view {
        assertEq(pad.mcapUnitOf(address(usdc)), 1e6, "USDC unit is one whole USDC");
        assertEq(pad.mcapUnitOf(address(weth)), 1e18, "WETH unit is one whole WETH until set");
    }

    function test_unsetUnitKeepsTheOriginalEncoding() public {
        vm.prank(creator);
        (address token,) = pad.launchAt(_p(address(usdc)), 5_000, 0, 0, 0, DL);
        _assertNear(_fdvRaw(token), 5_000e6, "5,000 whole USDC, exactly as before");
    }

    function test_wethUnitOpensWhereTheUnitSays() public {
        pad.setQuoteUnit(address(weth), 1e15); // 0.001 WETH
        vm.prank(creator);
        (address token,) = pad.launchAt(_p(address(0)), 5_000, 0, 0, 0, DL);
        _assertNear(_fdvRaw(token), 5e18, "5,000 units of 0.001 WETH is a 5 WETH cap, not 5,000 WETH");
    }

    function test_theFloorMovesWithTheUnit() public {
        pad.setQuoteUnit(address(weth), 1e15);
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.BadMcap.selector);
        pad.launchAt(_p(address(0)), 99, 0, 0, 0, DL);
        (address token,) = pad.launchAt(_p(address(0)), 100, 0, 0, 0, DL);
        vm.stopPrank();
        _assertNear(_fdvRaw(token), 1e17, "floor is 100 units = 0.1 WETH");
    }

    function test_centCoinUnitRaisesTheFloor() public {
        // 100 whole MON at $0.02575 is a $2.58 floor; 100 units of 100 MON is $258.
        pad.setQuoteUnit(address(wmonLike), 100e18);
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.BadMcap.selector);
        pad.launchAt(_p(address(wmonLike)), 99, 0, 0, 0, DL);
        (address token,) = pad.launchAt(_p(address(wmonLike)), 100, 0, 0, 0, DL);
        vm.stopPrank();
        _assertNear(_fdvRaw(token), 10_000e18, "floor is 10,000 MON, not 100");
    }

    function test_plainLaunchUsesDefaultCountTimesUnit() public {
        pad.setQuoteUnit(address(weth), 1e15);
        vm.prank(creator);
        address token = pad.launch(_p(address(0)));
        _assertNear(_fdvRaw(token), 5e18, "launch() with no cap opens at 5,000 units = 5 WETH");
    }

    function test_zeroRestoresWholeUnits() public {
        pad.setQuoteUnit(address(weth), 1e15);
        pad.setQuoteUnit(address(weth), 0);
        assertEq(pad.mcapUnitOf(address(weth)), 1e18, "0 means whole units again");
    }

    function test_unitCannotPriceATokenAboveOneRawQuotePerRawToken() public {
        uint256 ceiling = SUPPLY / pad.MAX_OPEN_MCAP(); // 1e20
        vm.expectRevert(Launchpad.BadMcap.selector);
        pad.setQuoteUnit(address(wmonLike), ceiling + 1);
        pad.setQuoteUnit(address(wmonLike), ceiling);
        vm.prank(creator);
        (address token,) = pad.launchAt(_p(address(wmonLike)), pad.MAX_OPEN_MCAP(), 0, 0, 0, DL);
        _assertNear(_fdvRaw(token), SUPPLY, "the largest cap prices one raw quote per raw token, no higher");
    }

    function test_onlyAdminSetsUnits() public {
        address[] memory qs = new address[](1);
        uint256[] memory us = new uint256[](1);
        qs[0] = address(weth);
        us[0] = 1e15;
        vm.startPrank(stranger);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setQuoteUnit(address(weth), 1e15);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setQuotes(qs, true, us);
        vm.stopPrank();
        assertEq(pad.mcapUnitOf(address(weth)), 1e18, "unchanged");
    }

    function test_batchAllowsAndPricesManyAssetsAtOnce() public {
        MockERC20 a = new MockERC20("A", "A", 18, 0);
        MockERC20 b = new MockERC20("B", "B", 8, 0);
        address[] memory qs = new address[](2);
        uint256[] memory us = new uint256[](2);
        qs[0] = address(a);
        qs[1] = address(b);
        us[0] = 1e16;
        us[1] = 0;
        pad.setQuotes(qs, true, us);
        assertTrue(pad.quoteAllowed(address(a)) && pad.quoteAllowed(address(b)), "both allowed");
        assertEq(pad.mcapUnitOf(address(a)), 1e16, "A has its unit");
        assertEq(pad.mcapUnitOf(address(b)), 1e8, "B keeps whole units");

        // and a batch can take them away again
        pad.setQuotes(qs, false, us);
        assertFalse(pad.quoteAllowed(address(a)) || pad.quoteAllowed(address(b)), "both removed");
    }

    function test_batchRejectsMismatchedLengths() public {
        address[] memory qs = new address[](2);
        uint256[] memory us = new uint256[](1);
        qs[0] = address(usdc);
        qs[1] = address(wmonLike);
        vm.expectRevert(Launchpad.BadSplit.selector);
        pad.setQuotes(qs, true, us);
    }

    /// A unit-priced pool is a real market: a small buy fills at the cap the unit implies.
    function test_unitPricedPoolTradesAtTheImpliedCap() public {
        pad.setQuoteUnit(address(weth), 1e15);
        vm.prank(creator);
        (address token,) = pad.launchAt(_p(address(0)), 5_000, 0, 0, 0, DL); // 5 WETH cap
        address alice = address(0xA11CE);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        weth.deposit{value: 1 ether}();
        weth.approve(address(router), type(uint256).max);
        uint256 spend = 1e15; // 0.001 WETH, 0.02% of the cap
        uint256 got = router.buy(token, spend, 0, alice, DL);
        vm.stopPrank();
        assertGt(got, 0, "the pool fills");
        uint256 impliedFdv = (spend * SUPPLY) / got;
        // pool fee + platform fee + the price walk of the fill itself: within a few percent
        assertGt(impliedFdv, 5e18, "never cheaper than the opening cap");
        assertLt(impliedFdv, 5.5e18, "and close to it: 5 WETH, not 5,000 WETH");
    }
}
