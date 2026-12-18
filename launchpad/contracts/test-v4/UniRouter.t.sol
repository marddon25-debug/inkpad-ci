// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {UniRouter, IPermit2Lite} from "../src/v4/router/UniRouter.sol";

contract RTok {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint16 public taxBps; // a transfer tax, burned (fee-on-transfer token)
    address public reenter; // when set, every transfer re-enters this address with `reenterData`
    bytes public reenterData;
    bytes public lastReenterError;

    function setTax(uint16 b) external {
        taxBps = b;
    }

    function setReenter(address a, bytes calldata d) external {
        reenter = a;
        reenterData = d;
    }

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        _move(msg.sender, to, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        _move(f, to, v);
        return true;
    }

    function _move(address f, address to, uint256 v) internal {
        balanceOf[f] -= v;
        balanceOf[to] += v - (v * taxBps) / 10_000;
        if (reenter != address(0)) {
            (bool ok, bytes memory r) = reenter.call(reenterData);
            if (!ok) lastReenterError = r; // recorded, not bubbled: the test reads which guard refused it
        }
    }
}

/// Uniswap-v2-shaped pair (0.30%), enough for the router's v2 hop: getReserves / swap / K check.
contract RPair {
    address public token0;
    address public token1;
    uint112 r0;
    uint112 r1;

    constructor(address a, address b) {
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (r0, r1, 0);
    }

    function sync() public {
        r0 = uint112(RTok(token0).balanceOf(address(this)));
        r1 = uint112(RTok(token1).balanceOf(address(this)));
    }

    function swap(uint256 a0, uint256 a1, address to, bytes calldata) external {
        if (a0 > 0) RTok(token0).transfer(to, a0);
        if (a1 > 0) RTok(token1).transfer(to, a1);
        uint256 b0 = RTok(token0).balanceOf(address(this));
        uint256 b1 = RTok(token1).balanceOf(address(this));
        uint256 in0 = b0 > r0 - a0 ? b0 - (r0 - a0) : 0;
        uint256 in1 = b1 > r1 - a1 ? b1 - (r1 - a1) : 0;
        require(in0 > 0 || in1 > 0, "INSUFFICIENT_INPUT");
        require((b0 * 1000 - in0 * 3) * (b1 * 1000 - in1 * 3) >= uint256(r0) * r1 * 1e6, "K");
        sync();
    }
}

contract LiqAdder is IUnlockCallback {
    IPoolManager pm;

    constructor(IPoolManager p) {
        pm = p;
    }

    function add(PoolKey memory k, int24 lo, int24 hi, int256 liq) external {
        pm.unlock(abi.encode(k, lo, hi, liq));
    }

    function unlockCallback(bytes calldata d) external returns (bytes memory) {
        (PoolKey memory k, int24 lo, int24 hi, int256 liq) = abi.decode(d, (PoolKey, int24, int24, int256));
        (BalanceDelta delta,) = pm.modifyLiquidity(k, ModifyLiquidityParams(lo, hi, liq, 0), "");
        _pay(k.currency0, delta.amount0());
        _pay(k.currency1, delta.amount1());
        return "";
    }

    function _pay(Currency c, int128 a) internal {
        if (a >= 0) return;
        pm.sync(c);
        RTok(Currency.unwrap(c)).transfer(address(pm), uint256(int256(-a)));
        pm.settle();
    }
}

/// Aggregator-shaped mock: pulls `amountIn` of `tin` from its caller and pays `out` of `tout` to `to`, spending only
/// `spendBps` of what it was told (to exercise the router's refund of unused input).
contract RAgg {
    function swap(address tin, address tout, uint256 amountIn, uint256 out, address to, uint256 spendBps) external {
        RTok(tin).transferFrom(msg.sender, address(this), (amountIn * spendBps) / 10_000);
        RTok(tout).transfer(to, out);
    }
}

contract UniRouterTest is Test {
    uint160 constant SQRT_1_1 = 79228162514264337593543950336;
    address constant FEE_WALLET = address(0x4444);
    PoolManager pm;
    UniRouter router;
    LiqAdder liq;
    RTok A;
    RTok B;
    RTok C;
    RTok T; // taxed (fee-on-transfer)
    RPair pairAT;
    address user = address(0xBEEF);

    function setUp() public {
        pm = new PoolManager(address(this));
        router = new UniRouter(IPoolManager(address(pm)), IPermit2Lite(address(0)), FEE_WALLET, 30, address(this), new address[](0));
        liq = new LiqAdder(pm);
        A = new RTok();
        B = new RTok();
        C = new RTok();
        T = new RTok();
        RTok[4] memory ts = [A, B, C, T];
        for (uint256 i; i < 4; ++i) {
            ts[i].mint(address(liq), 1e30);
            ts[i].mint(user, 1e27);
            vm.prank(user);
            ts[i].approve(address(router), type(uint256).max);
        }
        _pool(A, B, 3000, 60, 1e22);
        _pool(A, B, 500, 10, 1e22);
        _pool(B, C, 3000, 60, 1e22);
        // v2 pair A/T, 1e24 each side
        pairAT = new RPair(address(A), address(T));
        A.mint(address(pairAT), 1e24);
        T.mint(address(pairAT), 1e24);
        pairAT.sync();
        T.setTax(500); // 5% on every transfer
    }

    function _key(RTok x, RTok y, uint24 fee, int24 ts) internal pure returns (PoolKey memory) {
        (address a, address b) = address(x) < address(y) ? (address(x), address(y)) : (address(y), address(x));
        return PoolKey(Currency.wrap(a), Currency.wrap(b), fee, ts, IHooks(address(0)));
    }

    function _pool(RTok x, RTok y, uint24 fee, int24 ts, int256 L) internal {
        PoolKey memory k = _key(x, y, fee, ts);
        pm.initialize(k, SQRT_1_1);
        liq.add(k, -887220 / ts * ts, 887220 / ts * ts, L);
    }

    function _v4(RTok out, uint24 fee, int24 ts) internal pure returns (UniRouter.Hop memory) {
        return UniRouter.Hop({kind: 2, pool: address(0), tokenOut: address(out), fee: fee, tickSpacing: ts, hooks: address(0), hookData: ""});
    }

    function _v2(address pair, address out) internal pure returns (UniRouter.Hop memory) {
        return UniRouter.Hop({kind: 0, pool: pair, tokenOut: out, fee: 30, tickSpacing: 0, hooks: address(0), hookData: ""});
    }

    function _legs1(UniRouter.Hop[] memory hops) internal pure returns (UniRouter.Leg[] memory legs) {
        legs = new UniRouter.Leg[](1);
        legs[0] = UniRouter.Leg({amountIn: 0, hops: hops});
    }

    function _one(UniRouter.Hop memory h) internal pure returns (UniRouter.Hop[] memory hs) {
        hs = new UniRouter.Hop[](1);
        hs[0] = h;
    }

    function _route(RTok tin, RTok tout, uint256 amt, uint256 minOut, uint8 flags, UniRouter.Leg[] memory legs)
        internal
        view
        returns (UniRouter.Route memory)
    {
        return UniRouter.Route({tokenIn: address(tin), tokenOut: address(tout), amountIn: amt, minOut: minOut, to: user, deadline: block.timestamp + 60, flags: flags, legs: legs});
    }

    function _swap(UniRouter.Route memory r) internal returns (uint256 out) {
        vm.prank(user);
        out = router.swap(r);
    }

    function _clean() internal view {
        RTok[4] memory ts = [A, B, C, T];
        for (uint256 i; i < 4; ++i) assertEq(ts[i].balanceOf(address(router)), 0, "router holds nothing at rest");
    }

    // ───────────────────────── splits ─────────────────────────

    function test_split_beats_single_pool_and_pays_fee() public {
        uint256 amt = 2e21; // big against 1e22 liquidity: the price impact is what a split saves
        uint256 snap = vm.snapshotState();
        uint256 single = _swap(_route(A, B, amt, 1, 8, _legs1(_one(_v4(B, 3000, 60)))));
        vm.revertToState(snap);

        UniRouter.Leg[] memory legs = new UniRouter.Leg[](2);
        uint256 net = amt - (amt * 30) / 10_000;
        legs[0] = UniRouter.Leg({amountIn: net / 2, hops: _one(_v4(B, 3000, 60))});
        legs[1] = UniRouter.Leg({amountIn: 0, hops: _one(_v4(B, 500, 10))}); // takes the remainder
        uint256 b0 = B.balanceOf(user);
        uint256 split = _swap(_route(A, B, amt, single + 1, 8, legs));
        assertGt(split, single, "the split pays more than the best single pool");
        assertEq(B.balanceOf(user) - b0, split);
        assertEq(router.accruedFees(address(A)), (amt * 30) / 10_000, "fee rides with the first settle");
        assertEq(A.balanceOf(user), 1e27 - amt, "exactly the gross was pulled");
        _clean();
        // sweep: permissionless, only ever to the fee wallet
        address[] memory cs = new address[](1);
        cs[0] = address(A);
        vm.prank(address(0xCAFE));
        router.sweepFees(cs);
        assertEq(A.balanceOf(FEE_WALLET), (amt * 30) / 10_000 - 1, "all but the 1 wei that keeps the slot warm");
        assertEq(router.accruedFees(address(A)), 1);
    }

    function test_leg_amounts_cannot_exceed_net() public {
        UniRouter.Leg[] memory legs = new UniRouter.Leg[](2);
        legs[0] = UniRouter.Leg({amountIn: 1e18, hops: _one(_v4(B, 3000, 60))});
        legs[1] = UniRouter.Leg({amountIn: 0, hops: _one(_v4(B, 500, 10))});
        vm.expectRevert(UniRouter.BadRoute.selector);
        _swap(_route(A, B, 1e18, 1, 8, legs)); // leg 0 asks for more than gross - fee
    }

    // ───────────────────────── multi-hop ─────────────────────────

    function test_multihop_v4_one_unlock() public {
        UniRouter.Hop[] memory hs = new UniRouter.Hop[](2);
        hs[0] = _v4(B, 3000, 60);
        hs[1] = _v4(C, 3000, 60);
        uint256 c0 = C.balanceOf(user);
        uint256 out = _swap(_route(A, C, 1e20, 1, 8, _legs1(hs)));
        assertGt(out, 0);
        assertEq(C.balanceOf(user) - c0, out);
        assertEq(B.balanceOf(user), 1e27, "the intermediate never left the PoolManager");
        _clean();
    }

    function test_fee_on_output_all_v4_held_in_pm() public {
        uint256 snap = vm.snapshotState();
        UniRouter keep = router;
        router = new UniRouter(IPoolManager(address(pm)), IPermit2Lite(address(0)), FEE_WALLET, 0, address(this), new address[](0));
        vm.prank(user);
        A.approve(address(router), type(uint256).max);
        uint256 gross = _swap(_route(A, B, 1e20, 1, 8, _legs1(_one(_v4(B, 3000, 60)))));
        vm.revertToState(snap);
        router = keep;
        uint256 out = _swap(_route(A, B, 1e20, 1, 8 | 1, _legs1(_one(_v4(B, 3000, 60)))));
        uint256 fee = (gross * 30) / 10_000;
        assertEq(out, gross - fee);
        assertEq(router.accruedFees(address(B)), fee);
        _clean();
    }

    // ───────────────────────── exact out ─────────────────────────

    function test_exact_out_v4_fee_on_input() public {
        UniRouter.Hop[] memory hs = new UniRouter.Hop[](2);
        hs[0] = _v4(B, 3000, 60);
        hs[1] = _v4(C, 3000, 60);
        uint256 a0 = A.balanceOf(user);
        uint256 c0 = C.balanceOf(user);
        vm.prank(user);
        uint256 paid = router.swapExactOut(UniRouter.ExactOut({tokenIn: address(A), tokenOut: address(C), amountOut: 5e19, maxIn: 6e19, to: user, deadline: block.timestamp + 60, flags: 0, hops: hs}));
        assertEq(C.balanceOf(user) - c0, 5e19, "exactly the amount asked for");
        assertEq(a0 - A.balanceOf(user), paid);
        uint256 fee = router.accruedFees(address(A));
        assertApproxEqAbs(fee, (paid * 30) / 10_000, 1, "0.30% of the gross");
        _clean();
    }

    function test_exact_out_v4_fee_on_output_and_max_in() public {
        uint256 c0 = B.balanceOf(user);
        vm.prank(user);
        router.swapExactOut(UniRouter.ExactOut({tokenIn: address(A), tokenOut: address(B), amountOut: 1e19, maxIn: 2e19, to: user, deadline: block.timestamp + 60, flags: 1, hops: _one(_v4(B, 3000, 60))}));
        assertEq(B.balanceOf(user) - c0, 1e19);
        assertEq(router.accruedFees(address(B)), _divUp(uint256(1e19) * 10_000, 9970) - 1e19);
        vm.prank(user);
        vm.expectRevert();
        router.swapExactOut(UniRouter.ExactOut({tokenIn: address(A), tokenOut: address(B), amountOut: 1e19, maxIn: 1e19, to: user, deadline: block.timestamp + 60, flags: 0, hops: _one(_v4(B, 3000, 60))}));
    }

    function test_exact_out_v2() public {
        T.setTax(0);
        uint256 t0 = T.balanceOf(user);
        vm.prank(user);
        uint256 paid = router.swapExactOut(UniRouter.ExactOut({tokenIn: address(A), tokenOut: address(T), amountOut: 1e21, maxIn: 2e21, to: user, deadline: block.timestamp + 60, flags: 0, hops: _one(_v2(address(pairAT), address(T)))}));
        assertEq(T.balanceOf(user) - t0, 1e21);
        assertGt(paid, 1e21);
        uint256 fee = A.balanceOf(FEE_WALLET);
        assertEq(fee, _divUp((paid - fee) * 10_000, 9970) - (paid - fee), "0.30% of the gross, off-v4 straight to the wallet");
    }

    function _divUp(uint256 a, uint256 b) internal pure returns (uint256) {
        return (a + b - 1) / b;
    }

    // ───────────────────────── v2 + fee-on-transfer ─────────────────────────

    function test_v2_taxed_output_measured_min_out() public {
        uint256 t0 = T.balanceOf(user);
        // the pool quotes X; 5% of it never arrives. Without F_MEASURE_OUT the check reads the pool's X.
        uint256 out = _swap(_route(A, T, 1e20, 1, 4, _legs1(_one(_v2(address(pairAT), address(T))))));
        assertEq(T.balanceOf(user) - t0, out, "min-out is checked on what ARRIVED");
        uint256 net = 1e20 - (1e20 * 30) / 10_000;
        uint256 poolOut = (net * 997 * 1e24) / (1e24 * 1000 + net * 997);
        assertEq(out, poolOut - (poolOut * 500) / 10_000);
        // a floor set off the pool's number is refused
        vm.expectRevert();
        _swap(_route(A, T, 1e20, poolOut, 4, _legs1(_one(_v2(address(pairAT), address(T))))));
    }

    function test_v2_taxed_input_then_v4_hop_in_one_route() public {
        // T (taxed) -> A on v2, then A -> B on v4: the pair is paid what it RECEIVED, the v4 leg what the router holds
        UniRouter.Hop[] memory hs = new UniRouter.Hop[](2);
        hs[0] = _v2(address(pairAT), address(A));
        hs[1] = _v4(B, 3000, 60);
        uint256 b0 = B.balanceOf(user);
        uint256 out = _swap(_route(T, B, 1e20, 1, 8, _legs1(hs)));
        assertGt(out, 0);
        assertEq(B.balanceOf(user) - b0, out);
        _clean();
    }

    // ───────────────────────── safety ─────────────────────────

    function test_slippage_and_deadline() public {
        UniRouter.Route memory r = _route(A, B, 1e18, type(uint128).max, 8, _legs1(_one(_v4(B, 3000, 60))));
        vm.prank(user);
        vm.expectRevert();
        router.swap(r);
        r.minOut = 1;
        r.deadline = block.timestamp - 1;
        vm.prank(user);
        vm.expectRevert(UniRouter.Expired.selector);
        router.swap(r);
    }

    function test_callbacks_only_from_the_right_caller() public {
        vm.expectRevert(UniRouter.NotPoolManager.selector);
        router.unlockCallback(abi.encodePacked(uint8(0), uint256(1), address(this)));
        vm.expectRevert(UniRouter.NotPool.selector);
        router.uniswapV3SwapCallback(1, 0, abi.encode(address(A), uint8(0)));
        // even the PoolManager cannot call back outside OUR unlock
        vm.prank(address(pm));
        vm.expectRevert(UniRouter.NotPoolManager.selector);
        router.unlockCallback(abi.encodePacked(uint8(0), uint256(1), address(this)));
    }

    function test_reentrancy_blocked() public {
        UniRouter.Route memory inner = _route(A, B, 1e18, 1, 8, _legs1(_one(_v4(B, 3000, 60))));
        T.setTax(0);
        T.setReenter(address(router), abi.encodeCall(UniRouter.swap, (inner)));
        _swap(_route(T, A, 1e18, 1, 0, _legs1(_one(_v2(address(pairAT), address(A))))));
        assertEq(bytes4(T.lastReenterError()), UniRouter.Locked.selector, "the re-entry hit the lock");
    }

    function test_fee_is_admin_set_and_capped() public {
        vm.expectRevert(UniRouter.FeeTooHigh.selector);
        new UniRouter(IPoolManager(address(pm)), IPermit2Lite(address(0)), FEE_WALLET, 101, address(this), new address[](0));
        vm.expectRevert(UniRouter.FeeTooHigh.selector);
        new UniRouter(IPoolManager(address(pm)), IPermit2Lite(address(0)), address(0), 30, address(this), new address[](0));
        assertEq(new UniRouter(IPoolManager(address(pm)), IPermit2Lite(address(0)), FEE_WALLET, 100, address(this), new address[](0)).feeBps(), 100);
        assertEq(router.feeBps(), 30);
        // the admin changes it any time (0 allowed, 1% cap); nobody else can
        router.setFeeBps(0);
        assertEq(router.feeBps(), 0);
        vm.expectRevert(UniRouter.FeeTooHigh.selector);
        router.setFeeBps(101);
        vm.prank(user);
        vm.expectRevert(UniRouter.NotAdmin.selector);
        router.setFeeBps(10);
    }

    function test_no_value_on_erc20_route() public {
        UniRouter.Route memory r = _route(A, B, 1e18, 1, 8, _legs1(_one(_v4(B, 3000, 60))));
        vm.deal(user, 1 ether);
        vm.prank(user);
        vm.expectRevert(UniRouter.BadRoute.selector);
        router.swap{value: 1}(r);
    }

    function test_partial_fill_refunds_unused_input() public {
        // a pool with liquidity on ONE narrow band: a big buy runs off its edge, and what it could not absorb comes back
        RTok D = new RTok();
        D.mint(address(liq), 1e30);
        PoolKey memory k = _key(A, D, 3000, 60);
        pm.initialize(k, SQRT_1_1);
        liq.add(k, -600, 600, 1e18);
        uint256 a0 = A.balanceOf(user);
        uint256 out = _swap(_route(A, D, 1e24, 1, 8, _legs1(_one(_v4(D, 3000, 60)))));
        uint256 spent = a0 - A.balanceOf(user);
        assertGt(out, 0);
        assertLt(spent, 1e24, "the unused input was refunded, not stranded");
        _clean();
    }

    function test_gas_single_v4_exact_in() public {
        uint256 out = _swap(_route(A, B, 1e18, 1, 8, _legs1(_one(_v4(B, 3000, 60)))));
        assertGt(out, 0);
    }

    // ───────────────────────── v2: the general EXTERNAL hop (allowlisted aggregators) ─────────────────────────

    function _ext(address target, address tout, bytes memory data) internal pure returns (UniRouter.Hop memory) {
        return UniRouter.Hop({kind: 5, pool: target, tokenOut: tout, fee: 0, tickSpacing: 0, hooks: address(0), hookData: data});
    }

    function test_external_hop_measures_output_refunds_unused_and_resets_approval() public {
        RAgg agg = new RAgg();
        router.setTarget(address(agg), true);
        B.mint(address(agg), 1e24);
        uint256 net = 1e20 - (1e20 * 30) / 10_000; // the router's fee comes off the input first
        bytes memory data = abi.encodeCall(RAgg.swap, (address(A), address(B), net, 5e19, address(router), 9_000));
        uint256 a0 = A.balanceOf(user);
        uint256 b0 = B.balanceOf(user);
        uint256 out = _swap(_route(A, B, 1e20, 1, 0, _legs1(_one(_ext(address(agg), address(B), data)))));
        assertEq(out, 5e19, "measured, not trusted");
        assertEq(B.balanceOf(user) - b0, 5e19);
        // the aggregator took 90% of net: the other 10% came back to the payer
        assertEq(a0 - A.balanceOf(user), 1e20 - (net - (net * 9_000) / 10_000));
        assertEq(A.allowance(address(router), address(agg)), 0, "no standing approval");
        _clean();
    }

    function test_external_hop_then_v4_in_one_route() public {
        RAgg agg = new RAgg();
        router.setTarget(address(agg), true);
        C.mint(address(agg), 1e24);
        // A -> C on the aggregator, then C -> B on a v4 pool: one transaction
        uint256 net = 1e20 - (1e20 * 30) / 10_000;
        UniRouter.Hop[] memory hs = new UniRouter.Hop[](2);
        hs[0] = _ext(address(agg), address(C), abi.encodeCall(RAgg.swap, (address(A), address(C), net, 1e20, address(router), 10_000)));
        hs[1] = _v4(B, 3000, 60);
        uint256 out = _swap(_route(A, B, 1e20, 1, 8, _legs1(hs)));
        assertGt(out, 0);
        _clean();
    }

    function test_external_hop_refuses_targets_not_on_the_allowlist() public {
        RAgg agg = new RAgg();
        bytes memory data = abi.encodeCall(RAgg.swap, (address(A), address(B), 1e18, 1e18, address(router), 10_000));
        vm.expectRevert(UniRouter.NotTarget.selector);
        _swap(_route(A, B, 1e18, 1, 0, _legs1(_one(_ext(address(agg), address(B), data)))));
    }

    function test_external_hop_cannot_be_used_to_drain_users_who_approved_the_router() public {
        // the attack: a route whose external call is TOKEN.transferFrom(victim, attacker, x) - the router is the
        // caller, and victims approved the router. It must not be callable: a token is never a target.
        address victim = user;
        address attacker = address(0xBAD);
        bytes memory steal = abi.encodeWithSelector(0x23b872dd, victim, attacker, 1e24);
        A.mint(attacker, 1e18);
        vm.prank(attacker);
        A.approve(address(router), type(uint256).max);
        vm.prank(attacker);
        vm.expectRevert(UniRouter.NotTarget.selector);
        router.swap(UniRouter.Route({tokenIn: address(A), tokenOut: address(B), amountIn: 1e18, minOut: 0, to: attacker, deadline: block.timestamp + 60, flags: 0, legs: _legs1(_one(_ext(address(A), address(B), steal)))}));
        assertEq(A.balanceOf(attacker), 1e18, "nothing stolen");
        // and the admin cannot allowlist the obvious footguns (EOAs, the PoolManager, Permit2, itself)
        vm.expectRevert(UniRouter.NotTarget.selector);
        router.setTarget(attacker, true);
        vm.expectRevert(UniRouter.NotTarget.selector);
        router.setTarget(address(pm), true);
        vm.prank(attacker);
        vm.expectRevert(UniRouter.NotAdmin.selector);
        router.setTarget(address(0xA66), true);
    }

    function test_venue_and_book_approvals_do_not_outlive_the_swap() public {
        // a v2 + v4 route leaves no allowance from the router to anyone (venue/book hops reset theirs to 0)
        assertEq(router.VERSION(), 2);
        UniRouter.Hop[] memory hs = new UniRouter.Hop[](2);
        hs[0] = _v2(address(pairAT), address(A));
        hs[1] = _v4(B, 3000, 60);
        T.setTax(0);
        _swap(_route(T, B, 1e20, 1, 8, _legs1(hs)));
        assertEq(T.allowance(address(router), address(pairAT)), 0);
        assertEq(A.allowance(address(router), address(pm)), 0);
        _clean();
    }
}
