// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {UniRouter, IPermit2Lite} from "../src/v4/router/UniRouter.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IPermit2F {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IUR {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IPadFeeRouterF {
    function v3Buy(address launchRouter, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function v3Sell(address launchRouter, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}


/// Plain ERC-20 standing in for Arc's precompile-backed USDC in a Foundry fork (see setUp).
contract ForkUsdc {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint8 public constant decimals = 6;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        emit Approval(msg.sender, s, v);
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        emit Transfer(msg.sender, to, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        emit Transfer(f, to, v);
        return true;
    }
}

/// Arc mainnet fork: UniRouter against (a) Uniswap's Universal Router on the SAME pool, from the SAME state, and
/// (b) today's UniPad path (PadFeeRouter -> LaunchRouter) on a live UniPad token. Every pair of numbers is taken
/// from one snapshot, reverted between the two runs, so both pay the same cold-storage costs.
///
///   ARC_FORK_RPC=https://arc.gateway.tenderly.co FOUNDRY_PROFILE=v4 \
///     forge test --match-contract UniRouterForkTest -vv
contract UniRouterForkTest is Test {
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant UR = 0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1;
    address constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    // the busiest v4 pool on Arc at measurement time (GLITCH/USDC, 1% LP fee, a fee-taking afterSwap hook)
    address constant GLITCH = 0x08AdbF431569A1AaCAC2606d2aDCD18F4eBF2A71;
    address constant GLITCH_HOOK = 0x19B58A4555760558763D62f16250bb1890182044;
    // UniPad's most-traded Arc token: a pad v3 token on Uniswap v3 (0.3%), 1.5% creator tax, traded via LaunchRouter
    address constant DUKE = 0xEd48AB5C1FE3C369e3C06764Fa3a7A524A52353a;
    address constant DUKE_POOL = 0x544043B2E216EE85e249BC8dc6B4be1113dD344f;
    address constant LAUNCH_ROUTER = 0x4727213D5280B57E3eAE6D1eFF981737A7d695f9;
    address constant PAD_FEE_ROUTER = 0x1846B10291c0FC833f804b720336bd712b5D9bea;

    UniRouter router; // the instance a helper runs against (switched by _ours)
    UniRouter router30; // 0.30%, the live rate
    UniRouter router0; // no fee: the same-route comparison with Universal Router
    address trader;
    bool on;

    function setUp() public {
        string memory rpc = vm.envOr("ARC_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        on = true;
        // Arc's USDC moves balances through native precompiles (0x18..00 transfer, 0x18..01 isBlocklisted) that
        // Foundry's EVM does not have. Swap it for a plain 6-dp ERC-20 holding the SAME balances for every contract
        // these routes touch (read from the live token first), so pool accounting is exactly the chain's.
        address[8] memory holders = [PM, DUKE_POOL, LAUNCH_ROUTER, PAD_FEE_ROUTER, FEE_WALLET, GLITCH_HOOK, UR, PERMIT2];
        uint256[8] memory bals;
        for (uint256 i; i < 8; ++i) bals[i] = IERC20F(USDC).balanceOf(holders[i]);
        vm.etch(USDC, address(new ForkUsdc()).code);
        for (uint256 i; i < 8; ++i) ForkUsdc(USDC).mint(holders[i], bals[i]);
        router30 = new UniRouter(IPoolManager(PM), IPermit2Lite(PERMIT2), FEE_WALLET, 30, address(this), new address[](0));
        router0 = new UniRouter(IPoolManager(PM), IPermit2Lite(PERMIT2), FEE_WALLET, 0, address(this), new address[](0));
        router = router30;
        trader = makeAddr("trader");
        ForkUsdc(USDC).mint(trader, 10_000e6);
        vm.startPrank(trader);
        // standing approvals, as a returning trader has them (the one-time cost is not part of a trade)
        IERC20F(USDC).approve(address(router30), type(uint256).max);
        IERC20F(USDC).approve(address(router0), type(uint256).max);
        IERC20F(USDC).approve(PERMIT2, type(uint256).max);
        IERC20F(USDC).approve(PAD_FEE_ROUTER, type(uint256).max);
        IPermit2F(PERMIT2).approve(USDC, UR, type(uint160).max, type(uint48).max);
        IPermit2F(PERMIT2).approve(USDC, address(router30), type(uint160).max, type(uint48).max);
        vm.stopPrank();
    }

    // ───────────────────────── calldata cost (what the tx pays before execution) ─────────────────────────

    /// UR V4_SWAP = SWAP_EXACT_IN_SINGLE + SETTLE_ALL + TAKE_ALL. Arc's UR is the 2.x build whose single-swap params
    /// carry `minHopPriceX36`; the older 5-field shape is tried if that one reverts.
    /// Every account and slot a measured run touches goes back to COLD before it, so neither side of a comparison
    /// runs on the other's warm storage (one test is one transaction to the EVM).
    function _cool() internal {
        vm.cool(address(router0));
        vm.cool(address(router30));
        address[16] memory a = [USDC, PM, PERMIT2, UR, FEE_WALLET, GLITCH, GLITCH_HOOK, DUKE, DUKE_POOL, LAUNCH_ROUTER,
            PAD_FEE_ROUTER, address(router), trader, 0x1B74922c01DDfD9C77B37D02C0a236611E8Fe500,
            0xc6f9a1B6836787710CB86d949e9e67b2558E56C1, 0xC6AD664ac6679F4Ce74e10E91449C93Ec1ae3cA6];
        for (uint256 i; i < a.length; ++i) vm.cool(a[i]);
    }

    function _calldataGas(bytes memory d) internal pure returns (uint256 g) {
        for (uint256 i; i < d.length; ++i) g += d[i] == 0 ? 4 : 16;
    }

    function _hop(uint8 kind, address pool, address tokenOut, uint24 fee, int24 ts, address hooks)
        internal
        pure
        returns (UniRouter.Hop memory)
    {
        return UniRouter.Hop({kind: kind, pool: pool, tokenOut: tokenOut, fee: fee, tickSpacing: ts, hooks: hooks, hookData: ""});
    }

    function _route1(address tin, address tout, uint256 amt, uint8 flags, UniRouter.Hop memory h)
        internal
        view
        returns (UniRouter.Route memory r)
    {
        UniRouter.Hop[] memory hops = new UniRouter.Hop[](1);
        hops[0] = h;
        UniRouter.Leg[] memory legs = new UniRouter.Leg[](1);
        legs[0] = UniRouter.Leg({amountIn: 0, hops: hops});
        r = UniRouter.Route({tokenIn: tin, tokenOut: tout, amountIn: amt, minOut: 1, to: trader, deadline: block.timestamp + 60, flags: flags, legs: legs});
    }

    function _runOurs(UniRouter.Route memory r) internal returns (uint256 gasUsed, uint256 out, uint256 cdGas) {
        bytes memory cd = abi.encodeCall(UniRouter.swap, (r));
        cdGas = _calldataGas(cd);
        uint256 b0 = IERC20F(r.tokenOut).balanceOf(trader);
        _cool();
        vm.prank(trader);
        uint256 g = gasleft();
        (bool ok, bytes memory res) = address(router).call(cd);
        gasUsed = g - gasleft();
        if (!ok) {
            assembly {
                revert(add(res, 32), mload(res))
            }
        }
        out = IERC20F(r.tokenOut).balanceOf(trader) - b0;
    }

    function _runUR(bytes memory commands, bytes[] memory inputs, address tokenOut)
        internal
        returns (bool ok, uint256 gasUsed, uint256 out, uint256 cdGas)
    {
        bytes memory cd = abi.encodeCall(IUR.execute, (commands, inputs, block.timestamp + 60));
        cdGas = _calldataGas(cd);
        uint256 b0 = IERC20F(tokenOut).balanceOf(trader);
        _cool();
        vm.prank(trader);
        uint256 g = gasleft();
        (ok,) = UR.call(cd);
        gasUsed = g - gasleft();
        out = ok ? IERC20F(tokenOut).balanceOf(trader) - b0 : 0;
    }

    struct PK { address c0; address c1; uint24 fee; int24 ts; address hooks; }
    struct SingleNew { PK poolKey; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; uint256 minHopPriceX36; bytes hookData; }
    struct SingleOld { PK poolKey; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; bytes hookData; }

    function _urV4Input(bool newShape, uint256 amtIn, bool zeroForOne) internal pure returns (bytes memory) {
        return _urV4InputFee(newShape, amtIn, zeroForOne, 0);
    }

    /// `feeBips` > 0 adds Uniswap's own interface-fee action, TAKE_PORTION of the output to the fee wallet - the
    /// way the Uniswap app charges its fee - so a fee-charging UR swap is compared with a fee-charging UniRouter one.
    function _urV4InputFee(bool newShape, uint256 amtIn, bool zeroForOne, uint256 feeBips) internal pure returns (bytes memory) {
        PK memory key = PK(GLITCH, USDC, 10000, 200, GLITCH_HOOK);
        bytes[] memory params = new bytes[](feeBips == 0 ? 3 : 4);
        params[0] = newShape
            ? abi.encode(SingleNew(key, zeroForOne, uint128(amtIn), 1, 0, ""))
            : abi.encode(SingleOld(key, zeroForOne, uint128(amtIn), 1, ""));
        (address cin, address cout) = zeroForOne ? (GLITCH, USDC) : (USDC, GLITCH);
        params[1] = abi.encode(cin, amtIn);
        if (feeBips == 0) {
            params[2] = abi.encode(cout, uint256(0));
            return abi.encode(abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x0f)), params);
        }
        params[2] = abi.encode(cout, FEE_WALLET, feeBips);
        params[3] = abi.encode(cout, uint256(0));
        return abi.encode(abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x10), uint8(0x0f)), params);
    }

    // ───────────────────────── 1. v4 pool: UniRouter vs Universal Router ─────────────────────────

    function _urV4(uint256 amt, bool sell, uint256 feeBips, address tokenOut)
        internal
        returns (uint256 gasUsed, uint256 out, uint256 cd)
    {
        uint256 snap = vm.snapshotState();
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = _urV4InputFee(true, amt, sell, feeBips);
        bool ok;
        (ok, gasUsed, out, cd) = _runUR(abi.encodePacked(uint8(0x10)), inputs, tokenOut);
        if (!ok) {
            vm.revertToState(snap);
            inputs[0] = _urV4InputFee(false, amt, sell, feeBips);
            (ok, gasUsed, out, cd) = _runUR(abi.encodePacked(uint8(0x10)), inputs, tokenOut);
        }
        assertTrue(ok, "UR v4 swap failed in both encodings");
        vm.revertToState(snap);
    }

    function _ours(UniRouter.Route memory r, uint16 bps) internal returns (uint256 gasUsed, uint256 out, uint256 cd) {
        uint256 snap = vm.snapshotState();
        UniRouter keep = router;
        router = bps == 0 ? router0 : router30;
        (gasUsed, out, cd) = _runOurs(r);
        router = keep;
        vm.revertToState(snap);
    }

    function test_fork_v4_buy_vs_universal_router() public {
        if (!on) { emit log("SKIPPED: set ARC_FORK_RPC"); return; }
        uint256 amt = 25e6; // 25 USDC
        UniRouter.Route memory r = _route1(USDC, GLITCH, amt, router.F_UNLOCK(), _hop(2, address(0), GLITCH, 10000, 200, GLITCH_HOOK));

        // A. the SAME route, no fee on either side
        (uint256 urGas, uint256 urOut, uint256 urCd) = _urV4(amt, false, 0, GLITCH);
        (uint256 g0, uint256 o0, uint256 c0) = _ours(r, 0);
        emit log_named_uint("v4 buy  no fee: UR exec+calldata gas  ", urGas + urCd);
        emit log_named_uint("v4 buy  no fee: ours exec+calldata gas", g0 + c0);
        assertEq(o0, urOut, "same pool, same input: identical fill");
        assertLt(g0 + c0, urGas + urCd, "A: cheaper than Universal Router");

        // B. both charging 0.30% (UR the way the Uniswap app does it: TAKE_PORTION of the output)
        (uint256 urfGas, uint256 urfOut, uint256 urfCd) = _urV4(amt, false, 30, GLITCH);
        (uint256 g1, uint256 o1, uint256 c1) = _ours(r, 30);
        r.flags = router.F_UNLOCK() | router.F_PERMIT2();
        (uint256 g2, uint256 o2,) = _ours(r, 30);
        emit log_named_uint("v4 buy  0.30%:  UR exec+calldata gas  ", urfGas + urfCd);
        emit log_named_uint("v4 buy  0.30%:  ours exec+calldata gas", g1 + c1);
        emit log_named_uint("v4 buy  0.30%:  ours via Permit2 exec ", g2);
        emit log_named_uint("v4 buy  0.30%:  UR out                ", urfOut);
        emit log_named_uint("v4 buy  0.30%:  ours out              ", o1);
        assertLt(g1 + c1, urfGas + urfCd, "B: cheaper than UR with the same fee");
        assertLt(g2 + c1, urfGas + urfCd, "B: cheaper than UR even on the same Permit2 pull");
        assertEq(o2, o1);
        // the fee is a PoolManager claim of the router, swept to 4444 in batches: check it lands
        _runOurs(_route1(USDC, GLITCH, amt, router.F_UNLOCK(), _hop(2, address(0), GLITCH, 10000, 200, GLITCH_HOOK)));
        assertEq(router.accruedFees(USDC), (amt * 30) / 10_000);
        uint256 w0 = IERC20F(USDC).balanceOf(FEE_WALLET);
        address[] memory cs = new address[](1);
        cs[0] = USDC;
        router.sweepFees(cs);
        assertEq(IERC20F(USDC).balanceOf(FEE_WALLET) - w0, (amt * 30) / 10_000 - 1, "fee reaches 4444 (1 wei keeps the slot)");
        assertEq(router.accruedFees(USDC), 1);
        assertEq(IERC20F(USDC).balanceOf(address(router)), 0);
        assertEq(IERC20F(GLITCH).balanceOf(address(router)), 0);
    }

    function test_fork_v4_sell_vs_universal_router() public {
        if (!on) { emit log("SKIPPED: set ARC_FORK_RPC"); return; }
        (, uint256 bag,) = _runOurs(_route1(USDC, GLITCH, 50e6, router.F_UNLOCK(), _hop(2, address(0), GLITCH, 10000, 200, GLITCH_HOOK)));
        vm.roll(block.number + 1);
        vm.startPrank(trader);
        IERC20F(GLITCH).approve(address(router30), type(uint256).max);
        IERC20F(GLITCH).approve(address(router0), type(uint256).max);
        IERC20F(GLITCH).approve(PERMIT2, type(uint256).max);
        IPermit2F(PERMIT2).approve(GLITCH, UR, type(uint160).max, type(uint48).max);
        vm.stopPrank();
        UniRouter.Route memory s = _route1(GLITCH, USDC, bag, router.F_UNLOCK() | router.F_FEE_ON_OUT(), _hop(2, address(0), USDC, 10000, 200, GLITCH_HOOK));

        (uint256 urGas, uint256 urOut, uint256 urCd) = _urV4(bag, true, 0, USDC);
        (uint256 g0, uint256 o0, uint256 c0) = _ours(s, 0);
        emit log_named_uint("v4 sell no fee: UR exec+calldata gas  ", urGas + urCd);
        emit log_named_uint("v4 sell no fee: ours exec+calldata gas", g0 + c0);
        assertEq(o0, urOut);
        assertLt(g0 + c0, urGas + urCd, "A: cheaper than Universal Router");

        (uint256 urfGas, uint256 urfOut, uint256 urfCd) = _urV4(bag, true, 30, USDC);
        (uint256 g1, uint256 o1, uint256 c1) = _ours(s, 30);
        emit log_named_uint("v4 sell 0.30%:  UR exec+calldata gas  ", urfGas + urfCd);
        emit log_named_uint("v4 sell 0.30%:  ours exec+calldata gas", g1 + c1);
        emit log_named_uint("v4 sell 0.30%:  UR out                ", urfOut);
        emit log_named_uint("v4 sell 0.30%:  ours out              ", o1);
        assertEq(o1, urOut - (urOut * 30) / 10_000, "same fill, less exactly the 0.30% fee");
        assertLt(g1 + c1, urfGas + urfCd, "B: cheaper than UR with the same fee");
    }

    // ───────────────────────── 2. a UniPad token: UniRouter vs today's PadFeeRouter path ─────────────────────────

    function test_fork_unipad_token_vs_current_path() public {
        if (!on) { emit log("SKIPPED: set ARC_FORK_RPC"); return; }
        uint256 amt = 20e6;
        uint256 snap = vm.snapshotState();
        uint256 b0 = IERC20F(DUKE).balanceOf(trader);
        _cool();
        vm.prank(trader);
        uint256 g = gasleft();
        IPadFeeRouterF(PAD_FEE_ROUTER).v3Buy(LAUNCH_ROUTER, DUKE, amt, 1, trader, block.timestamp + 60);
        uint256 curGas = g - gasleft();
        uint256 curOut = IERC20F(DUKE).balanceOf(trader) - b0;
        uint256 curCd = _calldataGas(abi.encodeCall(IPadFeeRouterF.v3Buy, (LAUNCH_ROUTER, DUKE, amt, 1, trader, block.timestamp + 60)));
        vm.revertToState(snap);

        // the same economics: THROUGH the token's LaunchRouter (its 0.10% platform fee + the creator tax both kept)
        UniRouter.Route memory r = _route1(USDC, DUKE, amt, router.F_MEASURE_OUT(), _hop(3, LAUNCH_ROUTER, DUKE, 1, 0, address(0)));
        (uint256 ourGas, uint256 ourOut, uint256 ourCd) = _runOurs(r);
        // every trade after the first: the router's standing venue approval is already in place
        vm.revertToState(snap);
        _runOurs(r);
        vm.roll(block.number + 1);
        (uint256 ourGas2,,) = _runOurs(r);
        emit log_named_uint("DUKE buy current (PadFeeRouter) gas", curGas);
        emit log_named_uint("DUKE buy current calldata gas      ", curCd);
        emit log_named_uint("DUKE buy ours first-trade gas      ", ourGas);
        emit log_named_uint("DUKE buy ours steady-state gas     ", ourGas2);
        emit log_named_uint("DUKE buy ours calldata gas         ", ourCd);
        emit log_named_uint("DUKE buy current out               ", curOut);
        emit log_named_uint("DUKE buy ours out                  ", ourOut);
        assertEq(ourOut, curOut, "same venue, same fee: identical fill");
        assertLt(ourGas2, curGas);

        // sell the bag both ways
        vm.revertToState(snap);
        vm.prank(trader);
        IPadFeeRouterF(PAD_FEE_ROUTER).v3Buy(LAUNCH_ROUTER, DUKE, amt, 1, trader, block.timestamp + 60);
        uint256 bag = IERC20F(DUKE).balanceOf(trader);
        vm.roll(block.number + 1);
        vm.startPrank(trader);
        IERC20F(DUKE).approve(PAD_FEE_ROUTER, type(uint256).max);
        IERC20F(DUKE).approve(address(router30), type(uint256).max);
        vm.stopPrank();
        uint256 snap2 = vm.snapshotState();
        uint256 u0 = IERC20F(USDC).balanceOf(trader);
        _cool();
        vm.prank(trader);
        g = gasleft();
        IPadFeeRouterF(PAD_FEE_ROUTER).v3Sell(LAUNCH_ROUTER, DUKE, bag, 1, trader, block.timestamp + 60);
        uint256 curSellGas = g - gasleft();
        uint256 curSellOut = IERC20F(USDC).balanceOf(trader) - u0;
        vm.revertToState(snap2);
        UniRouter.Route memory s = _route1(DUKE, USDC, bag, router.F_FEE_ON_OUT(), _hop(3, LAUNCH_ROUTER, USDC, 0, 0, address(0)));
        (uint256 ourSellGas, uint256 ourSellOut,) = _runOurs(s);
        emit log_named_uint("DUKE sell current gas              ", curSellGas);
        emit log_named_uint("DUKE sell ours first-trade gas     ", ourSellGas);
        emit log_named_uint("DUKE sell current out              ", curSellOut);
        emit log_named_uint("DUKE sell ours out                 ", ourSellOut);
        assertApproxEqAbs(ourSellOut, curSellOut, 1, "same venue, same fee");
    }

    // ───────────────────────── 3. the v3 pool directly: UniRouter vs UR V3_SWAP_EXACT_IN ─────────────────────────

    function test_fork_v3_direct_vs_universal_router() public {
        if (!on) { emit log("SKIPPED: set ARC_FORK_RPC"); return; }
        uint256 amt = 20e6;
        uint256 snap = vm.snapshotState();
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(trader, amt, uint256(1), abi.encodePacked(USDC, uint24(3000), DUKE), true, new uint256[](0));
        (bool ok, uint256 urGas, uint256 urOut, uint256 urCd) = _runUR(abi.encodePacked(uint8(0x00)), inputs, DUKE);
        assertTrue(ok, "UR v3 swap");
        vm.revertToState(snap);
        UniRouter.Route memory r = _route1(USDC, DUKE, amt, 0, _hop(1, DUKE_POOL, DUKE, 0, 0, address(0)));
        (uint256 g0, uint256 o0, uint256 c0) = _ours(r, 0);
        // min-out on what actually ARRIVES (DUKE takes a buy tax in transfer): UR's v3 check reads the pool's number
        r.flags = router.F_MEASURE_OUT();
        (uint256 gm, uint256 om,) = _ours(r, 0);
        emit log_named_uint("v3 buy  no fee: UR exec+calldata gas  ", urGas + urCd);
        emit log_named_uint("v3 buy  no fee: ours exec+calldata gas", g0 + c0);
        emit log_named_uint("v3 buy  no fee: ours, measured min-out", gm + c0);
        assertEq(o0, urOut);
        assertEq(om, urOut);
        assertLt(g0 + c0, urGas + urCd, "cheaper than Universal Router");
    }
}
