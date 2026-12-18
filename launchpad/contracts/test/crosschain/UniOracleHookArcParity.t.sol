// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {UniOracleHook} from "../../src/crosschain/UniOracleHook.sol";

contract ParityUsdcStub is ERC20 {
    constructor() ERC20("USDC", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external returns (bool) {
        _mint(to, amount);
        return true;
    }
}

contract ParityCopy is ERC20 {
    constructor() ERC20("Copy", "CPY") {
        _mint(msg.sender, 1e33);
    }
}

/// a Chainlink-shaped gas coin price the keeper chaos harness (script/hook-keeper-chaos-fork.mjs) can make stale
contract ChaosFeed {
    int256 public answer = 3000e8;
    uint256 public updatedAt = block.timestamp;

    function set(int256 a, uint256 at) external {
        (answer, updatedAt) = (a, at);
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

interface IArcVenue {
    function keyOf(address token) external view returns (PoolKey memory);
}

interface IStateView {
    function getSlot0(bytes32 poolId) external view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
    function getLiquidity(bytes32 poolId) external view returns (uint128);
    function getTickBitmap(bytes32 poolId, int16 wordPos) external view returns (uint256);
    function getTickLiquidity(bytes32 poolId, int24 tick) external view returns (uint128 liquidityGross, int128 liquidityNet);
}

interface IDynFeeHook {
    function buyFeeBps(address token) external view returns (uint256 platformBps, uint256 creatorBps);
    function sellFeeBps(address token) external view returns (uint256 platformBps, uint256 creatorBps);
    function escrowedOfAsset(address recipient, address asset) external view returns (uint256);
}

interface IUR {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IV4Quoter {
    struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }
    function quoteExactInputSingle(QuoteExactSingleParams memory params) external returns (uint256 amountOut, uint256 gasEstimate);
}

/// The owner's bar: "matching perfectly in price effect, liquidity and everything". Two mainnet forks in one test:
/// Arc (the home pool: a live UniPad v4 launch with its real ArcDynFeeHook, traded through Arc's real Universal Router
/// and quoted by Arc's real V4Quoter) and Robinhood Chain (the copy's v4 pool on the real PoolManager, traded through
/// the real Universal Router). Every Robinhood fill is replayed on Arc exactly as the keeper replays it (the fill's
/// `homeSwapOf`), and the two must agree EXACTLY: tokens to the wei, the quote to the gas-coin conversion (rounded
/// against the trader), and the new sqrtPrice / tick / liquidity identical. Arc's pool also gets third-party liquidity
/// on the fork (anyone can add on Arc), so large trades cross initialized ticks. The only stand-in is Arc USDC as a
/// 6-dp stub (anvil can't run Arc's native USDC), as in UniDoorArcFork.t.sol.
contract UniOracleHookArcParityTest is Test {
    struct ExactSingleV1 { PoolKey poolKey; bool zeroForOne; uint128 amount; uint128 limit; bytes hookData; }
    struct ExactSingleV2 { PoolKey poolKey; bool zeroForOne; uint128 amount; uint128 limit; uint256 hopPriceX36; bytes hookData; }

    address constant ARC_TOKEN = 0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62; // live UniPad Arc v4 launch, 1% buy / 1% sell
    address constant VENUE = 0x5acC37E70b1eBbc567260470d3762960703323a5;
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant STATE_VIEW = 0xF3334192D15450CdD385c8B70e03f9A6bD9E673b;
    address constant ARC_PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant ARC_UR = 0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1;
    address constant ARC_QUOTER = 0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94;
    address constant PLATFORM = 0xa6274c9b22C127143B201294EDdc51C344444444;
    address constant RH_PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant RH_UR = 0x204FAca1764B154221e35c0d20aBb3c525710498;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    uint256 constant RATE = 3000e6 * 1e18; // $3,000 per ETH: raw USDC per 1e18 wei, scaled 1e18
    uint256 constant RATE_ONE = 1e36;

    uint256 arc;
    uint256 rh;
    ParityCopy copy;
    UniOracleHook hook;
    PoolKey rhKey;
    PoolKey arcKey;
    bytes32 arcId;
    bool tokenIs0;
    bool arcV2Params;
    bool rhV2Params;
    address alice = address(0xA11CE);
    address pusher = address(0xB0B0);

    struct Result { uint256 rhPaid; uint256 rhGot; uint256 arcPaid; uint256 arcGot; }

    function setUp() public {
        arc = vm.createFork(vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org")));
        rh = vm.createFork(vm.envOr("RH_FORK_RPC", string("https://rpc.mainnet.chain.robinhood.com")));

        vm.selectFork(arc);
        vm.etch(USDC, address(new ParityUsdcStub()).code);
        ParityUsdcStub(USDC).mint(ARC_PM, 10_000_000e6);
        ParityUsdcStub(USDC).mint(alice, 10_000_000e6);
        arcKey = IArcVenue(VENUE).keyOf(ARC_TOKEN);
        arcId = keccak256(abi.encode(arcKey));
        tokenIs0 = Currency.unwrap(arcKey.currency0) == ARC_TOKEN;
        vm.startPrank(alice);
        IERC20(USDC).approve(PERMIT2, type(uint256).max);
        IPermit2(PERMIT2).approve(USDC, ARC_UR, type(uint160).max, type(uint48).max);
        IERC20(ARC_TOKEN).approve(PERMIT2, type(uint256).max);
        IPermit2(PERMIT2).approve(ARC_TOKEN, ARC_UR, type(uint160).max, type(uint48).max);
        vm.stopPrank();
        arcV2Params = !_tryArc(1e6);
        // real USDC in the pool (a launch starts with tokens only) and third-party liquidity around the price
        arcSwap(true, true, 60_000e6); // earlier buyers: real USDC on the sell side, and alice's tokens to sell
        _addArcLiquidity();

        vm.selectFork(rh);
        copy = new ParityCopy();
        UniOracleHook.Limits memory l = UniOracleHook.Limits(0, type(uint128).max, type(uint128).max, type(uint128).max, type(uint128).max, 600, 600);
        address at = address(uint160(0x4444 << 144) | uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 3)));
        deployCodeTo("UniOracleHook.sol:UniOracleHook", abi.encode(RH_PM, address(copy), address(this), pusher, address(0xBEEF), address(0x7EA5), l), at);
        hook = UniOracleHook(payable(at));
        rhKey = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(copy)), 0, 60, IHooks(at));
        IPoolManager(RH_PM).initialize(rhKey, TickMath.getSqrtPriceAtTick(0));
        copy.approve(at, type(uint256).max);
        hook.deposit(Currency.wrap(address(copy)), 1e32);
        vm.deal(address(this), 100_000 ether);
        hook.deposit{value: 50_000 ether}(Currency.wrap(address(0)), 50_000 ether);
        vm.deal(alice, 100_000 ether);
        copy.transfer(alice, 1e32);
        vm.startPrank(alice);
        copy.approve(PERMIT2, type(uint256).max);
        IPermit2(PERMIT2).approve(address(copy), RH_UR, type(uint160).max, type(uint48).max);
        vm.stopPrank();
        pushAll();
        rhV2Params = !_tryRh(1e12);
    }

    // ───────────────────────────── Arc ─────────────────────────────

    function _addArcLiquidity() internal {
        vm.selectFork(arc);
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(IPoolManager(ARC_PM));
        (, int24 tick,,) = IStateView(STATE_VIEW).getSlot0(arcId);
        int24 ts = arcKey.tickSpacing;
        int24 base = (tick / ts) * ts;
        uint128 L = IStateView(STATE_VIEW).getLiquidity(arcId);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(lp), type(uint256).max);
        IERC20(ARC_TOKEN).approve(address(lp), type(uint256).max);
        // one across the price, one wholly on each side of it: buys and sells both cross initialized ticks
        lp.modifyLiquidity(arcKey, ModifyLiquidityParams(base - 40 * ts, base + 2 * ts, int256(uint256(L / 2)), 0), "");
        lp.modifyLiquidity(arcKey, ModifyLiquidityParams(base - 400 * ts, base - 120 * ts, int256(uint256(L)), 0), "");
        lp.modifyLiquidity(arcKey, ModifyLiquidityParams(base + 3 * ts, base + 90 * ts, int256(uint256(L / 4)), 0), "");
        vm.stopPrank();
    }

    function _arcInputs(bool isBuy, bool exactIn, uint256 amount, bool v2) internal view returns (bytes memory, bytes[] memory inputs) {
        bool zeroForOne = isBuy ? !tokenIs0 : tokenIs0;
        (Currency cin, Currency cout) = zeroForOne ? (arcKey.currency0, arcKey.currency1) : (arcKey.currency1, arcKey.currency0);
        bytes memory actions = abi.encodePacked(exactIn ? uint8(0x06) : uint8(0x08), uint8(0x0c), uint8(0x0f));
        bytes[] memory params = new bytes[](3);
        uint128 lim = exactIn ? 0 : type(uint128).max;
        params[0] = v2 ? abi.encode(ExactSingleV2(arcKey, zeroForOne, uint128(amount), lim, 0, "")) : abi.encode(ExactSingleV1(arcKey, zeroForOne, uint128(amount), lim, ""));
        params[1] = abi.encode(cin, type(uint256).max);
        params[2] = abi.encode(cout, uint256(0));
        inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
        return (abi.encodePacked(uint8(0x10)), inputs);
    }

    function _tryArc(uint256 amount) internal returns (bool) {
        (bytes memory c, bytes[] memory i) = _arcInputs(true, true, amount, false);
        vm.prank(alice);
        try IUR(ARC_UR).execute(c, i, block.timestamp + 60) { return true; } catch { return false; }
    }

    /// one swap on Arc through its Universal Router: what alice paid and got, in Arc units
    function arcSwap(bool isBuy, bool exactIn, uint256 amount) internal returns (uint256 paid, uint256 got) {
        vm.selectFork(arc);
        (address tin, address tout) = isBuy ? (USDC, ARC_TOKEN) : (ARC_TOKEN, USDC);
        uint256 a = IERC20(tin).balanceOf(alice);
        uint256 b = IERC20(tout).balanceOf(alice);
        (bytes memory c, bytes[] memory i) = _arcInputs(isBuy, exactIn, amount, arcV2Params);
        vm.prank(alice);
        IUR(ARC_UR).execute(c, i, block.timestamp + 60);
        paid = a - IERC20(tin).balanceOf(alice);
        got = IERC20(tout).balanceOf(alice) - b;
    }

    /// the keeper's push: Arc's state, the bitmap words around the price with their ticks' liquidityNet, the fees
    function pushAll() internal {
        vm.selectFork(arc);
        (uint160 sp, int24 tick, uint24 protocolFee, uint24 lpFee) = IStateView(STATE_VIEW).getSlot0(arcId);
        assertEq(protocolFee, 0, "Arc pool: no protocol fee");
        assertEq(lpFee, 0, "Arc pool: LP fee 0 (the whole fee is the fee hook's)");
        uint128 L = IStateView(STATE_VIEW).getLiquidity(arcId);
        int24 ts = arcKey.tickSpacing;
        int24 compressed = tick / ts;
        if (tick < 0 && tick % ts != 0) compressed--;
        int16 lo = int16(compressed >> 8) - 3;
        int16 hi = int16(compressed >> 8) + 3;
        int16 top = int16((TickMath.MAX_TICK / ts) >> 8);
        if (hi > top) hi = top;
        int16[] memory words = new int16[](uint16(hi - lo + 1));
        uint256[] memory bits = new uint256[](words.length);
        uint256 n;
        for (uint256 i; i < words.length; i++) {
            words[i] = lo + int16(uint16(i));
            bits[i] = IStateView(STATE_VIEW).getTickBitmap(arcId, words[i]);
            for (uint256 b; b < 256; b++) if (bits[i] & (1 << b) != 0) n++;
        }
        int24[] memory ticks = new int24[](n);
        int128[] memory nets = new int128[](n);
        n = 0;
        for (uint256 i; i < words.length; i++) {
            for (uint256 b; b < 256; b++) {
                if (bits[i] & (1 << b) == 0) continue;
                int24 t = (int24(words[i]) * 256 + int24(uint24(b))) * ts;
                (, int128 net) = IStateView(STATE_VIEW).getTickLiquidity(arcId, t);
                (ticks[n], nets[n]) = (t, net);
                n++;
            }
        }
        (uint256 pb, uint256 cb) = IDynFeeHook(address(arcKey.hooks)).buyFeeBps(ARC_TOKEN);
        (uint256 ps, uint256 cs) = IDynFeeHook(address(arcKey.hooks)).sellFeeBps(ARC_TOKEN);
        vm.selectFork(rh);
        vm.startPrank(pusher);
        hook.pushLayout(ts, tokenIs0, lo, hi, words, bits, ticks, nets);
        hook.pushFees(uint16(pb), uint16(cb), uint16(ps), uint16(cs));
        hook.pushPrice(sp, tick, L, hook.fills(), RATE);
        vm.stopPrank();
    }

    function arcSlot() internal returns (uint160 sp, int24 tick, uint128 L) {
        vm.selectFork(arc);
        (sp, tick,,) = IStateView(STATE_VIEW).getSlot0(arcId);
        L = IStateView(STATE_VIEW).getLiquidity(arcId);
    }

    // ───────────────────────────── Robinhood ─────────────────────────────

    function _rhInputs(bool isBuy, bool exactIn, uint256 amount, bool v2) internal view returns (bytes memory, bytes[] memory inputs) {
        bytes memory actions = abi.encodePacked(exactIn ? uint8(0x06) : uint8(0x08), uint8(0x0c), uint8(0x0f));
        bytes[] memory params = new bytes[](3);
        uint128 lim = exactIn ? 0 : type(uint128).max;
        params[0] = v2 ? abi.encode(ExactSingleV2(rhKey, isBuy, uint128(amount), lim, 0, "")) : abi.encode(ExactSingleV1(rhKey, isBuy, uint128(amount), lim, ""));
        (Currency cin, Currency cout) = isBuy ? (rhKey.currency0, rhKey.currency1) : (rhKey.currency1, rhKey.currency0);
        params[1] = abi.encode(cin, type(uint256).max);
        params[2] = abi.encode(cout, uint256(0));
        inputs = new bytes[](isBuy ? 2 : 1);
        inputs[0] = abi.encode(actions, params);
        if (!isBuy) return (abi.encodePacked(uint8(0x10)), inputs);
        inputs[1] = abi.encode(address(0), alice, uint256(0)); // SWEEP the unspent gas coin back
        return (abi.encodePacked(uint8(0x10), uint8(0x04)), inputs);
    }

    function _tryRh(uint256 amount) internal returns (bool) {
        vm.selectFork(rh);
        uint256 snap = vm.snapshotState();
        (bytes memory c, bytes[] memory i) = _rhInputs(true, true, amount, false);
        vm.prank(alice);
        bool ok;
        try IUR(RH_UR).execute{value: 1 ether}(c, i, block.timestamp + 60) { ok = true; } catch {}
        vm.revertToState(snap);
        return ok;
    }

    function rhSwap(bool isBuy, bool exactIn, uint256 amount) internal returns (uint256 paid, uint256 got) {
        vm.selectFork(rh);
        uint256 a = isBuy ? alice.balance : copy.balanceOf(alice);
        uint256 b = isBuy ? copy.balanceOf(alice) : alice.balance;
        (bytes memory c, bytes[] memory i) = _rhInputs(isBuy, exactIn, amount, rhV2Params);
        vm.prank(alice);
        IUR(RH_UR).execute{value: isBuy ? 20_000 ether : 0}(c, i, block.timestamp + 60);
        paid = a - (isBuy ? alice.balance : copy.balanceOf(alice));
        got = (isBuy ? copy.balanceOf(alice) : alice.balance) - b;
    }

    function liveState() internal returns (uint160 sp, int24 tick, uint128 L) {
        vm.selectFork(rh);
        (sp, tick, L) = hook.live();
    }

    function assertOnePrice(string memory what) internal {
        (uint160 a1, int24 t1, uint128 l1) = arcSlot();
        (uint160 a2, int24 t2, uint128 l2) = liveState();
        assertEq(a2, a1, what);
        assertEq(t2, t1, what);
        assertEq(l2, l1, what);
    }

    // ───────────────────── one trade on both: the Robinhood fill, then the keeper's replay on Arc ─────────────────────

    /// `amount` in Robinhood units: wei of gas coin for buy exact-in and sell exact-out, tokens otherwise
    function both(bool isBuy, bool exactIn, uint256 amount) internal returns (Result memory r) {
        (r.rhPaid, r.rhGot) = rhSwap(isBuy, exactIn, amount);
        (bool zfo, int128 spec) = hook.homeSwapOf(hook.fills());
        assertEq(zfo, isBuy ? !tokenIs0 : tokenIs0, "the fill's home swap direction");
        assertEq(spec < 0, exactIn, "the fill's home swap is exact-in iff the trade was");
        uint256 homeAmount = uint256(int256(spec < 0 ? -spec : spec));
        (r.arcPaid, r.arcGot) = arcSwap(isBuy, exactIn, homeAmount);
        if (isBuy && exactIn) {
            assertEq(homeAmount, FullMath.mulDiv(amount, RATE, RATE_ONE), "the same quote in");
            assertEq(r.rhGot, r.arcGot, "buy exact-in: the same tokens out, to the wei");
        } else if (isBuy) {
            assertEq(r.rhGot, amount);
            assertEq(r.arcGot, amount, "buy exact-out: the same tokens out");
            assertEq(r.rhPaid, FullMath.mulDivRoundingUp(r.arcPaid, RATE_ONE, RATE), "buy exact-out: the same quote in, converted");
        } else if (exactIn) {
            assertEq(r.rhPaid, amount);
            assertEq(r.arcPaid, amount, "sell exact-in: the same tokens in");
            assertEq(r.rhGot, FullMath.mulDiv(r.arcGot, RATE_ONE, RATE), "sell exact-in: the same quote out, converted");
        } else {
            assertEq(r.rhGot, amount);
            assertEq(r.arcGot, homeAmount, "sell exact-out: home paid the converted quote");
            assertEq(r.rhPaid, r.arcPaid, "sell exact-out: the same tokens in, to the wei");
        }
        assertOnePrice("the same new sqrtPrice, tick and liquidity");
    }

    // ───────────────────────────── 1. price effect ─────────────────────────────

    function test_buysAndSells_exactInAndOut_smallAndLarge_matchArcExactly() public {
        // at the fork's price ≈ 2.2M tokens per ETH ($3,000)
        both(true, true, 0.0003 ether); // ≈ $1
        both(true, true, 7 ether); // ≈ $21k: crosses the positions' ticks
        both(true, false, 1_000e18); // ≈ $1.4
        both(true, false, 8_000_000e18); // ≈ $11k
        both(false, true, 1_000e18);
        both(false, true, 12_000_000e18); // ≈ $16k: crosses ticks the other way
        both(false, false, 0.0002 ether);
        both(false, false, 3 ether); // ≈ $9k
        pushAll();
        assertOnePrice("after the push: one price, and the push moved nothing");
    }

    function test_fiftyTradesInARow_randomMix_matchArcExactly() public {
        uint256 seed = uint256(keccak256("unipad parity"));
        int256 maxMove;
        for (uint256 i; i < 50; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            bool isBuy = seed % 2 == 0;
            bool exactIn = (seed >> 8) % 2 == 0;
            uint256 size = 1 + (seed >> 16) % 1000;
            uint256 amount = (isBuy == exactIn) ? size * 0.0005 ether : size * 200_000e18; // gas coin ($1.5..$1.5k), or tokens
            (, int24 t0,) = liveState();
            both(isBuy, exactIn, amount);
            (, int24 t1,) = liveState();
            int256 mv = t1 > t0 ? int256(t1 - t0) : int256(t0 - t1);
            if (mv > maxMove) maxMove = mv;
            if (i % 7 == 6) pushAll(); // a push every few fills; the rest stay pending and are replayed on it here
        }
        console2.log("largest single-trade tick move", uint256(maxMove));
        pushAll();
        assertOnePrice("after 50 trades and the last push: one price");
    }

    // ───────── 2. liquidity: the quote for any size equals Arc's quoter at that moment; fees and recipients ─────────

    function test_quotesForAnySizeEqualArcsQuoter() public {
        uint256 matched;
        for (uint256 k; k < 30; k++) {
            uint256 ethIn = 0.0001 ether * (2 ** k);
            uint256 q = FullMath.mulDiv(ethIn, RATE, RATE_ONE);
            vm.selectFork(rh);
            (bool ok, bytes memory ret) = address(hook).staticcall(abi.encodeCall(UniOracleHook.quoteExactIn, (true, ethIn)));
            if (!ok) {
                console2.log("buy refused here from (USDC)", q / 1e6);
                break;
            }
            vm.selectFork(arc);
            (bool ok2, bytes memory ret2) = ARC_QUOTER.call(abi.encodeCall(IV4Quoter.quoteExactInputSingle, (IV4Quoter.QuoteExactSingleParams(arcKey, !tokenIs0, uint128(q), ""))));
            assertTrue(ok2, "Arc quotes what Robinhood quotes");
            (uint256 arcOut,) = abi.decode(ret2, (uint256, uint256));
            assertEq(abi.decode(ret, (uint256)), arcOut, "buy quote = Arc's V4Quoter, to the wei");
            matched++;
        }
        console2.log("buy sizes matched", matched);
        matched = 0;
        for (uint256 k; k < 30; k++) {
            uint256 tin = 100_000e18 * (2 ** k);
            vm.selectFork(rh);
            (bool ok, bytes memory ret) = address(hook).staticcall(abi.encodeCall(UniOracleHook.quoteExactIn, (false, tin)));
            if (!ok) {
                console2.log("sell refused here from (M tokens)", tin / 1e24);
                break;
            }
            vm.selectFork(arc);
            (bool ok2, bytes memory ret2) = ARC_QUOTER.call(abi.encodeCall(IV4Quoter.quoteExactInputSingle, (IV4Quoter.QuoteExactSingleParams(arcKey, tokenIs0, uint128(tin), ""))));
            assertTrue(ok2);
            (uint256 arcOut,) = abi.decode(ret2, (uint256, uint256));
            assertEq(abi.decode(ret, (uint256)), FullMath.mulDiv(arcOut, RATE_ONE, RATE), "sell quote = Arc's V4Quoter, converted");
            matched++;
        }
        console2.log("sell sizes matched", matched);
    }

    function test_feesAreArcsAndReachArcsRecipients() public {
        vm.selectFork(arc);
        IDynFeeHook fh = IDynFeeHook(address(arcKey.hooks));
        (uint256 pb, uint256 cb) = fh.buyFeeBps(ARC_TOKEN);
        (uint256 ps, uint256 cs) = fh.sellFeeBps(ARC_TOKEN);
        vm.selectFork(rh);
        (uint16 hpb, uint16 hcb, uint16 hps, uint16 hcs) = hook.fees();
        assertEq(hpb, pb);
        assertEq(hcb, cb);
        assertEq(hps, ps);
        assertEq(hcs, cs);
        // a Robinhood fill's fee is paid on Arc by its replay, to Arc's recipients (4444's escrow for token fees)
        vm.selectFork(arc);
        uint256 e0 = fh.escrowedOfAsset(PLATFORM, ARC_TOKEN);
        vm.selectFork(rh);
        vm.recordLogs();
        Result memory r = both(true, true, 1 ether);
        vm.selectFork(arc);
        uint256 toPlatform = fh.escrowedOfAsset(PLATFORM, ARC_TOKEN) - e0;
        uint256 gross = r.arcGot + toPlatform; // this launch's creator part is 0
        assertEq(toPlatform, (gross * pb) / 10_000 + (gross * cb) / 10_000, "Arc's fee, to Arc's platform recipient");
        assertEq(r.rhGot, r.arcGot, "the Robinhood buyer paid exactly that fee too");
        console2.log("fee to 4444 on a 1 ETH Robinhood buy (whole tokens)", toPlatform / 1e18);
    }

    // ───────────────────── the floor: round trips can't drain the treasury (home's real fee hook) ─────────────────────

    /// the treasury (the hook's inventory, gas coin at `rate`) + the keeper's Arc float (alice replays), home quote x 1e36
    function system() internal returns (uint256 value, uint256 tokens) {
        vm.selectFork(rh);
        (uint256 tk, uint256 eth) = hook.inventory();
        vm.selectFork(arc);
        value = eth * RATE + IERC20(USDC).balanceOf(alice) * RATE_ONE;
        tokens = tk + IERC20(ARC_TOKEN).balanceOf(alice);
    }

    function test_roundTripsAtTheFloor_withArcsRealFeeHook_neverDrainTheTreasury() public {
        // the remote fee at its floor (= Arc's per side): the trader pays Arc's fee here, the keeper pays it again on
        // Arc on the replay; rounding is against the trader, so treasury + keeper never lose
        // (no extra fee set: this chain charges exactly Arc's fee, the floor)
        (uint256 v0, uint256 t0) = system();
        uint256 feesBefore = _escrow();
        for (uint256 i; i < 8; i++) {
            uint256 r = uint256(keccak256(abi.encode("floor", i)));
            Result memory b = (r % 2 == 0) ? both(true, true, 0.001 ether + (r >> 8) % 3 ether) : both(true, false, 1_000e18 + (r >> 8) % 5e24);
            if ((r >> 1) % 2 == 0) both(false, true, b.rhGot);
            else both(false, false, FullMath.mulDiv(b.rhPaid, 9, 10));
            (uint256 v, uint256 t) = system();
            assertGe(v, v0, "round trips at the floor never cost the treasury + keeper");
            assertEq(t, t0, "tokens: what leaves Robinhood is bought back on Arc, exactly");
            pushAll();
        }
        vm.selectFork(rh);
        assertEq(hook.feesOwedTotal(), 0, "at the floor: no remote surplus");
        assertGt(_escrow(), feesBefore, "Arc's platform fee was paid on every replay");
    }

    function _escrow() internal returns (uint256) {
        vm.selectFork(arc);
        return IDynFeeHook(address(arcKey.hooks)).escrowedOfAsset(PLATFORM, USDC) + IDynFeeHook(address(arcKey.hooks)).escrowedOfAsset(PLATFORM, ARC_TOKEN);
    }
}
