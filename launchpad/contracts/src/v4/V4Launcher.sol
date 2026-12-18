// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {Actions} from "v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";

import {TaxHook} from "./TaxHook.sol";
import {V4Locker} from "./V4Locker.sol";

// ── Minimal external surfaces ────────────────────────────────────────────────────────
// Declared locally rather than imported ON PURPOSE. `src/v4/**` is pinned to cancun +
// via_ir + optimizer_runs 44444444, and an importing contract drags every import into the
// same compilation unit. Importing the concrete PositionManager (or LaunchToken) would
// recompile it under those settings and hijack its `out/` artifact, which is what the web
// app verifies the v3 deployment against. An `interface` costs nothing and imports nothing.

interface IPositionManagerMin {
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;
    function nextTokenId() external view returns (uint256);
    function permit2() external view returns (address);
    function ownerOf(uint256 id) external view returns (address);
    function transferFrom(address from, address to, uint256 id) external;
}

interface IPermit2Min {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface ILaunchTokenFactory {
    function create(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 supply,
        address creator,
        uint16 baseTaxBps,
        uint16 launchTaxBps,
        uint32 launchTaxDuration,
        address treasury,
        bytes32 salt
    ) external returns (address token);
}

interface IERC20Min {
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
    function transfer(address to, uint256 value) external returns (bool);
}

/// @title V4Launcher
/// @notice The Uniswap v4 launch path: one transaction turns a name and a symbol into a
/// live, tradeable, tax-enforcing pool whose LP is already beyond the creator's reach.
///
/// WHY THIS IS A SEPARATE CONTRACT AND NOT A BRANCH IN `Launchpad`
/// `src/Launchpad.sol` sits at 24,532 bytes against the 24,576-byte EIP-170 limit - 44
/// bytes of headroom. There is no version of "add a v4 mode" that fits. It is also on a
/// different toolchain: Launchpad's world is solc 0.7.6 + berlin (Uniswap v3-core), v4
/// needs cancun for TSTORE. So v4 gets its own orchestrator, and the two share only the
/// pieces that are toolchain-neutral (LaunchToken, via the factory).
///
/// WHAT ONE `launch()` DOES
///   1. deploys a LaunchToken through LaunchTokenFactory - a PLAIN ERC-20. `setPair` is
///      never called, and structurally never CAN be (see LaunchTokenFactory). The token
///      is therefore not fee-on-transfer, which is the entire point of the v4 migration:
///      the HOOK taxes, the token does not.
///   2. initializes a v4 pool for (token, quote) with TaxHook attached, at the same
///      reference start price the v3 path uses (~1e-9 quote per token in HUMAN terms,
///      decimal-adjusted so a 6-dp USDC pair opens at the same price a WETH pair does).
///   3. installs the pool's fee/anti-snipe policy on the hook (write-once).
///   4. mints ONE single-sided position holding the entire supply and zero quote, over
///      the maximal tick-spacing-aligned range on the token's side of the start price.
///   5. hands the position NFT to V4Locker - timelocked (>= 90 days) or burned to
///      0x…dEaD - and exempts the locker and the treasury from tax on that pool.
///
/// ── DEPLOY ORDER (this matters, and it is circular if you do it wrong) ──
/// TaxHook and V4Locker both take `launchpad_` as an IMMUTABLE constructor argument, and
/// that address must be THIS contract. Meanwhile the hook's address is not free: v4 reads
/// a hook's permissions off its low 14 bits, so the hook must be CREATE2-mined - and the
/// launcher's address is part of the hook's init code, i.e. part of the mining preimage.
/// So the launcher's address must be known BEFORE the hook exists, while the launcher
/// needs the hook's address to do anything.
///
/// The knot is cut by making the wiring a separate, one-shot, self-validating step rather
/// than a constructor argument. No address prediction, no nonce counting:
///
///   1. deploy V4Launcher(poolManager, positionManager, tokenFactory, platform, feeBps)
///      -> its address L is now a known, plain fact.
///   2. mine a salt so CREATE2(deployer, salt, TaxHook.creationCode ++ abi.encode(pm, L, weth))
///      lands on an address whose low 14 bits == TaxHook.REQUIRED_FLAGS (0xC4), and
///      CREATE2-deploy TaxHook(pm, L, weth). See HookMiner. `weth` is the legacy ABI name
///      for this chain's WETH9-compatible wrapped native and is NOT optional even for a
///      deployment that only ever means to allow ERC-20
///      quotes: it is where a native fee lands when the recipient will not take ETH, and
///      without it that value has no terminal state. See TaxHook.unlockCallback.
///   3. deploy V4Locker(L, platformOwner).
///   4. call L.wire(hook, locker) - ONCE, admin only. It re-derives the trust relation
///      on-chain (`hook.launchpad() == address(this)`, `locker.launchpad() == address(this)`,
///      `hook.flagsOk()`) and reverts if any of it is wrong.
///   5. call L.setQuote(weth, true) for each pairing asset you want to allow.
///
/// `launch()` reverts with NotWired() until step 4 completes, so a half-deployed system
/// cannot mint anything. Step 4's `flagsOk()` check is not decoration: a hook deployed to
/// an address with the wrong bits does NOT fail at deploy time - the pool rejects it on
/// FIRST USE, which would be after a creator's token had already gone live.
contract V4Launcher {
    // =====================================================================
    //                              TYPES
    // =====================================================================

    /// Tax caps by category, identical to the v3 Launchpad's.
    enum Category {
        MEME, // base tax capped at 2%
        UTILITY // base tax capped at 6%
    }

    enum LpMode {
        LOCK, // position NFT -> V4Locker, collectable by the CREATOR after >= 90 days
        BURN // position NFT -> 0x…dEaD, permanently renounced
    }

    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        // pairing asset; must be allow-listed. address(0) = native ETH, which additionally
        // requires `treasury` to be a plain wallet - see NativeQuoteNeedsEoa.
        address quote;
        Category category;
        LpMode lpMode;
        uint16 taxBps; // steady creator tax
        uint16 launchTaxBps; // elevated anti-snipe tax (0 = none), decays to taxBps
        uint32 launchTaxDuration; // TIME axis, seconds
        uint32 lockDuration; // requested LP lock; floored to MIN_LOCK by the locker
        uint32 maxBuyWindow; // anti-snipe max-buy window, seconds (0 = off)
        uint16 maxBuyBps; // anti-snipe max-buy cap, bps of supply
        address treasury; // where creator tax lands (0 = the creator). May be a RewardsVault.
        bytes32 salt; // CREATE2 salt for the token; change it to retry a griefed launch
    }

    struct Launch {
        address token;
        LpMode lpMode;
        int24 tickLower;
        int24 tickUpper;
        address creator;
        uint64 unlockTime; // 0 for BURN
        uint256 positionId;
        PoolKey key;
    }

    /// One-call snapshot for the app: everything it needs to render and trade a launch.
    struct LaunchView {
        address token;
        address quote;
        address creator;
        bytes32 poolId;
        uint256 positionId;
        address hook;
        address positionManager;
        int24 tickLower;
        int24 tickUpper;
        bool locked;
        bool burned;
        uint64 unlockTime;
        PoolKey key;
    }

    // =====================================================================
    //                            CONSTANTS
    // =====================================================================

    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether; // matches the v3 path exactly

    /// 0.3% pool / 60 tick spacing - the same tier the v3 Launchpad uses, so the two
    /// mechanics quote comparably. The hook's tax rides on top of this LP fee.
    uint24 public constant FEE = 3000;
    int24 public constant TICK_SPACING = 60;

    /// The v3 Launchpad opens a launch around 1e-9 quote per token by encoding the
    /// reference reserves 1 : 1e9. We mirror the INTENT, not the literal numbers: the
    /// token is always 18-dp, so `refToken = 10 ** (27 - quoteDecimals)` makes the HUMAN
    /// price 1e-9 for any quote (see Launchpad._createInitPool - identical formula).
    uint256 private constant REF_QUOTE = 1;
    uint256 private constant REF_EXP = 27;

    uint16 public constant MEME_TAX_CAP = 200;
    uint16 public constant UTILITY_TAX_CAP = 600;
    uint16 public constant MAX_LAUNCH_TAX = 3000;
    uint32 public constant MAX_LAUNCH_TAX_DURATION = 7 days;
    uint32 public constant MAX_MAXBUY_WINDOW = 1 days;
    uint16 public constant MIN_MAXBUY_BPS = 10; // 0.1% of supply - a floor, so nobody bricks their own launch
    uint32 public constant MIN_LOCK = 90 days; // V4Locker enforces this too; kept here so the event is honest
    uint16 public constant MAX_PLATFORM_FEE_BPS = 200;

    /// The SALES axis window, as a fraction of supply. LaunchToken self-derives exactly
    /// this (LAUNCH_SALES_WINDOW_BPS = 200) for the v3 path; the hook takes it as an
    /// argument, so we compute the same number here and both mechanics decay identically.
    uint16 private constant LAUNCH_SALES_WINDOW_BPS = 200; // 2% of supply

    // =====================================================================
    //                              CONFIG
    // =====================================================================

    IPoolManager public immutable poolManager;
    address public immutable positionManager;
    ILaunchTokenFactory public immutable tokenFactory;
    address public immutable platform; // platform fee recipient
    uint16 public immutable platformFeeBps; // platform's cut of every trade, via the hook

    TaxHook public hook;
    V4Locker public locker;
    address public admin;

    mapping(address => bool) public quoteAllowed;
    mapping(address => Launch) internal launches;
    address[] public allTokens;

    // =====================================================================
    //                              ERRORS
    // =====================================================================

    error BadConfig();
    error BadFee();
    error NotAdmin();
    error NotWired();
    error AlreadyWired();
    error HookNotOurs();
    error HookFlagsBad();
    error LockerNotOurs();
    error BadQuote();
    error NativeQuoteNeedsEoa();
    error QuoteDecimals();
    error TaxCap();
    error LaunchTaxTooHigh();
    error LaunchTaxBelowBase();
    error LaunchTaxWindow();
    error LaunchTaxPairing();
    error MaxBuyConfig();
    error TokenMintFailed();
    error SweepFailed();
    error ApproveFailed();
    error PoolInitFailed(bytes reason);
    error MintFailed(bytes reason);
    error PositionNotOurs();
    error StartPriceOutOfRange();
    error TickRangeEmpty();
    error NoLiquidity();
    error Reentrancy();
    error UnknownLaunch();

    // =====================================================================
    //                              EVENTS
    // =====================================================================

    event Wired(address indexed hook, address indexed locker);
    event QuoteSet(address indexed quote, bool allowed);
    event AdminSet(address indexed admin);
    event Launched(
        address indexed token,
        address indexed creator,
        address indexed quote,
        PoolId poolId,
        uint256 positionId,
        LpMode lpMode,
        uint64 unlockTime,
        uint256 totalSupply,
        uint64 timestamp
    );

    // =====================================================================
    //                          REENTRANCY GUARD
    // =====================================================================

    // A hand-rolled guard rather than OZ's: pulling ReentrancyGuard in would add a file to
    // this (cancun/44444444-pinned) compilation unit for six lines of logic.
    uint256 private _entered;

    modifier nonReentrant() {
        if (_entered == 1) revert Reentrancy();
        _entered = 1;
        _;
        _entered = 0;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    constructor(
        IPoolManager poolManager_,
        address positionManager_,
        ILaunchTokenFactory tokenFactory_,
        address platform_,
        uint16 platformFeeBps_
    ) {
        if (
            address(poolManager_) == address(0) || positionManager_ == address(0)
                || address(tokenFactory_) == address(0) || platform_ == address(0)
        ) revert BadConfig();
        if (platformFeeBps_ > MAX_PLATFORM_FEE_BPS) revert BadFee();
        poolManager = poolManager_;
        positionManager = positionManager_;
        tokenFactory = tokenFactory_;
        platform = platform_;
        platformFeeBps = platformFeeBps_;
        admin = msg.sender;
    }

    // =====================================================================
    //                              WIRING
    // =====================================================================

    /// @notice Step 4 of the deploy order. One-shot, admin-only, and it PROVES the wiring
    /// instead of trusting it: both peers must already name this contract as their
    /// launchpad (their `launchpad` is immutable, so this can never drift), and the hook's
    /// address must carry the permission bits v4 reads off it.
    function wire(TaxHook hook_, V4Locker locker_) external onlyAdmin {
        if (address(hook) != address(0)) revert AlreadyWired();
        if (hook_.launchpad() != address(this)) revert HookNotOurs();
        if (!hook_.flagsOk()) revert HookFlagsBad();
        if (locker_.launchpad() != address(this)) revert LockerNotOurs();
        hook = hook_;
        locker = locker_;
        emit Wired(address(hook_), address(locker_));
    }

    /// @notice Allow-list a pairing asset. address(0) means the chain's native gas asset, which v4 supports
    /// natively - a launch deposits no quote, so nothing has to be settled on that side.
    function setQuote(address quote, bool allowed) external onlyAdmin {
        quoteAllowed[quote] = allowed;
        emit QuoteSet(quote, allowed);
    }

    function setAdmin(address admin_) external onlyAdmin {
        if (admin_ == address(0)) revert BadConfig();
        admin = admin_;
        emit AdminSet(admin_);
    }

    // =====================================================================
    //                              LAUNCH
    // =====================================================================

    /// @notice Deploy, pool, price, seed, and lock a token - atomically.
    function launch(LaunchParams calldata p) external nonReentrant returns (address token) {
        TaxHook h = hook;
        if (address(h) == address(0)) revert NotWired();
        if (!quoteAllowed[p.quote]) revert BadQuote();
        _validate(p);

        address treasury = p.treasury == address(0) ? msg.sender : p.treasury;

        // A native-ETH launch pays its creator tax and platform fee in ETH, and ETH is the one
        // asset whose delivery to a contract cannot be guaranteed OR checked: an ERC-20
        // transfer always lands, a raw ETH send lands only if the recipient has a payable
        // receive/fallback, and nothing view-callable tells us which. A contract treasury on a
        // native pool is therefore a misconfiguration, and this refuses it at the one moment a
        // creator can still fix it for free: before the token exists. The remedy is one field
        // and costs nothing - pair against WETH, which is what the v3 path does, and every
        // router wraps on the way in anyway. (This is also why the RewardsVault is unreachable
        // here: it cannot even be CONSTRUCTED for a native quote.)
        //
        // What this is not is a guarantee, and it must not be read as one downstream. It is a
        // snapshot of `code.length`, so a treasury named as a not-yet-deployed CREATE2 address
        // passes it and is a contract by the first trade. TaxHook._payOut re-asks when the cut
        // is actually paid and escrows anything it cannot safely deliver, which is what makes
        // that case recoverable rather than a stranded id-0 claim.
        if (p.quote == address(0) && (treasury.code.length != 0 || platform.code.length != 0)) {
            revert NativeQuoteNeedsEoa();
        }

        // 1. The ERC-20. Deployed by the factory, so THIS contract is not its `launchpad`
        //    and could not call `setPair` even if a future version wanted to.
        token = tokenFactory.create(
            p.name, p.symbol, p.metadataURI, TOTAL_SUPPLY, msg.sender, p.taxBps, p.launchTaxBps, p.launchTaxDuration, treasury, p.salt
        );
        if (IERC20Min(token).balanceOf(address(this)) != TOTAL_SUPPLY) revert TokenMintFailed();

        // 2. The pool, at the mirrored reference price.
        (PoolKey memory key, bool tokenIsCurrency0) = _poolKey(token, p.quote, h);
        int24 tick = _initPool(key, tokenIsCurrency0, p.quote);

        // 3. The policy - write-once on the hook, so nobody can raise the tax later.
        _setPolicy(h, key, token, treasury, p);
        // The locker is the ONLY exemption, and only because it is a single-purpose contract
        // whose sole trade is collecting this position's LP fees. The treasury is NOT exempt,
        // deliberately: v4 matches an exemption against the SETTLER that unlocked the
        // PoolManager, never the trader, so exempting a creator-supplied address is either
        // dead weight (an EOA can never be a settler) or a hole - a "treasury" contract with
        // an open swap entrypoint would make itself a tax-free and platform-fee-free route
        // for the entire world, on a policy that is write-once and already live.
        h.setExempt(key, address(locker), true);

        // 4. The single-sided position: the whole supply, zero quote.
        (uint256 positionId, int24 tickLower, int24 tickUpper) = _mintPosition(key, tokenIsCurrency0, token, tick);

        // Rounding the liquidity DOWN leaves a few wei of the supply unspent (about 1e-13
        // of a token). Sweep it out so the launcher never sits on user assets at all.
        uint256 dust = IERC20Min(token).balanceOf(address(this));
        if (dust != 0 && !IERC20Min(token).transfer(treasury, dust)) revert SweepFailed();

        // 5. Lock it or burn it. Both are top-level transfers - PositionManager's
        //    `transferFrom` is onlyIfPoolManagerLocked, and by here the PoolManager has
        //    been re-locked by modifyLiquidities' own unlock/callback cycle.
        uint64 unlockTime = _secure(token, positionId, p.lpMode, p.lockDuration, msg.sender);

        launches[token] = Launch({
            token: token,
            lpMode: p.lpMode,
            tickLower: tickLower,
            tickUpper: tickUpper,
            creator: msg.sender,
            unlockTime: unlockTime,
            positionId: positionId,
            key: key
        });
        allTokens.push(token);

        emit Launched(
            token, msg.sender, p.quote, key.toId(), positionId, p.lpMode, unlockTime, TOTAL_SUPPLY, uint64(block.timestamp)
        );
    }

    /// @dev Same guard rails the v3 Launchpad applies, so a creator cannot configure a
    /// launch on v4 that would have been rejected on v3.
    function _validate(LaunchParams calldata p) internal pure {
        if (p.taxBps > (p.category == Category.MEME ? MEME_TAX_CAP : UTILITY_TAX_CAP)) revert TaxCap();
        if (p.launchTaxBps > MAX_LAUNCH_TAX) revert LaunchTaxTooHigh();
        if (p.launchTaxBps != 0 && p.launchTaxBps < p.taxBps) revert LaunchTaxBelowBase();
        if (p.launchTaxDuration > MAX_LAUNCH_TAX_DURATION) revert LaunchTaxWindow();
        // An elevated tax with no decay window (or a window with no elevated tax) silently
        // no-ops in the hook's curve, which would look like anti-snipe protection and be none.
        if ((p.launchTaxBps > p.taxBps) != (p.launchTaxDuration > 0)) revert LaunchTaxPairing();
        if (p.maxBuyWindow != 0) {
            if (p.maxBuyWindow > MAX_MAXBUY_WINDOW || p.maxBuyBps < MIN_MAXBUY_BPS || p.maxBuyBps > 10000) {
                revert MaxBuyConfig();
            }
        }
    }

    /// @dev v4 requires currency0 < currency1; native ETH (address(0)) always sorts first.
    function _poolKey(address token, address quote, TaxHook h)
        internal
        pure
        returns (PoolKey memory key, bool tokenIsCurrency0)
    {
        tokenIsCurrency0 = token < quote;
        (address c0, address c1) = tokenIsCurrency0 ? (token, quote) : (quote, token);
        key = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(h))
        });
    }

    function _initPool(PoolKey memory key, bool tokenIsCurrency0, address quote) internal returns (int24 tick) {
        // 18-dp token vs a `qd`-dp quote: refToken = 10^(27 - qd) reproduces the v3 path's
        // ~1e-9 human price for every quote. Native ETH is 18-dp by definition.
        uint256 qd = quote == address(0) ? 18 : uint256(IERC20Min(quote).decimals());
        if (qd > REF_EXP) revert QuoteDecimals();
        uint256 refToken = 10 ** (REF_EXP - qd);
        (uint256 r0, uint256 r1) = tokenIsCurrency0 ? (refToken, REF_QUOTE) : (REF_QUOTE, refToken);

        // A griefer who predicts the token address can pre-initialize this exact pool and
        // brick the launch. Naming that failure is the difference between "retry with a
        // different LaunchParams.salt" and an unexplained revert.
        try poolManager.initialize(key, _encodeSqrtPrice(r1, r0)) returns (int24 t) {
            tick = t;
        } catch (bytes memory reason) {
            revert PoolInitFailed(reason);
        }
    }

    function _setPolicy(TaxHook h, PoolKey memory key, address token, address treasury, LaunchParams calldata p)
        internal
    {
        TaxHook.Policy memory pol;
        pol.token = token;
        pol.treasury = treasury;
        pol.platform = platform;
        pol.baseTaxBps = p.taxBps;
        pol.launchTaxBps = p.launchTaxBps;
        pol.launchTaxDuration = p.launchTaxDuration;
        // The SALES axis: only meaningful when the launch tax is actually elevated, which
        // is exactly the condition LaunchToken uses to self-derive the same number.
        pol.launchTaxVolume =
            p.launchTaxBps > p.taxBps ? uint128((TOTAL_SUPPLY * LAUNCH_SALES_WINDOW_BPS) / 10000) : uint128(0);
        pol.platformFeeBps = platformFeeBps;
        pol.maxBuyWindow = p.maxBuyWindow;
        pol.maxBuyBps = p.maxBuyBps;
        pol.totalSupply = TOTAL_SUPPLY;
        h.setPolicy(key, pol);
    }

    // =====================================================================
    //                     SINGLE-SIDED FULL-RANGE SEEDING
    // =====================================================================

    /// @dev Mint one position holding the entire supply and NOT ONE WEI of quote.
    ///
    /// "Full range" here means the maximal tick-spacing-aligned range that still lies
    /// entirely on the token's side of the start price. A literal [MIN_TICK, MAX_TICK]
    /// straddles the current price and would demand quote as well, which a launch does
    /// not have. So: token is currency0 -> the range sits strictly ABOVE the start tick;
    /// token is currency1 -> strictly BELOW. Same shape as Launchpad._singleSidedTicks.
    function _mintPosition(PoolKey memory key, bool tokenIsCurrency0, address token, int24 curTick)
        internal
        returns (uint256 positionId, int24 tickLower, int24 tickUpper)
    {
        (tickLower, tickUpper) = _oneSidedFullRange(curTick, tokenIsCurrency0);

        uint160 sa = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sb = TickMath.getSqrtPriceAtTick(tickUpper);
        uint128 liq = tokenIsCurrency0
            ? LiquidityAmounts.getLiquidityForAmount0(sa, sb, TOTAL_SUPPLY)
            : LiquidityAmounts.getLiquidityForAmount1(sa, sb, TOTAL_SUPPLY);
        if (liq == 0) revert NoLiquidity();

        address posm = positionManager;
        // PositionManager pulls funds from a non-self payer through Permit2 - read the
        // address off the PositionManager itself so it can never be a stale constant.
        address p2 = IPositionManagerMin(posm).permit2();
        if (!IERC20Min(token).approve(p2, TOTAL_SUPPLY)) revert ApproveFailed();
        IPermit2Min(p2).approve(token, posm, uint160(TOTAL_SUPPLY), type(uint48).max);

        bytes memory actions = abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR));
        bytes[] memory params = new bytes[](2);
        // The QUOTE side's max is 0 on purpose. That turns "single-sided" from an
        // intention into an invariant: if the range were mispositioned and the pool asked
        // for quote, SlippageCheck.validateMaxIn reverts instead of quietly pulling it.
        params[0] = abi.encode(
            key,
            tickLower,
            tickUpper,
            uint256(liq),
            tokenIsCurrency0 ? uint128(TOTAL_SUPPLY) : uint128(0),
            tokenIsCurrency0 ? uint128(0) : uint128(TOTAL_SUPPLY),
            address(this),
            bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);

        positionId = IPositionManagerMin(posm).nextTokenId();
        try IPositionManagerMin(posm).modifyLiquidities(abi.encode(actions, params), block.timestamp) {}
        catch (bytes memory reason) {
            revert MintFailed(reason);
        }
        if (IPositionManagerMin(posm).ownerOf(positionId) != address(this)) revert PositionNotOurs();
    }

    function _oneSidedFullRange(int24 curTick, bool tokenIsCurrency0)
        internal
        pure
        returns (int24 tickLower, int24 tickUpper)
    {
        int24 s = TICK_SPACING;
        int24 maxU = TickMath.maxUsableTick(s);
        if (tokenIsCurrency0) {
            // A position is 100% currency0 only while the pool price is BELOW its range.
            tickLower = _alignUp(curTick, s);
            if (tickLower <= curTick) tickLower += s;
            tickUpper = maxU;
        } else {
            // …and 100% currency1 only while the price is at or ABOVE its range.
            tickUpper = _alignDown(curTick, s);
            if (tickUpper >= curTick) tickUpper -= s;
            tickLower = -maxU;
        }
        if (tickLower >= tickUpper) revert TickRangeEmpty();
    }

    /// @dev Move the position out of reach. BURN is an ERC-721 transfer to 0x…dEaD, NOT
    /// v4's BURN_POSITION action - that one WITHDRAWS the liquidity and hands it back,
    /// which would drain the pool it claims to protect. V4Locker gets this right; we just
    /// have to hand it the NFT first.
    function _secure(address token, uint256 positionId, LpMode mode, uint32 lockDuration, address creator)
        internal
        returns (uint64 unlockTime)
    {
        V4Locker l = locker;
        IPositionManagerMin(positionManager).transferFrom(address(this), address(l), positionId);
        if (mode == LpMode.BURN) {
            l.burn(positionManager, positionId, token);
        } else {
            unlockTime = uint64(block.timestamp) + (lockDuration < MIN_LOCK ? MIN_LOCK : lockDuration);
            l.lock(positionManager, positionId, token, creator, unlockTime);
        }
    }

    // =====================================================================
    //                               VIEWS
    // =====================================================================

    /// @notice Everything the app needs for one launch, including the live lock state read
    /// straight off the locker rather than a cached copy that could drift after an extend.
    function getLaunch(address token) external view returns (LaunchView memory v) {
        Launch storage L = launches[token];
        if (L.token == address(0)) revert UnknownLaunch();
        bool tokenIsCurrency0 = Currency.unwrap(L.key.currency0) == token;
        (bool locked_, bool burned_, uint64 unlockTime_) = locker.isSecured(token);
        v = LaunchView({
            token: token,
            quote: Currency.unwrap(tokenIsCurrency0 ? L.key.currency1 : L.key.currency0),
            creator: L.creator,
            poolId: PoolId.unwrap(L.key.toId()),
            positionId: L.positionId,
            hook: address(hook),
            positionManager: positionManager,
            tickLower: L.tickLower,
            tickUpper: L.tickUpper,
            locked: locked_,
            burned: burned_,
            unlockTime: unlockTime_,
            key: L.key
        });
    }

    /// @notice The PoolKey on its own - what a router needs to build a swap.
    function poolKeyOf(address token) external view returns (PoolKey memory) {
        return launches[token].key;
    }

    function launchCount() external view returns (uint256) {
        return allTokens.length;
    }

    // =====================================================================
    //                                MATH
    // =====================================================================

    /// @dev sqrtPriceX96 = sqrt(reserve1 / reserve0) * 2^96 - the same encoding, including
    /// the same overflow fallback, that Launchpad._encodeSqrtPrice uses. The fallback is
    /// not theoretical: a 6-dp quote against an 18-dp token pushes reserve1 * 2^192 past
    /// uint256 when the token is currency1.
    function _encodeSqrtPrice(uint256 reserve1, uint256 reserve0) internal pure returns (uint160) {
        uint256 s;
        if (reserve0 <= (type(uint256).max >> 64) && reserve1 <= (reserve0 << 64)) {
            s = _sqrt(FullMath.mulDiv(reserve1, 1 << 192, reserve0));
        } else {
            s = (_sqrt(reserve1) * (1 << 96)) / _sqrt(reserve0);
        }
        if (s < TickMath.MIN_SQRT_PRICE || s > TickMath.MAX_SQRT_PRICE) revert StartPriceOutOfRange();
        return uint160(s);
    }

    /// @dev Babylonian floor-sqrt. Runs once per launch, so a compact loop beats a
    /// bit-seeded unrolled version that would cost bytecode we need for EIP-170 headroom.
    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = (x >> 1) + 1;
        while (y < z) {
            z = y;
            y = (x / y + y) >> 1;
        }
    }

    function _alignDown(int24 tick, int24 spacing) internal pure returns (int24) {
        int24 r = tick % spacing;
        if (r < 0) r += spacing;
        return tick - r;
    }

    function _alignUp(int24 tick, int24 spacing) internal pure returns (int24) {
        return _alignDown(tick, spacing) + (tick % spacing == 0 ? int24(0) : spacing);
    }
}
