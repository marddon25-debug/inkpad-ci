// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {UniRouter, IPermit2Lite} from "../src/v4/router/UniRouter.sol";
import {UniPoolHook} from "../src/v4/unipool/UniPoolHook.sol";
import {UniBook, IUniPoolHookView} from "../src/v4/unipool/UniBook.sol";
import {RTok, LiqAdder} from "./UniRouter.t.sol";

contract UniPoolTest is Test {
    using PoolIdLibrary for PoolKey;

    uint160 constant SQRT_1_1 = 79228162514264337593543950336;
    address constant FEE_WALLET = address(0x4444);
    address constant ADMIN = address(0xAD);
    address constant OWNER = address(0x0E);
    PoolManager pm;
    UniPoolHook hook;
    UniBook book;
    UniRouter router; // no router fee: these tests measure the pools and the book
    LiqAdder liq;
    RTok Q; // quote (USDC-like)
    RTok T; // token
    PoolKey key;
    PoolKey plain; // a plain 0.30% hookless pool with the SAME liquidity, the Uniswap benchmark
    uint256 bookId;
    address user = address(0xBEEF);
    address maker = address(0xCAFE);

    function setUp() public {
        pm = new PoolManager(address(this));
        address at = address(uint160(uint256(keccak256("unipool")) & ~uint256(0x3FFF)) | 0x20C4);
        deployCodeTo("UniPoolHook.sol:UniPoolHook", abi.encode(IPoolManager(address(pm)), ADMIN, FEE_WALLET, uint16(5)), at);
        hook = UniPoolHook(at);
        book = new UniBook(IUniPoolHookView(at));
        router = new UniRouter(IPoolManager(address(pm)), IPermit2Lite(address(0)), FEE_WALLET, 0, address(this), new address[](0));
        liq = new LiqAdder(pm);
        Q = new RTok();
        T = new RTok();
        if (address(T) < address(Q)) (Q, T) = (T, Q); // keep the quote as currency0
        RTok[2] memory ts = [Q, T];
        for (uint256 i; i < 2; ++i) {
            ts[i].mint(address(liq), 1e30);
            ts[i].mint(user, 1e27);
            ts[i].mint(maker, 1e27);
            vm.prank(user);
            ts[i].approve(address(router), type(uint256).max);
            vm.prank(user);
            ts[i].approve(address(book), type(uint256).max);
            vm.prank(maker);
            ts[i].approve(address(book), type(uint256).max);
        }
        // UniPool: 0.05% LP fee, 5 bps platform (the admin default), 5 bps owner
        vm.prank(OWNER);
        key = hook.createPool(Currency.wrap(address(Q)), Currency.wrap(address(T)), 60, SQRT_1_1, 500, 5, OWNER);
        liq.add(key, -887220, 887220, 1e22);
        plain = PoolKey(Currency.wrap(address(Q)), Currency.wrap(address(T)), 3000, 60, IHooks(address(0)));
        pm.initialize(plain, SQRT_1_1);
        liq.add(plain, -887220, 887220, 1e22);
    }

    // ───────────────────────── helpers ─────────────────────────

    function _hop(PoolKey memory k, address out) internal pure returns (UniRouter.Hop memory) {
        return UniRouter.Hop({kind: 2, pool: address(0), tokenOut: out, fee: k.fee, tickSpacing: k.tickSpacing, hooks: address(k.hooks), hookData: ""});
    }

    function _bookHop(bool buy, address out) internal view returns (UniRouter.Hop memory) {
        return UniRouter.Hop({kind: 4, pool: address(book), tokenOut: out, fee: buy ? 1 : 0, tickSpacing: 0, hooks: address(0), hookData: abi.encode(bookId)});
    }

    function _swap(address tin, address tout, uint256 amt, UniRouter.Leg[] memory legs) internal returns (uint256) {
        bool unlock;
        for (uint256 i; i < legs.length; ++i) for (uint256 j; j < legs[i].hops.length; ++j) if (legs[i].hops[j].kind == 2) unlock = true;
        vm.prank(user);
        return router.swap(UniRouter.Route({tokenIn: tin, tokenOut: tout, amountIn: amt, minOut: 1, to: user, deadline: block.timestamp + 60, flags: unlock ? 8 : 0, legs: legs}));
    }

    function _one(UniRouter.Hop memory h) internal pure returns (UniRouter.Leg[] memory legs) {
        UniRouter.Hop[] memory hs = new UniRouter.Hop[](1);
        hs[0] = h;
        legs = new UniRouter.Leg[](1);
        legs[0] = UniRouter.Leg({amountIn: 0, hops: hs});
    }

    function _buyOnPool(PoolKey memory k, uint256 amt) internal returns (uint256) {
        return _swap(address(Q), address(T), amt, _one(_hop(k, address(T))));
    }

    function _makeBook() internal {
        UniBook.Side memory ask = UniBook.Side({levels: 5, firstBps: 10, stepBps: 10, curve: 0, deployBps: 5_000});
        UniBook.Side memory bid = UniBook.Side({levels: 5, firstBps: 10, stepBps: 10, curve: 0, deployBps: 5_000});
        vm.prank(OWNER);
        bookId = book.createBook(address(Q), address(T), 60, false, ask, bid, UniBook.Fees({takerFeeBps: 0, platformCutBps: 0, ownerCutBps: 0}));
        vm.prank(maker);
        book.deposit(bookId, 1e21, 1e21, 1);
    }

    // ───────────────────────── UniPool ─────────────────────────

    function test_pool_fees_split_and_claim() public {
        uint256 amt = 1e20;
        uint256 out = _buyOnPool(key, amt);
        // the platform + owner shares come off the OUTPUT (exact-in); each is 5 bps of the gross output
        uint256 plat = hook.owed(FEE_WALLET, Currency.wrap(address(T)));
        uint256 own = hook.owed(OWNER, Currency.wrap(address(T)));
        assertEq(plat, own);
        assertApproxEqRel(plat, (out + plat + own) * 5 / 10_000, 1e15);
        hook.claimFor(FEE_WALLET, Currency.wrap(address(T)));
        assertEq(T.balanceOf(FEE_WALLET), plat);
        vm.prank(OWNER);
        hook.claim(Currency.wrap(address(T)));
        assertEq(T.balanceOf(OWNER), own);
    }

    function test_unipool_beats_uniswap_030_tier_with_same_liquidity() public {
        uint256 snap = vm.snapshotState();
        uint256 uni = _buyOnPool(plain, 1e20);
        vm.revertToState(snap);
        uint256 ours = _buyOnPool(key, 1e20);
        emit log_named_uint("Uniswap 0.30% tier out", uni);
        emit log_named_uint("UniPool 0.15% total out", ours);
        assertGt(ours, uni, "lower total fee, same depth: more out");
    }

    function test_zero_fee_pool() public {
        vm.prank(ADMIN);
        hook.setPlatformBps(key.toId(), 0);
        vm.prank(OWNER);
        hook.setPoolFees(key.toId(), 0, 0, 0, 0);
        uint256 out = _buyOnPool(key, 1e18);
        // no fee at all: a tiny trade at 1:1 returns its input to within the curve's rounding/impact
        assertApproxEqRel(out, 1e18, 2e14);
        assertEq(hook.owed(FEE_WALLET, Currency.wrap(address(T))), 0);
    }

    function test_who_can_change_fees_any_time() public {
        PoolId id = key.toId();
        vm.prank(user);
        vm.expectRevert(UniPoolHook.NotAllowed.selector);
        hook.setPoolFees(id, 100, 0, 0, 0);
        vm.prank(OWNER);
        vm.expectRevert(UniPoolHook.NotAllowed.selector);
        hook.setPlatformBps(id, 0); // the platform share is the admin's
        vm.prank(OWNER);
        hook.setPoolFees(id, 3000, 50, 0, 0);
        vm.prank(ADMIN);
        hook.setPoolFees(id, 100, 0, 0, 0); // the admin can set the owner's fields too
        vm.prank(OWNER);
        vm.expectRevert(UniPoolHook.FeeTooHigh.selector);
        hook.setPoolFees(id, 100_001, 0, 0, 0);
        vm.prank(ADMIN);
        vm.expectRevert(UniPoolHook.FeeTooHigh.selector);
        hook.setPlatformBps(id, 1_001);
        (, uint24 lp,, uint16 ob,,,) = hook.cfgOf(id);
        assertEq(lp, 100);
        assertEq(ob, 0);
    }

    function test_volatility_boost_raises_fee_within_block() public {
        vm.prank(OWNER);
        hook.setPoolFees(key.toId(), 500, 5, 10_000, 20_000); // +1 bp per bp of in-block move, up to +2%
        assertEq(hook.currentLpFee(key.toId()), 500);
        _buyOnPool(key, 3e20); // moves the price ~6%
        uint24 boosted = hook.currentLpFee(key.toId());
        assertGt(boosted, 500);
        assertLe(boosted, 500 + 20_000);
        vm.roll(block.number + 1); // a new block: the move is the new open, no boost
        assertEq(hook.currentLpFee(key.toId()), 500);
    }

    function test_only_createPool_can_initialize_with_the_hook() public {
        PoolKey memory k = PoolKey(Currency.wrap(address(Q)), Currency.wrap(address(T)), 0x800000, 10, IHooks(address(hook)));
        vm.expectRevert();
        pm.initialize(k, SQRT_1_1);
    }

    function test_block_open_anchor_cannot_be_moved_in_block() public {
        (uint160 o0,) = hook.anchorOf(key.toId());
        _buyOnPool(key, 3e20);
        (uint160 o1, uint160 s1) = hook.anchorOf(key.toId());
        assertEq(o1, o0, "open is fixed for the block");
        assertTrue(s1 != o1, "spot moved");
        vm.roll(block.number + 1);
        (uint160 o2,) = hook.anchorOf(key.toId());
        assertEq(o2, s1, "next block opens at the last spot");
    }

    // ───────────────────────── UniBook ─────────────────────────

    function test_book_deposit_withdraw_pro_rata() public {
        _makeBook();
        (,,,,,,, uint256 tb, uint256 qb, uint256 total) = book.bookOf(bookId);
        assertEq(tb, 1e21);
        assertEq(qb, 1e21);
        uint256 mine = book.sharesOf(bookId, maker);
        assertEq(mine + 1000, total);
        vm.prank(maker);
        (uint256 tOut, uint256 qOut) = book.withdraw(bookId, mine / 2, 0, 0, maker);
        assertApproxEqRel(tOut, 5e20, 1e12);
        assertApproxEqRel(qOut, 5e20, 1e12);
    }

    function test_book_ladder_prices_and_fill() public {
        _makeBook();
        (uint256[] memory px, uint256[] memory rem) = book.ladder(bookId, true);
        // ask level 0 at +10 bps, level 4 at +50 bps of the 1:1 price; 5 levels share 50% of 1e21 tokens
        assertEq(px[0], 1e36 * 10_010 / 10_000);
        assertEq(px[4], 1e36 * 10_050 / 10_000);
        assertEq(rem[0], 1e20);
        // a buy smaller than level 0 fills entirely at level 0's price
        vm.prank(user);
        (uint256 out, uint256 used) = book.swap(bookId, true, 1e19, 1, user, user);
        assertEq(used, 1e19);
        assertApproxEqAbs(out, uint256(1e19) * 10_000 / 10_010, 1);
    }

    function test_book_one_ladder_per_block_split_gains_nothing() public {
        _makeBook();
        uint256 snap = vm.snapshotState();
        vm.prank(user);
        (uint256 whole,) = book.swap(bookId, true, 3e20, 1, user, user);
        vm.revertToState(snap);
        uint256 parts;
        for (uint256 i; i < 3; ++i) {
            vm.prank(user);
            (uint256 o,) = book.swap(bookId, true, 1e20, 1, user, user);
            parts += o;
        }
        assertApproxEqAbs(parts, whole, 3, "three pieces in one block = one trade");
        // the next block lays a fresh ladder (at the same price, the pool did not move)
        vm.roll(block.number + 1);
        (uint256[] memory px, uint256[] memory rem) = book.ladder(bookId, true);
        assertEq(px[0], 1e36 * 10_010 / 10_000);
        assertGt(rem[0], 0);
    }

    function test_book_bids_cannot_be_pumped_inside_a_block() public {
        _makeBook();
        (uint256[] memory bid0,) = book.ladder(bookId, false);
        _buyOnPool(key, 3e20); // pump the pool ~6% inside this block
        (uint256[] memory bid1,) = book.ladder(bookId, false);
        assertEq(bid1[0], bid0[0], "bids stay anchored at the block-open price");
        (uint256[] memory ask1,) = book.ladder(bookId, true);
        (uint256 o, uint256 s) = book.prices(bookId);
        assertGt(s, o);
        assertEq(ask1[0], s * 10_010 / 10_000, "asks follow the HIGHER of open and spot");
    }

    function test_book_fee_split_and_makers_keep_their_part() public {
        _makeBook();
        vm.prank(ADMIN);
        book.setFees(bookId, UniBook.Fees({takerFeeBps: 20, platformCutBps: 2_500, ownerCutBps: 2_500}));
        vm.prank(user);
        (uint256 out,) = book.swap(bookId, true, 1e19, 1, user, user);
        uint256 gross = uint256(1e19) * 10_000 / 10_010;
        uint256 fee = gross * 20 / 10_000;
        assertApproxEqAbs(out, gross - fee, 2);
        assertApproxEqAbs(book.owed(FEE_WALLET, address(T)), fee / 4, 1);
        assertApproxEqAbs(book.owed(OWNER, address(T)), fee / 4, 1);
        // the other half of the fee stayed in the shared inventory
        (,,,,,,, uint256 tb,,) = book.bookOf(bookId);
        assertApproxEqAbs(tb, 1e21 - out - fee / 2, 3);
        book.claimFor(FEE_WALLET, address(T));
        assertApproxEqAbs(T.balanceOf(FEE_WALLET), fee / 4, 1);
    }

    function test_book_only_owner_or_admin_shape_and_platform_cut_admin_only() public {
        _makeBook();
        UniBook.Side memory s = UniBook.Side({levels: 3, firstBps: 5, stepBps: 5, curve: 1, deployBps: 2_000});
        vm.prank(user);
        vm.expectRevert(UniBook.NotAllowed.selector);
        book.setShape(bookId, s, s, 0, 0);
        vm.prank(OWNER);
        book.setShape(bookId, s, s, 0, 0);
        vm.prank(OWNER);
        book.setFees(bookId, UniBook.Fees({takerFeeBps: 10, platformCutBps: 9_000, ownerCutBps: 1_000}));
        (,,,,,, UniBook.Fees memory f,,,) = book.bookOf(bookId);
        assertEq(f.platformCutBps, 0, "the owner cannot set the platform's cut");
        assertEq(f.ownerCutBps, 1_000);
    }

    function test_book_price_band_floor() public {
        _makeBook();
        UniBook.Side memory s = UniBook.Side({levels: 5, firstBps: 10, stepBps: 10, curve: 0, deployBps: 5_000});
        vm.prank(OWNER);
        book.setShape(bookId, s, s, 2e36, 0); // never sell below 2 quote per token
        (uint256[] memory px,) = book.ladder(bookId, true);
        assertEq(px[0], 2e36);
    }

    function test_router_book_plus_pool_beats_pool_alone() public {
        _makeBook();
        uint256 amt = 3e20;
        uint256 snap = vm.snapshotState();
        uint256 poolOnly = _buyOnPool(key, amt);
        vm.revertToState(snap);
        UniRouter.Leg[] memory legs = new UniRouter.Leg[](2);
        UniRouter.Hop[] memory h0 = new UniRouter.Hop[](1);
        h0[0] = _bookHop(true, address(T));
        UniRouter.Hop[] memory h1 = new UniRouter.Hop[](1);
        h1[0] = _hop(key, address(T));
        legs[0] = UniRouter.Leg({amountIn: 2e20, hops: h0});
        legs[1] = UniRouter.Leg({amountIn: 0, hops: h1});
        uint256 split = _swap(address(Q), address(T), amt, legs);
        emit log_named_uint("pool only", poolOnly);
        emit log_named_uint("book + pool", split);
        assertGt(split, poolOnly);
        assertEq(Q.balanceOf(address(router)), 0);
        assertEq(T.balanceOf(address(router)), 0);
    }

    function test_router_book_leg_bigger_than_the_book_refunds_the_payer() public {
        _makeBook();
        uint256 q0 = Q.balanceOf(user);
        uint256 out = _swap(address(Q), address(T), 1e22, _one(_bookHop(true, address(T)))); // book holds 5e20 on asks
        uint256 spent = q0 - Q.balanceOf(user);
        assertGt(out, 0);
        assertLt(spent, 1e22, "the unfilled part came straight back");
        assertEq(Q.balanceOf(address(router)), 0);
    }

    function test_book_sell_side() public {
        _makeBook();
        vm.prank(user);
        (uint256 out, uint256 used) = book.swap(bookId, false, 1e19, 1, user, user);
        assertEq(used, 1e19);
        assertApproxEqAbs(out, 1e19 * 9_990 / 10_000, 2);
    }

    // ───────────────────────── stress: random operations, invariants after every step ─────────────────────────

    function _solvent() internal view {
        (,,,,,,, uint256 tb, uint256 qb,) = book.bookOf(bookId);
        uint256 owedT = book.owed(FEE_WALLET, address(T)) + book.owed(OWNER, address(T));
        uint256 owedQ = book.owed(FEE_WALLET, address(Q)) + book.owed(OWNER, address(Q));
        assertGe(T.balanceOf(address(book)), tb + owedT, "token: books + fee cuts never exceed what is held");
        assertGe(Q.balanceOf(address(book)), qb + owedQ, "quote: books + fee cuts never exceed what is held");
    }

    function testFuzz_book_random_ops_stay_solvent(uint256 seed) public {
        _makeBook();
        vm.prank(ADMIN);
        book.setFees(bookId, UniBook.Fees({takerFeeBps: 15, platformCutBps: 3_000, ownerCutBps: 2_000}));
        for (uint256 step; step < 40; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 op = r % 6;
            uint256 amt = (r >> 8) % 2e20 + 1e15;
            if (op == 0) {
                vm.prank(user);
                book.deposit(bookId, amt, amt / 2, 0);
            } else if (op == 1) {
                uint256 sh = book.sharesOf(bookId, user);
                if (sh > 0) {
                    vm.prank(user);
                    book.withdraw(bookId, sh / 2 + 1, 0, 0, user);
                }
            } else if (op == 2) {
                vm.prank(user);
                book.swap(bookId, true, amt, 0, user, user);
            } else if (op == 3) {
                vm.prank(user);
                book.swap(bookId, false, amt, 0, user, user);
            } else if (op == 4) {
                _buyOnPool(key, amt); // move the pool
            } else {
                vm.roll(block.number + 1 + (r >> 16) % 3);
            }
            _solvent();
        }
    }

    function testFuzz_round_trip_in_one_block_never_profits(uint256 amt) public {
        _makeBook();
        amt = bound(amt, 1e15, 4e20);
        uint256 q0 = Q.balanceOf(user);
        uint256 t0 = T.balanceOf(user);
        vm.startPrank(user);
        (uint256 got,) = book.swap(bookId, true, amt, 0, user, user);
        if (got > 0) book.swap(bookId, false, got, 0, user, user);
        vm.stopPrank();
        // valued at the pool's 1:1 price: the round trip can leave a wei of unused input refunded, never value
        assertGe(q0 + t0, Q.balanceOf(user) + T.balanceOf(user), "the round trip pays the spread, never earns");
    }

    function test_book_with_a_taxed_token_measures_deposits() public {
        _makeBook();
        T.setTax(500);
        (,,,,,,, uint256 tb0,,) = book.bookOf(bookId);
        vm.prank(maker);
        book.deposit(bookId, 1e20, 0, 0);
        (,,,,,,, uint256 tb1,,) = book.bookOf(bookId);
        assertEq(tb1 - tb0, 95e18, "credited what arrived, not what was sent");
        _solvent();
    }
}
