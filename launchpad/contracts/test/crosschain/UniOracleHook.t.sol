// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {UniOracleHook} from "../../src/crosschain/UniOracleHook.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

contract MockToken is ERC20 {
    uint8 internal immutable dec;

    constructor(string memory s, uint8 d) ERC20(s, s) {
        dec = d;
        _mint(msg.sender, 1e40);
    }

    function decimals() public view override returns (uint8) {
        return dec;
    }
}

/// The hook on a real v4 PoolManager, against a real local "home" pool (a plain v4 pool: 6-dp quote, the token,
/// several LP positions, LP fee 0). A differential fuzz: random layouts and random trades, every fill here replayed on
/// the home pool, must agree exactly (amounts and the new sqrtPrice / tick / liquidity). Then every refusal (stale,
/// keeper down, oversized: fill / window / depth / inventory / lag, paused), the leaked-pusher bound, slot0 following
/// the price, one pool by the owner only, no LPs, inventory only to the treasury.
contract UniOracleHookTest is Test {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    PoolManager pm;
    PoolSwapTest router;
    PoolModifyLiquidityTest lp;
    MockToken usdc;
    MockToken homeTok;
    MockToken copy;
    UniOracleHook hook;
    PoolKey key; // the hook's pool (gas coin / copy)
    PoolKey homeKey; // the stand-in home pool (usdc / homeTok)
    bool tokenIs0;
    address owner = address(0x0A0A);
    address pusher = address(0xB0B0);
    address keeper = address(0xBEEF);
    address treasury = address(0x7EA5);
    address guardian = address(0x6A6A);
    address alice = address(0xA11CE);
    uint256 constant RATE = 3000e6 * 1e18; // $3,000 per ETH
    uint256 constant RATE_ONE = 1e36;

    function limits() internal pure returns (UniOracleHook.Limits memory l) {
        l.maxFillTokens = type(uint128).max;
        l.maxFillQuote = type(uint128).max;
        l.windowTokensOut = type(uint128).max;
        l.windowQuoteOut = type(uint128).max;
        l.window = 60;
        l.maxAge = 30;
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        pm = new PoolManager(address(this));
        router = new PoolSwapTest(IPoolManager(address(pm)));
        lp = new PoolModifyLiquidityTest(IPoolManager(address(pm)));
        usdc = new MockToken("USDC", 6);
        homeTok = new MockToken("HOME", 18);
        copy = new MockToken("CPY", 18);
        tokenIs0 = address(homeTok) < address(usdc);
        homeKey = tokenIs0
            ? PoolKey(Currency.wrap(address(homeTok)), Currency.wrap(address(usdc)), 0, 60, IHooks(address(0)))
            : PoolKey(Currency.wrap(address(usdc)), Currency.wrap(address(homeTok)), 0, 60, IHooks(address(0)));
        // home price: 1 token = $0.0001, i.e. 1e16 raw tokens per raw USDC unit (sqrt = 1e8)
        int24 t = TickMath.getTickAtSqrtPrice(uint160(uint256(1e8) << 96));
        if (tokenIs0) t = -t;
        pm.initialize(homeKey, TickMath.getSqrtPriceAtTick((t / 60) * 60));
        for (uint256 i; i < 3; i++) {
            MockToken m = i == 0 ? usdc : i == 1 ? homeTok : copy;
            m.approve(address(lp), type(uint256).max);
            m.transfer(alice, 1e38);
            vm.prank(alice);
            m.approve(address(router), type(uint256).max);
        }
        address at = address(uint160(0x4444 << 144) | uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 3)));
        deployCodeTo("UniOracleHook.sol:UniOracleHook", abi.encode(address(pm), address(copy), owner, pusher, keeper, treasury, limits()), at);
        hook = UniOracleHook(payable(at));
        key = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(copy)), 0, 60, IHooks(at));
        vm.prank(owner);
        pm.initialize(key, TickMath.getSqrtPriceAtTick(0));
        copy.approve(at, type(uint256).max);
        hook.deposit(Currency.wrap(address(copy)), 1e36);
        vm.deal(address(this), 1e9 ether);
        hook.deposit{value: 1e8 ether}(Currency.wrap(address(0)), 1e8 ether);
        vm.deal(alice, 1e8 ether);
    }

    // ── the home pool and the push (what the keeper reads and sends) ──

    function addHome(int24 lo, int24 hi, uint128 L) internal {
        lp.modifyLiquidity(homeKey, ModifyLiquidityParams(lo, hi, int256(uint256(L)), 0), "");
    }

    function homeState() internal view returns (uint160 sp, int24 tick, uint128 L) {
        (sp, tick,,) = IPoolManager(address(pm)).getSlot0(homeKey.toId());
        L = IPoolManager(address(pm)).getLiquidity(homeKey.toId());
    }

    function push(int16 span) internal {
        (uint160 sp, int24 tick, uint128 L) = homeState();
        int24 c = tick / 60;
        if (tick < 0 && tick % 60 != 0) c--;
        int16 lo = int16(c >> 8) - span;
        int16 hi = int16(c >> 8) + span;
        int16[] memory words = new int16[](uint16(hi - lo + 1));
        uint256[] memory bits = new uint256[](words.length);
        uint256 n;
        for (uint256 i; i < words.length; i++) {
            words[i] = lo + int16(uint16(i));
            bits[i] = IPoolManager(address(pm)).getTickBitmap(homeKey.toId(), words[i]);
            for (uint256 b; b < 256; b++) if (bits[i] & (1 << b) != 0) n++;
        }
        int24[] memory ticks = new int24[](n);
        int128[] memory nets = new int128[](n);
        n = 0;
        for (uint256 i; i < words.length; i++) {
            for (uint256 b; b < 256; b++) {
                if (bits[i] & (1 << b) == 0) continue;
                ticks[n] = (int24(words[i]) * 256 + int24(uint24(b))) * 60;
                (, nets[n]) = IPoolManager(address(pm)).getTickLiquidity(homeKey.toId(), ticks[n]);
                n++;
            }
        }
        vm.startPrank(pusher);
        hook.pushLayout(60, tokenIs0, lo, hi, words, bits, ticks, nets);
        hook.pushPrice(sp, tick, L, hook.fills(), RATE);
        vm.stopPrank();
    }

    function defaultHome() internal {
        (, int24 tick,) = homeState();
        int24 b = (tick / 60) * 60;
        addHome(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), 1e22);
        addHome(b - 6_000, b + 6_000, 5e22);
        push(3);
    }

    function swapRh(bool isBuy, int256 amountSpecified) internal returns (BalanceDelta d) {
        vm.prank(alice);
        d = router.swap{value: isBuy ? 1e7 ether : 0}(
            key,
            SwapParams(isBuy, amountSpecified, isBuy ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function swapRhExternal(bool isBuy, int256 amountSpecified) external {
        swapRh(isBuy, amountSpecified);
    }

    function swapHome(bool zeroForOne, int256 amountSpecified) internal returns (BalanceDelta d) {
        vm.prank(alice);
        d = router.swap(
            homeKey,
            SwapParams(zeroForOne, amountSpecified, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function abs(int128 x) internal pure returns (uint256) {
        return uint256(int256(x < 0 ? -x : x));
    }

    /// the fill here, then the keeper's replay of its home swap on the home pool: they must agree exactly
    function both(bool isBuy, bool exactIn, uint256 amount) internal {
        BalanceDelta d = swapRh(isBuy, exactIn ? -int256(amount) : int256(amount));
        (bool zfo, int128 spec) = hook.homeSwapOf(hook.fills());
        BalanceDelta h = swapHome(zfo, spec);
        (uint256 hTok, uint256 hQ) = tokenIs0 ? (abs(h.amount0()), abs(h.amount1())) : (abs(h.amount1()), abs(h.amount0()));
        uint256 rEth = abs(d.amount0());
        assertEq(abs(d.amount1()), hTok, "the same tokens, to the wei");
        if (isBuy && exactIn) assertEq(hQ, FullMath.mulDiv(rEth, RATE, RATE_ONE), "the same quote in");
        else if (isBuy) assertEq(rEth, FullMath.mulDivRoundingUp(hQ, RATE_ONE, RATE), "quote in, converted up");
        else if (exactIn) assertEq(rEth, FullMath.mulDiv(hQ, RATE_ONE, RATE), "quote out, converted down");
        else assertEq(hQ, FullMath.mulDivRoundingUp(rEth, RATE, RATE_ONE), "quote out, converted up on home");
        (uint160 a, int24 t, uint128 l) = homeState();
        (uint160 b, int24 u, uint128 m) = hook.live();
        assertEq(b, a, "the same sqrtPrice");
        assertEq(u, t, "the same tick");
        assertEq(m, l, "the same liquidity");
    }

    // ───────────────────────────── exact parity (differential fuzz) ─────────────────────────────

    function testFuzz_randomLayoutsAndTradesMatchHomeExactly(uint256 seed) public {
        (, int24 tick,) = homeState();
        int24 b = (tick / 60) * 60;
        addHome(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), uint128(1e21 + seed % 1e22));
        for (uint256 i; i < 4; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, "pos", i)));
            int24 lo = b - int24(int256(60 * (1 + r % 300)));
            int24 hi = b + int24(int256(60 * (1 + (r >> 20) % 300)));
            if (i == 3) (lo, hi) = (b + 60 * 50, b + 60 * 250); // one wholly above the price
            addHome(lo, hi, uint128(1e20 + (r >> 40) % 1e23));
        }
        push(4);
        for (uint256 i; i < 24; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, "trade", i)));
            bool isBuy = r % 2 == 0;
            bool exactIn = (r >> 1) % 2 == 0;
            uint256 size = 1 + (r >> 8) % 10_000;
            // gas coin: up to 1 ETH ($3k); tokens: up to 3e7 (also $3k at $0.0001)
            uint256 amount = (isBuy == exactIn) ? size * 1e14 : size * 3_000e18;
            both(isBuy, exactIn, amount);
            if (i % 5 == 4) push(4);
        }
    }

    // ───────────────────────────── refusals ─────────────────────────────

    function test_staleStateAndKeeperDowntimeRefuse() public {
        defaultHome();
        swapRh(true, -0.01 ether);
        vm.warp(block.timestamp + 30); // the last second of maxAge: still trades
        swapRh(true, -0.01 ether);
        vm.warp(block.timestamp + 1); // the keeper went quiet: no fill at an old price
        vm.expectRevert();
        swapRh(true, -0.01 ether);
        vm.expectRevert();
        swapRh(false, -1_000e18);
        push(3); // back
        swapRh(true, -0.01 ether);
    }

    function test_tooManyUnmirroredFillsRefuse() public {
        defaultHome();
        uint256 cap = hook.MAX_PENDING();
        for (uint256 i; i < cap; i++) swapRh(true, -0.001 ether);
        vm.expectRevert(); // TooLarge("lag"): MAX_PENDING fills not yet on home
        swapRh(true, -0.001 ether);
        for (uint256 i; i < cap; i++) {
            (bool z, int128 s) = hook.homeSwapOf(uint64(i + 1));
            swapHome(z, s);
        }
        push(3);
        swapRh(true, -0.001 ether);
    }

    /// review F1: the pending slots can't be filled with dust (each fill costs at least minFillQuote)
    function test_dustCannotFillThePendingSlots() public {
        defaultHome();
        UniOracleHook.Limits memory l = limits();
        l.minFillQuote = 0.001 ether;
        vm.prank(owner);
        hook.setLimits(l);
        vm.expectRevert(); // under the minimum, buy
        swapRh(true, -333_333_334);
        vm.expectRevert(); // under the minimum, sell (pays out under 0.001 ETH)
        swapRh(false, -1e18);
        swapRh(true, -0.001 ether);
    }

    /// review F2: a layout push alone changes nothing: a state prices on the shape it was pushed with
    function test_layoutAloneDoesNotReprice() public {
        defaultHome();
        uint256 q0 = hook.quoteExactIn(false, 50_000_000e18);
        int16[] memory w = new int16[](0);
        uint256[] memory bits = new uint256[](0);
        int24[] memory ticks = new int24[](0);
        int128[] memory nets = new int128[](0);
        vm.prank(pusher);
        hook.pushLayout(60, tokenIs0, -58, 57, w, bits, ticks, nets); // a different (empty) shape, not yet priced
        assertEq(hook.quoteExactIn(false, 50_000_000e18), q0, "still priced on the pushed state's own layout");
    }

    /// review (math #2): a push whose layout can't replay the pending fills in full is refused, never applied short
    function test_pushThatCantReplayPendingFillsIsRefused() public {
        // a thin home ($10k of virtual quote) so one pending fill crosses a bitmap word
        addHome(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), 1e18);
        push(3);
        swapRh(true, -5 ether); // ≈ $15k: ~18k ticks, past the current word
        (uint160 sp, int24 tick, uint128 L) = homeState(); // home hasn't seen it yet
        int16 w = int16((tick / 60 - (tick < 0 && tick % 60 != 0 ? int24(1) : int24(0))) >> 8);
        int16[] memory words = new int16[](1);
        uint256[] memory bits = new uint256[](1);
        words[0] = w;
        bits[0] = IPoolManager(address(pm)).getTickBitmap(homeKey.toId(), w);
        int24[] memory ticks = new int24[](0);
        int128[] memory nets = new int128[](0);
        vm.startPrank(pusher);
        hook.pushLayout(60, tokenIs0, w, w, words, bits, ticks, nets);
        vm.expectRevert(); // TooLarge("depth") while replaying fill #1
        hook.pushPrice(sp, tick, L, 0, RATE);
        vm.stopPrank();
    }

    /// review F4: the swapper's sqrtPriceLimitX96 is honored (in this pool's price)
    function test_priceLimitIsHonored() public {
        defaultHome();
        (uint160 cur,,,) = IPoolManager(address(pm)).getSlot0(key.toId());
        vm.prank(alice);
        vm.expectRevert(); // a buy whose limit is just under the current price: it would cross it
        router.swap{value: 1 ether}(key, SwapParams(true, -0.5 ether, cur - 1), PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        vm.prank(alice);
        router.swap{value: 1 ether}(key, SwapParams(true, -0.001 ether, TickMath.MIN_SQRT_PRICE + 1), PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
    }

    function test_oversizedRefusesNeverPartial() public {
        defaultHome();
        UniOracleHook.Limits memory l = limits();
        l.maxFillQuote = 1 ether;
        l.windowTokensOut = 30_000_000e18;
        vm.prank(owner);
        hook.setLimits(l);
        vm.expectRevert(); // fill: over 1 ETH
        swapRh(true, -1.1 ether);
        swapRh(true, -0.5 ether); // ≈ 14.85M tokens
        swapRh(true, -0.5 ether);
        vm.expectRevert(); // window: 30M tokens out per minute
        swapRh(true, -0.5 ether);
        // depth: home's curve is only known over the pushed words
        vm.prank(owner);
        hook.setLimits(limits());
        push(0);
        vm.expectRevert(); // TooLarge("depth")
        swapRh(true, -100_000 ether);
        // inventory
        (uint256 inv,) = hook.inventory();
        vm.prank(keeper);
        hook.withdraw(Currency.wrap(address(copy)), inv - 1e18);
        vm.expectRevert(); // NoInventory
        swapRh(true, -0.1 ether);
    }

    function test_leakedPusherIsBoundedByTheWindowAndStoppedByThePause() public {
        defaultHome();
        UniOracleHook.Limits memory l = limits();
        l.maxFillTokens = 10_000_000e18;
        l.windowTokensOut = 50_000_000e18;
        l.maxFillQuote = 10 ether;
        l.windowQuoteOut = 20 ether;
        vm.prank(owner);
        hook.setLimits(l);
        // the leaked pusher key pushes a fake home: tokens 1,000,000x cheaper, with deep liquidity everywhere
        (uint160 sp,,) = homeState();
        uint160 bad = tokenIs0 ? sp / 1000 : sp * 1000;
        int16[] memory w = new int16[](0);
        uint256[] memory bits = new uint256[](0);
        int24[] memory ticks = new int24[](0);
        int128[] memory nets = new int128[](0);
        vm.startPrank(pusher);
        hook.pushLayout(60, tokenIs0, -58, 57, w, bits, ticks, nets);
        hook.pushPrice(bad, TickMath.getTickAtSqrtPrice(bad), 1e30, hook.fills(), RATE);
        vm.stopPrank();
        uint256 got;
        for (uint256 i; i < 120; i++) {
            uint256 before = copy.balanceOf(alice);
            try this.swapRhExternal(true, int256(uint256(l.maxFillTokens))) {} catch {} // the most one fill may take
            got += copy.balanceOf(alice) - before;
            if (i % 8 == 7) {
                // the attacker keeps pushing to clear the lag check
                vm.startPrank(pusher);
                hook.pushPrice(bad, TickMath.getTickAtSqrtPrice(bad), 1e30, hook.fills(), RATE);
                vm.stopPrank();
            }
            vm.warp(block.timestamp + 1);
        }
        // a leaky bucket: at most the cap at once and at most 2x the cap over any window (here 2 minutes = 2 windows)
        assertGt(got, 0);
        assertLe(got, 3 * uint256(l.windowTokensOut), "what a leaked pusher takes is bounded by the window caps");
        emit log_named_uint("tokens a leaked pusher took in 2 minutes (whole)", got / 1e18);
        // the keeper's watchdog sees pushes it never sent and the guardian pauses
        vm.prank(owner);
        hook.setRoles(pusher, keeper, guardian, treasury);
        vm.prank(guardian);
        hook.pause();
        vm.expectRevert();
        swapRh(true, -0.0001 ether);
        vm.prank(guardian);
        vm.expectRevert(); // the guardian can only pause
        hook.setPaused(false);
    }

    // ───────────────────────────── the pool ─────────────────────────────

    function test_slot0FollowsThePrice() public {
        defaultHome();
        swapRh(true, -0.3 ether);
        (uint160 s,,,) = IPoolManager(address(pm)).getSlot0(key.toId());
        assertEq(s, hook.displaySqrtPriceX96(), "slot0 = this market's price");
        // = home's tokens-per-quote-unit × quote-units-per-wei, as a sqrt
        (uint160 hs,,) = hook.live();
        uint256 homeTokPerQ = tokenIs0 ? FullMath.mulDiv(1 << 192, 1, uint256(hs) * hs) : FullMath.mulDiv(uint256(hs), hs, 1 << 192);
        uint256 rhTokPerWei = FullMath.mulDiv(uint256(s), s, 1 << 192);
        assertApproxEqRel(rhTokPerWei, FullMath.mulDiv(homeTokPerQ, RATE, RATE_ONE), 1e9, "the same price, in this pool's units");
    }

    function test_onlyTheOwnerCreatesThePool_andNoLiquidity() public {
        address at2 = address(uint160(0x5555 << 144) | uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 3)));
        deployCodeTo("UniOracleHook.sol:UniOracleHook", abi.encode(address(pm), address(copy), owner, pusher, keeper, treasury, limits()), at2);
        PoolKey memory k2 = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(copy)), 0, 60, IHooks(at2));
        vm.prank(alice);
        vm.expectRevert();
        pm.initialize(k2, TickMath.getSqrtPriceAtTick(0));
        vm.expectRevert();
        lp.modifyLiquidity{value: 1 ether}(key, ModifyLiquidityParams(-600, 600, 1e18, 0), "");
    }

    function test_inventoryOnlyToTreasury_andRoles() public {
        vm.prank(alice);
        vm.expectRevert(UniOracleHook.NotAllowed.selector);
        hook.withdraw(Currency.wrap(address(0)), 1 ether);
        vm.prank(keeper);
        hook.withdraw(Currency.wrap(address(0)), 1 ether);
        assertEq(treasury.balance, 1 ether);
        vm.prank(alice);
        vm.expectRevert(UniOracleHook.NotAllowed.selector);
        hook.pushPrice(1 << 96, 0, 1, 0, RATE);
        vm.prank(pusher);
        vm.expectRevert(UniOracleHook.BadAmount.selector); // fees over the 10% cap
        hook.pushFees(900, 200, 0, 0);
    }

    // ───────────────────────────── the extra fee (chosen at launch, on top of home's: the floor) ─────────────────────────────

    address creator = address(0xC0FFEE);
    address platform = address(0x4444);

    /// replay the last fill's home swap as the KEEPER (its own balances)
    function replayAsKeeper() internal {
        (bool zfo, int128 spec) = hook.homeSwapOf(hook.fills());
        vm.prank(keeper);
        router.swap(homeKey, SwapParams(zfo, spec, zfo ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
    }

    function fundKeeper() internal {
        usdc.transfer(keeper, 1e30);
        homeTok.transfer(keeper, 1e36);
        vm.startPrank(keeper);
        usdc.approve(address(router), type(uint256).max);
        homeTok.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    /// treasury (the hook's inventory, gas coin valued at `rate`) + the keeper's home float, in home quote x 1e36;
    /// and the tokens on both sides
    function system() internal view returns (uint256 value, uint256 tokens) {
        (uint256 tk, uint256 eth) = hook.inventory();
        value = eth * RATE + usdc.balanceOf(keeper) * RATE_ONE;
        tokens = tk + homeTok.balanceOf(keeper);
    }

    function testFuzz_roundTripsAtTheFloorNeverDrainTheTreasury(uint256 seed) public {
        defaultHome();
        fundKeeper();
        (uint256 v0, uint256 t0) = system();
        for (uint256 i; i < 12; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            // buy (exact in or out), then sell what was bought (exact in) or its gas coin back (exact out)
            uint256 c0 = copy.balanceOf(alice);
            if (r % 2 == 0) swapRh(true, -int256(1e12 + (r >> 8) % 1e18));
            else swapRh(true, int256(1e18 + (r >> 8) % 3e25));
            replayAsKeeper();
            uint256 got = copy.balanceOf(alice) - c0;
            if ((r >> 1) % 2 == 0) swapRh(false, -int256(got));
            else swapRh(false, int256(FullMath.mulDiv(hook.quoteExactIn(false, got), 9, 10)));
            replayAsKeeper();
            (uint256 v, uint256 t) = system();
            assertGe(v, v0, "round trips at the floor never cost the treasury + keeper");
            assertEq(t, t0, "tokens: what leaves here is bought back on home, exactly");
            if (i % 4 == 3) push(3);
        }
    }

    function test_extraFeeGoesToPlatformAndCreator_neverInventory() public {
        defaultHome();
        vm.prank(owner);
        hook.setExtraFees(250, 300, 4_000, platform, creator);
        (uint256 tk0, uint256 eth0) = hook.inventory();
        // buy exact in 1 ETH: 2.5% off the input, the rest is the home swap
        uint256 homeQ = FullMath.mulDiv(1 ether - 0.025 ether, RATE, RATE_ONE);
        swapRh(true, -1 ether);
        (, int128 spec) = hook.homeSwapOf(hook.fills());
        assertEq(uint256(int256(-spec)), homeQ, "the home swap is the input net of the surplus");
        assertEq(hook.feesOwed(creator), 0.01 ether, "creator: 40% of 0.025");
        assertEq(hook.feesOwed(platform), 0.015 ether, "platform: the rest");
        (uint256 tk1, uint256 eth1) = hook.inventory();
        assertEq(eth1 - eth0, 1 ether - 0.025 ether, "inventory gains the input less the fee");
        assertLt(tk1, tk0);
        // sell exact out 0.5 ETH: the home swap pays 0.5 / (1 - 3%), the surplus stays owed
        swapRh(false, int256(0.5 ether));
        uint256 g = FullMath.mulDivRoundingUp(0.5 ether, 10_000, 10_000 - 300);
        assertEq(hook.feesOwedTotal(), 0.025 ether + (g - 0.5 ether), "the sell's surplus too");
        // the treasury can't withdraw owed fees
        (, uint256 eth2) = hook.inventory();
        vm.prank(keeper);
        vm.expectRevert(UniOracleHook.NoInventory.selector);
        hook.withdraw(Currency.wrap(address(0)), eth2 + 1);
        vm.prank(keeper);
        hook.withdraw(Currency.wrap(address(0)), eth2);
        // a sell can't be paid from owed fees either
        vm.expectRevert();
        this.swapRhExternal(false, int256(1));
        // anyone pays them out, exactly
        uint256 pc = creator.balance;
        uint256 pp = platform.balance;
        uint256 owedC = hook.feesOwed(creator);
        uint256 owedP = hook.feesOwed(platform);
        hook.claimFees(creator);
        hook.claimFees(platform);
        assertEq(creator.balance - pc, owedC);
        assertEq(platform.balance - pp, owedP);
        assertEq(hook.feesOwedTotal(), 0);
    }

    function test_extraFeeOnTopOfHome_chosenAtLaunch_onlyLoweredAfter() public {
        defaultHome();
        vm.prank(pusher);
        hook.pushFees(60, 40, 60, 40); // home: 1% per side - always charged here (the floor)
        vm.startPrank(owner);
        vm.expectRevert(UniOracleHook.BadAmount.selector);
        hook.setExtraFees(0, 1_001, 0, platform, creator); // over the cap
        vm.expectRevert(UniOracleHook.BadAmount.selector);
        hook.setExtraFees(0, 50, 10_001, platform, creator);
        vm.expectRevert(UniOracleHook.BadAmount.selector);
        hook.setExtraFees(0, 50, 0, platform, address(0));
        hook.setExtraFees(0, 50, 0, platform, creator); // buys at home's fee, sells +0.5%
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        hook.setExtraFees(0, 0, 0, alice, alice);
        // a buy at the floor: exactly home's swap and fee, nothing extra
        uint256 q = hook.quoteExactIn(true, 1 ether);
        swapRh(true, -1 ether);
        assertEq(hook.feesOwedTotal(), 0, "at the floor: no extra");
        (, int128 spec) = hook.homeSwapOf(hook.fills());
        assertEq(uint256(int256(-spec)), FullMath.mulDiv(1 ether, RATE, RATE_ONE), "the whole input is the home swap");
        assertGt(q, 0);
        // a sell pays the extra on top of home's 1%
        swapRh(false, -1e22);
        assertGt(hook.feesOwedTotal(), 0, "the extra on sells");
        // after launch: never raised, never re-chosen, only lowered
        vm.startPrank(owner);
        vm.expectRevert(UniOracleHook.NotAllowed.selector);
        hook.setExtraFees(0, 10, 0, platform, creator);
        vm.expectRevert(UniOracleHook.BadAmount.selector);
        hook.lowerExtraFees(0, 60);
        vm.expectRevert(UniOracleHook.BadAmount.selector);
        hook.lowerExtraFees(1, 50);
        hook.lowerExtraFees(0, 20);
        vm.stopPrank();
        (uint16 b, uint16 se,) = hook.extraFees();
        assertEq(b, 0);
        assertEq(se, 20);
        // new recipients: fills from now on; the old platform keeps its claim
        uint256 owedP = hook.feesOwed(platform);
        vm.prank(owner);
        hook.setFeeRecipients(address(0xBEEF01), address(0xBEEF02));
        uint256 bal = platform.balance;
        hook.claimFees(platform);
        assertEq(platform.balance - bal, owedP, "the old platform still claims what it was owed");
    }

    function test_theSurplusNeverChangesTheHomeSwap() public {
        defaultHome();
        uint256 snap = vm.snapshotState();
        swapRh(true, int256(5e21));
        (bool z0, int128 s0) = hook.homeSwapOf(hook.fills());
        (uint160 p0,,) = hook.live();
        vm.revertToState(snap);
        vm.prank(owner);
        hook.setExtraFees(700, 700, 5_000, platform, creator);
        swapRh(true, int256(5e21));
        (bool z1, int128 s1) = hook.homeSwapOf(hook.fills());
        (uint160 p1,,) = hook.live();
        assertEq(z1, z0);
        assertEq(s1, s0, "the same home swap: home's price moves the same");
        assertEq(p1, p0);
    }

    function test_homePlusExtraNeverPasses10Percent() public {
        defaultHome();
        vm.prank(owner);
        hook.setExtraFees(900, 900, 0, platform, creator);
        vm.prank(pusher);
        hook.pushFees(300, 300, 300, 300); // home 6% a side: the extra is cut to 4%
        uint256 snap = vm.snapshotState();
        swapRh(true, -1 ether);
        assertEq(hook.feesOwedTotal(), 0.04 ether, "the extra capped at 10% - home's 6%");
        vm.revertToState(snap);
        vm.prank(pusher);
        hook.pushFees(500, 500, 500, 500); // home at the cap: no extra at all
        swapRh(true, -1 ether);
        assertEq(hook.feesOwedTotal(), 0, "home at 10%: nothing on top");
    }

    /// review F1: a sell's own fee is backed by free gas coin (never by inventory the next buyer brings)
    function test_aSellsFeeIsBackedByFreeGasCoin() public {
        defaultHome();
        vm.prank(owner);
        hook.setExtraFees(0, 1_000, 0, platform, creator); // sells: +10%
        (, uint256 eth) = hook.inventory();
        vm.prank(keeper);
        hook.withdraw(Currency.wrap(address(0)), eth - 1 ether); // 1 ETH free
        // a sell paying out exactly the free 1 ETH needs 1/0.9 ETH gross: refused
        vm.expectRevert();
        this.swapRhExternal(false, int256(1 ether));
        // 0.9 ETH out (1 ETH gross incl. its 0.1 fee) fits
        swapRh(false, int256(0.9 ether));
        (, uint256 freeEth) = hook.inventory();
        assertLe(hook.feesOwedTotal(), IERC6909Like(address(pm)).balanceOf(address(hook), 0), "fees owed stay backed");
        assertLt(freeEth, 1 wei + 1e12);
    }

    /// review F2: a recipient that refuses ETH blocks only itself; the owner can replace it
    function test_aRecipientThatRefusesEthBlocksOnlyItself() public {
        defaultHome();
        RejectEth bad = new RejectEth();
        vm.prank(owner);
        hook.setExtraFees(100, 100, 5_000, platform, address(bad));
        swapRh(true, -1 ether);
        vm.expectRevert();
        hook.claimFees(address(bad));
        uint256 owedP = hook.feesOwed(platform);
        uint256 b = platform.balance;
        hook.claimFees(platform);
        assertEq(platform.balance - b, owedP, "the platform still collects");
        vm.prank(owner);
        hook.setFeeRecipients(platform, address(0xC0DE));
        assertEq(hook.feeCreator(), address(0xC0DE), "the owner replaced it");
    }
}

interface IERC6909Like {
    function balanceOf(address owner, uint256 id) external view returns (uint256);
}

contract RejectEth {
    receive() external payable {
        revert("no");
    }
}
