// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {UniOraclePool} from "../../src/crosschain/UniOraclePool.sol";

contract Copy is ERC20 {
    constructor() ERC20("Copy", "CPY") {
        _mint(msg.sender, 1e30);
    }
}

/// The oracle-anchored pool on its own: pricing = the home pool's x*y=k incl. fills not yet mirrored, single-use
/// signed quotes, limits, settlement restoring the LPs' inventory, LP shares, lapse, owner powers, and the bound on a
/// leaked signer key.
contract UniOraclePoolTest is Test {
    Copy tok;
    UniOraclePool pool;
    uint256 signerKey;
    address signer;
    address keeper = address(0xBEEF);
    address owner = address(0x0A0A);
    address lp = address(0x1111);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    uint256 nonce;

    // home pool: 1e9 tokens against 10 ETH-equivalent of quote (price 1e-8 ETH per token)
    uint256 constant HT = 1_000_000_000e18;
    uint256 constant HQ = 10 ether;
    uint16 constant FEE = 150; // 1% home fee + 0.5% spread

    function limits() internal pure returns (UniOraclePool.Limits memory l) {
        l.maxFillTokens = 80_000_000e18;
        l.maxFillQuote = 1 ether;
        l.windowTokensOut = 100_000_000e18;
        l.windowQuoteOut = 2 ether;
        l.window = 60;
        l.maxTtl = 5;
        l.maxImpactBps = 500;
        l.minFeeBps = 100;
        l.lpFeeBps = 20;
    }

    function setUp() public {
        (signer, signerKey) = makeAddrAndKey("quote-signer");
        tok = new Copy();
        pool = new UniOraclePool(IERC20(address(tok)), owner, signer, keeper, limits());
        // LP inventory: 200M tokens + 4 ETH
        tok.transfer(lp, 200_000_000e18);
        vm.deal(lp, 4 ether);
        vm.startPrank(lp);
        tok.approve(address(pool), type(uint256).max);
        pool.deposit{value: 4 ether}(200_000_000e18, 1);
        vm.stopPrank();
        tok.transfer(keeper, 500_000_000e18);
        vm.prank(keeper);
        tok.approve(address(pool), type(uint256).max);
        vm.deal(keeper, 100 ether);
        for (uint160 i = 0xA11CE; i <= 0xA11CE; i++) {}
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        tok.transfer(alice, 100_000_000e18);
        tok.transfer(bob, 100_000_000e18);
        vm.prank(alice);
        tok.approve(address(pool), type(uint256).max);
        vm.prank(bob);
        tok.approve(address(pool), type(uint256).max);
        vm.warp(1_800_000_000);
    }

    function quote(address taker, uint256 t, uint256 q, uint64 mirrored) internal returns (UniOraclePool.Quote memory x, bytes memory sig) {
        return quoteSide(taker, t, q, mirrored, 1);
    }

    function quoteS(address taker, uint256 t, uint256 q, uint64 mirrored) internal returns (UniOraclePool.Quote memory x, bytes memory sig) {
        return quoteSide(taker, t, q, mirrored, 2);
    }

    function quoteSide(address taker, uint256 t, uint256 q, uint64 mirrored, uint8 side) internal returns (UniOraclePool.Quote memory x, bytes memory sig) {
        x = UniOraclePool.Quote({taker: taker, tokenReserve: t, quoteReserve: q, mirrored: mirrored, issuedAt: uint64(block.timestamp), expiry: uint64(block.timestamp + 2), feeBps: FEE, side: side, maxIn: type(uint256).max, nonce: ++nonce});
        sig = signWith(signerKey, x);
    }

    function signWith(uint256 key, UniOraclePool.Quote memory x) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, pool.quoteDigest(x));
        return abi.encodePacked(r, s, v);
    }

    function homeBuyOut(uint256 T, uint256 Q, uint256 inGross) internal pure returns (uint256) {
        uint256 inNet = inGross - (inGross * uint256(FEE)) / 10_000;
        return (T * inNet) / (Q + inNet);
    }

    // ── pricing ──

    function test_buyIsTheHomeCurve() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        uint256 out = pool.buy{value: 0.1 ether}(q, sig, 0, alice);
        assertEq(out, homeBuyOut(HT, HQ, 0.1 ether), "x*y=k on the home reserves, fee off the input");
        assertEq(tok.balanceOf(alice), 100_000_000e18 + out);
    }

    /// Two fills before the keeper mirrors either = one fill of the sum: a trade here moves the price here at once.
    function test_unmirroredFillsMoveThePriceAtOnce() public {
        (UniOraclePool.Quote memory q1, bytes memory s1) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        uint256 a = pool.buy{value: 0.1 ether}(q1, s1, 0, alice);
        // Bob's quote still says mirrored = 0 (home hasn't seen Alice's fill): he pays the price after Alice
        (UniOraclePool.Quote memory q2, bytes memory s2) = quote(bob, HT, HQ, 0);
        vm.prank(bob);
        uint256 b = pool.buy{value: 0.1 ether}(q2, s2, 0, bob);
        assertLt(b, a, "the second buyer pays more");
        uint256 inNet = 0.1 ether - (0.1 ether * uint256(FEE)) / 10_000;
        uint256 expectB = ((HT - a) * inNet) / (HQ + inNet + inNet);
        assertApproxEqAbs(b, expectB, 1, "priced on the reserves after Alice");
        // once mirrored (home reserves include both fills, mirrored = 2) the quote prices the same point
        (uint256 T1, uint256 Q1) = pool.reservesFor(HT, HQ, 0);
        (uint256 T2, uint256 Q2) = pool.reservesFor(HT - a - b, HQ + 2 * inNet, 2);
        assertEq(T1, T2);
        assertEq(Q1, Q2);
    }

    function test_sellIsTheHomeCurve() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quoteS(alice, HT, HQ, 0);
        uint256 balBefore = alice.balance;
        vm.prank(alice);
        uint256 out = pool.sell(q, sig, 10_000_000e18, 0, alice);
        uint256 gross = (HQ * 10_000_000e18) / (HT + 10_000_000e18);
        assertEq(out, gross - (gross * uint256(FEE)) / 10_000);
        assertEq(alice.balance - balBefore, out);
    }

    /// No arbitrage across the chains: buy here, the keeper mirrors (home moves the same), sell back here at the new
    /// home price: the round trip loses both fees.
    function test_roundTripLosesTheFees() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        uint256 got = pool.buy{value: 0.5 ether}(q, sig, 0, alice);
        (uint256 T, uint256 Q) = pool.reservesFor(HT, HQ, 0); // = home after the mirror
        (UniOraclePool.Quote memory q2, bytes memory s2) = quoteS(alice, T, Q, 1);
        uint256 before = alice.balance;
        vm.prank(alice);
        pool.sell(q2, s2, got, 0, alice);
        uint256 back = alice.balance - before;
        assertLt(back, (0.5 ether * (10_000 - 2 * uint256(FEE) + 10)) / 10_000, "at least both fees lost");
    }

    // ── quotes ──

    function test_quoteIsSingleUseTakerBoundAndShortLived() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "taker"));
        pool.buy{value: 0.01 ether}(q, sig, 0, bob);
        vm.prank(alice);
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "used"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        (UniOraclePool.Quote memory q2, bytes memory s2) = quote(alice, HT, HQ, 0);
        vm.warp(block.timestamp + 3);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "expired"));
        pool.buy{value: 0.01 ether}(q2, s2, 0, alice);
    }

    function test_quoteChecks() public {
        UniOraclePool.Quote memory q = UniOraclePool.Quote(alice, HT, HQ, 0, uint64(block.timestamp), uint64(block.timestamp + 10), FEE, 1, type(uint256).max, 1);
        bytes memory sig = signWith(signerKey, q);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "ttl"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        q.expiry = uint64(block.timestamp + 2);
        q.feeBps = 50;
        sig = signWith(signerKey, q);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "fee"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        q.feeBps = FEE;
        (, uint256 other) = makeAddrAndKey("not-the-signer");
        sig = signWith(other, q);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "signer"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        q.mirrored = 5;
        sig = signWith(signerKey, q);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "mirrored"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        // a tampered field breaks the signature
        q.mirrored = 0;
        sig = signWith(signerKey, q);
        q.tokenReserve = HT * 2;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "signer"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
    }

    function test_slippageFloor() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        uint256 expect = homeBuyOut(HT, HQ, 0.1 ether);
        vm.prank(alice);
        vm.expectRevert(UniOraclePool.Slippage.selector);
        pool.buy{value: 0.1 ether}(q, sig, expect + 1, alice);
    }

    // ── limits ──

    function test_impactAndFillAndWindowLimits() public {
        // impact: 0.7 ETH on 10 ETH of home quote takes 6.45% of the tokens (> 5%): refused, goes to home
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.TooLarge.selector, "impact"));
        pool.buy{value: 0.7 ether}(q, sig, 0, alice);
        // per fill: > 1 ETH in
        (q, sig) = quote(alice, HT * 100, HQ * 100, 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.TooLarge.selector, "fill"));
        pool.buy{value: 1.1 ether}(q, sig, 0, alice);
        // window: 2 ETH paid out per minute in sells
        tok.transfer(alice, 200_000_000e18);
        for (uint256 i = 0; i < 4; i++) { // ~0.48 ETH out each
            (q, sig) = quoteS(alice, HT * 10, HQ * 10, uint64(pool.fills()));
            vm.prank(alice);
            pool.sell(q, sig, 49_000_000e18, 0, alice);
        }
        (q, sig) = quoteS(alice, HT * 10, HQ * 10, uint64(pool.fills()));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.TooLarge.selector, "window"));
        pool.sell(q, sig, 49_000_000e18, 0, alice);
        vm.warp(block.timestamp + 61);
        (q, sig) = quoteS(alice, HT * 10, HQ * 10, uint64(pool.fills()));
        vm.prank(alice);
        pool.sell(q, sig, 49_000_000e18, 0, alice); // next window
    }

    function test_inventoryBoundsPayouts() public {
        UniOraclePool.Limits memory l = limits();
        l.maxFillQuote = 100 ether;
        l.windowQuoteOut = 100 ether;
        vm.prank(owner);
        pool.setLimits(l);
        // price 1e-7 ETH a token: 45M tokens sell for ~4.4 ETH net, more than the pool's 4 ETH
        (UniOraclePool.Quote memory q, bytes memory sig) = quoteS(alice, HT, HQ * 10, 0);
        vm.prank(alice);
        vm.expectRevert(UniOraclePool.NoInventory.selector);
        pool.sell(q, sig, 45_000_000e18, 0, alice);
    }

    // ── settlement ──

    function test_settleRestoresTheLpsInventoryPlusTheirFee() public {
        uint256 t0 = tok.balanceOf(address(pool));
        uint256 q0 = address(pool).balance;
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        pool.buy{value: 0.3 ether}(q, sig, 0, alice);
        (q, sig) = quoteS(bob, HT, HQ, 1);
        vm.prank(bob);
        pool.sell(q, sig, 5_000_000e18, 0, bob);
        int256 ot = pool.owedTokens();
        int256 oq = pool.owedQuote();
        uint256 kq = keeper.balance;
        uint64 n = pool.fills();
        vm.prank(keeper);
        if (oq < 0) pool.settle{value: uint256(-oq)}(n);
        else pool.settle(n);
        assertEq(pool.owedTokens(), 0);
        assertEq(pool.owedQuote(), 0);
        assertEq(tok.balanceOf(address(pool)), t0, "tokens back to where the LPs left them");
        // gas coin: back to where it was plus the LP fee of both fills
        uint256 gross = (HQ * 5_000_000e18) / (HT + 5_000_000e18); // bob's sell gross (approx: priced after alice)
        assertGt(address(pool).balance, q0, "LPs earned their fee");
        assertLt(address(pool).balance - q0, (0.3 ether + gross) * 25 / 10_000, "and nothing more");
        ot; kq;
    }

    function test_onlyKeeperSettles_exactAmounts() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quoteS(alice, HT, HQ, 0);
        vm.prank(alice);
        pool.sell(q, sig, 5_000_000e18, 0, alice); // keeper owes gas coin
        vm.expectRevert(UniOraclePool.NotKeeper.selector);
        pool.settle(1);
        uint256 owe = uint256(-pool.owedQuote());
        vm.prank(keeper);
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        pool.settle{value: owe - 1}(1);
        vm.prank(keeper);
        pool.settle{value: owe}(1);
    }

    /// LPs come and go while fills are unsettled (a dust fill can't trap them): they take their share net of the
    /// keeper's obligations, and the keeper's settlement still pays in full afterwards.
    function test_lpLeavesMidFlow_settlementStillPays() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        uint256 out = pool.buy{value: 0.2 ether}(q, sig, 0, alice);
        // unsettled: the keeper owes `out` tokens and is owed 0.2 ETH minus the LP fee
        uint256 s = pool.sharesOf(lp);
        vm.prank(lp);
        (uint256 t, uint256 qq) = pool.withdraw(s, 0, 0);
        uint256 lpFee = (0.2 ether * 20) / 10_000;
        // the LP's assets: 200M tokens (the keeper owes back what was paid out) and 4 ETH + the LP fee; the pool holds
        // less than that in tokens right now, so the payout is capped at the balance
        assertEq(t, 200_000_000e18 - out, "tokens: what the pool holds (capped)");
        assertApproxEqAbs(qq, 4 ether + lpFee, 1e9, "gas coin: net of what is the keeper's");
        uint64 n = pool.fills();
        uint256 kq = keeper.balance;
        vm.prank(keeper);
        pool.settle(n);
        assertEq(keeper.balance - kq, 0.2 ether - lpFee, "the keeper is paid in full");
        // the tokens it settles in stay with the dead shares (the first LP took the cap, not its receivable)
        assertEq(tok.balanceOf(address(pool)), out);
    }

    function test_obligationsLapse() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        pool.buy{value: 0.2 ether}(q, sig, 0, alice);
        vm.expectRevert(UniOraclePool.Unsettled.selector);
        pool.lapseObligations();
        vm.warp(block.timestamp + 6 hours);
        pool.lapseObligations();
        assertEq(pool.owedTokens(), 0);
        assertEq(pool.owedQuote(), 0);
        vm.prank(keeper);
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        pool.settle(1); // lapsed: nothing to settle
    }

    /// The window drains continuously: no reset edge lets 2x the cap out in a second (review F3).
    function test_windowHasNoResetEdge() public {
        tok.transfer(alice, 300_000_000e18);
        uint256 outQ;
        vm.warp(block.timestamp + 59);
        for (uint256 i = 0; i < 8; i++) {
            (UniOraclePool.Quote memory q, bytes memory sig) = quoteS(alice, HT * 10, HQ * 10, uint64(pool.fills()));
            uint256 before = alice.balance;
            vm.prank(alice);
            try pool.sell(q, sig, 49_000_000e18, 0, alice) { outQ += alice.balance - before; } catch {}
            if (i == 3) vm.warp(block.timestamp + 2); // straddle what used to be the reset
        }
        assertLe(outQ, 2 ether + 0.1 ether, "about one window's cap in ~2 s, not two");
    }

    /// The first deposit needs both assets and locks dead shares; a one-sided "deposit" can't donate silently (F4).
    function test_firstDepositTwoSided() public {
        UniOraclePool fresh = new UniOraclePool(IERC20(address(tok)), owner, signer, keeper, limits());
        tok.approve(address(fresh), type(uint256).max);
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        fresh.deposit(1, 1); // tokens only
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        fresh.deposit{value: 1}(1, 1); // dust
        fresh.deposit{value: 1 ether}(1_000_000e18, 1);
        assertEq(fresh.sharesOf(address(0xdead)), fresh.DEAD_SHARES());
    }

    function test_lpSharesProRata_andDonationGuard() public {
        address lp2 = address(0x2222);
        tok.transfer(lp2, 100_000_000e18);
        vm.deal(lp2, 2 ether);
        vm.startPrank(lp2);
        tok.approve(address(pool), type(uint256).max);
        uint256 s2 = pool.deposit{value: 2 ether}(100_000_000e18, 1);
        vm.stopPrank();
        assertApproxEqAbs(s2 * 2, pool.sharesOf(lp) + pool.DEAD_SHARES(), 2, "half the first deposit");
        // someone donates tokens before lp3's deposit lands: minShares makes it revert instead of short-changing
        address lp3 = address(0x3333);
        tok.transfer(lp3, 10_000_000e18);
        vm.deal(lp3, 1 ether);
        tok.transfer(address(pool), 300_000_000e18);
        vm.startPrank(lp3);
        tok.approve(address(pool), type(uint256).max);
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        pool.deposit{value: 0.2 ether}(10_000_000e18, s2 / 10);
        vm.stopPrank();
    }

    // ── owner, pause, rotation ──

    function test_ownerPausesAndRotatesButCannotTakeInventory() public {
        vm.prank(alice);
        vm.expectRevert();
        pool.setPaused(true);
        vm.prank(owner);
        pool.setPaused(true);
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        vm.expectRevert(UniOraclePool.Paused.selector);
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        vm.prank(owner);
        pool.setPaused(false);
        (address s2, uint256 k2) = makeAddrAndKey("rotated");
        vm.prank(owner);
        pool.setSigner(s2);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "signer"));
        pool.buy{value: 0.01 ether}(q, sig, 0, alice); // the old key's quotes are dead at once
        q.nonce = 999;
        sig = signWith(k2, q);
        vm.prank(alice);
        pool.buy{value: 0.01 ether}(q, sig, 0, alice);
        // the owner has no shares and no withdraw path
        assertEq(pool.sharesOf(owner), 0);
        vm.prank(owner);
        vm.expectRevert();
        pool.withdraw(1, 0, 0);
    }

    function test_noStrayGasCoin() public {
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        (bool ok,) = address(pool).call{value: 1}("");
        ok;
    }

    // ── a leaked signer key: the loss is bounded by the window limits ──

    function test_leakedSignerKeyLosesAtMostTheWindow() public {
        // the attacker signs prices sized to pass every per-fill check: each buy takes a full fill of tokens for dust,
        // each sell takes a full fill of gas coin for a few tokens
        UniOraclePool.Limits memory l = limits();
        uint256 stolenT;
        uint256 stolenQ;
        uint256 paidQ;
        for (uint256 i = 0; i < 20; i++) {
            // buy: T = 20 x maxFill, Q = 1e9 wei, pay 5e7 wei -> ~5% of T out (just under the impact limit)
            UniOraclePool.Quote memory q = UniOraclePool.Quote(alice, uint256(l.maxFillTokens) * 19, 1e9, uint64(pool.fills()), uint64(block.timestamp), uint64(block.timestamp + 2), 100, 1, type(uint256).max, 10_000 + i);
            bytes memory sig = signWith(signerKey, q);
            vm.prank(alice);
            try pool.buy{value: 5e7}(q, sig, 0, alice) returns (uint256 out) { stolenT += out; paidQ += 5e7; } catch {}
            // sell: Q huge, T = 1e6 units: selling 4e4 units (4%) pays ~4% of Q, capped by the fill limit
            UniOraclePool.Quote memory q2 = UniOraclePool.Quote(alice, 1e6, uint256(l.maxFillQuote) * 24, uint64(pool.fills()), uint64(block.timestamp), uint64(block.timestamp + 2), 100, 2, type(uint256).max, 20_000 + i);
            sig = signWith(signerKey, q2);
            vm.prank(alice);
            try pool.sell(q2, sig, 4e4, 0, alice) returns (uint256 out) { stolenQ += out; } catch {}
        }
        assertGt(stolenT, 0, "the attack does take something");
        assertLe(stolenT, l.windowTokensOut, "tokens out <= one window");
        assertLe(stolenQ, l.windowQuoteOut, "gas coin out <= one window");
        emit log_named_uint("leaked key, one window: tokens taken (whole)", stolenT / 1e18);
        emit log_named_uint("leaked key, one window: gas coin taken (wei)", stolenQ);
        emit log_named_uint("leaked key, one window: gas coin paid (wei)", paidQ);
        // the owner pauses: nothing more
        vm.prank(owner);
        pool.setPaused(true);
        UniOraclePool.Quote memory q3 = UniOraclePool.Quote(alice, uint256(l.maxFillTokens) * 19, 1e9, uint64(pool.fills()), uint64(block.timestamp), uint64(block.timestamp + 2), 100, 1, type(uint256).max, 99_999);
        bytes memory sig3 = signWith(signerKey, q3);
        vm.prank(alice);
        vm.expectRevert(UniOraclePool.Paused.selector);
        pool.buy{value: 5e7}(q3, sig3, 0, alice);
    }

    function test_guardianOnlyPauses() public {
        address g = address(0x6A6A);
        vm.prank(alice);
        vm.expectRevert(UniOraclePool.NotGuardian.selector);
        pool.pause();
        vm.prank(owner);
        pool.setGuardian(g);
        vm.prank(g);
        pool.pause();
        assertTrue(pool.paused());
        vm.prank(g);
        vm.expectRevert(); // cannot resume, set limits or rotate anything
        pool.setPaused(false);
        vm.prank(g);
        vm.expectRevert();
        pool.setSigner(g);
        vm.prank(owner);
        pool.setPaused(false);
        assertFalse(pool.paused());
    }

    /// A quote is one direction, up to one size: not a free option on both sides of the next home move.
    function test_quoteBoundToSideAndSize() public {
        UniOraclePool.Quote memory q = UniOraclePool.Quote(alice, HT, HQ, 0, uint64(block.timestamp), uint64(block.timestamp + 2), FEE, 1, 0.1 ether, 77);
        bytes memory sig = signWith(signerKey, q);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "side"));
        pool.sell(q, sig, 1_000e18, 0, alice); // a buy quote can't sell
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(UniOraclePool.BadQuote.selector, "side"));
        pool.buy{value: 0.2 ether}(q, sig, 0, alice); // nor buy more than it names
        vm.prank(alice);
        pool.buy{value: 0.1 ether}(q, sig, 0, alice);
    }

    /// Fills that land while the keeper mirrors never block settling the ones it has mirrored.
    function test_settleUpToWhileFillsKeepComing() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        uint256 a = pool.buy{value: 0.1 ether}(q, sig, 0, alice);
        (q, sig) = quote(bob, HT, HQ, 0);
        vm.prank(bob);
        uint256 b = pool.buy{value: 0.1 ether}(q, sig, 0, bob);
        // the keeper mirrored fill 1 only; fill 2 is still in flight
        vm.prank(keeper);
        pool.settle(1);
        assertEq(pool.settledUpTo(), 1);
        assertEq(pool.owedTokens(), int256(b), "only fill 2 still owed");
        vm.prank(keeper);
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        pool.settle(1); // nothing twice
        vm.prank(keeper);
        vm.expectRevert(UniOraclePool.BadAmount.selector);
        pool.settle(3); // nothing that hasn't happened
        vm.prank(keeper);
        pool.settle(2);
        assertEq(pool.owedTokens(), 0);
        a;
    }

    /// A stranger seeding first at an absurd ratio gains nothing from the next deposit: its excess comes back (re-audit C4).
    function test_offRatioDepositRefundsExcess() public {
        UniOraclePool fresh = new UniOraclePool(IERC20(address(tok)), owner, signer, keeper, limits());
        address eve = address(0xE7E);
        tok.transfer(eve, 1e9);
        vm.deal(eve, 10 ether);
        vm.startPrank(eve);
        tok.approve(address(fresh), type(uint256).max);
        fresh.deposit{value: 10 ether}(1e9, 1);
        vm.stopPrank();
        tok.approve(address(fresh), type(uint256).max);
        uint256 t0 = tok.balanceOf(address(this));
        uint256 e0 = address(this).balance;
        fresh.deposit{value: 4 ether}(200_000_000e18, 1);
        // only what matches Eve's ratio went in; the 200M tokens nearly all came back
        assertGt(tok.balanceOf(address(this)), t0 - 1e10);
        vm.startPrank(eve);
        (uint256 t, ) = fresh.withdraw(fresh.sharesOf(eve), 0, 0);
        vm.stopPrank();
        assertLt(t, 2e9, "Eve leaves with about what she put in, not the victim's tokens");
        e0;
    }

    /// A buy then a bigger sell net to nothing, but settle(1) must stay payable after any withdrawal (re-audit N5).
    function test_withdrawKeepsEveryPrefixPayable() public {
        (UniOraclePool.Quote memory q, bytes memory sig) = quote(alice, HT, HQ, 0);
        vm.prank(alice);
        pool.buy{value: 0.3 ether}(q, sig, 0, alice);
        (q, sig) = quoteS(bob, HT, HQ, 1);
        vm.prank(bob);
        pool.sell(q, sig, 40_000_000e18, 0, bob);
        uint256 s = pool.sharesOf(lp);
        vm.prank(lp);
        pool.withdraw(s, 0, 0);
        vm.prank(keeper);
        pool.settle(1); // the keeper mirrored fill 1 only: still payable
        int256 oq = pool.owedQuote();
        vm.prank(keeper);
        if (oq < 0) pool.settle{value: uint256(-oq)}(2);
        else pool.settle(2);
    }

    receive() external payable {}
}
