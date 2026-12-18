// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IERC6909Claims} from "v4-core/src/interfaces/external/IERC6909Claims.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {SwapMath} from "v4-core/src/libraries/SwapMath.sol";
import {TickBitmap} from "v4-core/src/libraries/TickBitmap.sol";
import {LiquidityMath} from "v4-core/src/libraries/LiquidityMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title UniOracleHook: a multi-chain token's Uniswap v4 market on a non-home chain, moving exactly as home does
/// @notice The token's market on this chain is a REAL v4 pool (gas coin / copy) that any v4 router, aggregator or
/// wallet can trade. This hook is its curve, and the curve is home's own pool (a UniPad Arc v4 launch), replicated:
///  - The keeper pushes home's pool state (sqrtPrice, tick, active liquidity), its shape (`pushLayout`: the tick
///    bitmap words over a covered range and each initialized tick's liquidityNet), its fee config (`pushFees`) and the
///    gas coin's price in home's quote units (`rate`).
///  - A swap here is converted to home's quote at `rate` and run through v4-core's OWN swap loop (SwapMath,
///    TickBitmap, TickMath: the code home's PoolManager runs, LP fee 0) on that state, then charged home's fee hook's
///    fee exactly (ArcDynFeeHook: per-side platform + creator bps, each floored, on the unspecified side). The fill and
///    the new price here are what the same swap does on home, to the wei of home's units.
///  - Every fill moves this state at once: the next buyer here pays more. Each fill's home-side swap is kept
///    (`homeSwapOf`); the keeper replays exactly those swaps on home, in order, and a push names the last one already
///    in home's state (`mirrored`): the later ones are replayed on top of it here.
///  - The pool's own slot0 follows (a 1-wei swap by the hook on the pool's zero liquidity), so Uniswap's UI and
///    indexers show the live price.
///  - Refused, never partial: a stale state (older than `maxAge`), a swap that would leave the covered range (home's
///    curve there isn't known here), above the inventory or the fill / window caps, or with `MAX_PENDING` fills not
///    yet on home. Those go on home.
///  - No LPs: adding liquidity is refused. The inventory is the keeper treasury's (ERC-6909 claims in the
///    PoolManager) and only ever leaves to `treasury`. The fee stays in inventory: the keeper's replay on home pays
///    home's fee hook the same fee, to the same recipients.
contract UniOracleHook is IHooks, IUnlockCallback, Ownable2Step {
    using SafeERC20 for IERC20;
    using CurrencyLibrary for Currency;
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using TickBitmap for mapping(int16 => uint256);

    /// home's pool as pushed, with every fill up to `mirrored` already in it
    struct Home {
        uint160 sqrtPriceX96;
        int24 tick;
        uint128 liquidity;
        uint64 mirrored;
        uint64 pushedAt;
        uint64 epoch; // the layout this state belongs to
    }

    /// what swaps here price against: home + the fills since `mirrored`
    struct Live {
        uint160 sqrtPriceX96;
        int24 tick;
        uint128 liquidity;
    }

    /// home's pool shape, one per layout epoch (a state only ever prices on the shape it was pushed with)
    struct Layout {
        int24 tickSpacing;
        bool tokenIs0; // the token is currency0 of HOME's pool
        int16 wordLow; // the bitmap words pushed: every initialized tick of home in them is known here
        int16 wordHigh;
    }

    /// home's fee hook: per-side platform and creator bps
    struct Fees {
        uint16 platformBuyBps;
        uint16 creatorBuyBps;
        uint16 platformSellBps;
        uint16 creatorSellBps;
    }

    /// this chain's extra fee, chosen at launch (lib/multichain/marketFee.ts, the same model as the Starknet market): home's
    /// fee always applies (the floor: the keeper pays it again on every replay), plus `buyBps`/`sellBps` on top, split
    /// `creatorShareBps` to the creator, the rest to the platform; collected in the gas coin. After the first fill it can
    /// only be lowered.
    struct ExtraFees {
        uint16 buyBps;
        uint16 sellBps;
        uint16 creatorShareBps;
    }

    /// a fill's swap on home: what the keeper replays there and a push replays here
    struct HomeSwap {
        bool zeroForOne;
        int128 amountSpecified;
    }

    struct Limits {
        uint128 minFillQuote; // the smallest fill, in gas coin (so the MAX_PENDING slots can't be filled with dust)
        uint128 maxFillTokens;
        uint128 maxFillQuote;
        uint128 windowTokensOut;
        uint128 windowQuoteOut;
        uint32 window;
        uint32 maxAge; // seconds a pushed state stays usable
    }

    struct Trade {
        uint256 amountIn; // here: gas coin on buys, tokens on sells
        uint256 amountOut;
        uint256 homeFee; // home's fee, in home units of the unspecified side
        bool homeZeroForOne;
        int256 homeSpecified;
        uint256 homeOther; // home's other side for the swapper, fee included: net out (exact-in) or total in (exact-out)
        uint256 surplus; // this chain's extra fee, in the gas coin (kept here for platform + creator)
        Live next;
    }

    uint160 public constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG
        | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant RATE_ONE = 1e36; // `rate` = raw home quote per 1e18 wei of gas coin, scaled 1e18
    uint64 public constant MAX_PENDING = 32;
    uint16 public constant MAX_FEE_BPS_SIDE = 1_000; // home's fee hook caps each side at 10%

    IPoolManager public immutable poolManager;
    Currency public immutable token; // the copy
    Currency public constant quote = Currency.wrap(address(0)); // the gas coin

    address public pusher;
    address public keeper;
    address public guardian;
    address public treasury;
    bool public paused;
    bytes32 public poolId;
    PoolKey internal _key;

    Home public home;
    Live public live;
    Fees public fees;
    mapping(uint64 => Layout) public layoutOf;
    uint256 public rate;
    uint64 public epoch;
    mapping(uint64 => mapping(int16 => uint256)) internal _bitmap;
    mapping(uint64 => mapping(int24 => int128)) internal _net;

    Limits public limits;
    uint64 public fills;
    mapping(uint64 => HomeSwap) public homeSwapOf;
    uint64 public windowAt;
    uint128 public windowTokens;
    uint128 public windowQuote;

    ExtraFees public extraFees;
    address public feeCreator;
    address public feePlatform;
    mapping(address => uint256) public feesOwed; // gas coin owed to platform / creator: never inventory
    uint256 public feesOwedTotal;

    event LayoutPushed(uint64 epoch, int24 tickSpacing, bool tokenIs0, int16 wordLow, int16 wordHigh, uint256 ticks);
    event PricePushed(uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint64 mirrored, uint256 rate, uint64 epoch);
    event FeesPushed(uint16 platformBuyBps, uint16 creatorBuyBps, uint16 platformSellBps, uint16 creatorSellBps);
    event Fill(
        uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 homeFee, uint64 mirrored,
        bool homeZeroForOne, int256 homeAmountSpecified, uint256 homeAmountOther
    );
    event Inventory(Currency indexed currency, int256 amount);
    event RolesSet(address pusher, address keeper, address guardian, address treasury);
    event PausedSet(bool paused);
    event LimitsSet(Limits limits);
    event ExtraFeesSet(uint16 buyBps, uint16 sellBps, uint16 creatorShareBps, address platform, address creator);
    event ExtraFeeTaken(uint64 indexed id, uint256 platformAmount, uint256 creatorAmount);
    event FeesClaimed(address indexed to, uint256 amount);

    error NotPoolManager();
    error NotAllowed();
    error Paused();
    error StalePrice();
    error NoPrice();
    error TooLarge(string what);
    error NoInventory();
    error WrongPool();
    error BadAmount();
    error PriceLimit();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(IPoolManager pm, Currency token_, address owner_, address pusher_, address keeper_, address treasury_, Limits memory l)
        Ownable(owner_)
    {
        if (token_.isAddressZero() || pusher_ == address(0) || keeper_ == address(0) || treasury_ == address(0)) revert BadAmount();
        // the deployed address carries exactly these hook flags (mined)
        Hooks.validateHookPermissions(IHooks(address(this)), Hooks.Permissions({
            beforeInitialize: true, afterInitialize: false, beforeAddLiquidity: true, afterAddLiquidity: false,
            beforeRemoveLiquidity: false, afterRemoveLiquidity: false, beforeSwap: true, afterSwap: false,
            beforeDonate: false, afterDonate: false, beforeSwapReturnDelta: true, afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false, afterRemoveLiquidityReturnDelta: false
        }));
        poolManager = pm;
        token = token_;
        (pusher, keeper, treasury) = (pusher_, keeper_, treasury_);
        _setLimits(l);
        emit RolesSet(pusher_, keeper_, address(0), treasury_);
    }

    receive() external payable {
        if (msg.sender != address(poolManager)) revert NotAllowed(); // gas coin arrives from the PoolManager (withdraw)
    }

    // ───────────────────────────── the push ─────────────────────────────

    /// @notice Home's pool shape: tick spacing, which side the token is, and its tick bitmap words (`words[i]` holds
    /// `bits[i]`) over [wordLow, wordHigh], with each initialized tick's liquidityNet. Words in the range not listed
    /// are empty. Takes effect with the next `pushPrice`.
    function pushLayout(
        int24 tickSpacing,
        bool tokenIs0,
        int16 wordLow,
        int16 wordHigh,
        int16[] calldata words,
        uint256[] calldata bits,
        int24[] calldata ticks,
        int128[] calldata nets
    ) external {
        if (msg.sender != pusher) revert NotAllowed();
        if (tickSpacing <= 0 || wordLow > wordHigh || words.length != bits.length || ticks.length != nets.length) revert BadAmount();
        uint64 e = epoch + 1;
        epoch = e;
        for (uint256 i; i < words.length; i++) {
            if (words[i] < wordLow || words[i] > wordHigh) revert BadAmount();
            _bitmap[e][words[i]] = bits[i];
        }
        for (uint256 i; i < ticks.length; i++) {
            if (ticks[i] % tickSpacing != 0) revert BadAmount();
            (int16 w, uint8 b) = TickBitmap.position(TickBitmap.compress(ticks[i], tickSpacing));
            if (_bitmap[e][w] & (uint256(1) << b) == 0) revert BadAmount(); // only initialized ticks carry a net
            _net[e][ticks[i]] = nets[i];
        }
        layoutOf[e] = Layout(tickSpacing, tokenIs0, wordLow, wordHigh);
        emit LayoutPushed(e, tickSpacing, tokenIs0, wordLow, wordHigh, ticks.length);
    }

    /// @notice Home's fee config (the fee hook's capped per-side bps).
    function pushFees(uint16 platformBuyBps, uint16 creatorBuyBps, uint16 platformSellBps, uint16 creatorSellBps) external {
        if (msg.sender != pusher) revert NotAllowed();
        if (uint256(platformBuyBps) + creatorBuyBps > MAX_FEE_BPS_SIDE || uint256(platformSellBps) + creatorSellBps > MAX_FEE_BPS_SIDE) {
            revert BadAmount();
        }
        fees = Fees(platformBuyBps, creatorBuyBps, platformSellBps, creatorSellBps);
        emit FeesPushed(platformBuyBps, creatorBuyBps, platformSellBps, creatorSellBps);
    }

    /// @notice Home's pool state with every local fill up to `mirrored` in it, and `rate_` (raw home quote per 1e18
    /// wei of the gas coin, scaled 1e18). The fills after `mirrored` are replayed on it here.
    function pushPrice(uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint64 mirrored, uint256 rate_) external {
        if (msg.sender != pusher) revert NotAllowed();
        if (mirrored > fills || mirrored < home.mirrored || rate_ == 0 || epoch == 0) revert BadAmount();
        if (sqrtPriceX96 < TickMath.MIN_SQRT_PRICE || sqrtPriceX96 >= TickMath.MAX_SQRT_PRICE) revert BadAmount();
        home = Home(sqrtPriceX96, tick, liquidity, mirrored, uint64(block.timestamp), epoch);
        rate = rate_;
        Live memory s = Live(sqrtPriceX96, tick, liquidity);
        for (uint64 id = mirrored + 1; id <= fills; id++) {
            HomeSwap memory h = homeSwapOf[id];
            // in full or the push is refused: a short replay would leave this state behind where home lands (review)
            (s,,) = _simulate(s, h.zeroForOne, h.amountSpecified, true);
        }
        live = s;
        emit PricePushed(sqrtPriceX96, tick, liquidity, mirrored, rate_, epoch);
        if (poolId != bytes32(0)) poolManager.unlock(abi.encode(uint8(2), Currency.wrap(address(0)), uint256(0)));
    }

    // ───────────────────────────── home's swap, replicated ─────────────────────────────

    /// the swap loop's state
    struct Sim {
        int256 remaining;
        int256 calculated;
        bool zeroForOne;
        bool exactOut;
        uint160 limit;
        int24 tickSpacing;
        int16 wordLow;
        int16 wordHigh;
        uint64 epoch;
    }

    /// v4-core Pool.swap with LP fee 0, protocol fee 0 and the routers' limit (MIN+1 / MAX-1), on home's pushed state.
    /// `full`: revert unless the whole amount fills inside the pushed words. Returns the new state, the specified
    /// amount left, and the unspecified side (positive: out to the swapper; negative: in from them).
    function _simulate(Live memory s, bool zeroForOne, int256 amountSpecified, bool full)
        internal
        view
        returns (Live memory, int256, int256)
    {
        Layout memory c = layoutOf[home.epoch];
        Sim memory m = Sim({
            remaining: amountSpecified,
            calculated: 0,
            zeroForOne: zeroForOne,
            exactOut: amountSpecified > 0,
            limit: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1,
            tickSpacing: c.tickSpacing,
            wordLow: c.wordLow,
            wordHigh: c.wordHigh,
            epoch: home.epoch
        });
        while (m.remaining != 0 && s.sqrtPriceX96 != m.limit) {
            if (!_step(s, m)) break;
        }
        if (full && m.remaining != 0) revert TooLarge("depth");
        return (s, m.remaining, m.calculated);
    }

    /// one iteration of Pool.swap's loop; false when the next word is outside what home pushed
    function _step(Live memory s, Sim memory m) internal view returns (bool) {
        {
            // the word nextInitializedTickWithinOneWord reads must be one home pushed
            int24 compressed = TickBitmap.compress(s.tick, m.tickSpacing);
            (int16 w,) = TickBitmap.position(m.zeroForOne ? compressed : compressed + 1);
            if (w < m.wordLow || w > m.wordHigh) return false;
        }
        uint160 start = s.sqrtPriceX96;
        (int24 tickNext, bool initialized) = _bitmap[m.epoch].nextInitializedTickWithinOneWord(s.tick, m.tickSpacing, m.zeroForOne);
        if (tickNext <= TickMath.MIN_TICK) tickNext = TickMath.MIN_TICK;
        if (tickNext >= TickMath.MAX_TICK) tickNext = TickMath.MAX_TICK;
        uint160 sqrtNext = TickMath.getSqrtPriceAtTick(tickNext);
        uint256 amountIn;
        uint256 amountOut;
        uint256 feeAmount;
        (s.sqrtPriceX96, amountIn, amountOut, feeAmount) = SwapMath.computeSwapStep(
            s.sqrtPriceX96, SwapMath.getSqrtPriceTarget(m.zeroForOne, sqrtNext, m.limit), s.liquidity, m.remaining, 0
        );
        if (m.exactOut) {
            m.remaining -= int256(amountOut);
            m.calculated -= int256(amountIn + feeAmount);
        } else {
            m.remaining += int256(amountIn + feeAmount);
            m.calculated += int256(amountOut);
        }
        if (s.sqrtPriceX96 == sqrtNext) {
            if (initialized) {
                int128 net = _net[m.epoch][tickNext];
                if (m.zeroForOne) net = -net;
                s.liquidity = LiquidityMath.addDelta(s.liquidity, net);
            }
            s.tick = m.zeroForOne ? tickNext - 1 : tickNext;
        } else if (s.sqrtPriceX96 != start) {
            s.tick = TickMath.getTickAtSqrtPrice(s.sqrtPriceX96);
        }
        return true;
    }

    /// home's fee hook on `gross` (the unspecified side): platform and creator parts, each floored
    function _homeFee(uint256 gross, bool isBuy) internal view returns (uint256) {
        Fees memory c = fees;
        (uint256 p, uint256 k) = isBuy ? (c.platformBuyBps, c.creatorBuyBps) : (c.platformSellBps, c.creatorSellBps);
        return (gross * p) / BPS + (gross * k) / BPS;
    }

    /// this chain's extra for a side, capped so home's fee + it never passes MAX_FEE_BPS_SIDE (even if home's rises)
    function _surplusBps(bool isBuy) internal view returns (uint256) {
        Fees memory c = fees;
        uint256 home_ = isBuy ? uint256(c.platformBuyBps) + c.creatorBuyBps : uint256(c.platformSellBps) + c.creatorSellBps;
        uint256 x = isBuy ? extraFees.buyBps : extraFees.sellBps;
        uint256 room = home_ >= MAX_FEE_BPS_SIDE ? 0 : MAX_FEE_BPS_SIDE - home_;
        return x < room ? x : room;
    }

    /// The fill a swap gets here: home's swap for it (in home's quote at `rate`) plus home's fee, plus this chain's extra
    /// fee in the gas coin (off a buy's input, off a sell's output). The gas coin conversion and the surplus round
    /// against the swapper. The home swap - and so home's price - is the same with or without the surplus.
    function _trade(bool isBuy, bool exactIn, uint256 spec) internal view returns (Trade memory t) {
        uint256 r = rate;
        uint256 x = _surplusBps(isBuy);
        bool tokenIs0 = layoutOf[home.epoch].tokenIs0;
        t.homeZeroForOne = isBuy ? !tokenIs0 : tokenIs0; // a buy pays home's quote in
        int256 calc;
        if (isBuy && exactIn) {
            t.surplus = FullMath.mulDivRoundingUp(spec, x, BPS);
            uint256 q = FullMath.mulDiv(spec - t.surplus, r, RATE_ONE);
            if (q == 0) revert BadAmount();
            t.homeSpecified = -int256(q);
            (t.next,, calc) = _simulate(live, t.homeZeroForOne, t.homeSpecified, true);
            uint256 gross = uint256(calc);
            t.homeFee = _homeFee(gross, true);
            t.homeOther = gross - t.homeFee;
            (t.amountIn, t.amountOut) = (spec, t.homeOther);
        } else if (isBuy) {
            t.homeSpecified = int256(spec);
            (t.next,, calc) = _simulate(live, t.homeZeroForOne, t.homeSpecified, true);
            uint256 in0 = uint256(-calc);
            t.homeFee = _homeFee(in0, true);
            t.homeOther = in0 + t.homeFee;
            uint256 n = FullMath.mulDivRoundingUp(t.homeOther, RATE_ONE, r);
            t.amountIn = x == 0 ? n : FullMath.mulDivRoundingUp(n, BPS, BPS - x);
            (t.surplus, t.amountOut) = (t.amountIn - n, spec);
        } else if (exactIn) {
            t.homeSpecified = -int256(spec);
            (t.next,, calc) = _simulate(live, t.homeZeroForOne, t.homeSpecified, true);
            uint256 gross = uint256(calc);
            t.homeFee = _homeFee(gross, false);
            t.homeOther = gross - t.homeFee;
            uint256 g = FullMath.mulDiv(t.homeOther, RATE_ONE, r);
            t.surplus = FullMath.mulDivRoundingUp(g, x, BPS);
            if (t.surplus >= g) revert BadAmount();
            (t.amountIn, t.amountOut) = (spec, g - t.surplus);
        } else {
            uint256 g = x == 0 ? spec : FullMath.mulDivRoundingUp(spec, BPS, BPS - x);
            t.surplus = g - spec;
            t.homeSpecified = int256(FullMath.mulDivRoundingUp(g, r, RATE_ONE));
            (t.next,, calc) = _simulate(live, t.homeZeroForOne, t.homeSpecified, true);
            uint256 in0 = uint256(-calc);
            t.homeFee = _homeFee(in0, false);
            t.homeOther = in0 + t.homeFee;
            (t.amountIn, t.amountOut) = (t.homeOther, spec);
        }
        if (t.amountIn == 0 || t.amountOut == 0) revert BadAmount();
    }

    /// @notice What an exact-input swap gets here now (for UIs and quoters that don't simulate).
    function quoteExactIn(bool isBuy, uint256 amountIn) external view returns (uint256 out) {
        return _trade(isBuy, true, amountIn).amountOut;
    }

    /// @notice What an exact-output swap costs here now.
    function quoteExactOut(bool isBuy, uint256 amountOut) external view returns (uint256 amountIn) {
        return _trade(isBuy, false, amountOut).amountIn;
    }

    /// @notice This market's price as this pool's sqrtPrice (copy per wei of gas coin), for slot0.
    function displaySqrtPriceX96() public view returns (uint160) {
        return _display(live);
    }

    function _display(Live memory s) internal view returns (uint160) {
        if (s.sqrtPriceX96 == 0) return 0;
        // sqrt(home tokens per raw quote unit) × 2^96: the pushed sqrtPrice, inverted when the token is currency0
        uint256 sq = layoutOf[home.epoch].tokenIs0 ? (uint256(1) << 192) / s.sqrtPriceX96 : s.sqrtPriceX96;
        uint256 v = FullMath.mulDiv(sq, Math.sqrt(rate), 1e18); // × sqrt(raw quote units per wei)
        if (v <= TickMath.MIN_SQRT_PRICE) return TickMath.MIN_SQRT_PRICE + 1;
        if (v >= TickMath.MAX_SQRT_PRICE) return TickMath.MAX_SQRT_PRICE - 1;
        return uint160(v);
    }

    // ───────────────────────────── the curve ─────────────────────────────

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (PoolId.unwrap(key.toId()) != poolId) revert WrongPool();
        if (paused) revert Paused();
        if (home.pushedAt == 0) revert NoPrice();
        if (block.timestamp > uint256(home.pushedAt) + limits.maxAge) revert StalePrice();
        if (fills - home.mirrored >= MAX_PENDING) revert TooLarge("lag"); // too many fills not yet on home
        bool isBuy = params.zeroForOne; // the gas coin is currency0: paying it in is a buy
        bool exactIn = params.amountSpecified < 0;
        uint256 spec = exactIn ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        Trade memory t = _trade(isBuy, exactIn, spec);
        // the swapper's own limit, in this pool's price (a buy lowers copy-per-gas-coin, a sell raises it)
        uint160 after_ = _display(t.next);
        if (isBuy ? after_ < params.sqrtPriceLimitX96 : after_ > params.sqrtPriceLimitX96) revert PriceLimit();
        _checks(isBuy, t.amountIn, t.amountOut, t.surplus);
        uint64 id = fills + 1;
        if (t.surplus > 0) _accrue(id, t.surplus);
        fills = id;
        homeSwapOf[id] = HomeSwap(t.homeZeroForOne, int128(t.homeSpecified));
        live = t.next;
        // the input becomes the hook's claim, the output is paid from the hook's claims; v4's own curve swaps nothing
        (Currency inC, Currency outC) = isBuy ? (quote, token) : (token, quote);
        poolManager.mint(address(this), inC.toId(), t.amountIn);
        poolManager.burn(address(this), outC.toId(), t.amountOut);
        _moveSlot0(key);
        emit Fill(id, sender, isBuy, t.amountIn, t.amountOut, t.homeFee, home.mirrored, t.homeZeroForOne, t.homeSpecified, t.homeOther);
        BeforeSwapDelta d = exactIn ? toBeforeSwapDelta(int128(int256(t.amountIn)), -int128(int256(t.amountOut)))
            : toBeforeSwapDelta(-int128(int256(t.amountOut)), int128(int256(t.amountIn)));
        return (IHooks.beforeSwap.selector, d, 0);
    }

    function _checks(bool isBuy, uint256 amountIn, uint256 amountOut, uint256 surplus) internal {
        (uint256 tokens, uint256 quoteAmt) = isBuy ? (amountOut, amountIn) : (amountIn, amountOut);
        if (tokens > limits.maxFillTokens || quoteAmt > limits.maxFillQuote) revert TooLarge("fill");
        if (quoteAmt < limits.minFillQuote) revert BadAmount();
        Currency outC = isBuy ? token : quote;
        // (fees owed to platform / creator are not inventory, and a sell's own fee must be backed too: it stays here)
        uint256 have = IERC6909Claims(address(poolManager)).balanceOf(address(this), outC.toId());
        if (!isBuy) have = have > feesOwedTotal ? have - feesOwedTotal : 0;
        if (amountOut + (isBuy ? 0 : surplus) > have) revert NoInventory();
        // leaky buckets on what leaves: a burst is at most the cap, any window at most 2x the cap
        uint256 w = limits.window;
        uint256 el = block.timestamp - windowAt;
        uint256 keep = el >= w ? 0 : w - el;
        uint256 t = (uint256(windowTokens) * keep) / w + (isBuy ? amountOut : 0);
        uint256 q = (uint256(windowQuote) * keep) / w + (isBuy ? 0 : amountOut);
        if (t > limits.windowTokensOut || q > limits.windowQuoteOut) revert TooLarge("window");
        windowAt = uint64(block.timestamp);
        windowTokens = uint128(t);
        windowQuote = uint128(q);
    }

    /// The pool's own slot0 to this market's price: a 1-wei swap on its zero liquidity moves only the price (the
    /// hook's own call skips its hooks: v4's noSelfCall). Runs inside an unlock (a swap's, or the push's own).
    function _moveSlot0(PoolKey memory key) internal {
        uint160 target = displaySqrtPriceX96();
        (uint160 cur,,,) = poolManager.getSlot0(PoolId.wrap(poolId));
        if (target == 0 || target == cur) return;
        poolManager.swap(key, SwapParams({zeroForOne: target < cur, amountSpecified: -1, sqrtPriceLimitX96: target}), "");
    }

    // ───────────────────────────── the pool ─────────────────────────────

    /// @notice Only the one pool (gas coin / this token, fee 0, this hook) can be created, once, by the owner.
    function beforeInitialize(address sender, PoolKey calldata key, uint160) external override onlyPoolManager returns (bytes4) {
        if (sender != owner() || poolId != bytes32(0) || !key.currency0.isAddressZero() || Currency.unwrap(key.currency1) != Currency.unwrap(token)
            || key.fee != 0 || address(key.hooks) != address(this)) revert WrongPool();
        poolId = PoolId.unwrap(key.toId());
        _key = key;
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) {
        revert NotAllowed(); // the curve is the hook; there is no liquidity to add
    }

    // ───────────────────────────── inventory (the keeper treasury's) ─────────────────────────────

    /// @notice Put inventory in (tokens: approve the hook first; gas coin: msg.value). Anyone may add; it is the treasury's.
    function deposit(Currency c, uint256 amount) external payable {
        if (Currency.unwrap(c) != Currency.unwrap(token) && !c.isAddressZero()) revert BadAmount();
        if (c.isAddressZero() ? msg.value != amount : msg.value != 0) revert BadAmount();
        if (!c.isAddressZero()) IERC20(Currency.unwrap(c)).safeTransferFrom(msg.sender, address(this), amount);
        poolManager.unlock(abi.encode(uint8(0), c, amount));
        emit Inventory(c, int256(amount));
    }

    /// @notice Take inventory out, to the treasury only (keeper or owner).
    function withdraw(Currency c, uint256 amount) external {
        if (msg.sender != keeper && msg.sender != owner()) revert NotAllowed();
        // never the fees owed to platform / creator
        if (c.isAddressZero() && amount + feesOwedTotal > IERC6909Claims(address(poolManager)).balanceOf(address(this), c.toId())) revert NoInventory();
        poolManager.unlock(abi.encode(uint8(1), c, amount));
        emit Inventory(c, -int256(amount));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (uint8 op, Currency c, uint256 amount) = abi.decode(data, (uint8, Currency, uint256));
        if (op == 0) {
            // pay the PoolManager, take claims for it
            poolManager.sync(c);
            if (c.isAddressZero()) poolManager.settle{value: amount}();
            else {
                IERC20(Currency.unwrap(c)).safeTransfer(address(poolManager), amount);
                poolManager.settle();
            }
            poolManager.mint(address(this), c.toId(), amount);
        } else if (op == 1) {
            poolManager.burn(address(this), c.toId(), amount);
            poolManager.take(c, treasury, amount);
        } else if (op == 3) {
            // fees owed to one recipient (`amount` carries its address): a recipient that refuses ETH blocks only itself
            _payOwed(address(uint160(amount)));
        } else {
            _moveSlot0(_key);
        }
        return "";
    }

    function _accrue(uint64 id, uint256 surplus) internal {
        uint256 c = (surplus * extraFees.creatorShareBps) / BPS;
        feesOwed[feeCreator] += c;
        feesOwed[feePlatform] += surplus - c;
        feesOwedTotal += surplus;
        emit ExtraFeeTaken(id, surplus - c, c);
    }

    function _payOwed(address to) internal {
        uint256 a = feesOwed[to];
        if (a == 0 || to == address(0)) return;
        feesOwed[to] = 0;
        feesOwedTotal -= a;
        poolManager.burn(address(this), quote.toId(), a);
        poolManager.take(quote, to, a);
        emit FeesClaimed(to, a);
    }

    /// @notice Pay `to` the extra fees it is owed, in the gas coin (anyone may trigger it; it only ever pays `to`).
    function claimFees(address to) external {
        if (feesOwed[to] == 0) return;
        poolManager.unlock(abi.encode(uint8(3), quote, uint256(uint160(to))));
    }

    /// @notice This chain's extra fee, chosen at launch (before the first fill): on top of home's fee per side, at most
    /// MAX_FEE_BPS_SIDE each; `creatorShareBps` of it to `creator`, the rest to `platform`.
    function setExtraFees(uint16 buyBps, uint16 sellBps, uint16 creatorShareBps, address platform, address creator) external onlyOwner {
        if (fills != 0) revert NotAllowed(); // after launch: lowerExtraFees only
        if (buyBps > MAX_FEE_BPS_SIDE || sellBps > MAX_FEE_BPS_SIDE || creatorShareBps > BPS) revert BadAmount();
        if (creator == address(0) || platform == address(0)) revert BadAmount();
        extraFees = ExtraFees(buyBps, sellBps, creatorShareBps);
        (feeCreator, feePlatform) = (creator, platform);
        emit ExtraFeesSet(buyBps, sellBps, creatorShareBps, platform, creator);
    }

    /// @notice After launch the extra fee can only come down.
    function lowerExtraFees(uint16 buyBps, uint16 sellBps) external onlyOwner {
        ExtraFees memory x = extraFees;
        if (buyBps > x.buyBps || sellBps > x.sellBps) revert BadAmount();
        (extraFees.buyBps, extraFees.sellBps) = (buyBps, sellBps);
        emit ExtraFeesSet(buyBps, sellBps, x.creatorShareBps, feePlatform, feeCreator);
    }

    /// @notice New fee recipients for fills from now on; what the old ones are owed stays theirs to claim.
    function setFeeRecipients(address platform, address creator) external onlyOwner {
        if (creator == address(0) || platform == address(0)) revert BadAmount();
        (feeCreator, feePlatform) = (creator, platform);
        emit ExtraFeesSet(extraFees.buyBps, extraFees.sellBps, extraFees.creatorShareBps, platform, creator);
    }

    function inventory() external view returns (uint256 tokens, uint256 quoteAmt) {
        IERC6909Claims pm = IERC6909Claims(address(poolManager));
        uint256 q = pm.balanceOf(address(this), quote.toId());
        return (pm.balanceOf(address(this), token.toId()), q > feesOwedTotal ? q - feesOwedTotal : 0);
    }

    // ───────────────────────────── owner / guardian ─────────────────────────────

    function setRoles(address pusher_, address keeper_, address guardian_, address treasury_) external onlyOwner {
        if (pusher_ == address(0) || keeper_ == address(0) || treasury_ == address(0)) revert BadAmount();
        (pusher, keeper, guardian, treasury) = (pusher_, keeper_, guardian_, treasury_);
        emit RolesSet(pusher_, keeper_, guardian_, treasury_);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotAllowed();
        paused = true;
        emit PausedSet(true);
    }

    function setLimits(Limits calldata l) external onlyOwner {
        _setLimits(l);
    }

    function _setLimits(Limits memory l) internal {
        if (l.window == 0 || l.maxAge == 0 || l.maxAge > 600) revert BadAmount();
        limits = l;
        emit LimitsSet(l);
    }

    // ───────────────────────────── unused hook points ─────────────────────────────

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure override returns (bytes4) { revert NotAllowed(); }
    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert NotAllowed(); }
    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert NotAllowed(); }
    function afterRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert NotAllowed(); }
    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata) external pure override returns (bytes4, int128) { revert NotAllowed(); }
    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert NotAllowed(); }
    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert NotAllowed(); }
}
