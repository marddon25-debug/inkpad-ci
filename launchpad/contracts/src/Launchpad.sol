// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {LaunchToken} from "./LaunchToken.sol";
import {LaunchTokenDeployer} from "./lib/LaunchTokenDeployer.sol";
import {PadLaunchArm} from "./lib/PadLaunchArm.sol";
import {PadRulesKit} from "./lib/PadRulesKit.sol";
import {TimelockLocker} from "./TimelockLocker.sol";
import {RewardsVault} from "./RewardsVault.sol";
import {PoolSnapper} from "./PoolSnapper.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3MintCallback} from "./interfaces/IUniswapV3.sol";

/// The pad calls its OWN router for the atomic V3LP opening buy. Declared here rather than
/// imported so the pad keeps no build dependency on the router - the wiring is `setRouter`,
/// an address, exactly as before.
interface ILaunchRouterBuy {
    function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline)
        external
        returns (uint256 tokensOut);
    /// pad v3.2: on a Uniswap-v4 chain the router IS the PadV4Venue, which opens direct launches.
    function openDirect(address token, address quote, uint256 quoteAmt) external returns (address marker);
    function poolManager() external view returns (address);
}

interface IVaultFactory {
    function create(address token, address quote, address launchpad, address owner, address creator, address marketing, uint16 holdersBps, uint16 marketingBps) external returns (address);
}

/// @dev The v2 graduation venue (`CurveGraduator`). An interface rather than an import: this
/// contract is the one with no bytes to spare, the graduator is wired at runtime rather than
/// deployed from here, and an interface compiles to nothing.
interface ICurveGraduator {
    function pad() external view returns (address);
    /// Does the graduator's own mint lattice reduce to this (quote : token) ratio? The one
    /// part of its wiring it cannot read off this pad, hence the one part `setGraduator` has
    /// to check rather than assume. Asked of the graduator rather than computed here so the
    /// arithmetic lands in the contract with 18KB spare instead of the one with 1KB.
    function agreesWithRatio(uint256 quoteSide, uint256 tokenSide) external view returns (bool);
    function claimPair(address token) external returns (address pair);
    /// Migrate, and REPORT rather than revert. `ok == false` means the migration did not
    /// happen and the graduator has handed both legs back to this contract untouched - see
    /// `_graduateV2` for why that distinction is the whole of F2's fix.
    function graduate(address token, address pair, uint160 gradSqrt, address creator, uint64 unlockTime)
        external
        returns (bool ok, uint256 quoteUsed, uint256 tokenUsed);
}

/// @title Launchpad
/// @notice A Noxa-style token launchpad with TWO launch mechanics, selectable
/// per launch:
///
///  • V3LP  - deploy the ERC-20 and immediately seed a Uniswap v3 pool
///            SINGLE-SIDED (only the token, zero base). The LP is minted to the
///            TimelockLocker (fees claimable; principal owner-withdrawable only after
///            the >=90-day timelock - use BURN for a permanently-renounced LP). Tradeable on a real DEX from
///            block one; "graduation" is just a milestone marker. (Noxa model.)
///
///  • CURVE - pump.fun-style bonding curve on virtual reserves. Buyers trade
///            against the curve until it hits the graduation target, at which
///            point the collected base + the reserved LP supply seed a locked
///            two-sided v3 pool (the classic migration).
///
/// The base asset is a configurable **18-decimal** ERC-20, normally wrapped native.
/// A chain may use a stablecoin as native gas, but its 6-decimal ERC-20 representation
/// cannot be the curve base: the constructor enforces the scale used by the curve and
/// graduation math. The V3 factory address is injected rather than hard-coded.
contract Launchpad is ReentrancyGuard, IUniswapV3MintCallback {
    using SafeERC20 for IERC20;

    enum Mode {
        V3LP,
        CURVE
    }

    enum Category {
        MEME, // tax capped at 2%
        UTILITY // tax capped at 6%
    }

    enum LpMode {
        LOCK, // LP -> TimelockLocker (fees claimable; principal owner-withdrawable after >=90d)
        BURN // LP -> dead address (nobody can ever touch it, fees included)
    }

    struct Launch {
        address creator;
        Mode mode;
        Category category;
        LpMode lpMode;
        address quote; // the LP pairing asset (base by default; USDC/USDT for V3LP)
        uint16 baseTaxBps; // steady creator tax (buy: token-level; sell: router/curve-level)
        uint16 launchTaxBps; // elevated anti-snipe tax at launch, decays to base
        uint32 launchTaxDuration; // TIME axis: seconds the launch tax decays over
        uint32 lockDuration; // requested LP lock (floored to MIN_LOCK); LOCK mode only
        uint64 unlockTime; // when the timelocked LP becomes owner-withdrawable (0 = n/a)
        bool graduated;
        // THE GRADUATION VENUE, and it is the graduator's ADDRESS rather than a flag saying
        // "v2". Non-zero means this curve migrates into that contract's Uniswap-v2 /
        // PancakeSwap pair; zero means the v3 pool it claimed at launch.
        //
        // Storing the address is the difference between a venue that is recorded and one that
        // is merely re-derived. The pad's `graduator` is an admin setter whose whole job is to
        // steer NEW launches, so reading it at graduation would mean unwiring it - the ordinary
        // way to move a chain back to v3 - permanently bricked every curve already mid-flight:
        // its pair was claimed, its buyers are in, and there is now nothing to hand the legs
        // to. Pinned here, the setter cannot reach a launch that has already opened, in either
        // direction. Packs beside `graduated` at no cost in slots (`pool` moves down one).
        address gradVenue;
        address pool; // set at launch (V3LP, and CURVE for both venues)
        int24 tickLower;
        int24 tickUpper;
        uint160 gradSqrt; // deterministic graduation price captured at launch (CURVE only)
        // THE GRADUATION TARGET, per launch, and it is `4 x` the virtual base the curve OPENED
        // with - so the default curve (2 ether) keeps GRAD_BASE_TARGET's 8 ether and a custom
        // one (`launchCurve`) keeps the same SHAPE at its own scale: the curve sells out its
        // CURVE_SUPPLY exactly as realBase reaches this, and gradSqrt is priced off it. Written
        // once at launch and never again, so the opening virtual base is `gradTarget / 4`.
        // uint96 because MAX_CURVE_VIRTUAL_BASE x 4 = 8e26 sits far under 2^96 (7.9e28), which
        // packs it beside `gradSqrt` in the slot that field was already using - zero new slots.
        uint96 gradTarget;
        // curve state (unused for V3LP)
        uint256 virtualBase;
        uint256 virtualToken;
        uint256 realBase; // base collected on the curve
        uint256 tokensSold; // tokens ever bought off the curve (sells do not reduce it, 2026-10-29)
        uint64 createdAt;
        uint32 maxBuyWindow; // anti-snipe: per-tx buy cap window (secs from createdAt; 0 = off)
        uint128 maxBuyTokens; // anti-snipe: per-tx buy cap in tokens (0 = off)
    }

    // ---- fixed tokenomics (per launch) ----
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether; // 1e9, 18 decimals
    uint256 internal constant CURVE_SUPPLY = 800_000_000 ether; // sold along the curve
    /// THE GRADUATION POOL'S TOKEN SIDE: TOTAL - CURVE - the 1% maximum platform cut (pad v3.2, owner decision
    /// 2026-10-17). Every launch hands `PlatformSupply.platformSupplyBps` (<= 1%) of TOTAL supply to the
    /// platform before the curve or the pool (`PadLaunchArm.arm`). The curve is untouched - it still sells
    /// exactly CURVE_SUPPLY and graduates at the same `gradTarget` - and the pool opens at gradTarget : 190M,
    /// i.e. ALL of the raise against what is left, so no quote is stranded and the opening pool price
    /// (gradSqrt) is 200/190 of v3.1's: still under the curve's last marginal price (5vb : 200M), so the
    /// curve -> pool step stays a step DOWN for the last buyer, as before. Since 2026-10-29 the cut (0.5% by
    /// default) is PAID at launch and counted as already sold: the curve still ends at CURVE_END_VTOKEN, so
    /// it never sells into these 190M, and a sold-back cut only ever lowers what the pool gets (venue dust
    /// rule); sells are paid from realBase only, which makes k grow, never shrink, so the last curve price
    /// stays at or above 5vb : 200M and the pool can never open above it. A launch stamped below 1% holds a
    /// few more tokens at graduation than this ratio takes; the venue BURNS that surplus (CurveGraduator's
    /// residue rule, PadV4Venue's dust rule, `_sink` on v3) - never paid to anyone.
    uint256 internal constant GRAD_LP_SUPPLY = 190_000_000 ether; // reserved for the graduation pool
    uint256 internal constant CURVE_VIRTUAL_BASE = 2 ether; // initial virtual base reserve
    uint256 internal constant CURVE_VIRTUAL_TOKEN = 1_000_000_000 ether; // initial virtual token reserve
    /// The virtual token reserve at which the curve is sold out (200M): graduation and the last-buy clamp.
    uint256 internal constant CURVE_END_VTOKEN = CURVE_VIRTUAL_TOKEN - CURVE_SUPPLY;
    uint256 public constant GRAD_BASE_TARGET = 8 ether; // DEFAULT graduation target (`launch`); per launch: Launch.gradTarget

    /// @notice Ceiling on a creator-chosen starting virtual base (`launchCurve`), in wei of base.
    ///
    /// ── WHY THIS NUMBER, AND WHAT IT IS UNDER ──────────────────────────────────────────
    /// A custom curve is the default curve scaled by `s = virtualBase / 2 ether`: k, every
    /// reserve, the raise and the graduation target all multiply by s while the TOKEN side
    /// (CURVE_SUPPLY, GRAD_LP_SUPPLY, the virtual token reserve) does not move. So the bound
    /// is whichever of these breaks first as virtualBase grows, with G = 4 x virtualBase:
    ///   • Launch.gradTarget is uint96:            G < 2^96 ~ 7.9e28   -> virtualBase < 1.98e28
    ///   • v3 graduation, full-range mint at G : GRAD_LP_SUPPLY needs L = sqrt(G x 2e26) under
    ///     the pool's maxLiquidityPerTick, smallest at the 0.25% tier's spacing 50 (~9.6e33;
    ///     pickVenue only ever walks UP in fee, so no narrower spacing is reachable)
    ///                                                                  -> virtualBase < 1.1e41
    ///   • v2 graduation, pair reserves are uint112: G < 5.2e33          -> virtualBase < 1.3e33
    ///     (its first mint's sqrt(dQ x dT) = sqrt(G x 2e26) in a u256 only binds at 1.4e50)
    ///   • curve k = virtualBase x CURVE_VIRTUAL_TOKEN (1e27) inside a u256
    ///                                                                  -> virtualBase < 1.1e50
    ///   • gradSqrt: G / 2e26 must sit inside TickMath's 2^+-128 price range, and inside the
    ///     encoder's exact (mulDiv) branch, ratio <= 2^64, in BOTH token orders - the v2
    ///     graduator re-encodes its reserves and must land on the same number. G/2e26 <= 2^64
    ///     holds to G ~ 3.7e45; 2e26/G <= 2^64 is what the constructor's 1 gwei floor-of-the-
    ///     floor buys (it needs G >= 1.1e7 wei).
    ///   • THE ONE THAT BINDS - the curve's own rounding. `_curveBuy` floors `k / newVBase`, which
    ///     drops less than `newVBase` from k (in the buyer's favour, by under one token-wei);
    ///     `_curveSell` ceils `k / newVToken` with newVToken <= CURVE_VIRTUAL_TOKEN = 1e27. While
    ///     the virtual base stays <= 1e27, one buy's loss is under one unit of that divisor, so
    ///     selling everything back lands the virtual base EXACTLY on where it opened: zero real
    ///     base left, and no `CBase` for the last seller. The virtual base peaks at 5 x
    ///     virtualBase (the sell-out point, where the curve graduates), so 5 x virtualBase <= 1e27
    ///                                                                  -> virtualBase <= 2e26
    ///     Above it a single large buy can leave the curve a wei short of its last seller.
    /// So the ceiling is 2e26 = 200M whole units of the base: ~$5M of virtual depth on a $0.025
    /// native and ~$5e11 on ETH, 5,000x a ~$1,000 floor on the cheapest base the pad targets.
    /// Everything else above has 2+ orders of magnitude to spare at that value, and the snap
    /// budgets are fractions of the launch's own legs (SNAP_CAP_BPS of the raise,
    /// SNAP_CAP_TOKENS of supply), so they scale with it and stay far inside int256.
    uint256 public constant MAX_CURVE_VIRTUAL_BASE = 200_000_000 ether;

    // How much of a launch's OWN money the graduation snap may spend buying its price back
    // (see _graduate and PoolSnapper.pickVenue). This number is not a deterrent and must not be read
    // as one: it is the size of a forced fill, and it is the ONLY thing standing between
    // the LP and a griefer who parks a stack one tick under gradSqrt. That stack is filled
    // AT gradSqrt with zero slippage, while the same stack sold into the pool we are about
    // to mint (GRAD_LP_SUPPLY token : the launch's gradTarget base) walks the price down as it
    // goes. The gap between those two prices is the theft, it lands on the holders whose
    // LP ends thinner, and with b = SNAP_CAP_BPS/10000 it is
    //     b^2/(1+b) of the raise
    // because a cap of b*gradTarget buys b*GRAD_LP_SUPPLY tokens at the flat price
    // while the pool would only have paid Q*X/(T+X) for them. QUADRATIC, so this knob is
    // worth far more than it looks: at 2500 the A/B measured 0.3802 base of an 8-base raise
    // (4.75%), at 300 it measures 0.0065 (0.08%), and the worst case sits exactly at the
    // cap - park a wei more and the fill does not happen at all.
    // What stops the cap from going to zero is that a griefer only has to out-park it to
    // make a venue unusable. That is answered by having several venues to graduate into
    // (PoolSnapper.pickVenue) instead of by a fatter budget - a fat budget pays the
    // attacker, a second venue does not.
    uint256 internal constant SNAP_CAP_BPS = 300;
    // The value-equal cap on the token side, so the bound is the same trade either way
    // round: at gradSqrt the reserved LP supply and the graduation target ARE each other.
    uint256 internal constant SNAP_CAP_TOKENS = (GRAD_LP_SUPPLY * SNAP_CAP_BPS) / 10000;

    // reference reserves that set the V3LP starting price (1 base : 1e9 token => ~1e-9 base/token)
    uint256 private constant REF_BASE = 1;
    uint256 private constant REF_TOKEN = 1_000_000_000;

    /// THE OPENING MARKET CAP, in opening-cap UNITS of the pairing asset: one whole unit unless the
    /// admin set another with `setQuoteUnit` (5_000 = 5,000 USDC; with WETH's unit at 0.001, 5 WETH).
    ///
    /// The old encoding opened every pool at ~1e-9 quote per token, which with a 1e9 supply
    /// is a fully-diluted cap of about ONE unit of the quote. Measured on Arc mainnet: a
    /// launch opened at $2.23 and 1 USDC bought 44.9% of the supply. That is not a market.
    /// pump.fun opens near $4-5k and graduates around $69k; 5,000 is that shape.
    uint256 public constant DEFAULT_OPEN_MCAP = 5_000;
    /// Bounds on a creator-chosen cap. The floor is what stops a relaunch of the bug above;
    /// the ceiling stops a cap so high the single-sided range cannot be priced.
    uint256 public constant MIN_OPEN_MCAP = 100;
    uint256 public constant MAX_OPEN_MCAP = 10_000_000;
    /// An allowlist may not outlast this - a market that cannot open is not a launch.
    uint32 public constant MAX_ALLOWLIST_WINDOW = 1 hours;

    /// Set by `launchAt` immediately before `_doLaunch` and cleared immediately after, so the
    /// launch path reads them without `LaunchParams` changing shape. A struct field would be
    /// cleaner but would break every client, test and ABI that builds one - for a value used
    /// exactly once, inside one transaction, that trade is not worth it.
    uint256 private _pendingMcap;
    uint32 private _pendingAllowlist;
    /// The same device for `launchCurve`'s starting virtual base: set by the two custom entry
    /// points (already bounds-checked, so never 0 there) and CONSUMED - read and zeroed - by
    /// the curve branch of `_doLaunch`, the only place that reads it. Zero means the default
    /// 2-ether curve. A slot rather than a `_doLaunch` argument for a measured reason: with a
    /// non-constant argument the IR optimizer specialised the whole launch body per caller and
    /// the pad grew 6.6KB past EIP-170. Packs beside `_pendingAllowlist`.
    uint96 private _pendingVBase;

    // The v3 fee tier this pad opens its pools on, CHOSEN from the factory at construction:
    // Uniswap v3 enables 3000 (0.3%), PancakeSwap v3 enables 2500 (0.25%) and not 3000. Immutable,
    // so one deployed bytecode is a 0.3% pad on a Uniswap factory and a 0.25% pad on a Pancake
    // factory with no constructor argument to get wrong. Tick spacing is never assumed off this -
    // it is always read from the pool (see PoolSnapper) - so the switch is safe.
    uint24 public immutable FEE_TIER;

    // Custom errors (cheaper bytecode than revert strings) for the internal/less-common
    // guards. User-facing validation reverts keep human-readable strings.
    error Cfg();
    error BadFee();
    error Base18();
    error NotAdmin();
    error Zero();
    error QDec();
    error BadSplit();
    error CBase();
    error AlreadyGrad();
    error NotOurPool();
    error TaxCap();
    error LtMax();
    error LtBase();
    error LtWin();
    error LtDur();
    error BadQuote();
    error BaseOnly();
    error NotCurve();
    error NotV3LP();
    error BadMcap();
    error BadWindow();
    error NoFloor();
    error Slippage();
    error Expired();
    error MbCfg();
    error MaxBuy();
    /// @dev `armLimits` after the curve has already sold. Deliberately the SAME NAME, and
    /// therefore the same 4-byte selector, as `LaunchToken.LimitsLate`: it is the same refusal
    /// for the same reason, and a caller decoding it should not have to know which of the two
    /// contracts noticed first.
    error LimitsLate();
    /// @dev A `launchCurve` virtual base outside [MIN_CURVE_VIRTUAL_BASE, MAX_CURVE_VIRTUAL_BASE],
    /// or not a whole number of gwei.
    error BadVBase();
    error ExemptLate(); // premium-exempt adds are frozen once trading starts
    error ExemptMax(); // premium-exempt list over MAX_PREMIUM_EXEMPT

    // ---- tax caps by category (basis points) ----
    uint16 public constant MEME_TAX_CAP = 200; // 2%
    uint16 public constant UTILITY_TAX_CAP = 600; // 6%
    uint16 public constant MAX_LAUNCH_TAX = 3000; // 30% - ceiling for the V3LP token-side launch tax
    uint32 public constant MAX_LAUNCH_TAX_DURATION = 7 days; // V3LP launch tax can't outlast this
    // CURVE anti-snipe premium (owner request 2026-11-11): taken in the QUOTE (wrapped native), buy-only,
    // decaying to 0, NEVER in the token - so a sniper's surcharge is paid in BNB/ETH and nothing is dumped on
    // the chart. A higher ceiling is safe ONLY because collection is quote-side and fully disclosed; it must
    // NEVER apply to the V3LP TOKEN-side tax (a 99.9% token tax would be a honeypot), hence the separate caps.
    uint16 public constant MAX_CURVE_LAUNCH_TAX = 9990; // 99.9%
    uint32 public constant MAX_CURVE_LAUNCH_TAX_DURATION = 600; // 10 minutes, "minutes not days"
    uint16 public constant MAX_PREMIUM_EXEMPT = 500; // cap on the anti-snipe premium-exempt wallet list
    uint32 public constant MAX_MAXBUY_WINDOW = 1 days; // anti-snipe per-tx buy cap can't outlast this
    uint16 internal constant MIN_MAXBUY_BPS = 10; // buy cap floor 0.1% of supply (avoid a brick)
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    // ---- config ----
    IUniswapV3Factory public immutable factory;
    IERC20 public immutable base; // wrapped-native / USDC base asset
    TimelockLocker public immutable locker;
    uint256 public constant MIN_LOCK = 90 days; // matches TimelockLocker floor
    address public immutable feeRecipient;

    /// @notice False on a pad whose base is not 18-dp (a stablecoin-gas chain such as Arc,
    /// which pairs against 6-dp USDC). Such a pad is V3LP-ONLY: `_doLaunch` refuses
    /// `Mode.CURVE`, because the curve's virtual reserves and graduation target are `ether`
    /// literals. Public so the app can gate the mode picker on the chain's own answer rather
    /// than a hardcoded per-chain list that can drift from the deployment.
    bool public immutable BASE_IS_18;

    /// @notice Floor on a creator-chosen starting virtual base (`launchCurve`), in wei of base.
    /// A constructor argument rather than a constant because the base is the chain's wrapped
    /// native and "2 ether" is ~$5,000 of virtual depth on Ethereum and ~$0.05 on Monad: the
    /// deploy passes roughly $1,000 of THIS chain's base (the Sui pad's `create_custom` floor,
    /// 950 SUI, is the same idea). It binds ONLY the custom entry points - `launch` and
    /// `launchAndBuy` keep opening at the 2-ether default whatever this says, so an existing
    /// integration (PresaleVault included) is byte-for-byte unchanged.
    uint256 public immutable MIN_CURVE_VIRTUAL_BASE;

    /// @notice Hard ceiling on the platform fee, curve AND venue, for the life of the pad: 6%
    /// (pad v3.2, 2026-10-16). Mirrors `LaunchToken.MAX_PLATFORM_FEE_BPS`, which is where it is
    /// also enforced - the token is the authority, this is the early, named failure.
    uint16 public constant MAX_TRADE_FEE_BPS = 600;
    uint16 public constant MAX_TOKEN_FEE_BPS = 600;
    /// @notice Ceiling on the buy-COUNT anti-snipe window, in buys.
    uint32 public constant MAX_LAUNCH_COUNT = 500;

    /// @notice PAD v3.2: ONE PLATFORM FEE PER LAUNCH, IN EVERY STAGE. The rate stamped into
    /// every new `LaunchToken` (`setPolicy`), in bps, 0..6%. The CURVE charges the token's own
    /// `platformFeeBps()` at trade time and the graduated v2 pair charges the same slot on the
    /// token's transfer hook, so a trade through our app, the DEX router, an aggregator or a
    /// raw pair call pays the same platform rate. Per launch it can only go DOWN, and only by
    /// the admin (`LaunchToken.lowerPlatformFee`); there is no pad-level fee read at trade time
    /// any more, so nothing here can move the fee under a live launch.
    ///
    /// ── SETTABLE IN BOTH DIRECTIONS, WITHIN `MAX_TOKEN_FEE_BPS`, AND THAT IS SAFE ───────
    /// Because it is not read at trade time. `_deployToken` copies it into the token with
    /// `setPolicy`, which is one-shot, so the number a token charges is fixed for that token's
    /// entire life at the instant it is created. Moving this value moves what FUTURE launches
    /// are stamped with and cannot touch a single existing holder - which is exactly the
    /// property `V2Launcher.platformFeeBps` has, and it is asserted rather than asserted-about
    /// in `test/FeesAndCaps.t.sol`.
    uint16 public tokenFeeBps;

    /// @notice The buy-COUNT anti-snipe window stamped into every new `LaunchToken`, in buys.
    ///
    /// SHIPS AT 0, i.e. OFF, and the reason is in `LaunchToken.currentTaxBps`: a count axis is
    /// the weakest of the three, because a sniper who would have sent one order sends fifty
    /// dust orders instead and retires the whole premium for the gas. It exists so a launch can
    /// run it ALONGSIDE the time and sales axes, where taking the maximum means it can only
    /// hold the premium up for longer. Turning it on is therefore a deliberate act.
    uint32 public launchCountWindow;
    uint256 public immutable creationFee; // flat base fee to launch (0 allowed)
    address public immutable vaultFactory; // deploys per-token RewardsVaults
    // Sqrt-price encoding + the graduation price snap-back. Deployed from the constructor
    // so its code lands in our INITCODE, not our runtime, and so no deploy script has to
    // learn a new argument. It is trustless (no funds, no privileges), so nothing about
    // this wiring needs to be verified by callers.
    PoolSnapper public immutable snapper;

    address public admin; // can set the router
    /// pad v3.2: V3LP launches and the v3 curve venue are refused (see `setV3lpOff`).
    bool public v3lpOff;
    address public router; // exempted from token tax so v3 sells don't break
    /// The v2 graduation venue, or zero for the v3 one. See `setGraduator`.
    address public graduator;
    /// pad v3.2: the `PlatformSupply` vault (1% of every launch's supply, stamped + held until graduation).
    address public platformSupply;

    mapping(address => Launch) internal launches; // token => Launch (read via getLaunch)
    mapping(address => bool) public isOurPool; // pools we seeded (mint-callback guard)
    mapping(address => bool) public quoteAllowed; // assets a V3LP launch may pair against
    /// Raw quote amount ONE opening-cap unit stands for, per pairing asset. 0 = unset, which
    /// means one WHOLE unit (10**decimals) - the original encoding, right for a dollar stable.
    /// See `mcapUnitOf`. Why it exists: MIN/MAX_OPEN_MCAP are counts of units, and a count of
    /// whole units only means the same money when the unit is worth about a dollar. Measured
    /// 2026-09-25: 100 whole WETH is a $268,800 floor, 100 whole MON is $2.58.
    mapping(address => uint256) public mcapUnit;
    mapping(address => address) public vaultOf; // token => RewardsVault (0 = no fee split)
    // CURVE anti-snipe premium EXEMPTION: wallets the creator lets buy WITHOUT the premium during the window.
    // Fixed at launch (adds frozen once trading starts, tokensSold > 0); shrink-only after; capped. This is the
    // tax-exemption whitelist (owner request 2026-11-11), distinct from the V3LP-only buy-gate allowlist.
    mapping(address => mapping(address => bool)) public premiumExempt; // token => wallet => exempt
    mapping(address => uint16) public premiumExemptCount; // token => count (<= MAX_PREMIUM_EXEMPT)
    address[] public allTokens;

    event QuoteUnitSet(address indexed quote, uint256 unit);
    event Launched(
        address indexed token,
        address indexed creator,
        Mode mode,
        address pool,
        string name,
        string symbol,
        string metadataURI,
        uint256 totalSupply,
        uint64 timestamp
    );
    event CurveTrade(
        address indexed token,
        address indexed trader,
        bool isBuy,
        uint256 baseAmount,
        uint256 tokenAmount,
        uint256 virtualBase,
        uint256 virtualToken,
        uint256 tokensSold,
        uint64 timestamp
    );
    event Graduated(address indexed token, address pool, uint256 baseIntoLp, uint256 tokensIntoLp, uint64 timestamp);
    /// @notice The curve hit its target and the migration DID NOT HAPPEN. Nothing was lost:
    /// both legs are back here, the launch is still un-graduated, and the next `graduate` or
    /// the next buy tries again. Emitted rather than reverted so the buyer whose trade
    /// happened to be the one that filled the curve keeps their tokens (see `_graduateV2`).
    /// The venue that refused is `poolOf(token)`, which is why it is not repeated here - this
    /// contract has a few hundred bytes of EIP-170 headroom and an event argument is not free.
    event GraduationDeferred(address indexed token, uint64 timestamp);
    /// @notice A curve opened at a CREATOR-CHOSEN starting virtual base (`launchCurve` /
    /// `launchCurveAndBuy`), emitted in the launch transaction just BEFORE `Launched` (the
    /// curve is configured before the launch is announced). Default launches do not emit it:
    /// their curve is the published 2 ether / 8 ether one, so an indexer that sees no
    /// `CurveConfigured` for a CURVE launch reads exactly those numbers.
    event CurveConfigured(address indexed token, uint256 virtualBase, uint256 gradTarget);

    constructor(
        address factory_,
        address base_,
        address feeRecipient_,
        uint16 tradeFeeBps_,
        uint256 creationFee_,
        uint16 creatorLpFeeBps_,
        address vaultFactory_,
        uint256 minCurveVirtualBase_
    ) {
        // `feeRecipient_` joined this check when the platform fee moved onto the TOKEN. It is
        // now stamped into every launch by `setPolicy`, which refuses address(0) - so a pad
        // built without one would deploy fine and then revert every single `launch()`. Caught
        // here, where a revert is a deploy that did not happen and costs nobody anything.
        if (!(factory_ != address(0) && base_ != address(0) && vaultFactory_ != address(0) && feeRecipient_ != address(0)))
        {
            revert Cfg();
        }
        // pad v3.2: `tradeFeeBps_` is the platform rate the first launches are stamped with
        // (curve and venue alike), 0..6%.
        if (!(tradeFeeBps_ <= MAX_TRADE_FEE_BPS)) revert BadFee();
        // THE CUSTOM-CURVE FLOOR. Required non-zero (the deploy scripts take it from a required
        // env var with no default), and at least 1 gwei: below ~1.1e7 wei of graduation target
        // the gradSqrt encoding leaves its exact branch (see MAX_CURVE_VIRTUAL_BASE), and a
        // "$1,000 floor" that small would mean a base worth over $1e12 a unit. At most the
        // ceiling, or no custom launch could ever pass both bounds; and a whole number of gwei,
        // like every value `_customVBase` accepts, so the floor itself is always launchable.
        // Initcode only: free here.
        if (
            !(
                minCurveVirtualBase_ >= 1 gwei && minCurveVirtualBase_ <= MAX_CURVE_VIRTUAL_BASE
                    && minCurveVirtualBase_ % 1 gwei == 0
            )
        ) revert Cfg();
        MIN_CURVE_VIRTUAL_BASE = minCurveVirtualBase_;
        // THE CURVE IS 18-DP BOUND; V3LP IS NOT. `CURVE_VIRTUAL_BASE`, `CURVE_VIRTUAL_TOKEN`,
        // `CURVE_SUPPLY` and `GRAD_BASE_TARGET` are `ether` literals, and every one of them is
        // read inside the CURVE branch of `_doLaunch` (and `_curveBuy` / `graduate`). The V3LP
        // branch touches none of them: `_setupV3LP` prices the pool through
        // `10 ** (27 - quote.decimals())`, which is exactly the decimal-agnostic form already
        // used for every allowed quote (see `setQuote`, which admits any quote up to 27 dp).
        //
        // So refusing the whole DEPLOYMENT over the base's decimals was too blunt. It locked
        // the pad out of stablecoin-gas chains - Arc pairs against 6-dp USDC and is the case
        // that forced this - even though the venue those chains actually want (v3) has no
        // 18-dp assumption anywhere in it. A pad on such a base is deployed V3LP-ONLY, and
        // `_doLaunch` refuses `Mode.CURVE` on it rather than shipping unreachable graduation
        // math. The ceiling matches `setQuote`'s: above 27 dp the price scalar underflows.
        uint8 baseDec = IERC20Metadata(base_).decimals();
        if (!(baseDec <= 27)) revert Base18();
        BASE_IS_18 = baseDec == 18;
        // THE V3 VENUE HAS TO EXIST ON THE FACTORY WE WERE HANDED. `FEE_TIER` is a constant
        // 3000 and `createPool` reverts on a tier the factory never enabled, so a pad pointed
        // at a factory without it can open NO pool at all: every V3LP launch reverts, and so
        // does every CURVE launch that is not steered to a v2 graduator. That is not
        // hypothetical - PancakeSwap v3 enables 100/500/2500/10000 and NOT 3000, so a BSC
        // deployment that reaches for "the v3 factory on this chain" and finds Pancake's
        // ships a pad whose v3 half is dead on arrival, and whose `setGraduator(0)` is an
        // outage rather than the rollback its doc promises.
        //
        // Checked HERE rather than at the first launch because this is the last moment at
        // which the answer costs nobody anything: a constructor revert is a deploy that did
        // not happen. It is free in bytecode terms too - constructor code lives in the
        // initcode, not in the runtime the EIP-170 limit measures - which is why the pad can
        // afford it while it cannot afford the same check on a hot path.
        IUniswapV3Factory f = IUniswapV3Factory(factory_);
        // Pick the tier the handed factory actually enables - 0.3% on Uniswap, 0.25% on a
        // PancakeSwap-family factory that never enabled 0.3%. Neither existing means this factory
        // can open no pool for us at all, so the pad must not be born; the revert is free here
        // (constructor initcode is not measured by EIP-170).
        if (f.feeAmountTickSpacing(3000) != 0) {
            FEE_TIER = 3000;
        } else if (f.feeAmountTickSpacing(2500) != 0) {
            FEE_TIER = 2500;
        } else {
            revert Cfg();
        }
        factory = f;
        base = IERC20(base_);
        feeRecipient = feeRecipient_;
        tokenFeeBps = tradeFeeBps_;
        creationFee = creationFee_;
        vaultFactory = vaultFactory_;
        // THE PAD'S THREE CHILDREN come from one internal hook, so a chain whose block cannot hold this whole
        // constructor (DogeOS: 10M gas a block, and this CREATE needs ~10.7M) can build them in a second
        // transaction instead (`split/LaunchpadSplit`). On THIS contract the hook creates them right here,
        // in the order it always did (snapper, locker, vault): same CREATE nonces, same addresses.
        (PoolSnapper snapper_, TimelockLocker locker_, address supply_) = _children(feeRecipient_, creatorLpFeeBps_);
        snapper = snapper_;
        // Granted once, here, so it costs no runtime bytes and can never hit an
        // approve-race on a non-standard base. It is plumbing, not the bound: the snapper
        // only pulls while executing a snap WE started, and only up to the per-snap budget
        // we hand it, which is a fraction of the single graduating launch's own base.
        base.approve(address(snapper), type(uint256).max);
        admin = msg.sender;
        // Seeded for the UI's quote picker only. `launch` short-circuits the allowlist for
        // the base rather than trusting this flag, because an admin flipping it off would
        // otherwise brick every launch (see the BadQuote check).
        quoteAllowed[base_] = true;
        // The deployer becomes the platform owner (custodies timelocked LP + can
        // transfer platform ownership via the locker's 2-step Ownable flow).
        locker = locker_;
        platformSupply = supply_;
    }

    /// @dev The pad's snapper, LP locker and `PlatformSupply`, created by the constructor. Constructor-only:
    /// nothing in the runtime reaches it, so its creation code stays in the initcode. `LaunchpadSplit`
    /// overrides it to name the addresses its second transaction will create them at.
    function _children(address feeRecipient_, uint16 creatorLpFeeBps_)
        internal
        virtual
        returns (PoolSnapper s, TimelockLocker l, address supply)
    {
        s = new PoolSnapper();
        l = new TimelockLocker(address(this), feeRecipient_, creatorLpFeeBps_, msg.sender);
        supply = PadLaunchArm.deployVault();
    }

    /// @notice Wire the router so launched tokens exempt it from transfer tax
    /// (keeps v3 sells working). Set once by the deployer after the router ships.
    function setRouter(address r) external {
        if (!(msg.sender == admin)) revert NotAdmin();
        router = r;
    }

    /// @notice The platform rate a launch opened NOW is stamped with (kept under its v3.1 name
    /// for `LaunchRouter`, `PresaleVault` and the bundler). Not read at trade time.
    function tradeFeeBps() external view returns (uint16) {
        return tokenFeeBps;
    }

    /// @notice PAD v3.2: switch the V3LP mode (and the v3 curve venue) OFF, for good. A
    /// Uniswap-v3 pool cannot charge the platform fee on a SELL on any route (the pool reverts
    /// on a short-paid input), so a v3.2 pad refuses every launch whose pool stage would leak
    /// it. One-way: there is no switching it back on.
    function setV3lpOff() external {
        if (!(msg.sender == admin)) revert NotAdmin();
        v3lpOff = true;
    }

    /// @notice Set the TOKEN-LEVEL platform fee that future launches are stamped with.
    ///
    /// @dev Free to move in either direction inside `MAX_TOKEN_FEE_BPS`, and the thing that
    /// makes that safe is not this function, it is `LaunchToken.setPolicy` being one-shot: the
    /// value is copied into a token at birth and frozen there, so this setter cannot reach a
    /// token that already exists, let alone a holder of one. Same shape and same guarantee as
    /// `V2Launcher.setPlatformFeeBps` over `V2LaunchToken.platformFeeBps`.
    function setTokenFeeBps(uint16 v) external {
        if (!(msg.sender == admin)) revert NotAdmin();
        if (!(v <= MAX_TOKEN_FEE_BPS)) revert BadFee();
        tokenFeeBps = v;
    }

    /// @notice Set the buy-COUNT anti-snipe window future launches are stamped with (0 = off).
    /// @dev Same freeze-at-birth argument as `setTokenFeeBps`.
    function setLaunchCountWindow(uint32 v) external {
        if (!(msg.sender == admin)) revert NotAdmin();
        if (!(v <= MAX_LAUNCH_COUNT)) revert Cfg();
        launchCountWindow = v;
    }

    /// @notice Wire the v2 graduation venue (a `CurveGraduator`), or unwire it with zero.
    ///
    /// A curve launched while this is set records V2 as ITS venue and migrates into a
    /// Uniswap-v2 / PancakeSwap pair at graduation; one launched before it keeps the v3 pool
    /// it already claimed. The venue is written per launch and never re-read, so this setter
    /// steers NEW launches and can never move liquidity a live curve's buyers bought into.
    ///
    /// ── WHAT UNWIRING ACTUALLY MEANS, AND WHAT MAKES IT SAFE ────────────────────────────
    /// Passing zero sends NEW launches back to `factory` at `FEE_TIER`. That is a rollback
    /// only if that pool can be opened, and an earlier version of this comment called it "the
    /// ordinary way to steer a chain back to v3" without saying so - which on BNB Chain was
    /// wrong in the specific way that matters. `FEE_TIER` is 3000; PancakeSwap v3 enables
    /// 100/500/2500/10000 and not 3000, so a pad constructed against PANCAKE's v3 factory has
    /// no v3 to go back to, and unwiring there is an outage rather than a rollback: both
    /// CURVE and V3LP launches revert inside `createPool`.
    ///
    /// That is now impossible rather than merely documented. The constructor refuses a
    /// factory that does not enable `FEE_TIER`, so on any pad that exists at all the v3
    /// venue is openable and unwiring really is a rollback. On BSC that means deploying
    /// against the UNISWAP v3 factory (0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7, which does
    /// enable 3000/60 - `DeployBSC.check()` proves it on chain), not Pancake's.
    ///
    /// @dev Deployment config rather than a `LaunchParams` field on purpose. Which venue a
    /// graduated token belongs in is a property of the CHAIN, not of a creator's taste: on BNB
    /// Chain PancakeSwap holds the routing and essentially all the liquidity, so a v3
    /// graduation there lands the token where nobody trades. Keeping it off the launch
    /// calldata also leaves every existing caller of `launch` - PresaleVault included -
    /// byte-for-byte unchanged.
    ///
    /// The first check is that the graduator names THIS pad. It reads its quote and its
    /// sqrt-price encoder off the pad it names, so that single agreement is what makes those
    /// two self-consistent.
    ///
    /// The second is the one that agreement does NOT cover, and it is checked here because
    /// the alternative is finding out at somebody's graduation. A graduator's mint lattice
    /// comes from (GRAD_BASE_TARGET : GRAD_LP_SUPPLY), and only the first of those is readable
    /// off this pad - the reserved LP supply is `internal`, so it is a CONSTRUCTOR ARGUMENT,
    /// and a constructor argument is a thing a deploy script can get wrong. Wrong by any
    /// factor at all and the graduator is still perfectly self-consistent: it claims pairs,
    /// launches open under it, buyers fill the curve, and then the first graduation mints at a
    /// price the launch never published, fails the deterministic-price assertion, and reverts.
    /// Every graduation after it does the same, for ever, with nothing minted and every buyer
    /// already in. Nothing about that is recoverable by re-wiring afterwards, because the venue
    /// is pinned per launch at the moment the launch opened.
    ///
    /// So the graduator is handed this pad's own ratio and asked whether its lattice reduces to
    /// it. The arithmetic lives over there (`CurveGraduator.agreesWithRatio`) for the reason
    /// everything else does: this contract has no bytes and that one has 18KB.
    ///
    /// The DEFAULT ratio is the right one to ask about even with custom curves live. What the
    /// check proves is the graduator's `GRAD_LP_SUPPLY` argument, and that is the token side of
    /// EVERY launch's ratio; the quote side of a custom launch is its own `gradTarget`, which
    /// the graduator reads per launch (`curveOf`) rather than from its constructor.
    ///
    /// WHAT NEITHER CHECK COVERS, and where the cover actually is. Both of these test the
    /// SHAPE of a graduator; neither tests its VENUE. A graduator built against a live but
    /// WRONG v2 factory - BNB Chain runs at least three Uniswap-v2 forks - passes both, and
    /// then quietly resolves pairs, opens launches and graduates them onto a DEX nobody chose,
    /// with no revert anywhere. An earlier version of this comment claimed the wrong factory
    /// "fails LOUDLY AT LAUNCH, when claimPair cannot resolve a pair"; that is only true when
    /// the wrong factory is DEAD, and the ones that get pasted into a deploy by mistake are
    /// live. The venue is therefore pinned where it costs nothing and cannot be skipped:
    /// `CurveGraduator`'s CONSTRUCTOR refuses to exist at all unless its factory is the one
    /// `canonicalV2Factory()` records for the chain (BNB Chain and its testnet today). Read
    /// that function before wiring a pad on a chain it does not cover.
    ///
    /// Neither check defends against a MALICIOUS graduator, and neither pretends to: an admin
    /// who wants to steer launches somewhere hostile can deploy a contract that lies about
    /// both. This is the check against a WRONG ONE, which is the failure that actually happens.
    function setGraduator(address g) external {
        if (!(msg.sender == admin)) revert NotAdmin();
        if (g != address(0)) PadRulesKit.validateGraduator(g, address(this), GRAD_BASE_TARGET, GRAD_LP_SUPPLY);
        graduator = g;
    }

    /// @notice Allow/deny an ERC-20 as a V3LP pairing (quote) asset (e.g. USDC/USDT).
    /// V3LP is seeded single-sided (zero quote), so decimals don't affect the seed,
    /// but the price encoding needs decimals <= 27. The exact-input router assumes the
    /// quote transfers 1:1, so the admin MUST only allowlist standard ERC-20s - a
    /// fee-on-transfer / rebasing quote would make every trade for its tokens revert
    /// (a griefing DoS, not a fund loss). The bonding curve always uses the 18-dp base.
    function setQuote(address quote, bool allowed) external {
        PadRulesKit.setQuote(quoteAllowed, admin, msg.sender, quote, allowed);
    }

    /// @notice Allow (or deny) many pairing assets in one call, each with its opening-cap unit
    /// (`units[i] == 0` keeps whole-unit pricing). A stock chain carries ~100 pairing assets and
    /// one transaction per asset is how a re-deploy ends up half-configured.
    function setQuotes(address[] calldata quotes, bool allowed, uint256[] calldata units) external {
        PadRulesKit.setQuotes(quoteAllowed, mcapUnit, admin, msg.sender, quotes, allowed, units);
    }

    /// @notice Set what one opening-cap unit is worth for `quote`, in its RAW units. 0 restores
    /// whole-unit pricing. The base asset is included: it is a pairing asset like any other.
    function setQuoteUnit(address quote, uint256 unit) external {
        PadRulesKit.setQuoteUnit(mcapUnit, admin, msg.sender, quote, unit);
    }

    /// @notice Raw quote amount one opening-cap unit stands for: the admin-set unit, or one whole
    /// unit of the asset. An opening cap of `m` prices the pool at `m * mcapUnitOf(quote)` raw
    /// quote against the whole supply.
    function mcapUnitOf(address quote) public view returns (uint256) {
        uint256 u = mcapUnit[quote];
        return u != 0 ? u : 10 ** uint256(IERC20Metadata(quote).decimals());
    }

    /// @notice The pairing asset for a launched token (base if unset / curve).
    /// The LaunchRouter reads this to route v3 swaps, so it must stay on-chain.
    function quoteOf(address token) external view returns (address) {
        address q = launches[token].quote;
        return q == address(0) ? address(base) : q;
    }

    /// @notice The pool a token actually trades on. NOT derivable from (token, quote,
    /// FEE_TIER) any more: a curve launch whose FEE_TIER pool was parked hostile at
    /// graduation migrates to a fallback tier instead of bricking (see
    /// PoolSnapper.pickVenue), so routers and indexers must resolve the address here
    /// rather than recompute it. Non-zero from launch for BOTH modes, but a curve's
    /// graduation venue is only claimed and priced until it graduates, so a caller that
    /// intends to TRADE has to pair this with a liveness test - LaunchRouter uses the
    /// token's own `pair`, which the pad sets in the same breath as this field.
    ///
    /// It is also NOT necessarily a v3 pool: a curve that recorded the v2 venue reports its
    /// Uniswap-v2 / PancakeSwap PAIR here. The two are indistinguishable by address, so read
    /// `getLaunch(token).gradV2` before treating the answer as one or the other. LaunchRouter
    /// is v3-only and simply cannot execute against a pair (v2's `swap` has a different
    /// selector), so the failure is a reverted trade rather than a mispriced one.
    function poolOf(address token) external view returns (address) {
        return launches[token].pool;
    }

    /// @notice The CurveGraduator a launch is pinned to, or zero for the v3 venue.
    ///
    /// @dev NOT the same question as `graduator`, and the difference is the one that bites: the
    /// setter reports what NEW launches will get, this reports what an existing one already
    /// got. They diverge the moment the pad is re-wired, and everything downstream of a v2
    /// launch hangs off this answer rather than that one - the pair, and the V2LpLocker holding
    /// its LP, both belong to the graduator the launch opened on.
    function gradVenueOf(address token) external view returns (address) {
        return launches[token].gradVenue;
    }

    /// @notice A curve launch's OPENING virtual base and its graduation target, both in wei of
    /// base: (2 ether, 8 ether) for a default `launch`, (v, 4v) for `launchCurve(p, v)`, and
    /// (0, 0) for a V3LP launch or an unknown token. `getLaunch(token).virtualBase` is the
    /// LIVE reserve, which moves with every trade; this is what the curve started at, and the
    /// progress bar is `getLaunch(token).realBase / gradTarget`, never against GRAD_BASE_TARGET.
    function curveOf(address token) external view returns (uint256 virtualBase, uint256 gradTarget) {
        gradTarget = launches[token].gradTarget;
        virtualBase = gradTarget / 4;
    }

    /// @notice Hand the admin role to a new key/multisig (or renounce by passing
    /// a burn address). The router is wired atomically at deploy, so this exists
    /// only for operational key rotation - it grants no power over locked LP.
    function transferAdmin(address newAdmin) external {
        if (!(msg.sender == admin)) revert NotAdmin();
        if (!(newAdmin != address(0))) revert Zero();
        admin = newAdmin;
    }


    /// @dev Tax in effect for a curve launch right now - the elevated launch tax
    /// decays linearly to base over the TIME window. (The SALES axis is metered on
    /// the token for V3LP launches; a bonding curve already price-protects early
    /// buyers, since each buy raises the price, so the curve uses the time axis.)
    function _effectiveTax(Launch storage L) internal view returns (uint256) {
        uint16 b = L.baseTaxBps;
        if (L.launchTaxDuration == 0 || L.launchTaxBps <= b) return b;
        uint256 elapsed = block.timestamp - L.createdAt;
        if (elapsed >= L.launchTaxDuration) return b;
        // Stepped "tax timer": 5% decrements over equal slices - same schedule as the
        // V3LP token's currentTaxBps, so both mechanics decay the launch tax identically.
        uint256 extra = uint256(L.launchTaxBps) - b;
        uint256 steps = (extra + 499) / 500;
        uint256 t = uint256(L.launchTaxBps) - ((elapsed * steps) / L.launchTaxDuration) * 500;
        return t > b ? t : b;
    }

    /// @dev Where curve-phase creator tax goes: the RewardsVault if the launch
    /// configured a split, else the creator directly.
    /// The creator tax's destination is the TOKEN's treasury: the creator, the RewardsVault once
    /// wired (`setDistributor`), or whoever the platform reassigned it to (`LaunchToken
    /// .setTaxReceiver`, via the locker; pad v3.1 2026-10-15). One source of truth for the token
    /// levy and the curve tax alike.
    function _taxSink(address token, Launch storage) internal view returns (address) {
        return LaunchToken(token).treasury();
    }

    // =========================================================================
    //                                LAUNCH
    // =========================================================================

    /// @notice Everything needed to launch a token, packed to keep the stack shallow.
    /// @dev category MEME (tax <=2%) or UTILITY (tax <=6%); taxBps must be <= the cap;
    ///      lpMode LOCK the LP (fees claimable) or BURN it (fully renounced).
    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        Mode mode;
        Category category;
        uint16 taxBps; // base (steady) tax
        LpMode lpMode;
        uint16 launchTaxBps; // elevated launch tax (0 = none); <= MAX_LAUNCH_TAX
        uint32 launchTaxDuration; // TIME axis: seconds it decays over (0 = none)
        address quote; // V3LP pairing asset (0 or the base itself = canonical base); else must be quoteAllowed
        uint32 lockDuration; // requested LP lock in seconds (LOCK mode; floored to MIN_LOCK)
        // Fee split of the CREATOR TAX (bps of the tax; remainder -> creator). If both
        // are 0, tax goes straight to the creator (no vault, no dividends).
        uint16 holdersBps; // -> holder dividends (paid in the quote)
        uint16 marketingBps; // -> marketing wallet
        address marketing; // marketing wallet (0 = creator)
    }

    /// @notice Create a token and kick off the chosen mechanic.
    /// @notice Launch a token (curve or V3LP). The caller becomes the creator.
    function launch(LaunchParams calldata p) external nonReentrant returns (address token) {
        return _doLaunch(p);
    }

    /// @notice Launch a CURVE token whose starting virtual liquidity the CREATOR chooses.
    ///
    /// `launch` opens every curve at 2 ether of virtual base, and the base is the chain's
    /// wrapped native - so the same curve is ~$5,000 of virtual depth on Ethereum and ~$0.05
    /// on Monad, where one dollar walks the price off a cliff. This is the same curve scaled
    /// to the creator's number: virtual base `virtualBase`, virtual token the usual 1e9, so
    /// the opening price is `virtualBase / 1e9` base per token, and the graduation target is
    /// `4 x virtualBase` (the default's 2 : 8). Because the target scales with the reserve,
    /// the curve still sells out its CURVE_SUPPLY exactly as the target is reached and the
    /// graduated pool still opens at gradTarget : GRAD_LP_SUPPLY - the default launch's
    /// shape at another scale, with nothing in the graduation path that has to know.
    ///
    /// @param virtualBase wei of base, in [MIN_CURVE_VIRTUAL_BASE, MAX_CURVE_VIRTUAL_BASE], and a
    /// whole number of gwei (see `_customVBase`).
    /// `p.mode` must be CURVE. Everything else - creation fee, tax caps, anti-snipe launch tax,
    /// the venue claimed at launch, `armMaxBuy` / `armLimits` afterwards - is `launch`'s own
    /// path, untouched.
    function launchCurve(LaunchParams calldata p, uint256 virtualBase) external nonReentrant returns (address token) {
        _pendingVBase = _customVBase(p, virtualBase);
        return _doLaunch(p);
    }

    /// @notice `launchAndBuy` at a creator-chosen starting virtual base - see `launchCurve`.
    /// Same atomic opening bundle, same guards, same `_buyTo` legs.
    function launchCurveAndBuy(
        LaunchParams calldata p,
        uint256 virtualBase,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256 deadline
    ) external nonReentrant returns (address token) {
        _pendingVBase = _customVBase(p, virtualBase);
        return _launchAndBuy(p, recipients, amounts, deadline);
    }

    /// @dev The custom-curve gate, shared by both entry points: CURVE only, inside the bounds.
    /// Never returns 0 (the floor is >= 1 gwei), which is what lets `_doLaunch` read 0 as
    /// "the default curve" without a custom launch ever being able to ask for it. CURVE-only
    /// is also what guarantees the pending value is consumed: only the curve branch reads it.
    /// The uint96 cast is exact - MAX_CURVE_VIRTUAL_BASE (2e26) is under 2^88.
    function _customVBase(LaunchParams calldata p, uint256 vb) internal view returns (uint96) {
        if (p.mode != Mode.CURVE) revert NotCurve();
        // Whole gwei, for the v2 venue's sake: `CurveGraduator` mints onto the lattice
        // (4vb : GRAD_LP_SUPPLY) reduced by its gcd, and an arbitrary-wei vb can reduce that gcd
        // to 4 - four lattice points, which leaves its `rebalance` snap almost nothing to land
        // a parked pair on. A gwei multiple keeps the gcd >= 4e9, i.e. lattice steps under
        // 5e16 token wei (5% of ONE token), against the default's 2.5e7 wei.
        if (!(vb >= MIN_CURVE_VIRTUAL_BASE && vb <= MAX_CURVE_VIRTUAL_BASE && vb % 1 gwei == 0)) revert BadVBase();
        return uint96(vb);
    }

    /// @notice Launch a CURVE token and buy its opening supply across `recipients` in the SAME
    /// transaction - an atomic opening bundle with no front-run window between launch and buy.
    /// The caller (creator) pre-approves the sum of `amounts` in base; each leg walks the curve
    /// up (later recipients pay more) via the same audited `_buyTo` path. If a leg fills the
    /// curve the token graduates and the remaining legs are skipped (their base is never pulled).
    function launchAndBuy(
        LaunchParams calldata p,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256 deadline
    ) external nonReentrant returns (address token) {
        return _launchAndBuy(p, recipients, amounts, deadline);
    }

    /// @dev `launchAndBuy`'s body, shared with `launchCurveAndBuy` (which arms `_pendingVBase`).
    function _launchAndBuy(
        LaunchParams calldata p,
        address[] calldata recipients,
        uint256[] calldata amounts,
        uint256 deadline
    ) internal returns (address token) {
        if (!(block.timestamp <= deadline)) revert Expired();
        if (p.mode != Mode.CURVE) revert NotCurve(); // opening-bundle buys are curve-only
        uint256 n = recipients.length;
        if (n == 0 || n > 50 || n != amounts.length) revert BadSplit();
        token = _doLaunch(p);
        Launch storage L = launches[token];
        for (uint256 i; i < n; i++) {
            if (amounts[i] == 0) continue;
            if (L.graduated) break; // a prior leg filled the curve; stop (unspent legs untouched)
            _buyTo(L, token, amounts[i], msg.sender, recipients[i], 0, true); // opening bundle: base tax only
        }
    }

    /// @notice Launch a V3LP token AND make its opening buy in the same transaction, so there
    /// is no block in which the pool exists and the creator has not bought. This is the V3LP
    /// counterpart of `launchAndBuy`, and it exists because the two-transaction shape is not a
    /// theoretical exposure: on Arc mainnet, 2026-09-16, a bot front-ran a launch's opening buy
    /// and back-ran its exit within THREE blocks of the pool being created, taking 86% of it.
    ///
    /// `msg.sender` is the creator throughout - `_doLaunch` is called directly, not through a
    /// peripheral - so tax routing, admin rights and the locker beneficiary are exactly what
    /// `launch()` would have produced. That is the whole reason this lives on the pad: `L.creator`
    /// is assigned once and has no setter, so anything that calls `launch()` on the creator's
    /// behalf becomes the permanent owner of their launch.
    function launchAndBuyV3(LaunchParams calldata p, uint256 baseIn, uint256 minTokensOut, uint256 deadline)
        external
        nonReentrant
        returns (address token, uint256 tokensOut)
    {
        if (!(block.timestamp <= deadline)) revert Expired();
        if (p.mode != Mode.V3LP) revert NotV3LP(); // curves keep launchAndBuy
        token = _doLaunch(p);
        if (baseIn == 0) return (token, 0); // launch-only: identical to launch()
        // A zero floor is "fill me at any price". Atomicity removes the front-run window it
        // would be exploited through, but this entry point will outlive the conditions it was
        // measured under, so the floor is required here rather than trusted to the caller.
        if (!(minTokensOut > 0)) revert NoFloor();

        address r = router;
        if (r == address(0)) revert Zero();
        // THE CREATOR IS EXEMPT FOR THIS CALL ONLY (see _creatorBuy). Without it the anti-snipe launch tax is
        // self-punishing on a V3LP chain - the creator pays their own premium - so creators leave it at 0,
        // which is precisely the configuration that lost the Arc canary.
        tokensOut = _creatorBuy(token, launches[token].quote, baseIn, minTokensOut, deadline, r);
    }

    /// @dev The creator's exempt opening buy, shared verbatim by `launchAndBuyV3` and `launchAt`: exempt the
    /// creator for THIS CALL ONLY (broader than the curve's openingBundle flag - it waives the levy entirely, so
    /// a split launch's holders/marketing receive nothing from the creator's own opening buy), pull `baseIn` of
    /// the quote, route it through the pad's own router, never leave a standing allowance, then clear the
    /// exemption unconditionally (a standing one would let the creator trade tax-free for the token's life).
    /// `msg.sender` is the creator throughout - a private call is an internal jump, so the frame is unchanged.
    function _creatorBuy(address token, address quote, uint256 baseIn, uint256 minTokensOut, uint256 deadline, address r)
        private
        returns (uint256 tokensOut)
    {
        LaunchToken(token).setExempt(msg.sender, true);
        IERC20 q = IERC20(quote);
        q.safeTransferFrom(msg.sender, address(this), baseIn);
        q.forceApprove(r, baseIn);
        tokensOut = ILaunchRouterBuy(r).buy(token, baseIn, minTokensOut, msg.sender, deadline);
        q.forceApprove(r, 0);
        LaunchToken(token).setExempt(msg.sender, false);
    }

    /// @notice Launch a V3LP token at a CHOSEN opening market cap, optionally behind an
    /// allowlist, and optionally buying the opening supply in the same transaction.
    ///
    /// @param openMcapUnits opening fully-diluted cap in WHOLE quote units (5_000 = 5,000
    ///        USDC). 0 uses DEFAULT_OPEN_MCAP. This is the number that was effectively
    ///        hardcoded at ~1 before, which opened real launches at a $2 cap where a single
    ///        dollar bought 45% of the supply.
    /// @param allowlistWindow seconds during which only allowlisted wallets may BUY. Selling
    ///        is never gated - a window a holder cannot sell out of is a honeypot, not a fair
    ///        open. 0 disables it. Capped at MAX_ALLOWLIST_WINDOW.
    /// @param baseIn the creator's own opening buy, taken in the SAME transaction so nobody
    ///        can buy ahead of it. 0 launches without buying.
    function launchAt(
        LaunchParams calldata p,
        uint256 openMcapUnits,
        uint32 allowlistWindow,
        uint256 baseIn,
        uint256 minTokensOut,
        uint256 deadline
    ) external nonReentrant returns (address token, uint256 tokensOut) {
        if (!(block.timestamp <= deadline)) revert Expired();
        if (p.mode != Mode.V3LP) revert NotV3LP();
        if (allowlistWindow > MAX_ALLOWLIST_WINDOW) revert BadWindow();

        _pendingMcap = openMcapUnits;
        _pendingAllowlist = allowlistWindow;
        token = _doLaunch(p);
        _pendingMcap = 0;
        _pendingAllowlist = 0;

        if (baseIn == 0) return (token, 0);
        if (!(minTokensOut > 0)) revert NoFloor();
        address r = router;
        if (r == address(0)) revert Zero();

        // The creator buys first, and is exempt for this call only - see _creatorBuy.
        // With an allowlist armed the creator must also be ON it, or their own opening buy
        // would be refused by the window they just set.
        if (allowlistWindow != 0) {
            address[] memory self = new address[](1);
            self[0] = msg.sender;
            LaunchToken(token).setAllowlisted(self, true);
        }
        tokensOut = _creatorBuy(token, launches[token].quote, baseIn, minTokensOut, deadline, r);
    }

    /// @notice Add or remove allowlisted buyers. Creator-only, and only while the window is
    /// still open - the token itself refuses a late write.
    function setAllowlisted(address token, address[] calldata who, bool v) external {
        PadRulesKit.setAllowlisted(token, who, v, launches[token].creator, msg.sender);
    }

    /// @notice End the allowlist early. Shortening only; the token refuses any extension.
    function endAllowlist(address token) external {
        PadRulesKit.endAllowlist(token, launches[token].creator, msg.sender);
    }

    /// @notice Add or remove curve anti-snipe premium-EXEMPT wallets (they buy without the premium during the
    /// window). Creator-only. ADDS are allowed only before trading starts (`tokensSold == 0`), so the exempt set
    /// is fixed at launch; REMOVALS (shrinking the list) are allowed at any time. Capped at MAX_PREMIUM_EXEMPT.
    /// This is the tax-exemption whitelist; it is separate from the (V3LP-only) buy-gate allowlist, and the list
    /// is on-chain and readable (`premiumExempt`, `premiumExemptCount`) for the token-page disclosure.
    function setPremiumExempt(address token, address[] calldata who, bool v) external {
        Launch storage L = launches[token];
        PadRulesKit.setPremiumExempt(premiumExempt, premiumExemptCount, token, who, v, L.creator, L.tokensSold, msg.sender);
    }

    function _doLaunch(LaunchParams calldata p) internal returns (address token) {
        // A non-18-dp base pad is V3LP-only - see BASE_IS_18. Refused HERE rather than
        // deeper in, so a curve launch on such a pad fails before anything is minted.
        if (!(p.mode == Mode.V3LP || BASE_IS_18)) revert Base18();
        // v3.2: V3LP only where the router is a v4 venue (it opens the pool with the fee hook)
        if (p.mode == Mode.V3LP && v3lpOff && router == address(0)) revert NotCurve();
        // Mode-split caps (moved to PadRulesKit for the pad's EIP-170 budget): a CURVE launch's anti-snipe
        // premium is taken in the QUOTE (see _buyTo) and may run up to 99.9% over 10 minutes; a V3LP launch's
        // launch tax is TOKEN-side and stays capped at 30%/7 days. Reverts carry the pad's own selectors.
        PadRulesKit.validateLaunchTax(
            p.mode == Mode.CURVE, p.category == Category.MEME, p.taxBps, p.launchTaxBps, p.launchTaxDuration
        );
        // Resolve the pairing asset. Curve launches always use the canonical base
        // (its virtual-reserve math is 18-dp); V3LP may pair against any allowed quote.
        address quote = p.quote == address(0) ? address(base) : p.quote;
        // The canonical base skips the allowlist - it is valid by construction (18 decimals
        // enforced in the constructor) and curve mode is hard-wired to it on the next line.
        // Gating it on the mapping meant one setQuote(base,false) bricked EVERY launch AND
        // every open presale's finalize, freezing contributor deposits until the 7-day grace.
        if (quote != address(base) && !quoteAllowed[quote]) revert BadQuote();
        if (!(p.mode == Mode.V3LP || quote == address(base))) revert BaseOnly();
        if (creationFee > 0) base.safeTransferFrom(msg.sender, feeRecipient, creationFee);

        token = _deployToken(p);

        Launch storage L = launches[token];
        L.creator = msg.sender;
        // Armed HERE, before the venue is set: `LaunchToken.armAllowlist` refuses once a pair
        // exists, which makes the window un-addable after launch by construction.
        if (_pendingAllowlist != 0) {
            LaunchToken(token).armAllowlist(uint64(block.timestamp) + _pendingAllowlist);
        }
        L.mode = p.mode;
        L.category = p.category;
        L.lpMode = p.lpMode;
        L.quote = quote;
        L.baseTaxBps = p.taxBps;
        L.launchTaxBps = p.launchTaxBps;
        L.launchTaxDuration = p.launchTaxDuration;
        // LP lock: floor the requested duration to MIN_LOCK (3 months). Only meaningful
        // for LOCK disposition; BURN is permanent + trustless and never enters the locker.
        L.lockDuration = uint32(p.lockDuration < MIN_LOCK ? MIN_LOCK : p.lockDuration);
        L.createdAt = uint64(block.timestamp);
        allTokens.push(token);

        if (p.mode == Mode.V3LP) {
            if (p.lpMode == LpMode.LOCK && !v3lpOff) L.unlockTime = uint64(block.timestamp + L.lockDuration);
            (L.pool, L.tickLower, L.tickUpper) = _setupV3LP(token, p.lpMode, quote, L.unlockTime);
        } else {
            // curve holds the whole supply; nothing trades on the DEX until graduation
            // The starting virtual base: the creator's (`launchCurve`, bounds-checked by
            // `_customVBase`) or the 2-ether default. Consumed here, so it cannot outlive this
            // launch - see `_pendingVBase`.
            uint256 vb = _pendingVBase;
            if (vb != 0) {
                _pendingVBase = 0;
                emit CurveConfigured(token, vb, 4 * vb);
            } else {
                vb = CURVE_VIRTUAL_BASE;
            }
            L.virtualBase = vb;
            L.virtualToken = CURVE_VIRTUAL_TOKEN;
            // 4 x the opening virtual base: the default's 2 : 8, at this launch's scale. Fits
            // uint96 by MAX_CURVE_VIRTUAL_BASE, and every reader below takes it from HERE rather
            // than GRAD_BASE_TARGET - the buy-side trigger, `graduate`, and the gradSqrt both
            // venues are priced at, which is what keeps the snap and the v2 lattice on it.
            uint256 target = 4 * vb;
            L.gradTarget = uint96(target);
            // Claim the graduation venue NOW, atomically, and record the price it will open
            // at. The token address is public for the whole bonding phase, so a venue left to
            // be created lazily at graduation is one a griefer can create first on their own
            // terms - a pre-initialized v3 pool that makes graduation revert forever, or a v2
            // pair whose first mint they price. Claiming at launch, in the same transaction
            // that mints the whole supply to this contract, removes that window for BOTH
            // venues: nobody else can be holding the token yet.
            address g = graduator;
            if (g != address(0)) {
                L.gradVenue = g;
                // CAP-EXEMPT ONLY. `_graduateV2` pushes the ENTIRE unsold supply through this
                // contract on its way into the pair, which no wallet cap could survive; it is
                // NOT tax-exempt, because at that moment `pair` is still unset and there is
                // nothing to exempt it from, and because a standing tax exemption on the venue
                // builder is a hole nobody needs. Written here, against the venue this launch
                // is PINNED to, not against whatever `graduator` says at graduation time.
                LaunchToken(token).setLimitExempt(g, true);
                L.pool = ICurveGraduator(g).claimPair(token);
                // A v2 factory sorts token0/token1 by address exactly as v3 does, so the
                // ordering the price has to be encoded in is an address comparison rather than
                // a call - and the number that comes out is the SAME gradSqrt the v3 branch
                // below would have produced, which is what lets one invariant cover both.
                bool t0 = token < address(base);
                L.gradSqrt = snapper.encodeSqrtPrice(t0 ? target : GRAD_LP_SUPPLY, t0 ? GRAD_LP_SUPPLY : target);
            } else {
                if (v3lpOff) revert NotCurve(); // v3.2: no v3 venue, the sell side would leak
                (L.pool, L.gradSqrt) =
                    snapper.openPool(address(factory), token, address(base), FEE_TIER, target, GRAD_LP_SUPPLY);
                isOurPool[L.pool] = true;
            }
        }

        // Optional fee split: only deploy a per-token RewardsVault when the creator routes tax to
        // holders/marketing. Otherwise tax goes straight to the creator (no vault, no dividend bookkeeping - zero
        // overhead for simple launches). The wiring - vault deploy, distributor, and the dividend exclusions for
        // the pool/locker/fee-bucket/PoolManager - lives in PadRulesKit for the pad's EIP-170 budget; it reads
        // the pad's config via self-calls AS the pad and is byte-for-byte the behaviour that was inline here.
        if (p.holdersBps > 0 || p.marketingBps > 0) {
            PadRulesKit.wireVault(vaultOf, token, quote, L.pool, p.marketing, p.holdersBps, p.marketingBps);
        }

        _emitLaunched(token, p.mode, L.pool, p.name, p.symbol, p.metadataURI);
    }

    function _emitLaunched(address token, Mode mode, address pool, string calldata name, string calldata symbol, string calldata metadataURI)
        internal
    {
        emit Launched(token, msg.sender, mode, pool, name, symbol, metadataURI, TOTAL_SUPPLY, uint64(block.timestamp));
    }

    /// @notice Anti-snipe max-buy window (CURVE only): cap each PUBLIC buy at `bps` of
    /// supply for `window` seconds from launch. Creator-only, settable ONCE and only
    /// before any curve buy (tokensSold == 0) - so it can never be sprung as a trap on
    /// existing holders. A presale vault arms this in the same tx as launch, before its
    /// (creator-exempt) bootstrap buy, so public snipers at open are gated.
    function armMaxBuy(address token, uint32 window, uint16 bps) external {
        Launch storage L = launches[token];
        // Guard + sizing moved to PadRulesKit (EIP-170 budget); the two storage writes stay here.
        L.maxBuyTokens = PadRulesKit.validateMaxBuy(
            L.mode == Mode.CURVE, L.graduated, L.tokensSold, L.maxBuyWindow, L.creator, msg.sender, window, bps
        );
        L.maxBuyWindow = window;
    }

    function _deployToken(LaunchParams calldata p) internal returns (address token) {
        // The token self-derives the TIME and SALES axes of its anti-snipe decay from these
        // args - see LaunchToken. Keeps the launchpad lean. Deployed through a linked LIBRARY
        // rather than inline: `new LaunchToken(...)` would put the token's whole creation code
        // in this contract's runtime, and there is not room for it. DELEGATECALL, so the
        // CREATE is still ours and the constructor still sees us as msg.sender - which is what
        // every `onlyLaunchpad` call below depends on.
        // CURVE launches take their anti-snipe entirely in the QUOTE, during the curve phase (see _buyTo), so the
        // TOKEN gets NO elevated launch tax: its transfer tax is just the base rate, and the GRADUATED pool is
        // never a honeypot (a 99.9% token-side tax on the external pair would be). `L.launchTaxBps` still carries
        // the curve premium on the Launch struct. V3LP launches keep the token-side launch tax (<= 30%) as before.
        uint16 tokenLaunchTax = p.mode == Mode.CURVE ? 0 : p.launchTaxBps;
        uint32 tokenLaunchDur = p.mode == Mode.CURVE ? 0 : p.launchTaxDuration;
        LaunchToken t = LaunchToken(
            LaunchTokenDeployer.deploy(
                p.name, p.symbol, TOTAL_SUPPLY, msg.sender, p.metadataURI, p.taxBps, tokenLaunchTax, tokenLaunchDur, msg.sender
            )
        );
        // The launch-time policy - platform fee stamped and asserted, locker and router
        // tax-exempt, snapper cap-exempt - armed by the same linked library, AS this contract,
        // in exactly the order it used to run inline here. See `LaunchTokenDeployer.arm`.
        // pad v3.2: `PadLaunchArm` reads the rest off this pad's getters, and takes the platform's 1% of
        // supply (0.5% default, paid in this tx on every launch, curve included) - see `PlatformSupply`.
        PadLaunchArm.arm(address(t), p.mode == Mode.CURVE);
        token = address(t);
    }

    /// @notice Arm the per-wallet and per-transaction SELL caps on a launch's token.
    ///
    /// Creator-only, one-shot, and the token refuses it once its venue has been open for a
    /// block (`LaunchToken.LimitsLate`) - so a cap can be set before anybody can trade ON THE
    /// DEX and never after. For a V3LP launch that is the launch block, because its pool opens
    /// in the launch transaction.
    ///
    /// A CURVE LAUNCH NEEDS A SECOND FENCE, AND THIS IS IT. `venueTime` stays 0 for the whole
    /// bonding phase (the pair is claimed at launch but only NAMED at graduation), so the
    /// token's own check would let a creator watch the curve fill for days and only then arm
    /// caps - on holders who bought without them. Bounded by `MIN_LIMIT_BPS` it is not a
    /// honeypot, but "nobody can have traded yet" has to be true of the CURVE as well as of
    /// the DEX, and only the pad knows the curve. Same guard, same reason, and the same
    /// `tokensSold == 0` test as `armMaxBuy` ten lines up. Zero on a V3LP launch for its whole
    /// life, so the branch costs that path nothing.
    ///
    /// @dev Sizes arrive as bps of supply because that is what a launch page renders and what
    /// a creator reasons in; the token stores wei and enforces `MIN_LIMIT_BPS` / `MAX_LIMIT_
    /// WINDOW` against them itself, so this function is a convenience over the fence and not
    /// the fence. Passing 0/0 for a pair leaves that cap off, and calling it with both pairs
    /// zero is a legitimate way to spend the one shot and guarantee no caps ever appear.
    function armLimits(address token, uint16 walletBps, uint32 walletWindow, uint32 sellWindow, uint16 sellBps)
        external
    {
        Launch storage L = launches[token];
        PadRulesKit.armLimits(token, L.creator, L.tokensSold, msg.sender, walletBps, walletWindow, sellWindow, sellBps);
    }

    /// @dev Seed the whole supply single-sided, then lock or burn the LP and set
    /// the taxed pair so buys off the pool are taxed.
    function _setupV3LP(address token, LpMode lpMode, address quote, uint64 unlockTime) internal returns (address pool, int24 tl, int24 tu) {
        if (v3lpOff) {
            // v3.2 on a Uniswap-v4 chain: the venue opens the pool WITH the fee hook and owns the
            // position forever; the returned marker (the hook) never moves the token.
            address r = router;
            IERC20(token).safeTransfer(r, IERC20(token).balanceOf(address(this))); // all of it bar the 1%
            pool = ILaunchRouterBuy(r).openDirect(token, quote, _openQuote(quote, _pendingMcap));
            LaunchToken(token).setPair(pool);
            return (pool, 0, 0);
        }
        pool = _createInitPool(token, quote, _pendingMcap);
        address rec = lpMode == LpMode.LOCK ? address(locker) : DEAD;
        // Seed whatever supply the pad still holds. An untampered launch holds the whole
        // TOTAL_SUPPLY here (nothing has traded); a launch whose pool had to be snapped down
        // off a pre-created high price may have spent up to SNAP_CAP_TOKENS clearing it
        // (see `_createInitPool`), so read the balance rather than assume the constant.
        uint256 seed = IERC20(token).balanceOf(address(this));
        (tl, tu) = _seedSingleSided(token, pool, seed, rec);
        if (lpMode == LpMode.LOCK) locker.register(token, pool, tl, tu, launches[token].creator, unlockTime);
        LaunchToken(token).setPair(pool);
    }

    // =========================================================================
    //                          V3 SINGLE-SIDED SEEDING
    // =========================================================================

    /// @dev Create the token/quote pool and initialize it at the reference start price.
    /// Seeded single-sided (zero quote), so the quote's decimals don't affect safety -
    /// only the nominal start price, which the range sits entirely to one side of.
    /// @param mcapUnits opening fully-diluted cap in opening-cap units of `quote` (see
    ///        `mcapUnitOf`: one whole unit unless the admin set another); 0 = DEFAULT_OPEN_MCAP.
    /// The opening fully-diluted value, in raw `quote`, for a cap of `mcapUnits` (0 = default).
    function _openQuote(address quote, uint256 mcapUnits) internal view returns (uint256) {
        uint256 m = mcapUnits == 0 ? DEFAULT_OPEN_MCAP : mcapUnits;
        if (!(m >= MIN_OPEN_MCAP && m <= MAX_OPEN_MCAP)) revert BadMcap();
        return m * mcapUnitOf(quote);
    }

    function _createInitPool(address token, address quote, uint256 mcapUnits) internal returns (address pool) {
        // Price the pool as a RATIO OF RAW AMOUNTS: `m` cap units of raw quote against the entire
        // supply. That is decimal-correct for any quote by construction - the unit is raw, and the
        // token side is the real 1e27 - so a 6-dp USDC pair and an 18-dp WETH pair open where
        // their units say rather than 1e12 apart.
        uint256 quoteAmt = _openQuote(quote, mcapUnits);
        (address preferred, uint160 target) =
            snapper.openPool(address(factory), token, quote, FEE_TIER, quoteAmt, TOTAL_SUPPLY);
        // four.meme class (audit A-1): the token address is deterministic, so anyone can
        // create the pool and `initialize` it at any price BEFORE the token exists, and
        // `openPool` ADOPTS that price. A fresh pool it just initialized sits on `target`
        // and takes the fast path; a pre-created one that sits elsewhere must be forced onto
        // `target` in THIS tx before any supply is seeded, or the whole supply seeds against
        // the attacker's price and the launch is bought out for dust.
        //
        // A single-sided launch holds NO quote, so only the TOKEN budget is ever offered to
        // the snapper (maxQuote = 0): a pre-created pool can only carry quote-side bids BELOW
        // its price (the token did not exist to seed the other side), so forcing the price UP
        // crosses nothing and costs nothing, while a pool parked ABOVE `target` is snapped
        // down within SNAP_CAP_TOKENS or, failing that, `pickVenue` abandons it for a fresh
        // higher fee tier initialized at `target`. Passing maxQuote = 0 is load-bearing: it
        // guarantees no quote is ever paid, so this can never reach another launch's base
        // (which, when quote == base, sits on this same contract).
        (uint160 cur,,,,,,) = IUniswapV3Pool(preferred).slot0();
        if (cur == target) {
            pool = preferred;
        } else {
            IERC20(token).approve(address(snapper), SNAP_CAP_TOKENS);
            (pool,) = snapper.pickVenue(preferred, address(factory), token, quote, target, 0, SNAP_CAP_TOKENS);
        }
        // Defence in depth: never seed a pool whose price is not the intended one.
        (uint160 seeded,,,,,,) = IUniswapV3Pool(pool).slot0();
        if (seeded != target) revert BadMcap();
        isOurPool[pool] = true;
    }

    /// @dev Seed `pool` with ONLY `amount` of `asset` - nothing of the other side. The LP
    /// position is minted to `recipient` (locker to lock, or 0xdead to burn). Asset-generic
    /// rather than token-only because graduation also uses it to place a leftover BASE leg
    /// (the mirrored range is a bid instead of an ask, which is what that leg should be).
    function _seedSingleSided(address asset, address pool, uint256 amount, address recipient)
        internal
        returns (int24 tickLower, int24 tickUpper)
    {
        uint128 L;
        (tickLower, tickUpper, L) = snapper.singleSidedMint(pool, asset, amount);
        // v3 rejects a zero-liquidity mint; an amount too small to buy one unit of L over
        // a range this wide is dust, so leave it rather than reverting the caller.
        if (L > 0) IUniswapV3Pool(pool).mint(recipient, tickLower, tickUpper, L, abi.encode(asset));
    }

    // =========================================================================
    //                             CURVE TRADING
    // =========================================================================

    /// @notice Buy tokens off the bonding curve with `baseIn` (pre-approved base).
    function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline)
        external
        nonReentrant
        returns (uint256 tokensOut)
    {
        if (!(block.timestamp <= deadline)) revert Expired();
        Launch storage L = launches[token];
        if (!(L.mode == Mode.CURVE && !L.graduated)) revert NotCurve();
        if (!(baseIn > 0)) revert Zero();
        tokensOut = _buyTo(L, token, baseIn, msg.sender, msg.sender, minTokensOut, false);
    }

    /// @dev The curve-buy CORE: `payer` sends `baseIn` (pre-approved), the net tokens land on
    /// `to`. Shared by buy() and launchAndBuy() so an atomic opening bundle takes the SAME
    /// audited path - fee, curve math, anti-snipe tax split, supply-cap refund, graduation.
    /// maxBuy is metered on the GROSS output and the creator is exempt (`payer == L.creator`),
    /// which is exactly the opening bundle's case.
    function _buyTo(
        Launch storage L,
        address token,
        uint256 baseIn,
        address payer,
        address to,
        uint256 minNet,
        bool openingBundle
    ) internal returns (uint256 tokensOut) {
        base.safeTransferFrom(payer, address(this), baseIn);
        // pad v3.2: the launch's OWN platform rate, read off its token (lower-only, <= 6%).
        uint256 feeBps = _pfee(token);
        uint256 fee = (baseIn * feeBps) / 10000;
        uint256 afterFee = baseIn - fee;
        // ANTI-SNIPE PREMIUM, TAKEN IN QUOTE (owner request 2026-11-11): the elevated launch tax above the base
        // rate, charged on the QUOTE the buyer spends (BNB/ETH) and routed to the platform - NEVER in the token, so
        // a sniper's surcharge never lands on the chart as sellable supply. It decays to 0 over the window. The
        // opening bundle pays none (effTax == base below), and so do premium-EXEMPT wallets (the creator's
        // whitelist). The ordinary BASE creator tax still applies, token-side, further down.
        //
        // openingBundle is reachable ONLY from `launchAndBuy`, which runs `_doLaunch` and these legs in one
        // transaction, so "opening" is enforced by control flow, not a timestamp a creator could re-enter later.
        // `buy()` always passes false.
        uint256 effTax = openingBundle ? L.baseTaxBps : _effectiveTax(L);
        uint256 premiumBps = effTax > L.baseTaxBps && !premiumExempt[token][payer] ? effTax - L.baseTaxBps : 0;
        uint256 premiumQuote = (afterFee * premiumBps) / 10000;
        uint256 effIn = afterFee - premiumQuote; // only the post-premium quote buys tokens
        uint256 usedIn;
        (tokensOut, usedIn) = _curveBuy(L, effIn); // updates reserves, applies supply cap
        // Refund quote not consumed when the buy clamps at the supply cap: the unused curve input, the premium
        // charged on that unused portion, and the trade fee on both - so the buyer parts with only what actually
        // bought tokens plus the fee and premium attributable to it.
        if (usedIn < effIn) {
            uint256 unused = effIn - usedIn;
            uint256 refundPrem = premiumBps == 0 ? 0 : (unused * premiumBps) / (10000 - premiumBps);
            if (refundPrem > premiumQuote) refundPrem = premiumQuote;
            premiumQuote -= refundPrem;
            uint256 back = unused + refundPrem;
            uint256 refundFee = feeBps == 0 ? 0 : (back * feeBps) / (10000 - feeBps);
            if (refundFee > fee) refundFee = fee;
            fee -= refundFee;
            base.safeTransfer(payer, back + refundFee);
        }
        // BASE creator tax, token-side (unchanged): the creator's own levy on the tokens bought, split exactly as
        // the token's levy is - the platform's `platformShareBps` of it to the platform, the rest to the tax sink.
        // The anti-snipe premium is NOT here; it was taken in quote above.
        uint256 baseTaxTokens = (tokensOut * L.baseTaxBps) / 10000;
        // Slippage on what the buyer WALKS AWAY WITH (net), never the gross curve output.
        if (!(tokensOut - baseTaxTokens >= minNet)) revert Slippage();
        if (
            L.maxBuyWindow != 0 && payer != L.creator && block.timestamp < uint256(L.createdAt) + L.maxBuyWindow
                && tokensOut > L.maxBuyTokens
        ) revert MaxBuy();
        if (fee > 0) base.safeTransfer(feeRecipient, fee);
        if (premiumQuote > 0) base.safeTransfer(feeRecipient, premiumQuote); // anti-snipe premium -> platform, IN QUOTE
        _splitTax(IERC20(token), token, L, baseTaxTokens); // base creator tax, token-side (platform share -> platform)
        IERC20(token).safeTransfer(to, tokensOut - baseTaxTokens);
        _emitCurve(token, true, usedIn + fee, tokensOut, L); // base actually spent on the curve (+ trade fee)
        if (L.realBase >= L.gradTarget || L.virtualToken <= CURVE_END_VTOKEN) _graduate(token);
    }

    /// @notice Sell `tokensIn` back to the curve (pre-approved token).
    function sell(address token, uint256 tokensIn, uint256 minBaseOut, uint256 deadline)
        external
        nonReentrant
        returns (uint256 baseOut)
    {
        if (!(block.timestamp <= deadline)) revert Expired();
        Launch storage L = launches[token];
        if (!(L.mode == Mode.CURVE && !L.graduated)) revert NotCurve();
        if (!(tokensIn > 0)) revert Zero();

        uint256 grossOut = _curveSell(L, tokensIn); // updates reserves
        uint256 fee = (grossOut * _pfee(token)) / 10000;
        // SELLS PAY THE BASE CREATOR TAX ONLY - never the anti-snipe premium. The premium is a BUY-side snipe
        // deterrent (owner guardrail 2026-11-11: sells are never taxed or blocked beyond the token's normal tax),
        // so a holder can always exit the opening window at the ordinary rate.
        uint256 sellTax = (grossOut * L.baseTaxBps) / 10000; // base creator tax, in base
        baseOut = grossOut - fee - sellTax;
        if (!(baseOut >= minBaseOut)) revert Slippage();

        IERC20(token).safeTransferFrom(msg.sender, address(this), tokensIn);
        if (fee > 0) base.safeTransfer(feeRecipient, fee);
        // Base creator tax split, mirroring buy(): the platform's `platformShareBps` of it -> platform, the rest
        // -> the tax sink. No premium slice (buy-only). Paid in BASE here, in token on the buy side.
        _splitTax(base, token, L, sellTax);
        base.safeTransfer(msg.sender, baseOut);

        _emitCurve(token, false, baseOut, tokensIn, L);
    }

    /// @dev The launch's own platform rate (pad v3.2), one call site so it is one copy of code.
    function _pfee(address token) private view returns (uint256) {
        return LaunchToken(token).platformFeeBps();
    }

    /// @dev The BASE creator-tax split, shared by buy() (paid in `token`) and sell() (paid in `base`): the
    /// platform's `platformShareBps` of `taxAmt` -> platform, the rest -> the tax sink. `asset` is whichever
    /// side the tax was taken in; one copy of the code instead of two near-identical inline blocks.
    function _splitTax(IERC20 asset, address token, Launch storage L, uint256 taxAmt) private {
        if (taxAmt == 0) return;
        uint256 platShare = (taxAmt * LaunchToken(token).platformShareBps()) / 10000;
        if (platShare > 0) asset.safeTransfer(feeRecipient, platShare);
        uint256 rest = taxAmt - platShare;
        if (rest > 0) asset.safeTransfer(_taxSink(token, L), rest);
    }

    /// @dev Returns the tokens bought AND the base actually consumed (`usedIn`,
    /// which is < effIn only when the buy is clamped at the remaining supply).
    function _curveBuy(Launch storage L, uint256 effIn) internal returns (uint256 tokensOut, uint256 usedIn) {
        uint256 k = L.virtualBase * L.virtualToken;
        uint256 newVBase = L.virtualBase + effIn;
        tokensOut = L.virtualToken - k / newVBase;
        // Off the virtual reserve, not tokensSold: the platform's cut (paid at launch, `PadLaunchArm`) is
        // circulating with no base behind it, so the curve ends where the virtual token reserve reaches
        // CURVE_END_VTOKEN - buyers take CURVE_SUPPLY plus any of the cut sold back first.
        uint256 remaining = L.virtualToken - CURVE_END_VTOKEN;
        if (tokensOut > remaining) {
            tokensOut = remaining;
            // exact base to move the curve by `remaining` tokens; ceil so the
            // rounding favors the pool, never the buyer.
            newVBase = Math.ceilDiv(k, L.virtualToken - remaining);
        }
        usedIn = newVBase - L.virtualBase;
        L.virtualBase = newVBase;
        L.virtualToken = L.virtualToken - tokensOut;
        L.realBase += usedIn; // credit only what was consumed
        L.tokensSold += tokensOut;
    }

    function _curveSell(Launch storage L, uint256 tokensIn) internal returns (uint256 grossOut) {
        uint256 k = L.virtualBase * L.virtualToken;
        uint256 newVToken = L.virtualToken + tokensIn;
        // ceil the new base reserve so grossOut rounds DOWN (pool's favor); a
        // floor here let sellers extract more base than the curve holds and
        // stranded later sellers with "cbase".
        uint256 newVBase = Math.ceilDiv(k, newVToken);
        grossOut = L.virtualBase - newVBase;
        // Rounding across many buys can leave realBase a few wei under the curve's exact payout
        // (seen near MAX_CURVE_VIRTUAL_BASE, review F2): pay what the launch holds instead of
        // reverting a sell-all. Bounded by this launch's own realBase, so no other launch pays.
        if (grossOut > L.realBase) {
            grossOut = L.realBase;
            newVBase = L.virtualBase - grossOut;
        }
        L.virtualToken = newVToken;
        L.virtualBase = newVBase;
        L.realBase -= grossOut;
        // tokensSold is NOT reduced by sells (2026-10-29): it counts tokens ever bought off the curve, so
        // `tokensSold == 0` means "nobody ever bought" for armMaxBuy / armLimits. The platform's cut (paid
        // at launch, no base behind it) sold back can no longer reset it while buyers hold tokens.
    }

    function _emitCurve(address token, bool isBuy, uint256 baseAmt, uint256 tokenAmt, Launch storage L) internal {
        emit CurveTrade(token, msg.sender, isBuy, baseAmt, tokenAmt, L.virtualBase, L.virtualToken, L.tokensSold, uint64(block.timestamp));
    }

    /// @dev Migrate a graduated curve into a locked two-sided v3 pool.
    function _graduate(address token) internal {
        Launch storage L = launches[token];
        if (!(!L.graduated)) revert AlreadyGrad();
        L.graduated = true;

        uint256 baseForLp = L.realBase; // all collected base backs the LP
        // Hoisted so BOTH venues start the lock timer at the same instant, which is the moment
        // the LP actually exists. Non-zero here means exactly "LOCK", which is how the v2 path
        // spells the disposition to the graduator in one argument.
        // v3.2 (`v3lpOff`): no unlock time at all - the graduator burns the LP (locked forever).
        if (L.lpMode == LpMode.LOCK && !v3lpOff) L.unlockTime = uint64(block.timestamp + L.lockDuration);
        // The venue this launch OPENED on, never the one wired right now.
        address v2 = L.gradVenue;
        if (v2 != address(0)) return _graduateV2(token, L, v2, baseForLp);

        // Anti-manipulation. A graduation pool that is initialized but unfunded has a
        // FREELY pushable price - a zero-liquidity swap computes amountIn = 0, so any
        // passer-by can shove slot0 anywhere for nothing - and minting the two-sided
        // position at a tampered price would misprice the locked LP. So the price this
        // mints at has to be exactly L.gradSqrt, and it has to be made so in THIS tx: the
        // nudge and the graduating buy are separate transactions, so anything that just
        // checks-and-reverts hands a griefer a permanent front-run.
        //
        // PoolSnapper.pickVenue is what makes that affordable. It walks the candidate fee
        // tiers and takes the first one already sitting on gradSqrt (free), only paying to
        // snap a tampered one, and only up to SNAP_CAP_BPS of this launch's own money.
        // That spend is confined to THIS launch's two LP legs and nowhere else: the base
        // side is a fraction of L.realBase and is folded straight back into baseForLp
        // below, so it can never reach into another live curve's collected base, nor the
        // trade fee, nor the creator tax (both of which left this contract when they were
        // charged); the token side is capped against, and settled out of, the supply this
        // launch reserved for its own pool. The approval is granted once, before the walk,
        // because every attempt is its own external call and a failed one unwinds itself.
        IERC20(token).approve(address(snapper), SNAP_CAP_TOKENS);
        address pool;
        {
            int256 quoteDelta;
            (pool, quoteDelta) = snapper.pickVenue(
                L.pool, address(factory), token, address(base), L.gradSqrt, (baseForLp * SNAP_CAP_BPS) / 10000, SNAP_CAP_TOKENS
            );
            baseForLp = uint256(int256(baseForLp) + quoteDelta);
        }
        isOurPool[pool] = true; // mint-callback guard, set only for the venue we keep
        if (pool != L.pool) {
            // A fallback tier: the launch-time pool is abandoned with the griefer's
            // position still sitting in it, and everything keyed on the pool address has
            // to follow. The vault exclusion is the one that is NOT re-derived downstream,
            // and a pool holding the whole LP while earning dividends dilutes every real
            // holder. L.pool is what the app, the locker record and setPair all read.
            address v = vaultOf[token];
            if (v != address(0)) RewardsVault(v).setExcluded(pool, true);
            L.pool = pool;
        }
        bool tokenIsToken0 = IUniswapV3Pool(pool).token0() == token;
        // Balances, not constants: the snap may have moved either leg, and only the leg
        // that was NOT paid grows. Reading the token side keeps the two consistent.
        uint256 tokenForLp = IERC20(token).balanceOf(address(this));

        address rec = L.lpMode == LpMode.LOCK ? address(locker) : DEAD;
        (int24 tickLower, int24 tickUpper, uint256 used0, uint256 used1) =
            _seedTwoSidedFullRange(token, pool, baseForLp, tokenForLp, tokenIsToken0, rec);
        // A snap moves value between the two legs, and a mint at a FIXED price consumes
        // them only in the gradSqrt ratio - so whichever leg came out ahead has a surplus
        // the two-sided position cannot take. It is minted single-sided and burned, which
        // lands it in the same pool as real depth on the side it belongs to instead of
        // stranding it here, and nobody (us included) can ever pull it back out.
        _sink(address(base), pool, baseForLp, tokenIsToken0 ? used1 : used0);
        _sink(token, pool, tokenForLp, tokenIsToken0 ? used0 : used1);

        L.tickLower = tickLower;
        L.tickUpper = tickUpper;
        // lock timer started above, at the top of this function, for both venues
        if (L.lpMode == LpMode.LOCK) locker.register(token, pool, tickLower, tickUpper, L.creator, L.unlockTime);
        LaunchToken(token).setPair(pool); // buys off the graduated pool are now taxed

        // NOTE: we deliberately do NOT sweep base.balanceOf(this) here - the contract's
        // base balance also holds OTHER active curves' realBase. Each launch's funds stay
        // isolated via per-token accounting: everything spent above, snap included, is
        // bounded by and debited from this launch's own baseForLp.
        emit Graduated(token, pool, baseForLp, tokenForLp, uint64(block.timestamp));
    }

    /// @dev Migrate a graduated curve into a Uniswap-v2 / PancakeSwap pair.
    ///
    /// Everything that makes v2 a DIFFERENT venue rather than the same one at other addresses
    /// lives in `CurveGraduator`: the pair, the donation self-heal (a v2 pair prices its first
    /// mint off its own balances, so a donation is a price nobody chose - and `skim` is what
    /// takes it back), the sizing onto the deterministic ratio, MINIMUM_LIQUIDITY, the check
    /// on what a pre-existing LP holder would be handed, and the v2 LP lock. None of it needs
    /// this contract's storage and this contract has no bytes for a second migration path -
    /// the same argument that put the v3 price math on `PoolSnapper`.
    ///
    /// What stays HERE is the pair of facts only the pad can state. First, the two legs are
    /// this launch's own money: `baseForLp` is its collected base and the token balance is the
    /// supply it never sold, and they are PUSHED rather than approved, because a standing
    /// allowance to an admin-wired contract would reach every other live curve's base sitting
    /// in this same account. Second, the tax arms the instant the venue is live and not
    /// before, which is why `setPair` is the last thing that happens.
    ///
    /// ── WHY A FAILED MIGRATION IS NOT A FAILED TRANSACTION ──────────────────────────────
    /// `graduate` REPORTS rather than reverts, and the difference is who pays for a pair
    /// somebody poisoned. A migration can still refuse - `CurveGraduator` snaps a mispriced
    /// incumbent onto the deterministic ratio first, but a venue can be left in a shape no
    /// snap reaches - and reverting would take down the whole transaction of whichever buyer
    /// happened to be the one that filled the curve. Every buyer after them meets the same
    /// wall, so a griefer holding the pair holds the token: nobody can buy at all.
    ///
    /// Reported, the same block costs the launch its migration and NOBODY their transaction.
    /// The buy that triggered it settles, the curve keeps trading (it is still un-graduated,
    /// so buys, sells and the graduation target all behave exactly as they did a block
    /// earlier), and the migration is retried by the next buy or by anyone calling
    /// `graduate(token)` - which is permissionless precisely so clearing the block needs no
    /// key, no admin and no cooperation from whoever set it.
    ///
    /// Both legs are back in this contract when `ok` is false. That is a property of the
    /// graduator (its failure path returns its whole balance), and it is what lets this
    /// function put the launch back exactly as it found it: `graduated` and `unlockTime` are
    /// the only two fields `_graduate` wrote, and a CURVE launch carries `unlockTime == 0`
    /// until it graduates, so zeroing it is a restore rather than a guess.
    function _graduateV2(address token, Launch storage L, address g, uint256 baseForLp) private {
        uint256 tokenForLp = IERC20(token).balanceOf(address(this));
        base.safeTransfer(g, baseForLp);
        IERC20(token).safeTransfer(g, tokenForLp);
        // L.unlockTime is non-zero only for LOCK, so it carries the disposition too: the
        // graduator locks to the creator when it is set and burns to 0x…dEaD when it is not.
        (bool ok, uint256 q, uint256 t) =
            ICurveGraduator(g).graduate(token, L.pool, L.gradSqrt, L.creator, L.unlockTime);
        if (!ok) {
            L.graduated = false;
            L.unlockTime = 0;
            emit GraduationDeferred(token, uint64(block.timestamp));
            return;
        }
        // setV2Pair, not setPair: it names the venue AND arms the sell tax, which is the one
        // thing this venue can do that v3 cannot. `LaunchRouter` is v3-only and cannot execute
        // against a pair, so a sell tax not levied on the token here is not levied at all, on
        // any route - and the sell tax applying on every route is the claim this venue exists
        // to make. Last statement of the graduation, so the seed mint above went in untaxed.
        LaunchToken(token).setV2Pair(L.pool); // buys AND sells off the pair are now taxed
        // ...AND THE LEVY IS NOW IN-TOKEN ON BOTH LEGS, WHICH IS WHAT THE VAULT HAS TO BE TOLD.
        // The line above is the whole reason: from here the pair is the only venue and every
        // wei of creator tax reaches the vault as the launch TOKEN. `LaunchRouter` is v3-only
        // and cannot execute against a pair, so the quote side of the split - the one the vault
        // pays holders out of unconditionally - receives nothing ever again. Without this call
        // `holdersBps` silently becomes creator revenue for the rest of the launch's life.
        // `reflectTokenTax` answers by paying holders in the launch token itself, which needs
        // no venue and moves nothing to or from the pair; see its note for why that beats
        // refusing. Placed after the deferral check on purpose: a migration that did not happen
        // leaves the launch trading on the curve, where the quote side still funds holders.
        address v = vaultOf[token];
        if (v != address(0)) RewardsVault(v).reflectTokenTax();
        emit Graduated(token, L.pool, q, t, uint64(block.timestamp));
    }

    /// @notice Migrate a curve that has already hit its target but has not migrated yet.
    /// Permissionless.
    ///
    /// @dev The other half of "a poisoned venue must not be a reverted buyer transaction".
    /// `_graduateV2` can report a deferral, and without this the only way to retry would be
    /// to send another buy through a curve that has no supply left to sell - so clearing the
    /// block would cost a trade instead of a call, and an indexer watching for the migration
    /// would have nothing to poke.
    ///
    /// The guard is the graduation CONDITION, restated, and it is what stops this being an
    /// early-graduation lever: a curve that has not reached its own `gradTarget` (or sold out)
    /// is refused exactly as `buy` would refuse to migrate it. Everything else - the venue,
    /// the price, the LP disposition - is read from the launch, so a caller chooses only WHEN,
    /// never WHAT.
    ///
    /// IT DOES NOT SERVE THE V3 VENUE, and an earlier version of this comment claimed it did.
    /// The claim was "PoolSnapper.pickVenue's residual used to need a curve BUY to clear;
    /// now there is a call". That is false, and the reason is a reachability argument this
    /// function's own guard makes: on the v3 path `_graduate` REVERTS when it cannot mint, so
    /// the buy that would have crossed `gradTarget` reverts with it and `realBase` is
    /// never written. A v3 CURVE launch therefore cannot BE in the state this guard requires -
    /// un-graduated with the target already met - so the call always refuses `NotCurve`. It is
    /// reachable only for a v2 launch, where `_graduateV2` reports a deferral instead of
    /// reverting and leaves exactly that state behind on purpose.
    ///
    /// The v3 residual is unaffected, because it never needed this call: the rescue and the
    /// graduation share a transaction there ALREADY, since the graduating buy is what triggers
    /// the migration. A rescuer buys the park out and sends the buy in the same call, and
    /// nothing can be re-parked in between - which is the property `pickVenue` actually claimed.
    /// What this function adds is the v2 half, where the buy has already happened and there is
    /// no supply left to send another one through.
    function graduate(address token) external nonReentrant {
        Launch storage L = launches[token];
        if (
            !(
                L.mode == Mode.CURVE && !L.graduated
                    && (L.realBase >= L.gradTarget || L.virtualToken <= CURVE_END_VTOKEN)
            )
        ) revert NotCurve();
        _graduate(token);
    }

    /// @dev Mint a full-range two-sided position (base + token) to `recipient`, reporting
    /// what the pool actually took so the caller can place the remainder.
    function _seedTwoSidedFullRange(
        address token,
        address pool,
        uint256 baseAmt,
        uint256 tokenAmt,
        bool tokenIsToken0,
        address recipient
    ) internal returns (int24 tickLower, int24 tickUpper, uint256 used0, uint256 used1) {
        (uint256 amount0, uint256 amount1) = tokenIsToken0 ? (tokenAmt, baseAmt) : (baseAmt, tokenAmt);
        uint128 liq;
        (tickLower, tickUpper, liq) = snapper.fullRangeMint(pool, amount0, amount1);
        // liq > 0 is guaranteed by the snap in _graduate (price == the exact deterministic
        // ratio ⇒ both sides consumed).
        (used0, used1) = IUniswapV3Pool(pool).mint(recipient, tickLower, tickUpper, liq, abi.encode(token));
    }

    /// @dev Burn the `have - used` remainder of one leg into the pool as permanent
    /// one-sided depth. Saturating, and a wei short: a mint rounds the amount it pulls UP
    /// while the liquidity it was sized from was rounded DOWN, so `used` can in principle
    /// land a wei above `have`, and a bonus leg must never be able to underflow or outrun
    /// the balance and take the whole graduation down with it. Does nothing below the
    /// amount that buys one unit of liquidity, which is the ordinary case: with no griefer
    /// in the path the two-sided mint leaves only rounding dust.
    function _sink(address asset, address pool, uint256 have, uint256 used) internal {
        if (have > used + 1) _seedSingleSided(asset, pool, have - used - 1, DEAD);
    }

    // =========================================================================
    //                          UNISWAP MINT CALLBACK
    // =========================================================================

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external override {
        _mintCallback(amount0Owed, amount1Owed);
    }

    /// PancakeSwap v3 (and its forks) rename EVERY pool callback: a Pancake v3 pool calls
    /// `pancakeV3MintCallback` and nothing else, so on BNB Chain / Monad-style Pancake-fork DEXes
    /// the mint above is never invoked and the seed would revert. Same body, so one deployed
    /// bytecode seeds a Uniswap v3 pool (Base/Ethereum) OR a PancakeSwap v3 pool (BNB Chain)
    /// depending only on which factory this pad was handed at construction.
    function pancakeV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        _mintCallback(amount0Owed, amount1Owed);
    }

    /// The one body both callbacks share: pay the pool that is mid-mint, and ONLY a pool this
    /// pad opened (`isOurPool`) - the guard is what stops an arbitrary contract calling this to
    /// drain a token balance the pad is holding between steps.
    function _mintCallback(uint256 amount0Owed, uint256 amount1Owed) internal {
        if (!(isOurPool[msg.sender])) revert NotOurPool();
        IUniswapV3Pool p = IUniswapV3Pool(msg.sender);
        if (amount0Owed > 0) IERC20(p.token0()).safeTransfer(msg.sender, amount0Owed);
        if (amount1Owed > 0) IERC20(p.token1()).safeTransfer(msg.sender, amount1Owed);
    }

    // =========================================================================
    //                                 VIEWS
    // =========================================================================

    // Curve buy/sell quotes are derived off-chain by the web from getLaunch's reserves
    // (virtualBase/virtualToken/realBase + tradeFeeBps) - no on-chain contract needs
    // them, so they're kept off the launchpad to stay under the EIP-170 size limit.
    // The constant-product math + ceilDiv rounding mirror _curveBuy / _curveSell.

    /// @notice Lean external view of a launch (the full storage struct is too
    /// large to ABI-encode without via-IR; this drops internal-only fields).
    struct LaunchView {
        Mode mode;
        Category category;
        LpMode lpMode;
        address quote;
        uint16 baseTaxBps;
        uint16 launchTaxBps;
        uint32 launchTaxDuration; // TIME axis (SALES axis lives on the token: see LaunchToken.antiSnipe())
        uint64 unlockTime; // LP timelock expiry (0 = burned or curve pre-graduation)
        bool graduated;
        // THE VENUE. True: `pool` is a Uniswap-v2 / PancakeSwap PAIR, the LP is an ERC-20 held
        // by the CurveGraduator's own V2LpLocker (or burned), tickLower/tickUpper mean nothing,
        // and trading goes through the v2 router rather than LaunchRouter. A caller that reads
        // `pool` without this bit and assumes v3 is reading a v2 pair as a v3 pool.
        bool gradV2;
        address pool;
        int24 tickLower;
        int24 tickUpper;
        uint256 virtualBase;
        uint256 virtualToken;
        uint256 realBase;
        address vault; // RewardsVault (0 = no fee split / dividends)
    }

    function getLaunch(address token) external view returns (LaunchView memory v) {
        Launch storage L = launches[token];
        v.mode = L.mode;
        v.category = L.category;
        v.lpMode = L.lpMode;
        v.quote = L.quote == address(0) ? address(base) : L.quote;
        v.baseTaxBps = L.baseTaxBps;
        v.launchTaxBps = L.launchTaxBps;
        v.launchTaxDuration = L.launchTaxDuration;
        v.unlockTime = L.unlockTime;
        v.graduated = L.graduated;
        v.gradV2 = L.gradVenue != address(0);
        v.pool = L.pool;
        v.tickLower = L.tickLower;
        v.tickUpper = L.tickUpper;
        v.virtualBase = L.virtualBase;
        v.virtualToken = L.virtualToken;
        v.realBase = L.realBase;
        v.vault = vaultOf[token];
    }

    // =========================================================================
    //                                  MATH
    // =========================================================================

    // ALL of it lives on the PoolSnapper: sqrt-price encoding (Math.mulDiv's 512-bit path
    // plus Math.sqrt), TickMath's packed constant ladder and LiquidityMath's amount<->L
    // conversions inline into well over a kilobyte across this contract's call sites, and
    // this contract is the one with no room. None of it touches funds or state, so the
    // split costs only a few STATICCALLs.
}
