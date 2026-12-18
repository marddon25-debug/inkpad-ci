// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {V2LaunchToken} from "./V2LaunchToken.sol";
import {V2LpLocker} from "./V2LpLocker.sol";
import {V2TokenDeployer} from "./V2TokenDeployer.sol";
import {IUniswapV2Factory, IUniswapV2Pair} from "./interfaces/IUniswapV2.sol";

/// @dev `VaultFactory.create` and the two `RewardsVault` entry points this launcher uses.
/// Declared locally rather than imported: `RewardsVault.sol` is already compiled by the v3
/// unit, and re-importing it here would compile it a SECOND time under a different unit,
/// which is the artifact-hijack failure mode `LaunchTokenFactory` documents at length. An
/// interface imports nothing and compiles to nothing.
interface IVaultFactory {
    function create(
        address token,
        address quote,
        address launchpad,
        address owner,
        address creator,
        address marketing,
        uint16 holdersBps,
        uint16 marketingBps
    ) external returns (address);
}

interface IRewardsVaultMin {
    function setExcluded(address account, bool value) external;
    /// @dev Both of these are `onlyCreator` on the vault. See `_wireVault` for why that is
    /// not an obstacle and why the launcher does not need any new power in `RewardsVault`.
    function setRewardToken(address rt, bool includeTokenTax) external;
    function setCreator(address c) external;
    /// @dev This one is LAUNCHER-owned rather than creator-owned, and correctly so: it states
    /// a fact about the VENUE (the levy arrives in-token and nothing will ever send the vault
    /// quote), which the launcher knows and the creator cannot change.
    function reflectTokenTax() external;
}

/// @title V2Launcher
/// @notice The Uniswap-v2 launch venue: one transaction turns a name and a symbol into a
/// live pair whose LP is already beyond the creator's reach and whose sell tax **cannot be
/// routed around**.
///
/// ── WHY V2 EXISTS IN A PRODUCT THAT ALREADY HAS V3 AND V4 ───────────────────────────
/// Not parity. On the v3 path the sell tax lives in `LaunchRouter`, so a sell through
/// Uniswap's own router or any aggregator pays ZERO - the tax is opt-in for the honest.
/// v3 cannot fix this: its `swap` reverts if the token delivers the pool less than it
/// computed, so a v3 token that taxed sells could not be sold. v4 fixes it in a hook, and
/// `src/v4` is frozen pending audit. A v2 pair derives `amountIn` from its own balance
/// AFTER the caller has paid, which makes it the one venue this product can ship TODAY
/// where a sell tax is a property of the token rather than a property of the route.
/// See `V2LaunchToken` for the mechanism.
///
/// ── WHAT ONE `launch()` DOES ────────────────────────────────────────────────────────
///   1. deploys a `V2LaunchToken` at a CREATE2 address salted per caller, minting the whole
///      supply here;
///   2. resolves the pair on the INJECTED v2 factory - `getPair`, then `createPair` only if
///      it does not exist yet - so the same code runs against Uniswap v2, PancakeSwap v2,
///      SushiSwap or QuickSwap without a per-chain constant, and a pair a griefer created
///      first is simply used;
///   3. sends `platformSupplyBps` (default 1%) of TOTAL supply to `feeRecipient`, then moves
///      the rest of the supply plus the creator's quote into the pair and mints the initial
///      LP to itself;
///   4. locks that LP in `V2LpLocker` for exactly 90 days as PLATFORM custody (`LpMode` 3,
///      the only mode accepted since the owner decisions of 2026-10-17: no burn, no forever
///      lock, no creator-chosen duration); after expiry the platform withdraws it; and
///   5. calls `setPair`, which arms the two-directional tax. Order matters: seeding BEFORE
///      the pair is named is what keeps the initial liquidity untaxed without granting an
///      exemption that would outlive the launch.
///
/// ── WHAT IS GENUINELY DIFFERENT FROM THE V3 PATH, AND MUST BE SAID OUT LOUD ─────────
///   • **Liquidity is two-sided.** v3 seeds single-sided (the whole supply, zero quote) by
///     placing the range entirely above spot. A v2 pair has no ranges: `mint` on an empty
///     pair computes `sqrt(a0*a1)`, which is zero unless BOTH sides are funded. So a v2
///     launch requires the creator to supply real quote liquidity, and `minLiquidityOf`
///     sets a per-quote floor so a launch cannot open at a price one wei can move.
///   • **The opening price is the ratio of the two legs**, `quoteAmount / TOTAL_SUPPLY`,
///     not the reference price the v3 path encodes.
///   • **LP fees are not separately claimable** - see `V2LpLocker`.
///   • **The platform fee is charged on the token, not in a router**, because on v2 there
///     is no router of ours in the path to charge it in. The app's own fee (PadFeeRouter
///     `v2Buy`/`v2Sell`) is a separate, optional route charged in quote on top.
///   • **The platform keeps `platformShareBps` of the creator levy** (owner-settable, cap
///     50%, read live by every token of this launcher).
contract V2Launcher is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Category {
        MEME, // creator tax capped at 2%
        UTILITY // creator tax capped at 6%
    }

    /// @notice What happens to the opening LP. FOUR dispositions, and the naming is a
    /// safety property rather than a style one, so it is spelled out here once.
    ///
    /// **BURN means 0x…dEaD.** That address has no private key, so the LP behind a BURN
    /// launch is unrecoverable by the creator, by the platform, by this launcher and by
    /// anyone else, for ever. That is a fact about the address, not a policy anyone is
    /// choosing to keep - which is exactly why the two platform-custody modes below are NOT
    /// called burn anywhere in this codebase, in any event, or in any view. A token page
    /// that showed "LP burned" over LP the platform can retrieve would be lying to the
    /// buyer about the only thing that makes "burned" worth reading.
    ///
    /// Appended, never reordered: `LOCK`/`BURN` keep the wire values 0/1 that every existing
    /// caller, indexer and stored `Launch` already carries.
    enum LpMode {
        LOCK, // 0: LP -> V2LpLocker, released to the CREATOR after >= 90 days
        BURN, // 1: LP -> 0x…dEaD. No key. Recoverable by nobody, including us.
        PLATFORM, // 2: LP -> the platform owner AT LAUNCH. Retrievable by the platform at will.
        TIMED_PLATFORM // 3: LP -> V2LpLocker for >= 90 days, then the PLATFORM owner withdraws.
    }

    // ── fixed tokenomics, identical to the v3 and v4 paths ──
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;

    // ── policy caps, identical to `Launchpad` ──
    uint16 public constant MEME_TAX_CAP = 200; // 2%
    uint16 public constant UTILITY_TAX_CAP = 600; // 6%
    uint16 public constant MAX_LAUNCH_TAX = 3000; // 30% anti-snipe ceiling
    uint32 public constant MAX_LAUNCH_TAX_DURATION = 7 days;
    uint32 public constant MAX_MAXBUY_WINDOW = 1 days;
    uint16 public constant MIN_MAXBUY_BPS = 10; // 0.1% of supply - a floor, so nobody bricks their own launch

    /// @notice Ceiling on the max-SELL window and floor on the max-SELL size. Deliberately
    /// the SAME numbers as the buy side above (1 day, 0.1% of supply) - "do not exceed the
    /// buy side" is the rule, and matching it exactly is the least surprising way to obey.
    ///
    /// These two are mirrors of `V2LaunchToken.MAX_SELL_WINDOW` / `MIN_SELL_BPS`, which is
    /// where they are actually ENFORCED. They exist here so a creator gets `MaxSellConfig()`
    /// instead of a failed CREATE2, and so the numbers can be read off the launcher before
    /// paying. The token is the authority; if the two ever drift, the token wins and the
    /// launch reverts, which is the safe direction.
    uint32 public constant MAX_MAXSELL_WINDOW = 1 days;
    uint16 public constant MIN_MAXSELL_BPS = 10; // 0.1% of supply - the anti-honeypot floor

    uint32 public constant MIN_LOCK = 90 days; // V2LpLocker enforces it too
    uint16 public constant MAX_PLATFORM_FEE_BPS = 200; // matches V4Launcher
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    /// @notice The platform's share of the anti-snipe PREMIUM. Mirrored from
    /// `V2LaunchToken.ANTI_SNIPE_PLATFORM_BPS` (a constant there, in a contract with no
    /// setters) so the number a creator reads off the launcher before launching is the same
    /// number that is about to be compiled into their token. `_validate` asserts the two
    /// agree, so a future edit to one that forgets the other fails every launch rather than
    /// quietly mispricing them.
    uint16 public constant ANTI_SNIPE_PLATFORM_BPS = 10000; // 100% of the launch-tax premium, to the deployer

    /// @notice Ceiling on `burnBps` - the share of the creator levy destroyed on every taxed
    /// leg. Half, and this is POLICY rather than a safety bound: the same levy funds the
    /// holder dividend and the marketing wallet, which are the two things this launchpad
    /// actually promises, so a launch may not route all of it into the fire and still ship a
    /// split that can never pay. A creator who wants a pure-burn tokenomic gets there by
    /// raising `burnBps` to the cap and LOWERING `taxBps`, which burns the same fraction of
    /// supply and costs their traders less.
    uint16 public constant MAX_BURN_BPS = 5000;

    /// @notice Ceiling on `quoteSkimBps` - `V2DividendRouter`'s buy-side dividend cut, taken
    /// in QUOTE. Deliberately NOT under the creator-tax caps above: not one wei of it is
    /// creator revenue (it goes straight to `RewardsVault.fundHolders`, which runs no split),
    /// so capping it as though it were the creator's would be measuring the wrong thing. It
    /// is capped anyway, because it is still a cost a buyer pays and a launch should not be
    /// able to advertise a dividend that eats the trade funding it.
    uint16 public constant MAX_QUOTE_SKIM_BPS = 500; // 5% of the quote a buy brings in

    /// @notice Ceiling on the decimals of a creator-chosen dividend asset. Mirrors
    /// `RewardsVault.MAX_REWARD_DECIMALS`, and the reason is scale rather than taste: the
    /// vault books wei of that asset into an accumulator every later transfer multiplies
    /// out, so a 36-decimal reward walks it to its ceiling in a handful of rounds where an
    /// 18-decimal one never does. Checked HERE as well as there so an unusable choice fails
    /// at launch, where the creator can still change it, rather than being discovered on the
    /// first distribution.
    uint256 public constant MAX_DIVIDEND_DECIMALS = 27;

    // ── config ──
    IUniswapV2Factory public immutable factory; // INJECTED: Uniswap v2 / PancakeSwap v2 / ...
    address public immutable feeRecipient; // platform fee + creation fee land here

    /// @notice The platform fee stamped into every new `V2LaunchToken`, in bps of each taxed
    /// leg. Charged by the TOKEN, so a raw PancakeSwap trade pays it.
    ///
    /// ── SETTABLE, AND WHY THAT DOES NOT WEAKEN ANYTHING ─────────────────────────────────
    /// It used to be `immutable` here, which made "the fee cannot move" a property of the
    /// LAUNCHER. That was never where the property mattered, and it cost a redeploy to change
    /// a number that is only ever read once per launch. What actually protects a holder is one
    /// level down: `V2LaunchToken.platformFeeBps` is `immutable` PER TOKEN, written from this
    /// value in the token's constructor and unreachable by anything afterwards - the token has
    /// no setters at all. So moving this value moves what FUTURE launches are stamped with and
    /// cannot reach one wei of an existing one.
    ///
    /// That is the invariant to hold on to, and `test/FeesAndCaps.t.sol` asserts it directly:
    /// launch, change this, launch again, and the first token still reports and still charges
    /// the old rate.
    uint16 public platformFeeBps;

    // ── owner decisions 2026-10-17 ─────────────────────────────────────────────────────
    /// @notice The platform's share of every launch's CREATOR levy, in bps. Owner-settable
    /// (`setPlatformShareBps`), HARD CAP 50%, default 0. NOT stamped: every `V2LaunchToken`
    /// this launcher deployed reads it live on each taxed leg (`V2LaunchToken.platformShareBps`),
    /// so a change applies to existing launches as well as new ones. A move between the
    /// creator's bucket and the platform's - the trader pays the same.
    uint16 public platformShareBps;
    uint16 public constant MAX_PLATFORM_SHARE_BPS = 5000;
    /// @notice The share of TOTAL supply sent to `feeRecipient` at creation, in the launch tx,
    /// before the pair is seeded. Owner-settable in either direction within 0..1% for FUTURE
    /// launches (default 1%); each launch's rate is stamped in `platformSupplyOf`. The platform
    /// gets no tax, anti-snipe, max-buy or max-sell exemption with it (`V2LaunchToken` exempts
    /// nobody but the launcher, itself and the RewardsVault).
    uint16 public platformSupplyBps;
    uint16 public constant MAX_PLATFORM_SUPPLY_BPS = 100;
    mapping(address => uint16) public platformSupplyOf; // token => the cut it was launched with

    address public immutable vaultFactory;
    V2LpLocker public immutable locker;

    address public admin;

    struct QuoteConfig {
        bool allowed;
        uint256 minLiquidity; // floor on the creator's initial quote leg, in quote units
        uint256 creationFee; // flat fee to launch against this quote (0 allowed)
    }

    struct Launch {
        address creator;
        address quote;
        address pair;
        Category category;
        LpMode lpMode;
        uint16 baseTaxBps;
        uint16 launchTaxBps;
        uint32 launchTaxDuration;
        uint64 unlockTime; // 0 for BURN
        uint256 lpMinted; // LP handed to the locker / dEaD
        uint256 quoteSeeded; // quote that actually landed in the pair
        address vault; // RewardsVault (0 = no fee split)
        uint64 createdAt;
        uint16 burnBps; // share of the creator levy sent to dEaD (0 = off)
        uint16 quoteSkimBps; // V2DividendRouter's buy-side dividend skim (0 = off)
    }

    mapping(address => QuoteConfig) public quoteConfig;
    mapping(address => Launch) internal launches;
    address[] public allTokens;

    error NotAdmin();
    error ZeroAddress();
    error BadConfig();
    error BadFee();
    error BadQuote();
    error QuoteDecimals();
    error ThinLiquidity();
    error TaxCap();
    error LaunchTaxTooHigh();
    error LaunchTaxBelowBase();
    error LaunchTaxWindow();
    error LaunchTaxPairing();
    error MaxBuyConfig();
    /// Sell cap half-configured, over `MAX_MAXSELL_WINDOW`, or under `MIN_MAXSELL_BPS`.
    error MaxSellConfig();
    /// `dividendToken` is the quote, is not a contract, or has too many decimals.
    error BadDividendToken();
    /// A `dividendToken` with `holdersBps == 0`: no vault would exist to pay it.
    error DividendWithoutVault();
    /// A `dividendToken` with `quoteSkimBps == 0`: a vault exists, but on this venue NOTHING
    /// would ever reach it to be paid out in that asset. See `_validate`.
    error DividendWithoutFunding();
    error BadSplit();
    error BurnCap();
    error SkimCap();
    error SkimWithoutVault();
    error PlatformSliceMismatch();
    error PairNotVirgin();
    error PairMismatch();
    error NoLiquidityMinted();
    error UnknownLaunch();
    /// @notice Only `LpMode.TIMED_PLATFORM` (3) is accepted (owner decision 2026-10-17).
    error LpModeRetired();

    event QuoteSet(address indexed quote, bool allowed, uint256 minLiquidity, uint256 creationFee);
    event AdminSet(address indexed admin);
    /// @notice The per-leg platform fee future launches will be stamped with has changed.
    /// Existing tokens are unaffected - theirs is `immutable` and was fixed at their launch.
    event PlatformFeeSet(uint16 platformFeeBps);
    event PlatformShareSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyBpsSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);
    event Launched(
        address indexed token,
        address indexed creator,
        address indexed quote,
        address pair,
        LpMode lpMode,
        uint256 totalSupply,
        uint256 quoteSeeded,
        uint256 lpMinted,
        uint64 unlockTime,
        uint64 timestamp
    );
    event MetadataURI(address indexed token, string name, string symbol, string metadataURI);
    /// @notice THE OPENING LP WENT TO THE PLATFORM, at launch, and this is the loud record of
    /// it. Emitted only for `LpMode.PLATFORM`, where the LP is handed over immediately and
    /// the platform can pull the liquidity out of the pair at any moment thereafter.
    ///
    /// Three indexed topics so it is greppable from any direction an observer might come at
    /// it: by token (a launch page checking its own history), by pair (a liquidity watcher),
    /// and by recipient (anyone auditing what one platform wallet has accumulated). There is
    /// no honest way to make this disposition quiet, and no reason to want one.
    event LpToPlatform(address indexed token, address indexed pair, address indexed to, uint256 amount);
    /// @notice The dividend asset a launch was born with, when the creator chose one.
    /// address(0) launches pay in the pairing asset and emit nothing.
    event DividendToken(address indexed token, address indexed vault, address indexed dividendToken);
    /// @notice THE LAUNCH'S FEE CONFIG, ON CHAIN, IN ONE PLACE, at the moment it is fixed.
    /// Everything here is immutable on the token afterwards, so this event is the whole
    /// contract between the platform, the creator and every trader who ever touches it - and
    /// specifically it is where `antiSnipePlatformBps` becomes something a creator was told
    /// rather than something they had to go and read out of bytecode.
    /// @param antiSnipePlatformBps the platform's cut OF THE ANTI-SNIPE PREMIUM only, so it
    /// is worth exactly zero once the premium has decayed to `baseTaxBps`.
    /// @param quoteSkimBps the router's buy-side dividend cut, taken in quote, 100% to holders.
    event LaunchFees(
        address indexed token,
        uint16 baseTaxBps,
        uint16 launchTaxBps,
        uint16 platformFeeBps,
        uint16 antiSnipePlatformBps,
        uint16 burnBps,
        uint16 quoteSkimBps
    );

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /// @param factory_ the chain's v2 factory. NOT hardcoded, and never derived from: BSC
    ///        runs PancakeSwap v2, everything else runs a Uniswap v2 fork, and their pair
    ///        init-code hashes differ, so the periphery's `pairFor` CREATE2 formula would
    ///        silently compute the wrong address on half the chains we ship to.
    /// @param platformOwner_ becomes the `V2LpLocker` owner (can extend locks, never shorten).
    constructor(
        address factory_,
        address feeRecipient_,
        uint16 platformFeeBps_,
        address vaultFactory_,
        address platformOwner_
    ) {
        if (factory_ == address(0) || feeRecipient_ == address(0) || vaultFactory_ == address(0)) {
            revert ZeroAddress();
        }
        if (platformFeeBps_ > MAX_PLATFORM_FEE_BPS) revert BadFee();
        factory = IUniswapV2Factory(factory_);
        feeRecipient = feeRecipient_;
        platformFeeBps = platformFeeBps_;
        platformSupplyBps = MAX_PLATFORM_SUPPLY_BPS;
        vaultFactory = vaultFactory_;
        admin = msg.sender;
        locker = new V2LpLocker(address(this), platformOwner_ == address(0) ? msg.sender : platformOwner_);
    }

    // =====================================================================
    //                              ADMIN
    // =====================================================================

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        admin = newAdmin;
        emit AdminSet(newAdmin);
    }

    /// @notice Set the platform fee FUTURE launches are stamped with, within
    /// `MAX_PLATFORM_FEE_BPS`.
    /// @dev Safe in both directions for exactly one reason, and it is worth naming rather than
    /// assuming: `V2LaunchToken.platformFeeBps` is `immutable`, so this value is copied into a
    /// token's bytecode at birth and nothing - not this function, not a future admin, not the
    /// launcher itself - can move it afterwards. A creator and their traders are charged the
    /// number that was live when they launched, for ever.
    function setPlatformFeeBps(uint16 v) external onlyAdmin {
        if (v > MAX_PLATFORM_FEE_BPS) revert BadFee();
        platformFeeBps = v;
        emit PlatformFeeSet(v);
    }

    /// @notice Set the platform's share of the creator levy, at most 50%. Applies to every
    /// launch of this launcher, existing and new, from the next taxed transfer.
    function setPlatformShareBps(uint16 bps) external onlyAdmin {
        if (bps > MAX_PLATFORM_SHARE_BPS) revert BadFee();
        emit PlatformShareSet(platformShareBps, bps);
        platformShareBps = bps;
    }

    /// @notice Set the platform's supply cut for FUTURE launches, 0..1%, either direction.
    /// A launch keeps the rate it was created with (`platformSupplyOf`).
    function setPlatformSupplyBps(uint16 bps) external onlyAdmin {
        if (bps > MAX_PLATFORM_SUPPLY_BPS) revert BadConfig();
        emit PlatformSupplyBpsSet(platformSupplyBps, bps);
        platformSupplyBps = bps;
    }

    /// @notice Allow (or revoke) a pairing asset, with the minimum opening liquidity and the
    /// creation fee that apply to it. Both are per-quote because they are denominated in it:
    /// "at least 1 unit" means 1e18 for WETH and 1e6 for USDC.
    /// @dev The allowlist is the ONLY defence against a hostile quote token. This launcher
    /// hands the creator's quote straight to the pair and mints from the pair's realised
    /// balances, so a fee-on-transfer or rebasing quote does not corrupt anything here - it
    /// simply opens at a different price than the creator asked for. A quote with a transfer
    /// HOOK is the real hazard, and `launch` is `nonReentrant` with no state left half
    /// written across the transfer. Still: allowlist plain ERC-20s.
    function setQuote(address quote, bool allowed, uint256 minLiquidity, uint256 creationFee) external onlyAdmin {
        if (quote == address(0)) revert ZeroAddress();
        if (allowed) {
            if (minLiquidity == 0) revert BadConfig();
            // Guarded only when ENABLING, so a mistakenly-added quote can always be removed.
            if (IERC20Metadata(quote).decimals() > 27) revert QuoteDecimals();
        }
        quoteConfig[quote] = QuoteConfig(allowed, minLiquidity, creationFee);
        emit QuoteSet(quote, allowed, minLiquidity, creationFee);
    }

    // =====================================================================
    //                              LAUNCH
    // =====================================================================

    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        address quote; // pairing asset; must be allow-listed
        uint256 quoteAmount; // creator's opening liquidity, >= minLiquidityOf(quote)
        Category category;
        LpMode lpMode; // MUST be TIMED_PLATFORM (3); every other mode reverts `LpModeRetired`
        uint16 taxBps; // steady creator tax
        uint16 launchTaxBps; // elevated anti-snipe tax (0 = none), decays to taxBps
        uint32 launchTaxDuration; // TIME axis, seconds
        uint32 lockDuration; // IGNORED: the LP lock is always exactly MIN_LOCK (90 days)
        uint32 maxBuyWindow; // anti-snipe per-tx buy cap window (0 = off)
        uint16 maxBuyBps; // anti-snipe per-tx buy cap, bps of supply
        uint32 maxSellWindow; // anti-dump per-tx SELL cap window (0 = off, <= MAX_MAXSELL_WINDOW)
        uint16 maxSellBps; // anti-dump per-tx SELL cap, bps of supply (0 = off, >= MIN_MAXSELL_BPS)
        uint16 holdersBps; // fee split: creator tax -> holder dividends
        uint16 marketingBps; // fee split: creator tax -> marketing wallet
        address marketing; // marketing wallet (0 = creator)
        /// @dev The ERC-20 holders are paid dividends in. address(0) - the default, and the
        /// behaviour of every launch before this field existed - pays in the PAIRING ASSET.
        /// Anything else must be a contract with <= MAX_DIVIDEND_DECIMALS decimals and must
        /// not be the quote (the vault spells "pay in quote" as address(0), and having the
        /// same asset in both of its buckets is two subtraction bugs of downside for no
        /// benefit).
        ///
        /// REQUIRES BOTH `holdersBps != 0` AND `quoteSkimBps != 0`, and the second is the one
        /// that surprises people. With no holders' share there is no vault at all; with no
        /// quote skim there is a vault that nothing ever funds, because on this venue the levy
        /// arrives as the launch token and the token side of the split is off by default. See
        /// `_validate` for the whole argument and for why it is refused rather than wired.
        address dividendToken;
        uint16 burnBps; // share of the creator levy burned to dEaD (0 = off, <= MAX_BURN_BPS)
        uint16 quoteSkimBps; // router dividend skim on incoming quote (0 = off, <= MAX_QUOTE_SKIM_BPS)
        bytes32 salt; // CREATE2 salt; change it to retry a launch someone griefed
    }

    function launch(LaunchParams calldata p) external nonReentrant returns (address token, address pair) {
        _validate(p);

        QuoteConfig memory qc = quoteConfig[p.quote];
        if (qc.creationFee > 0) IERC20(p.quote).safeTransferFrom(msg.sender, feeRecipient, qc.creationFee);

        token = _deployToken(p);
        pair = _resolvePair(token, p.quote);

        // ── the platform's supply cut (owner decision 2026-10-17) ─────────────────────────
        // Out of TOTAL supply, before the pair is seeded, as a plain transfer: the pair is not
        // armed yet, so nothing is levied on it, and the platform gets no exemption from it
        // afterwards. Stamped per launch, so a later `setPlatformSupplyBps` cannot reach it.
        uint16 cut = platformSupplyBps;
        platformSupplyOf[token] = cut;
        uint256 cutAmount = (TOTAL_SUPPLY * cut) / 10000;
        if (cutAmount != 0) {
            IERC20(token).safeTransfer(feeRecipient, cutAmount);
            emit PlatformSupplyTaken(token, feeRecipient, cutAmount, cut);
        }

        // ── seed ─────────────────────────────────────────────────────────────────────
        // Straight into the pair, then `mint`. Deliberately NOT through the v2 periphery
        // router's `addLiquidity`: that computes the pair address with a hardcoded
        // init-code hash (wrong on PancakeSwap), and its own quoting reverts against a
        // fee-on-transfer token. Sending the legs and calling `mint` is what the router
        // does underneath anyway, minus both problems.
        //
        // The tax is NOT armed yet (`setPair` comes after the mint), so the supply arrives
        // whole. Any quote a griefer donated to the pair address before we existed is
        // absorbed into this position rather than reverting the launch: donating to a pool
        // you hold no LP in is a gift to a locked position, so treating it as an attack
        // would only hand a griefer a 1-wei denial of service.
        //
        // THE ORDER OF THESE TWO LINES IS A SECURITY PROPERTY, not a style choice. The quote
        // is the only untrusted contract in this function, and moving it is the only moment
        // control can leave. It moves FIRST, while the pair still holds zero of our token -
        // so a quote with a transfer hook that reenters finds a pool it cannot mint from
        // (`sqrt(amount0 * amount1)` is zero with one leg empty) and cannot swap against
        // (zero reserves). Funding the token leg first would open a window in which a
        // callback could mint the opening LP to itself.
        IERC20(p.quote).safeTransferFrom(msg.sender, pair, p.quoteAmount);
        IERC20(token).safeTransfer(pair, TOTAL_SUPPLY - cutAmount);

        uint256 lpBefore = IERC20(pair).balanceOf(address(this));
        IUniswapV2Pair(pair).mint(address(this));
        // Measured, never taken on the pair's word: `mint` returns a number, and the pair
        // is an address the factory chose, not one we deployed. The pair also permanently
        // burns MINIMUM_LIQUIDITY (1000 wei of LP) to address(0) on this first mint, so
        // `lpMinted + 1000 == pair.totalSupply()` - that dust is unrecoverable by
        // construction and counts as burned, not as float.
        uint256 lpMinted = IERC20(pair).balanceOf(address(this)) - lpBefore;
        if (lpMinted == 0) revert NoLiquidityMinted();

        // ── arm the tax ──────────────────────────────────────────────────────────────
        // After the mint (so seeding was untaxed) and before this function returns (so no
        // trade can ever happen against an unarmed pair). One-shot on the token.
        V2LaunchToken(token).setPair(pair);

        uint64 unlockTime = _disposeLp(token, pair, lpMinted);

        Launch storage L = launches[token];
        L.creator = msg.sender;
        L.quote = p.quote;
        L.pair = pair;
        L.category = p.category;
        L.lpMode = p.lpMode;
        L.baseTaxBps = p.taxBps;
        L.launchTaxBps = p.launchTaxBps;
        L.launchTaxDuration = p.launchTaxDuration;
        L.unlockTime = unlockTime;
        L.lpMinted = lpMinted;
        L.quoteSeeded = p.quoteAmount;
        L.createdAt = uint64(block.timestamp);
        L.burnBps = p.burnBps;
        L.quoteSkimBps = p.quoteSkimBps;
        allTokens.push(token);

        if (p.holdersBps > 0 || p.marketingBps > 0) {
            L.vault = _wireVault(token, pair, p);
        }

        emit MetadataURI(token, p.name, p.symbol, p.metadataURI);
        emit LaunchFees(
            token, p.taxBps, p.launchTaxBps, platformFeeBps, ANTI_SNIPE_PLATFORM_BPS, p.burnBps, p.quoteSkimBps
        );
        emit Launched(
            token,
            msg.sender,
            p.quote,
            pair,
            p.lpMode,
            TOTAL_SUPPLY,
            p.quoteAmount,
            lpMinted,
            unlockTime,
            uint64(block.timestamp)
        );
    }

    // =====================================================================
    //                          LAUNCH INTERNALS
    // =====================================================================

    function _validate(LaunchParams calldata p) private view {
        // One LP disposition (owner decision 2026-10-17): 90 days, then the PLATFORM. Other
        // modes are REFUSED rather than silently rewritten, so a caller that asked for a burn
        // or a creator lock - and showed its user that - fails instead of shipping something
        // else. The web's current call (lpMode 3) is exactly what passes.
        if (p.lpMode != LpMode.TIMED_PLATFORM) revert LpModeRetired();
        if (p.taxBps > (p.category == Category.MEME ? MEME_TAX_CAP : UTILITY_TAX_CAP)) revert TaxCap();
        if (p.launchTaxBps > MAX_LAUNCH_TAX) revert LaunchTaxTooHigh();
        if (!(p.launchTaxBps == 0 || p.launchTaxBps >= p.taxBps)) revert LaunchTaxBelowBase();
        if (p.launchTaxDuration > MAX_LAUNCH_TAX_DURATION) revert LaunchTaxWindow();
        // An elevated launch tax and its decay window must be set together, or the
        // anti-snipe silently no-ops (currentTaxBps short-circuits on either being absent).
        if ((p.launchTaxBps > p.taxBps) != (p.launchTaxDuration > 0)) revert LaunchTaxPairing();

        QuoteConfig memory qc = quoteConfig[p.quote];
        if (!qc.allowed) revert BadQuote();
        if (p.quoteAmount < qc.minLiquidity) revert ThinLiquidity();

        // Max-buy: fully off, or fully configured. A window with no cap (or a cap with no
        // window) is a setting a creator would believe in and that would do nothing.
        if (p.maxBuyWindow != 0 || p.maxBuyBps != 0) {
            if (
                p.maxBuyWindow == 0 || p.maxBuyWindow > MAX_MAXBUY_WINDOW || p.maxBuyBps < MIN_MAXBUY_BPS
                    || p.maxBuyBps > 10000
            ) revert MaxBuyConfig();
        }

        // Max-sell: the same "all or nothing" rule as the buy side, plus the two bounds that
        // stop it being a honeypot. Both bounds are re-enforced in `V2LaunchToken`'s
        // constructor - see the fence there for why the token, not this launcher, is the
        // authority. This copy exists so the failure a creator sees is a named error.
        if (p.maxSellWindow != 0 || p.maxSellBps != 0) {
            if (
                p.maxSellWindow == 0 || p.maxSellWindow > MAX_MAXSELL_WINDOW || p.maxSellBps < MIN_MAXSELL_BPS
                    || p.maxSellBps > 10000
            ) revert MaxSellConfig();
        }

        // Dividend asset. Checked the way `RewardsVault.setRewardToken` checks it, because
        // that is the call this is about to make on the creator's behalf: an asset that
        // would fail there fails HERE instead, before a token exists and while re-submitting
        // costs nothing. The alternative - accepting it and letting the vault's require()
        // revert - would surface as a string from a contract the creator never named.
        if (p.dividendToken != address(0)) {
            // No vault, no dividend. `_wireVault` only runs when a split is configured, so
            // without a holders' share the chosen asset would be silently discarded and the
            // launch page would advertise a payout in an asset nothing pays out.
            if (p.holdersBps == 0) revert DividendWithoutVault();
            // A VAULT, AND STILL NOTHING TO PAY OUT OF. This is the same failure one level
            // down and it is the harder one to see, so it gets its own error.
            //
            // On this venue the creator levy arrives as the LAUNCH TOKEN - a v2 pair tolerates
            // a fee-on-transfer input, which is the whole reason the tax can be levied on both
            // legs here. `RewardsVault.distribute` routes the holders' bps of that token-side
            // income only when `taxTokenToHolders` is on, and for a NAMED FOREIGN ASSET
            // `_wireVault` passes it OFF on purpose (see the note there: turning it on means
            // SELLING the launch token on every distribution, which is a separate decision and
            // the creator's to make). Note the "foreign": when no asset is named `_wireVault`
            // turns it ON and pays holders in the launch token itself, which sells nothing -
            // that is the case this check is NOT about and must not be confused with.
            // So with the token side off, the holders' bps is computed against the QUOTE the
            // vault has received - and on this venue the only thing that ever sends it quote
            // is `V2DividendRouter`, out of `quoteSkimBps`.
            //
            // Set an asset and leave the skim at zero and every one of those numbers is zero:
            // `tHolders` is zero because the token side is off, `qHolders` is zero because no
            // quote arrives, the holders' share folds into the creator on every round, and the
            // launch page advertises a payout in an asset that will never be bought. Nothing
            // reverts and nothing is logged. That silence is the bug.
            //
            // Refused rather than wired, and the alternative is worth naming: `_wireVault`
            // COULD pass `includeTokenTax = true` and make the config self-funding. It would
            // also make every distribution sell the creator's token into their own pair, for
            // ever, as a side effect of a field that only names an asset. A creator who wants
            // that owns `setRewardToken` and can turn it on in one call - which is exactly
            // where a decision with that shape belongs.
            //
            // Nothing legitimate is blocked by refusing here, and refusing is right HERE and
            // wrong one line over. The difference is the asset. A FOREIGN asset cannot be
            // funded on this venue without selling the launch token, so refusing costs the
            // creator a re-submission and costs holders nothing. The launch TOKEN can be, and
            // is: see the `else` in `_wireVault`. Extending this revert to cover
            // `holdersBps != 0 && quoteSkimBps == 0` - which was the tempting one-liner, since
            // it subsumes this check - would have banned the commonest v2 launch there is
            // (holder reflections out of the tax) and forced every creator who wants holder
            // dividends to levy the router's quote skim on buyers as well: a second charge, on
            // a route a buyer can simply decline by going to the AMM's own router.
            //
            // A creator who wants a foreign payout asset funded some other way launches with
            // `dividendToken == 0` and calls `setRewardToken` themselves; they hold that seat
            // from the moment the launch returns.
            if (p.quoteSkimBps == 0) revert DividendWithoutFunding();
            // The vault reserves address(0) for "pay in the quote", so naming the quote
            // explicitly is a different value for the same intent - and it would put one
            // asset in both of the vault's buckets. Route it through the default instead.
            if (p.dividendToken == p.quote) revert BadDividendToken();
            if (p.dividendToken.code.length == 0) revert BadDividendToken();
            if (_decimalsOf(p.dividendToken) > MAX_DIVIDEND_DECIMALS) revert BadDividendToken();
        }

        if (uint256(p.holdersBps) + p.marketingBps > 10000) revert BadSplit();
        if (p.burnBps > MAX_BURN_BPS) revert BurnCap();
        if (p.quoteSkimBps > MAX_QUOTE_SKIM_BPS) revert SkimCap();
        // A skim with nowhere to go. `_wireVault` only runs when a split is configured, so
        // without one `distributor` stays zero, the router finds no vault and silently skims
        // nothing - a creator would ship a launch page advertising a dividend that structurally
        // cannot pay. Fail at launch, where it costs a re-submission, not in production.
        if (p.quoteSkimBps != 0 && p.holdersBps == 0) revert SkimWithoutVault();
    }

    /// @dev An ERC-20's `decimals()`, read the way `RewardsVault._decimalsOf` reads it:
    /// decoded as a FULL WORD rather than cast to uint8, so a token answering 2**160 is
    /// rejected instead of quietly reading as 0 and passing the ceiling check.
    function _decimalsOf(address t) private view returns (uint256) {
        (bool s, bytes memory d) = t.staticcall(abi.encodeCall(IERC20Metadata.decimals, ()));
        if (!s || d.length < 32) revert BadDividendToken();
        return abi.decode(d, (uint256));
    }

    /// @dev THE TOKEN'S CONSTRUCTOR ARGUMENTS, DERIVED ONCE. Both the launch path and
    /// `predictToken` need this exact struct, and it used to be spelled out at both call
    /// sites - which made every new `LaunchParams` field cost three copies (the calldata
    /// decode plus two hand-written encodes) and made a field added to one copy and missed in
    /// the other a silent divergence between the address a creator was quoted and the address
    /// they land on. One function, two callers, and the compiler now catches the omission.
    /// @param who the creator: `msg.sender` when launching, the `caller` argument when
    /// predicting on someone's behalf.
    function _tokenConfig(LaunchParams calldata p, address who)
        private
        view
        returns (V2LaunchToken.Config memory)
    {
        return V2LaunchToken.Config({
            name: p.name,
            symbol: p.symbol,
            metadataURI: p.metadataURI,
            supply: TOTAL_SUPPLY,
            creator: who,
            treasury: who, // repointed to the RewardsVault by `_wireVault` if a split is configured
            baseTaxBps: p.taxBps,
            launchTaxBps: p.launchTaxBps,
            launchTaxDuration: p.launchTaxDuration,
            maxBuyWindow: p.maxBuyWindow,
            maxBuyTokens: uint128((TOTAL_SUPPLY * p.maxBuyBps) / 10000),
            maxSellWindow: p.maxSellWindow,
            maxSellTokens: uint128((TOTAL_SUPPLY * p.maxSellBps) / 10000),
            platformRecipient: feeRecipient,
            platformFeeBps: platformFeeBps,
            burnBps: p.burnBps,
            quoteSkimBps: p.quoteSkimBps
        });
    }

    function _deployToken(LaunchParams calldata p) private returns (address) {
        // DELEGATECALL into the deployer library, so the CREATE2 is still issued by THIS
        // contract: same token address, same `launchpad`, same exempt set, same mint target
        // as when this line read `new V2LaunchToken{salt: ...}`. The library exists to keep
        // the token's 14,083 bytes of creation code out of this contract's budget and for no
        // other reason - see its header for what would break if it were called instead.
        // Caller-scoped salt, so nobody can squat the address another creator is about to
        // land on, and a griefed creator retries with a different salt for a clean slate.
        V2LaunchToken t = V2LaunchToken(V2TokenDeployer.deploy(_tokenConfig(p, msg.sender), msg.sender, p.salt));
        // The mirrored `ANTI_SNIPE_PLATFORM_BPS` is only worth having if it is genuinely the
        // same number, so it is checked against the token that was JUST DEPLOYED rather than
        // against a constant in this file's own source. That distinction matters: this reads
        // the rate out of the bytecode the creator's traders will actually be charged by, so
        // an edit to one side that forgets the other reverts every launch loudly instead of
        // shipping tokens that levy a rate nobody published. One staticcall, once per launch.
        if (t.ANTI_SNIPE_PLATFORM_BPS() != ANTI_SNIPE_PLATFORM_BPS) revert PlatformSliceMismatch();
        return address(t);
    }

    /// @dev Resolve the pair WITHOUT assuming ours is the first transaction to touch it.
    /// The token address is a CREATE2 address, so it is predictable before it exists and a
    /// griefer can call `createPair` on it first. That is fine - a pair with no LP is inert
    /// and belongs to nobody, so we adopt it. What is NOT fine is a pair that already has LP
    /// minted: whoever holds it set the price and would own a slice of the opening
    /// liquidity, so the launch refuses rather than minting into it. (It should be
    /// unreachable - minting needs BOTH legs and this launcher holds the entire supply -
    /// but "unreachable" and "unchecked" are not the same thing, and the recovery is free:
    /// relaunch with a different salt.)
    function _resolvePair(address token, address quote) private returns (address pair) {
        pair = factory.getPair(token, quote);
        if (pair == address(0)) pair = factory.createPair(token, quote);
        if (pair == address(0)) revert PairMismatch();
        // The factory is injected config, so confirm it returned a pair over OUR two assets
        // rather than trusting the address it handed back.
        address t0 = IUniswapV2Pair(pair).token0();
        address t1 = IUniswapV2Pair(pair).token1();
        if (!((t0 == token && t1 == quote) || (t0 == quote && t1 == token))) revert PairMismatch();
        if (IUniswapV2Pair(pair).totalSupply() != 0) revert PairNotVirgin();
    }

    /// @dev THE ONE DISPOSITION (owner decision 2026-10-17): the LP goes to `V2LpLocker` for
    /// exactly `MIN_LOCK` (90 days) as PLATFORM custody. No burn, no forever lock, no
    /// creator-chosen duration; `_validate` refuses every other `LpMode`.
    ///
    /// The beneficiary is `locker.owner()` at launch (snapshotted by `registerPlatform`), so
    /// there is exactly one "the platform" in the system and it moves only through
    /// `Ownable2Step`. After expiry the locker's `unlock` pays it and emits `Withdrawn` plus
    /// `PlatformWithdrawn`; `locker.lockInfo(token)` / `lockOf(token)` carry the unlock time.
    function _disposeLp(address token, address pair, uint256 lpMinted) private returns (uint64 unlockTime) {
        unlockTime = uint64(block.timestamp + MIN_LOCK);
        // Transfer first, register second: `V2LpLocker` proves custody against its own pooled
        // balance and would reject a promise it cannot back.
        IERC20(pair).safeTransfer(address(locker), lpMinted);
        locker.registerPlatform(token, pair, lpMinted, unlockTime);
    }

    /// @dev Deploy the RewardsVault, point the tax at it, and - if the creator chose one -
    /// set the dividend asset before anybody can trade.
    ///
    /// ── WHY THE LAUNCHER BRIEFLY HOLDS THE CREATOR SEAT ──────────────────────────────
    /// `RewardsVault.setRewardToken` is `onlyCreator`, and that is correct and load-bearing:
    /// the payout asset is the creator's revenue config, and a platform admin who could
    /// rewrite it could redirect a whole launch's dividends. So rather than add a
    /// launcher-callable back door to the vault - which would be a permanent new power over
    /// every launch, present for ever, to solve a problem that lasts three calls - the
    /// launcher is BORN as the creator, sets the asset, and hands the seat over inside this
    /// same transaction. After `setCreator` the launcher has exactly the powers it had
    /// before: `setExcluded`, and nothing else.
    ///
    /// Three details make the handover exact rather than approximate:
    ///   • `marketing` is resolved to the real creator HERE, because the vault's own default
    ///     for `marketing == 0` is "the creator" - which would have resolved to the launcher
    ///     during its brief tenure and stuck there. When `p.marketing` is set, or when no
    ///     dividend asset was chosen, this line is a no-op.
    ///   • `setCreator` runs `_rotateExcluded(launcher, creator)`, which excludes the
    ///     incoming creator (its tax bucket must not self-dividend) and would normally
    ///     re-include the outgoing one - except it explicitly refuses to un-exclude the
    ///     `launchpad`, which is what the launcher still is. So the exemption set lands
    ///     identically to a launch that never took the seat.
    ///   • `includeTokenTax` is passed FALSE: the creator picked a payout ASSET, not a new
    ///     split. False is the vault's own default, so a launch with a dividend token differs
    ///     from one without it in exactly one field. Routing the token-denominated tax to
    ///     holders as well is a real and separate decision, and it stays the creator's to
    ///     make afterwards with the same `setRewardToken` call.
    ///
    /// ── WHAT THIS DELIBERATELY DOES NOT DO ──────────────────────────────────────────
    /// It does not set the vault's SWAPPER. Converting collected quote into the chosen asset
    /// needs a venue adapter, and `RewardsVault.setSwapper` is creator-owned for a sharper
    /// reason than `setRewardToken` is: an adapter is handed the holders' slice to convert,
    /// so a hostile one can keep it. The vault's own argument for why creator ownership is
    /// safe - "the creator could already take that slice with `setSplit(0)`, so this grants
    /// no new power" - does NOT transfer to the platform, which cannot. Wiring a
    /// platform-chosen adapter into every launch would be a genuinely new trust assumption
    /// and it is not one this change is entitled to make on its own.
    /// The consequence, stated rather than hidden: until the creator sets an adapter, a
    /// launch that named a dividend asset still pays its rounds in the quote, via the
    /// vault's documented fallback, which emits `RewardSwapFailed` every time it happens.
    /// The asset is recorded correctly and starts being honoured the moment a venue exists.
    function _wireVault(address token, address pair, LaunchParams calldata p) private returns (address vault) {
        bool custom = p.dividendToken != address(0);
        vault = IVaultFactory(vaultFactory).create(
            token,
            p.quote,
            address(this),
            admin,
            custom ? address(this) : msg.sender,
            p.marketing == address(0) ? msg.sender : p.marketing,
            p.holdersBps,
            p.marketingBps
        );
        V2LaunchToken(token).setDistributor(vault); // creator tax now accrues to the vault
        // The pair holds the entire float; letting it earn dividends would route the holders'
        // slice straight back into the LP and dilute every real holder to nothing.
        IRewardsVaultMin(vault).setExcluded(pair, true);
        IRewardsVaultMin(vault).setExcluded(address(locker), true);
        // The platform's fee bucket is revenue, not a holding.
        IRewardsVaultMin(vault).setExcluded(feeRecipient, true);
        if (custom) {
            IRewardsVaultMin(vault).setRewardToken(p.dividendToken, false);
            IRewardsVaultMin(vault).setCreator(msg.sender);
            emit DividendToken(token, vault, p.dividendToken);
        } else if (p.quoteSkimBps == 0) {
            // NOTHING WILL EVER SEND THIS VAULT QUOTE, so the holders' bps has to be paid out
            // of the only income this venue produces: the launch TOKEN. Every leg of the levy
            // arrives in-token here (a v2 pair prices a swap off its own balance afterwards,
            // which is what lets the sell leg carry a fee at all), and the vault pays the
            // holders' bps of the quote side unconditionally but of the token side only when a
            // payout asset is named. With no skim there is no quote and no named asset, so the
            // holders' share folded into the creator on every round and a launch page showing
            // "holders 30%" paid holders zero. `reflectTokenTax` names the LAUNCH TOKEN as the
            // payout asset, which is the one choice that needs no venue and sells nothing: the
            // slice is booked to holders and sits here until claimed, and the pair never moves.
            //
            // The `custom` arm above is NOT the same case and is deliberately left refusing at
            // `_validate` instead: a creator who named a FOREIGN asset cannot be paid in it
            // without selling the launch token, and that is their decision to make, not a side
            // effect of a field that only names an asset.
            //
            // With a skim this does not run, and that is not an oversight: `V2DividendRouter`
            // sends real quote, the holders' bps of it is paid unconditionally, and pinning
            // bucket R to the launch token here would take away the creator's ability to name a
            // payout asset later for a config that already pays.
            //
            // WHAT IT COSTS, STATED RATHER THAN HIDDEN. Naming the launch token as the payout
            // asset means bucket R pins to it as soon as holders have earned anything, so a
            // creator on a no-skim launch who later wants a FOREIGN payout asset has to
            // re-point before the first `distribute()`. That is the pin doing its job - an
            // entitlement earned in one asset is not re-denominated into another - and it
            // narrows only a launch that is already paying its holders. The alternative was to
            // pay them nothing at all and call it the creator's revenue.
            IRewardsVaultMin(vault).reflectTokenTax();
        }
    }

    // =====================================================================
    //                              VIEWS
    // =====================================================================

    function allTokensLength() external view returns (uint256) {
        return allTokens.length;
    }

    function minLiquidityOf(address quote) external view returns (uint256) {
        return quoteConfig[quote].minLiquidity;
    }

    function quoteAllowed(address quote) external view returns (bool) {
        return quoteConfig[quote].allowed;
    }

    /// @notice The pair a launch trades on. Zero for anything this launcher did not launch,
    /// which is what an indexer or router should check before touching it.
    function pairOf(address token) external view returns (address) {
        return launches[token].pair;
    }

    function getLaunch(address token) external view returns (Launch memory L) {
        L = launches[token];
        if (L.pair == address(0)) revert UnknownLaunch();
    }

    /// @notice WHERE THIS LAUNCH'S LP ACTUALLY IS, AND WHO CAN TAKE IT BACK. One call, no
    /// interpretation required, so a token page never has to decide for itself what a mode
    /// number means - and specifically so it can never render a platform-custody launch with
    /// the word "burned".
    ///
    /// @param mode the raw disposition, for callers that want it.
    /// @param holder who holds the LP right now: 0x…dEaD, the locker, or the platform wallet.
    /// @param unlockTime when a locked position becomes withdrawable. 0 when there is no
    /// timer at all, which is true of BURN and of PLATFORM alike - and those two are as far
    /// apart as this system gets, which is exactly why `recoverableByPlatform` exists.
    /// @param beneficiary who a timed release ultimately pays. 0 when nothing is held.
    /// @param recoverableByPlatform THE ONE BIT A BUYER NEEDS. True whenever the platform can
    /// end up with this LP - now (PLATFORM) or at expiry (TIMED_PLATFORM). False for BURN,
    /// where no key exists, and false for LOCK, where the locker pays the creator and its
    /// owner cannot repoint the beneficiary.
    function lpDisposition(address token)
        external
        view
        returns (
            LpMode mode,
            address holder,
            uint64 unlockTime,
            address beneficiary,
            bool recoverableByPlatform
        )
    {
        Launch memory L = launches[token];
        if (L.pair == address(0)) revert UnknownLaunch();
        mode = L.lpMode;
        unlockTime = L.unlockTime;
        if (mode == LpMode.BURN) return (mode, DEAD, 0, address(0), false);
        if (mode == LpMode.PLATFORM) {
            // Reported as the owner NOW rather than the address the LP was handed to at
            // launch: the honest answer to "who has it" once ownership has moved on is the
            // current owner, and the `LpToPlatform` log is the permanent record of the
            // handover itself.
            address o = locker.owner();
            return (mode, o, 0, o, true);
        }
        (, address ben,,,, bool withdrawn,,) = locker.lockInfo(token);
        return (mode, withdrawn ? ben : address(locker), unlockTime, ben, mode == LpMode.TIMED_PLATFORM);
    }

    /// @notice The address `launch` would deploy the token to, so a creator can check for a
    /// squatter before spending gas - and pick a different salt if there is one.
    /// @dev `address(this)` is passed to the library explicitly: THIS contract is the CREATE2
    /// deployer (the library only ever runs delegated into this frame), and a predicted
    /// address that silently hashed the library's address instead would be a number nobody
    /// can land on.
    function predictToken(address caller, LaunchParams calldata p) external view returns (address) {
        return V2TokenDeployer.predict(_tokenConfig(p, caller), address(this), caller, p.salt);
    }
}
