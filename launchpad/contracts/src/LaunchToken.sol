// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface IPadLocker {
    function locker() external view returns (address);
    function admin() external view returns (address);
}

interface IShareLocker {
    function platformShareBps() external view returns (uint16);
}

interface IDividendSink {
    function setBalance(address account, uint256 newBalance) external;
}

/// @notice A launched token with an optional, V3-SAFE buy tax, a TOKEN-LEVEL PLATFORM FEE
/// that no route can dodge, an ADVANCED anti-snipe "launch tax" that decays along THREE
/// independent axes, and optional per-transaction sell / per-wallet caps.
///
/// ── THE PLATFORM FEE, AND WHY IT HAD TO MOVE ONTO THE TOKEN ─────────────────────────────
/// The platform's per-trade fee used to live entirely in `LaunchRouter`, which is a v3-only
/// contract nobody is obliged to route through. That was survivable while a launch's only
/// venue was a pool the app itself pointed at, and it stopped being survivable the moment
/// curves started graduating onto PancakeSwap: a v2 pair is traded through Pancake's own
/// router, 1inch, or any aggregator, none of which know `LaunchRouter` exists, and nothing on
/// chain can force routing. `grep -c platformFee src/LaunchToken.sol` returned 0, so the
/// answer to "what does the platform earn on a graduated token" was: nothing, ever again.
///
/// `V2LaunchToken` had already solved this for the v2 venue by putting the fee on the transfer
/// hook, where it is charged by the TOKEN and therefore by every route that moves the token.
/// This is that same leg, mirrored rather than reinvented - same `_levy` split, same
/// `platformRecipient` exemption, same anti-snipe premium share - so the two venues publish
/// one fee model and one UI renders both.
///
/// WHAT IT CANNOT REACH, stated plainly rather than discovered: a SELL into a UNISWAP V3 POOL.
/// Not a policy choice - see the venue note below. On v3 the sell side is `LaunchRouter`'s and
/// stays dodgeable; on v2/PancakeSwap, which is where BNB Chain launches actually graduate,
/// BOTH legs are charged on the token and there is no route around either.
///
/// ── WHICH LEGS ARE TAXED, AND WHY IT DEPENDS ON THE VENUE ───────────────────────────────
/// A BUY is a transfer FROM the venue (`pair`), and it is taxed on EVERY venue. The pool
/// still loses the full `value` - its balance drops by exactly `value` - and the levy is
/// siphoned from what the *buyer* receives, so the pool's own accounting never notices and
/// swaps keep working at ANY rate (6%, 10%, 20% - all fine).
///
/// A SELL is a transfer INTO the venue, and whether it can be LEVIED here is a property of
/// the venue rather than a policy choice:
///
///   • UNISWAP V3 - it CANNOT. A v3 pool computes what it is owed and reverts if less than
///     that lands, so a levy taken out of the leg going in would make every sell revert.
///     That is why this token was written buy-only, and it is still why `v2Venue` gates the
///     branch below. On v3 the sell tax lives off-token, in `LaunchRouter`.
///
///   • UNISWAP V2 / PANCAKESWAP - it CAN, and nothing else can. A v2 pair derives the input
///     it was paid from its OWN balance after the transfer has already happened, which is
///     exactly the fee-on-transfer tolerance `swapExactTokensForTokensSupportingFeeOnTransfer
///     Tokens` exists for. And it MUST: `LaunchRouter` is v3-only and structurally cannot
///     execute against a pair (v2's `swap` is a different selector), so on the v2 venue a
///     sell levy that is not taken here is not taken by anything, on any route.
///
/// So the sell branch is armed by `setV2Pair`, which only `Launchpad._graduateV2` calls. On
/// every v3 path `v2Venue` is false and the levy is the buy-only one it always was.
///
/// REFUSING a sell is a different question from LEVYING one, and the per-transaction sell cap
/// below exploits the difference: a v3 pool reverts when it is paid LESS than it computed,
/// and a transaction that reverts outright paid it nothing at all. So the CAP applies on every
/// venue even though the LEVY cannot.
contract LaunchToken is ERC20 {
    address public immutable creator;
    address public immutable launchpad;
    string public metadataURI;

    uint16 public immutable baseTaxBps; // steady-state tax (<= category cap)
    uint16 public immutable launchTaxBps; // elevated tax at launch (<= 3000 = 30%)
    uint32 public immutable launchTaxDuration; // TIME axis: seconds the launch tax decays over (0 = off)
    uint128 public immutable launchTaxVolume; // SALES axis: buy-volume (tokens) it decays over (0 = off)
    uint64 public immutable launchTime;

    uint256 public boughtVolume; // cumulative tokens bought off the pool - drives the SALES axis

    address public treasury; // receives the creator tax (defaults to creator; set to the RewardsVault)
    address public pair; // the venue; a BUY is a transfer FROM here
    /// @notice True only when `pair` is a Uniswap-v2 / PancakeSwap PAIR rather than a v3 pool,
    /// which is the only venue where the leg INTO the pool can carry a levy (see the header).
    /// Written in the SAME slot as `pair` and in the same statement, so a venue and its tax
    /// rules can never be half-set, and only `setV2Pair` can ever raise it.
    bool public v2Venue;
    /// @notice When the token first got a VENUE - `setPair` / `setV2Pair`, whichever came
    /// first. Zero until then.
    ///
    /// This, and not `launchTime`, is what the sell/wallet caps below measure their windows
    /// from, and the difference is the whole reason they are usable on a curve launch. A V3LP
    /// launch opens its pool in the launch transaction, so the two are the same instant. A
    /// CURVE launch has no venue at all until it graduates, which can be days later - so a
    /// window anchored at `launchTime` would already have expired before the token ever
    /// reached a DEX, and an "anti-snipe" cap that is dead on arrival is worse than none.
    uint64 public venueTime;
    address public distributor; // RewardsVault - tracks holder shares for dividends
    mapping(address => bool) public taxExempt;

    // ─────────────────────────────────────────────────────────────────────────────────
    //  PLATFORM POLICY - written once, by the launchpad, in the launch transaction
    // ─────────────────────────────────────────────────────────────────────────────────

    /// @notice Where the token-level platform fee goes. Zero until `setPolicy` runs, and a
    /// token whose deployer never calls it charges no platform fee at all - which is the
    /// correct answer for anything not deployed by a `Launchpad`.
    ///
    /// ZERO HERE IS ALSO WHAT `_levy` TESTS BEFORE TAKING THE ANTI-SNIPE SLICE, and the two
    /// statements are one statement. Paying a slice to a zero recipient is not a fee going
    /// nowhere, it is `super._update(from, address(0), cut)` - an OZ BURN that moves
    /// `totalSupply()`. Read the guard there before changing the sentence above.
    address public platformRecipient;
    /// @notice The platform's cut of EVERY taxed leg, in bps of that leg. Per-token and
    /// FROZEN UPWARD: `setPolicy` is one-shot (`platformRecipient != 0` is the flag) and the
    /// only other writer is `lowerPlatformFee`, which can only lower it, so a pad that later
    /// changes its own default moves the fee for FUTURE launches only and no existing holder
    /// is ever surprised by a raise. `Launchpad._deployToken`
    /// asserts the value landed, so a fee that silently failed to arm is not a thing that can
    /// happen on the real path.
    uint16 public platformFeeBps;
    /// @notice COUNT axis: number of buys the launch premium decays over (0 = off). Third
    /// axis, and see `currentTaxBps` for why it is the weakest of the three.
    uint32 public launchTaxCount;
    /// @notice Position on the COUNT axis. Counts buys only, and stops counting once the
    /// window is filled - it is an axis position, not a trade counter.
    uint32 public launchBuys;

    /// @notice The token's own ceiling on the platform fee, checked in `setPolicy`. Mirrors
    /// `V2Launcher.MAX_PLATFORM_FEE_BPS`, and it is here as well as there for the same reason
    /// the sell-cap fence is in `V2LaunchToken`'s constructor: the guarantee a trader gets
    /// should be a property of the bytecode they are charged by, not of the policy of whoever
    /// deployed it.
    ///
    /// 6% since pad v3.2 (2026-10-16, "it needs to be up to 6%"): the platform fee is a
    /// per-launch rate stamped here at birth, 0..6%, and `lowerPlatformFee` can only ever walk
    /// it DOWN. The same number is the CURVE fee (`Launchpad` reads it at trade time), so one
    /// slot is the whole of the platform's per-trade claim on this token, in every stage.
    uint16 public constant MAX_PLATFORM_FEE_BPS = 600; // 6%

    /// @notice The platform's share of the ANTI-SNIPE PREMIUM, in bps OF THAT PREMIUM.
    ///
    /// Charged on `currentTaxBps() - baseTaxBps` and on nothing else. The base tax is the
    /// creator's steady-state revenue and the platform already takes `platformFeeBps` on every
    /// leg for it; the premium is the extra that exists ONLY to make the first minutes
    /// unprofitable for a sniper, and it is the platform that pays for the machinery making
    /// that premium enforceable on every route. So once the premium has decayed to zero this
    /// line is exactly zero for the rest of the token's life - twenty percent of nothing is
    /// nothing. No cliff, no window to remember.
    ///
    /// A `constant`, so the number is in deployed bytecode that has no setter for it and no
    /// proxy behind it. Mirrors `V2LaunchToken.ANTI_SNIPE_PLATFORM_BPS` exactly, so the two
    /// venues split a premium identically.
    uint16 public constant ANTI_SNIPE_PLATFORM_BPS = 10000; // 100% of the launch-tax premium, to the deployer

    // ─────────────────────────────────────────────────────────────────────────────────
    //  PER-TRANSACTION SELL CAP AND PER-WALLET CAP - optional, armed at launch, bounded
    // ─────────────────────────────────────────────────────────────────────────────────
    //
    // Both are the shape `V2LaunchToken` uses: a (window, size) PAIR that is set together or
    // not at all, metered on the GROSS amount, and fenced by bounds this contract enforces
    // itself rather than trusting the launcher's policy.
    //
    // THEY ARE THE HONEYPOT PRIMITIVE IN THE WRONG HANDS. "You can buy but you cannot sell"
    // is a 1-wei sell cap away, and "you can buy but you cannot hold" is a 1-wei wallet cap
    // away; between them they are the commonest scam construction on BSC. So the bounds live
    // in `setLimits` below, which is the same bytecode the buyer's trade is charged by:
    //   • neither window may exceed `MAX_LIMIT_WINDOW` (1 day);
    //   • neither size may be under `MIN_LIMIT_BPS` of supply (0.1%);
    //   • window and size are set together or not at all, so neither can be quietly disarmed
    //     nor left to run for ever;
    //   • `setLimits` is one-shot AND refuses to run once a venue has been open for a block,
    //     so nothing can be tightened after anybody has traded.
    //
    // ONE BOUNDED SIDE EFFECT, STATED RATHER THAN DISCOVERED. The wallet cap is checked on
    // every credit, so while it is live a `RewardsVault` claim paid in the LAUNCH TOKEN can be
    // refused for a holder who is already at the cap - the vault is exempt as a SENDER's
    // counterparty but the claimant is not, and should not be. Nothing is lost: the claim is
    // an accrual the vault still owes and the same call succeeds once the window (at most a
    // day from the venue opening) has run out. A launch page that arms a wallet cap should say
    // so next to the dividend copy.

    uint128 public maxWalletTokens; // per-wallet ceiling (0 = off)
    uint128 public maxSellTokens; // per-transaction sell ceiling, GROSS (0 = off)
    uint32 public maxWalletWindow; // seconds from `venueTime` (0 = off)
    uint32 public maxSellWindow; // seconds from `venueTime` (0 = off)
    bool public limitsSet; // `setLimits` is one-shot, including the "arm nothing" call

    /// @notice Hard ceiling on either window. One day, the same ceiling `V2LaunchToken` puts
    /// on its max-sell and `Launchpad` puts on its curve max-buy. A cap that outlives the day
    /// it launched stops being anti-snipe and starts being a cage - and, just as importantly,
    /// a cap that expires is a cap whose exempt set cannot brick the token for ever if it
    /// turns out to be short by one address.
    uint32 public constant MAX_LIMIT_WINDOW = 1 days;
    /// @notice Floor on either size, in bps of supply. 0.1%, mirroring
    /// `V2LaunchToken.MIN_SELL_BPS` and `V2Launcher.MIN_MAXBUY_BPS`. THE ANTI-HONEYPOT NUMBER:
    /// without it a launch could ship a 1-wei sell cap, which is "you cannot sell" written in
    /// a way that passes a naive scanner looking only for a `blacklist` mapping.
    uint16 public constant MIN_LIMIT_BPS = 10;
    /// @notice `V2LaunchToken`'s name for the same floor, kept so the two tokens answer the
    /// same question with the same selector.
    uint16 public constant MIN_SELL_BPS = 10;

    /// @notice Exempt from the WALLET and SELL caps - a strictly different question from
    /// `taxExempt`, and a separate mapping because the two sets genuinely differ.
    ///
    /// The `LaunchRouter` is the case that forces them apart. It must be limit-exempt (it takes
    /// custody of a seller's whole bag mid-trade) and it is also tax-exempt, while the
    /// `PoolSnapper` and the `CurveGraduator` must be limit-exempt and must NOT be tax-exempt -
    /// they trade against the venue for real. One mapping could not say both.
    ///
    /// THE TREASURY IS IN NEITHER SET AT CONSTRUCTION, and the reasoning that used to put it
    /// in this one ("it is where the creator tax accrues, so a cap would brick the token") does
    /// not survive reading `_update`: the accrual is a `super._update`, which is OZ's and not
    /// this override, so no cap is ever consulted on it. See the constructor.
    ///
    /// WHO IS IN IT, ENUMERATED FROM THE CALL SITES RATHER THAN GUESSED, because every address
    /// that legitimately holds more than a sane cap and is NOT in here is a permanent halt:
    ///   • the launchpad (constructor `msg.sender`) - minted the entire supply;
    ///   • `address(this)`;
    ///   • the `RewardsVault`, written by `setDistributor` when a fee split names one. NOT the
    ///     creator, who is the treasury until then and is capped like any other wallet;
    ///   • `platformRecipient` - its balance IS collected fee;
    ///   • the venue itself, written by `setPair` / `setV2Pair`: the pool or pair holds the
    ///     whole LP side, and it is also the SOURCE of every buy;
    ///   • 0x…dEaD, so a burn is never refused;
    ///   • whatever the pad marks with `setExempt` (the `TimelockLocker`, which collects LP
    ///     fees and, at unlock, the whole principal straight out of the pool, and the
    ///     `LaunchRouter`), because `setExempt` writes both mappings - one call, one intent,
    ///     no second list to keep in step;
    ///   • whatever the pad marks with `setLimitExempt`: the `PoolSnapper`, which is handed up
    ///     to 0.6% of supply to snap a graduation venue, and the `CurveGraduator`, which is
    ///     handed the ENTIRE unsold supply on its way into the pair. Neither may be
    ///     tax-exempt - they trade against the venue - so neither can ride on `setExempt`.
    mapping(address => bool) public limitExempt;

    /// @notice Buys from the venue are refused before this timestamp unless the BUYER is
    /// allowlisted. 0 = no allowlist was ever armed. Set once, at launch, and it can only be
    /// shortened afterwards - never extended, so a creator cannot trap a market open.
    uint64 public allowlistUntil;
    /// @notice Wallets permitted to buy during the window above.
    mapping(address => bool) public allowlisted;

    // SALES axis window as a fraction of supply: whenever a launch tax is set, it also
    // decays as the first LAUNCH_SALES_WINDOW_BPS of supply is bought off the pool. Held
    // alongside the time window (see currentTaxBps), so volume-flooding can't outrun it.
    uint16 private constant LAUNCH_SALES_WINDOW_BPS = 200; // 2% of supply

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    error NotLaunchpad();
    error NotAllowlisted();
    error AlreadySet();
    error ZeroAddress();
    error FeeCap();
    /// A venue that is also a fee sink - see `_setVenue`.
    error PairIsASink();
    /// A sell over the per-transaction cap while the cap is live.
    error MaxSell();
    /// A credit that would put a wallet over the cap while the cap is live.
    error MaxWallet();
    /// A cap with a window but no size, or a size but no window: half a setting, which would
    /// either do nothing or never expire.
    error LimitPairing();
    /// A window over `MAX_LIMIT_WINDOW`.
    error LimitWindow();
    /// A size under `MIN_LIMIT_BPS` of supply - the honeypot shape.
    error LimitFloor();
    /// `setLimits` after the venue has been open for a block. Caps may be armed before anyone
    /// can trade and never after.
    error LimitsLate();

    constructor(
        string memory name_,
        string memory symbol_,
        uint256 supply_,
        address creator_,
        string memory metadataURI_,
        uint16 baseTaxBps_,
        uint16 launchTaxBps_,
        uint32 launchTaxDuration_,
        address treasury_
    ) ERC20(name_, symbol_) {
        creator = creator_;
        launchpad = msg.sender;
        metadataURI = metadataURI_;
        baseTaxBps = baseTaxBps_;
        launchTaxBps = launchTaxBps_;
        launchTaxDuration = launchTaxDuration_;
        // Self-derive the SALES-axis window: only meaningful when the launch tax is elevated.
        launchTaxVolume = launchTaxBps_ > baseTaxBps_ ? uint128((supply_ * LAUNCH_SALES_WINDOW_BPS) / 10000) : 0;
        launchTime = uint64(block.timestamp);
        address t = treasury_ == address(0) ? creator_ : treasury_;
        treasury = t;
        // THE ENTIRE CONSTRUCTOR TAX-EXEMPT SET, and the TREASURY IS DELIBERATELY NOT IN IT.
        //   • msg.sender - the launchpad. It is minted the whole supply and has to seed the
        //     venue (V3LP) or hand out the curve (CURVE) without levying on itself.
        //   • address(this) - so an accidental self-transfer can never be double-levied.
        //
        // `taxExempt[treasury] = true` used to be the third line here, and `Launchpad
        // ._deployToken` passes the CREATOR as the treasury, so it made every creator
        // permanently exempt on their own launch. Its justification (see `_update`) was
        // "self-harm, never a third-party gain" - true only of a BUY-ONLY token whose treasury
        // IS the creator, where the levy is a self-transfer that nets to nothing. Two later
        // changes falsified it independently:
        //
        //   1. `setDistributor` repoints `treasury` at a RewardsVault. The levy an exempt
        //      creator skips is then owed to HOLDERS and to marketing, not to themselves, and
        //      the creator's exit is the single transaction holders most want it to catch.
        //   2. `setV2Pair` armed the leg INTO the pair. There an exemption is never a no-op
        //      even with no vault anywhere, because it decides whether the POOL is credited
        //      the gross or the net, and therefore how much quote leaves it.
        //
        // Both measured on a BNB Chain fork at 6%, two identical 1,000,000-token sells through
        // PancakeSwap's own router from the same starting state (BscGraduation.t.sol): the
        // exempt creator credited the pair the full 1,000,000 and took 39,701,986,343,113,720
        // wei out; a stranger credited 940,000 and took 37,330,983,018,861,821. 6.35% more out
        // of the holders' pool per sale, and with a vault wired the vault was paid zero.
        //
        // `V2LaunchToken` has refused this same exemption from the start and says why in as
        // many words in its own constructor ("exempting it would hand the biggest holder an
        // untaxed exit"). Dropping it here aligns the two tokens rather than inventing a rule.
        // Nothing needs to CLEAR it later either: `setDistributor` exempts the vault it wires
        // and leaves no stale exemption behind, because there was never one to leave.
        taxExempt[msg.sender] = true;
        taxExempt[address(this)] = true;
        // THE LIMIT-EXEMPT SET IS A DIFFERENT SET, AND THE TREASURY IS NOT IN IT EITHER.
        //
        // `limitExempt[t] = true` used to be the third line here, on the same "the levy accrues
        // to the treasury and must not hit a wallet cap" reasoning that put the tax exemption
        // above it - and it was wrong for a reason that is checkable one screen down. The levy
        // is paid with `super._update(from, treasury, creatorCut)`. `super` is OZ's `_update`,
        // NOT this override, so the wallet-cap branch is not on that path and never was: the
        // exemption bought the accrual nothing.
        //
        // What it did buy was an exemption on every ORDINARY credit to the creator. `Launchpad
        // ._deployToken` passes the CREATOR as the treasury, so on a launch with no fee split
        // the creator was the one address that could hold any size while a cap they themselves
        // armed was live. Measured on a curve launch with a 1% wallet cap: the creator took 20x
        // the cap in a single transfer while an identical transfer to anybody else reverted
        // `MaxWallet`. That is the same shape as the tax exemption dropped above, and it is the
        // shape a cap exists to refuse - the largest holder is the one it is armed against.
        //
        // NOTHING NEEDS THIS ON THE LIVE PATHS. Caps only bind once `venueTime != 0`
        // (`maxWalletActive`), the longest a cap may last is `MAX_LIMIT_WINDOW` (1 day), and
        // every party that legitimately holds more than a cap while a venue exists is written
        // into the set explicitly and separately: the vault by `setDistributor`, the venue by
        // `_setVenue`, the fee bucket by `setPolicy`, the locker/router by `setExempt`, the
        // snapper/graduator by `setLimitExempt`. `TimelockLocker` pays the LP principal to the
        // creator, which is the one large credit the creator does receive - and it cannot
        // collide, because `Launchpad.MIN_LOCK` is 90 days and no cap outlives its first.
        limitExempt[msg.sender] = true;
        limitExempt[address(this)] = true;
        limitExempt[DEAD] = true;
        _mint(msg.sender, supply_); // to the launchpad; no further minting
    }

    modifier onlyLaunchpad() {
        if (msg.sender != launchpad) revert NotLaunchpad();
        _;
    }

    /// @notice Arm the token-level platform fee and the COUNT decay axis. ONE-SHOT: the
    /// launchpad calls it in the launch transaction, before the token has a venue or a holder
    /// other than the pad, and `platformRecipient != 0` is the flag that stops it ever running
    /// again. That is what "per-token immutable" means here - not the `immutable` keyword,
    /// which the 9-argument constructor two live fixtures already call positionally could not
    /// accommodate, but the property those fixtures are actually about: the number a trader is
    /// charged by cannot be moved after they bought.
    ///
    /// A token nobody calls this on charges no platform fee, which is the right answer for
    /// anything a `Launchpad` did not deploy.
    function setPolicy(address platformRecipient_, uint16 platformFeeBps_, uint32 launchTaxCount_)
        external
        onlyLaunchpad
    {
        if (platformRecipient != address(0)) revert AlreadySet();
        if (platformRecipient_ == address(0)) revert ZeroAddress();
        if (platformFeeBps_ > MAX_PLATFORM_FEE_BPS) revert FeeCap();
        // Refusing the venue is the skim/sync guard the v2 token documents at length: a fee
        // sink that IS the pair leaves an unaccounted balance on the pair that anyone may
        // `skim()`. `pair` is normally still zero here, so this is belt and braces.
        if (platformRecipient_ == pair) revert PairIsASink();
        platformRecipient = platformRecipient_;
        platformFeeBps = platformFeeBps_;
        launchTaxCount = launchTaxCount_;
        // Its balance IS collected fee; re-levying it on the way out would tax the platform's
        // own revenue, and capping it would stall collection.
        //
        // UNCONDITIONAL, and the `if (platformFeeBps_ != 0)` that used to be here was wrong on
        // its own premise. It reasoned "with `platformFeeBps_` zero this address holds nothing
        // on this token's account", and `_levy` disproves it in the next screenful: the FLAT
        // fee is one of two things paid to this bucket, and the platform's slice of the
        // ANTI-SNIPE PREMIUM is the other. It is charged off `currentTaxBps() - baseTaxBps`
        // and does not consult `platformFeeBps` at all. Measured on a 0-fee policy at 30%
        // launch / 2% base over a 1,000,000e18 buy: 56,000e18 landed on a bucket that was
        // neither tax-exempt (so collecting it is taxed again, and the second levy pays part
        // of the platform's revenue back to the creator) nor limit-exempt (so a wallet cap
        // reverts the trade that pays it, once the bucket outgrows the cap). Zero flat fee is
        // not zero income, so the exemptions are not conditional on it.
        taxExempt[platformRecipient_] = true;
        limitExempt[platformRecipient_] = true;
    }

    /// @notice The platform's share of this token's CREATOR fees, in bps (owner decision 2026-10-17): the pad
    /// locker's owner-settable `platformShareBps` (cap 50%), read live. 0 for a token whose pad has no such
    /// setting (a STATICCALL, so an older pad or a non-pad deployer never breaks a transfer).
    function platformShareBps() public view returns (uint16 bps) {
        (bool ok, bytes memory r) = launchpad.staticcall(abi.encodeWithSelector(IPadLocker.locker.selector));
        if (!ok || r.length < 32) return 0;
        address l = abi.decode(r, (address));
        if (l.code.length == 0) return 0;
        (ok, r) = l.staticcall(abi.encodeWithSelector(IShareLocker.platformShareBps.selector));
        if (!ok || r.length < 32) return 0;
        uint256 v = abi.decode(r, (uint256));
        return v > 5000 ? 5000 : uint16(v);
    }

    /// @notice LOWER this token's platform fee (pad v3.2). Never raises it: a rate a trader
    /// bought under is the most they can ever be charged, on the curve and on the venue alike.
    /// Only the launchpad's admin (the platform owner), and only strictly downward, so a script
    /// that thinks it lowered the fee and did not finds out. Touches nothing but this one slot -
    /// no balance, no LP, no reserve can move through it.
    function lowerPlatformFee(uint16 v) external {
        if (msg.sender != IPadLocker(launchpad).admin()) revert NotLaunchpad();
        uint16 old = platformFeeBps;
        if (v >= old) revert FeeCap();
        platformFeeBps = v;
        emit PlatformFeeLowered(old, v);
    }

    /// @notice Arm the per-transaction SELL cap and the per-WALLET cap. ONE-SHOT, and only
    /// while no venue has been open for a whole block - see `LimitsLate`. Every bound is
    /// enforced here rather than in the launcher, so it holds for every `LaunchToken` in
    /// existence and not merely for the ones one pad happened to mint.
    /// @param walletTokens per-wallet ceiling in token wei (0 = off, with `walletWindow` 0).
    /// @param walletWindow seconds from `venueTime` the wallet cap binds for.
    /// @param sellWindow seconds from `venueTime` the sell cap binds for.
    /// @param sellTokens per-transaction sell ceiling in token wei, GROSS of the levy.
    function setLimits(uint128 walletTokens, uint32 walletWindow, uint32 sellWindow, uint128 sellTokens)
        external
        onlyLaunchpad
    {
        if (limitsSet) revert AlreadySet();
        // Before the venue exists, or in the very block it opens. A CURVE launch has no venue
        // until it graduates, so its creator has the whole bonding phase to decide; a V3LP
        // launch opens its pool in the launch transaction, so its creator has that transaction
        // and that block. Either way nobody can have traded on a DEX yet, which is the only
        // property that matters.
        if (venueTime != 0 && block.timestamp != venueTime) revert LimitsLate();
        limitsSet = true;
        // Set together or not at all. A size with no window would never expire; a window with
        // no size would do nothing while looking like protection.
        if ((walletWindow == 0) != (walletTokens == 0)) revert LimitPairing();
        if ((sellWindow == 0) != (sellTokens == 0)) revert LimitPairing();
        if (walletWindow > MAX_LIMIT_WINDOW || sellWindow > MAX_LIMIT_WINDOW) revert LimitWindow();
        uint256 floor_ = (totalSupply() * MIN_LIMIT_BPS) / 10000;
        if (walletTokens != 0 && uint256(walletTokens) < floor_) revert LimitFloor();
        if (sellTokens != 0 && uint256(sellTokens) < floor_) revert LimitFloor();
        maxWalletTokens = walletTokens;
        maxWalletWindow = walletWindow;
        maxSellWindow = sellWindow;
        maxSellTokens = sellTokens;
    }

    /// @notice Name the v3 pool this token trades on. Buys off it are taxed; sells are not,
    /// and cannot be - see the header. Unchanged, and deliberately still the only thing the
    /// three v3 call sites (`_setupV3LP`, `_graduate`, and a tier migration inside it) touch.
    function setPair(address p) external onlyLaunchpad {
        _setVenue(p);
    }

    /// @notice Name the Uniswap-v2 / PancakeSwap PAIR this token trades on, and arm the sell
    /// tax with it. The ONLY way `v2Venue` is ever set.
    ///
    /// @dev Called by `Launchpad._graduateV2` as the last statement of a graduation, AFTER the
    /// graduator has minted the initial liquidity. That ordering is what keeps the launch's
    /// own seeding untaxed without needing an exemption for the graduator, and it is also why
    /// arming the sell tax cannot retroactively touch anything: at the instant of this call
    /// the pair has never been traded against.
    ///
    /// A separate selector rather than `setPair(address,bool)` on purpose. The v3 paths keep
    /// calling the function they always called, with the arguments they always passed, so
    /// "the v3 path cannot arm this" is a property of the call sites and not of a boolean
    /// somebody has to get right at three of them.
    function setV2Pair(address p) external onlyLaunchpad {
        _setVenue(p);
        v2Venue = true;
    }

    /// @dev Naming a venue does three things that must happen together: it points the levy at
    /// the pool, it limit-exempts it (the pool holds the LP side and is the SOURCE of every
    /// buy - capping it halts trading outright), and it starts the cap windows if this is the
    /// first venue this token has had.
    function _setVenue(address p) private {
        if (p == address(0)) revert ZeroAddress();
        // The skim/sync trap: a fee sink that is also the pair leaves a surplus on the pair
        // that anybody may `skim()` or bake into the price with `sync()`.
        if (p == treasury || p == platformRecipient) revert PairIsASink();
        pair = p;
        limitExempt[p] = true;
        if (venueTime == 0) venueTime = uint64(block.timestamp);
    }

    /// @notice Exempt an address from the LEVY, and from the caps with it.
    /// @dev One call for both because every address the pad passes here is platform machinery
    /// that has to be able to do both: the `TimelockLocker` collects LP fees and, at unlock,
    /// the whole principal straight out of the pool; the v3-only `LaunchRouter` holds a trade
    /// mid-flight. An address that must be able to RECEIVE but must still PAY the levy goes
    /// through `setLimitExempt` instead.
    /// @notice Arm the allowlist window. Launchpad-only and one-way: callable while the
    /// token has no venue yet, which is the launch transaction and nothing after it.
    function armAllowlist(uint64 until) external onlyLaunchpad {
        require(pair == address(0), "token: venue live");
        allowlistUntil = until;
    }

    /// @notice Add or remove allowlisted buyers. Launchpad-only, and refused once the window
    /// has passed - after that the list means nothing and writing it only misleads a reader.
    function setAllowlisted(address[] calldata who, bool v) external onlyLaunchpad {
        require(block.timestamp < allowlistUntil, "token: window over");
        for (uint256 i; i < who.length; i++) allowlisted[who[i]] = v;
    }

    /// @notice End the allowlist early. Shortening only - `until` can never move outward, so
    /// nobody can be locked out of a market for longer than was published at launch.
    function endAllowlist() external onlyLaunchpad {
        require(block.timestamp < allowlistUntil, "token: window over");
        allowlistUntil = uint64(block.timestamp);
    }

    function setExempt(address a, bool v) external onlyLaunchpad {
        taxExempt[a] = v;
        limitExempt[a] = v;
    }

    /// @notice Exempt an address from the CAPS ONLY. It still pays the levy on every taxed leg.
    /// @dev For the two contracts that legitimately hold far more than any sane cap while
    /// being counterparties rather than machinery: `PoolSnapper` (handed up to 0.6% of supply
    /// to snap a graduation venue onto its deterministic price) and `CurveGraduator` (handed
    /// the ENTIRE unsold supply on its way into the pair). Tax-exempting either would put a
    /// hole in the levy; capping either would revert a graduation.
    function setLimitExempt(address a, bool v) external onlyLaunchpad {
        limitExempt[a] = v;
    }

    /// @notice Wire the dividend distributor (RewardsVault) + route the creator tax to it.
    /// @dev NOTHING IS UN-EXEMPTED HERE, AND THERE IS NOTHING LEFT TO UN-EXEMPT. The OLD
    /// treasury is the creator, and the constructor puts them in NEITHER set - not `taxExempt`
    /// (exempting them hands the biggest holder an untaxed exit) and, since the wallet-cap fix,
    /// not `limitExempt` either (the levy is a `super._update` and never sees a cap, so the
    /// exemption only ever widened what the creator could RECEIVE past a cap they armed). Both
    /// reasons are written out in full there.
    ///
    /// If either line is ever put back, THIS is where it has to be undone, and a stale
    /// exemption surviving a re-point of `treasury` is exactly the hole this comment exists to
    /// prevent. The vault gets both exemptions below on its own account, not by inheriting.
    /// @notice PLATFORM RECEIVER POWER (pad v3.1, 2026-10-15): who receives the creator tax when
    /// the launch has NO RewardsVault (with one, the vault's payee is reassigned instead). Callable
    /// only by the pad's TimelockLocker, which exposes it to the platform owner as
    /// `setTaxReceiver` / `setCommunity`; disclosed on the create page. `r == 0` returns the tax to
    /// the creator. A CommunityPool (`isPool`) is limit-exempt - it never trades, and a wallet cap
    /// must not stop its accrual - while any other receiver is capped exactly like the creator.
    /// Touches nothing but the tax destination: no balance, no pool, no rate, no exemption of a
    /// trader.
    event TaxReceiverSet(address oldReceiver, address newReceiver);
    event PlatformFeeLowered(uint16 oldBps, uint16 newBps);

    function setTaxReceiver(address r, bool isPool) external {
        if (msg.sender != IPadLocker(launchpad).locker()) revert NotLaunchpad();
        if (distributor != address(0)) revert AlreadySet(); // vault launches: the vault's payee
        address nu = r == address(0) ? creator : r;
        if (nu == pair) revert PairIsASink();
        emit TaxReceiverSet(treasury, nu);
        treasury = nu;
        if (isPool) limitExempt[nu] = true;
    }

    function setDistributor(address d) external onlyLaunchpad {
        if (d == address(0)) revert ZeroAddress();
        if (d == pair) revert PairIsASink();
        distributor = d;
        treasury = d; // tax now accrues to the vault, which splits it
        taxExempt[d] = true; // vault fee flows must not be re-taxed
        limitExempt[d] = true; // and the vault's accrued tax must not hit a wallet cap
    }

    uint256 private constant ONE = 1e18; // fixed-point scale for the decay fractions
    uint16 private constant TAX_STEP = 500; // the launch tax steps down 5% at a time (the "tax timer")

    /// @notice The creator tax in effect right now. The elevated launch tax comes down THREE
    /// ways and we keep the HIGHEST of the three (so it drops only when ALL of them allow):
    ///   - TIME (a "tax timer"): STEPS down 5% at a time over equal slices of
    ///     `launchTaxDuration` - e.g. 25% for the first slice, then 20%, 15% … down to base.
    ///   - SALES (anti-snipe floor): decays LINEARLY over the first `launchTaxVolume` tokens
    ///     bought off the pool, so a bot can't flood volume in block 0 to outrun the timer.
    ///   - COUNT: decays LINEARLY over the first `launchTaxCount` BUYS.
    /// Each axis is independently optional - a zero window disables that axis and nothing
    /// else - and with all three at zero the tax is just the base rate.
    ///
    /// ── THE COUNT AXIS IS THE WEAKEST OF THE THREE, AND SAYING SO IS PART OF SHIPPING IT ──
    /// It measures how many times somebody pressed buy, and pressing buy is the cheapest thing
    /// on chain. A sniper who would have sent one order sends fifty dust orders instead and
    /// retires the entire premium for the gas, in one block, before anybody else arrives - the
    /// exact attack the SALES axis was added to close. Volume cannot be gamed that way: to
    /// retire the sales window you must actually buy `launchTaxVolume` tokens off the pool at
    /// a price your own buying is pushing up, which is not a fee, it is the trade.
    ///
    /// So the count axis is worth having only for what it adds ALONGSIDE the other two, never
    /// instead of them: because this function takes the MAXIMUM, an axis can only ever hold
    /// the premium UP for longer, never let it down sooner. A launch that runs all three is
    /// protected until the slowest of them clears. A launch that runs COUNT alone has bought
    /// itself roughly nothing, which is why `Launchpad.launchCountWindow` ships at 0 and has
    /// to be turned on deliberately.
    function currentTaxBps() public view returns (uint16) {
        uint16 base = baseTaxBps;
        if (launchTaxBps <= base) return base;
        uint256 extra = uint256(launchTaxBps) - base;

        // TIME axis - stepped 5% decrements across equal time slices.
        uint256 tax = base;
        if (launchTaxDuration != 0) {
            uint256 elapsed = block.timestamp - launchTime;
            if (elapsed < launchTaxDuration) {
                uint256 steps = (extra + TAX_STEP - 1) / TAX_STEP; // ceil → the last step reaches base
                uint256 idx = (elapsed * steps) / launchTaxDuration; // 0 .. steps-1
                uint256 t = uint256(launchTaxBps) - idx * TAX_STEP;
                if (t > tax) tax = t;
            }
        }

        // SALES axis - linear floor over cumulative buy volume.
        uint256 volWindow = launchTaxVolume;
        if (volWindow != 0) {
            uint256 bought = boughtVolume;
            if (bought < volWindow) {
                uint256 t = base + (extra * (((volWindow - bought) * ONE) / volWindow)) / ONE;
                if (t > tax) tax = t;
            }
        }

        // COUNT axis - linear floor over the first `launchTaxCount` buys.
        uint256 cntWindow = launchTaxCount;
        if (cntWindow != 0) {
            uint256 buys = launchBuys;
            if (buys < cntWindow) {
                uint256 t = base + (extra * (((cntWindow - buys) * ONE) / cntWindow)) / ONE;
                if (t > tax) tax = t;
            }
        }

        // The full step schedule (5% decrements from launchTaxBps to baseTaxBps over
        // launchTaxDuration) is deterministic from these immutables, so UIs render the
        // "tax timer" off-chain - no on-chain getter needed (keeps the launchpad lean).
        return uint16(tax);
    }

    /// @notice The total bps skimmed off a taxed leg right now: creator tax + platform fee.
    /// What a trader actually loses per leg, and what a UI should quote.
    /// @dev Unchanged by the anti-snipe platform slice, which is a move BETWEEN buckets rather
    /// than a third levy - use `taxSplitBps` to see where it goes.
    function totalFeeBps() external view returns (uint16) {
        return uint16(uint256(currentTaxBps()) + platformFeeBps);
    }

    /// @notice Where a taxed leg's levy goes RIGHT NOW, in bps of the transferred amount.
    /// @dev NOT a second copy of the arithmetic - it calls `_levy`, the same function the
    /// transfer hook calls, with a transfer of 10000 so the wei it returns read as bps. A
    /// display function that re-derives the split can drift from the one that charges it.
    function taxSplitBps() public view returns (uint16 toTreasury, uint16 toPlatform) {
        (uint256 c, uint256 p) = _levy(10000, currentTaxBps());
        return (uint16(c), uint16(p));
    }

    /// @notice Every fee lever this launch carries, in one call. Mirrors
    /// `V2LaunchToken.feeConfig` minus the two levers this venue does not have (the burn and
    /// the router's quote skim), so one UI reads both tokens.
    function feeConfig()
        external
        view
        returns (uint16 baseTax, uint16 launchTax, uint16 currentTax, uint16 platformFee, uint16 antiSnipePlatform)
    {
        return (baseTaxBps, launchTaxBps, currentTaxBps(), platformFeeBps, ANTI_SNIPE_PLATFORM_BPS);
    }

    /// @notice One-call snapshot of the anti-snipe state, for UIs and monitoring.
    /// @dev The tuple is deliberately still five wide. The COUNT axis is reported by
    /// `countLeft()` rather than by a sixth member, because every existing caller destructures
    /// this by position and a widened tuple is a silent break at every one of them.
    /// @return currentTax the creator tax in effect right now (bps)
    /// @return baseTax the steady-state tax the launch tax decays toward (bps)
    /// @return launchTax the elevated tax at launch (bps)
    /// @return timeLeft seconds remaining on the TIME axis (0 = elapsed/disabled)
    /// @return volumeLeft tokens remaining on the SALES axis (0 = filled/disabled)
    function antiSnipe()
        external
        view
        returns (uint16 currentTax, uint16 baseTax, uint16 launchTax, uint256 timeLeft, uint256 volumeLeft)
    {
        currentTax = currentTaxBps();
        baseTax = baseTaxBps;
        launchTax = launchTaxBps;
        if (launchTaxDuration != 0) {
            uint256 elapsed = block.timestamp - launchTime;
            timeLeft = elapsed < launchTaxDuration ? launchTaxDuration - elapsed : 0;
        }
        if (launchTaxVolume != 0) {
            volumeLeft = boughtVolume < launchTaxVolume ? uint256(launchTaxVolume) - boughtVolume : 0;
        }
    }

    /// @notice Buys remaining on the COUNT axis (0 = filled or disabled).
    function countLeft() external view returns (uint256) {
        uint32 w = launchTaxCount;
        return (w != 0 && launchBuys < w) ? uint256(w) - launchBuys : 0;
    }

    /// @notice Is the per-transaction SELL cap binding at this instant?
    function maxSellActive() public view returns (bool) {
        uint64 v = venueTime;
        return maxSellTokens != 0 && v != 0 && block.timestamp < uint256(v) + maxSellWindow;
    }

    /// @notice Is the per-WALLET cap binding at this instant?
    function maxWalletActive() public view returns (bool) {
        uint64 v = venueTime;
        return maxWalletTokens != 0 && v != 0 && block.timestamp < uint256(v) + maxWalletWindow;
    }

    /// @notice BOTH CAPS AS A CHAIN-READ FACT, for the launch page and for any scanner that
    /// wants to grade this token without trusting a website.
    ///
    /// This view is not a convenience, it is half the safety argument. A cap a buyer can see -
    /// "sells capped at 100 bps for 6 hours, until 14:20 UTC" - is a disclosed anti-dump rule
    /// they can price. The identical mechanism undisclosed is a honeypot. `MAX_LIMIT_WINDOW`
    /// and `MIN_LIMIT_BPS` bound how bad it can be; this bounds how surprising it can be.
    ///
    /// @param sellTokens per-transaction sell ceiling in token wei, GROSS of the levy.
    /// @param sellBpsOfSupply the same, as a share of supply - what a UI should render. Never
    /// rounds to a misleading 0: `setLimits` floors it at `MIN_LIMIT_BPS`.
    /// @param walletTokens per-wallet ceiling in token wei.
    /// @param walletBpsOfSupply the same as a share of supply.
    /// @param sellEndsAt unix time the sell cap stops binding for ever (0 when uncapped, or
    /// while the venue has not opened, because the window is measured from the venue).
    /// @param walletEndsAt the same for the wallet cap.
    function limitInfo()
        external
        view
        returns (
            uint128 sellTokens,
            uint16 sellBpsOfSupply,
            uint128 walletTokens,
            uint16 walletBpsOfSupply,
            uint64 sellEndsAt,
            uint64 walletEndsAt
        )
    {
        sellTokens = maxSellTokens;
        walletTokens = maxWalletTokens;
        uint256 ts = totalSupply();
        sellBpsOfSupply = _bpsOfSupply(sellTokens, ts);
        walletBpsOfSupply = _bpsOfSupply(walletTokens, ts);
        uint64 v = venueTime;
        if (v != 0) {
            if (sellTokens != 0) sellEndsAt = v + maxSellWindow;
            if (walletTokens != 0) walletEndsAt = v + maxWalletWindow;
        }
    }

    /// @dev Clamped at 100%, because a cap at or above supply cannot bind and reporting
    /// "3,700%" would be both true and useless. The truncating cast is why this is a clamp and
    /// not a comment: a uint16 that wrapped would render a loose cap as a tight one, which is
    /// the one direction this view must never lie in.
    function _bpsOfSupply(uint128 amount, uint256 ts) private pure returns (uint16) {
        if (amount == 0) return 0;
        uint256 bps = ts == 0 ? 10000 : (uint256(amount) * 10000) / ts;
        return bps > 10000 ? 10000 : uint16(bps);
    }

    function _update(address from, address to, uint256 value) internal override {
        address p = pair;
        if (p != address(0) && value != 0) {
            // ── THE PER-TRANSACTION SELL CAP, on EVERY venue ──
            // `to == p` is a sell on v2 and on v3 alike. The v3 pool cannot be LEVIED on the
            // way in - it computes what it is owed and reverts on a shortfall - but a REVERT
            // is not a shortfall, so refusing an oversized sell works on both. Metered GROSS,
            // on what the seller HANDS the venue: that is the size of the bag being dumped,
            // and a NET cap would widen exactly as the anti-snipe tax rose, which is backwards
            // (the minutes when the tax is highest are the minutes the book is thinnest).
            //
            // THE ONLY SENDER THIS SKIPS IS THE LAUNCHPAD, and the narrowness is the point.
            // The obvious spelling - skip anything in `limitExempt` - is WRONG, because
            // `LaunchRouter` is in that set and has to be: `LaunchRouter.sell` does
            // `safeTransferFrom(seller, address(this), tokensIn)` and then pays the pool out of
            // its own balance, so it needs the WALLET exemption to take custody at all. Skip it
            // here too and every capped sell has a one-hop bypass through our own router, which
            // is the cap not existing. The `RewardsVault` and the treasury are in that set for
            // the same reason and should be capped for the same reason: their sells are sells.
            //
            // The launchpad is different: it is the only address that can hold unsold supply
            // while a venue exists. In practice even it never needs this, because every seeding
            // path (`_setupV3LP`, `_graduate`, `_graduateV2`) names the venue as its LAST
            // statement and therefore seeds while `pair` is still zero - this is belt and
            // braces against that ordering ever changing, not a live exemption.
            //
            // KNOWN SIDE EFFECT, stated rather than discovered: a transfer INTO a v2 pair is
            // also how it is paid for an ADD of liquidity, so during the window an outsized add
            // reverts too. Nothing is trapped - the would-be LP keeps their tokens, the window
            // is at most a day, and adding in slices works.
            if (to == p && from != launchpad && maxSellActive() && value > maxSellTokens) revert MaxSell();

            // A leg is LEVIED iff the venue is on exactly one end of it and neither end is
            // tax-exempt.
            //
            //   BUY  - `from == p`, on every venue. The recipient exemption is required for
            //          the locker's fee collection, which arrives as `pool -> locker` through
            //          the pool's own `collect` and is otherwise indistinguishable from a buy.
            //
            //          WHO IS IN THAT SET IS THE WHOLE OF ITS SAFETY, and every member is a
            //          contract that cannot trade for its own account: the launchpad (holds
            //          the supply only until it is seeded or sold off the curve), this token,
            //          the `TimelockLocker`, the v3-only `LaunchRouter`, the `RewardsVault`
            //          and the `platformRecipient` (whose balance IS collected fee). NOT the
            //          creator and NOT the treasury - see the constructor for the measurement
            //          that took them out.
            //
            //   SELL - `to == p`, AND ONLY ON A V2 PAIR, for the reason in the header.
            //
            // The two branches are mutually exclusive by construction unless the venue somehow
            // trades with itself, and `from == p` is tested first, so a pair-to-pair transfer
            // would be metered as a buy exactly as it is today.
            // THE ALLOWLIST, checked before anything is levied. Only a BUY (`from == p`) is
            // gated: a holder must always be able to sell, or the window is a honeypot rather
            // than a fair open. `limitExempt` passes because that set is platform machinery
            // (LaunchRouter takes custody mid-trade, the locker collects LP fees) - refusing
            // those would break the venue for the allowlisted buyers too.
            if (
                allowlistUntil != 0 && block.timestamp < allowlistUntil && from == p
                    && !allowlisted[to] && !limitExempt[to]
            ) revert NotAllowlisted();

            if ((from == p || (to == p && v2Venue)) && !taxExempt[from] && !taxExempt[to]) {
                // Rates are read from the axes AS THEY STAND (pre-trade), so a buyer's own
                // order can't discount their own tax; only then does this buy advance them. A
                // SELL leaves both axes alone - they measure what has been bought off the
                // venue, and crediting sells would let a wash trader retire the premium for
                // nothing.
                uint16 tax = currentTaxBps();
                if (from == p) {
                    if (launchTaxVolume != 0) boughtVolume += value;
                    // Stops at the window, so it cannot overflow and costs nothing after.
                    uint32 cw = launchTaxCount;
                    if (cw != 0 && launchBuys < cw) launchBuys++;
                }
                (uint256 creatorCut, uint256 platformCut) = _levy(value, tax);
                // On a buy `from` is the venue and the buyer receives the rest; on a v2 sell
                // `from` is the seller and the PAIR receives the rest, which is the shortfall
                // it prices the swap off. The same statements cover both, because the levy is
                // always taken out of the leg in flight.
                if (creatorCut != 0) {
                    super._update(from, treasury, creatorCut);
                    _syncShares(treasury);
                }
                if (platformCut != 0) {
                    super._update(from, platformRecipient, platformCut);
                    _syncShares(platformRecipient);
                }
                value -= creatorCut + platformCut;
            }
        }

        // ── THE PER-WALLET CAP, on the NET credit and from ANY source ──
        // Every credit, not just buys: a cap that only looked at the pair would be dodged by
        // buying with fifty wallets and consolidating, which is the thing a max wallet exists
        // to stop. `value` here is what the recipient actually ends up with, so the cap means
        // what a holder's balance will read rather than what they sent.
        if (value != 0 && to != address(0) && maxWalletActive() && !limitExempt[to]) {
            if (balanceOf(to) + value > maxWalletTokens) revert MaxWallet();
        }

        super._update(from, to, value);
        _syncShares(from);
        _syncShares(to);
    }

    /// @dev THE LEVY, IN ONE PLACE. Splitting `value` at rate `taxBps` into the two
    /// destinations a taxed leg has. `_update` charges it and `taxSplitBps` displays it, and
    /// they are the same function on purpose.
    ///
    /// @return creatorCut to `treasury` (the creator, or the RewardsVault once wired).
    /// @return platformCut to `platformRecipient`: the flat per-leg fee PLUS the platform's
    /// share of the anti-snipe premium.
    function _levy(uint256 value, uint256 taxBps)
        internal
        view
        returns (uint256 creatorCut, uint256 platformCut)
    {
        creatorCut = (value * taxBps) / 10000;
        platformCut = (value * platformFeeBps) / 10000;
        // Cannot bind under the caps the pad enforces (creator <= 30%, platform <= 2%), but a
        // levy that could exceed the transfer would underflow the caller's subtraction, and
        // "unreachable" is not a reason to leave it unguarded.
        if (creatorCut + platformCut > value) {
            creatorCut = creatorCut > value ? value : creatorCut;
            platformCut = value - creatorCut;
        }

        // ── the platform's slice of the ANTI-SNIPE PREMIUM ────────────────────────────
        // A move BETWEEN the two existing buckets, not a third levy: the trader pays exactly
        // what they paid before this line existed. `taxBps >= baseTaxBps` always
        // (`currentTaxBps` returns the max of three schedules that all floor at base), so the
        // subtraction cannot underflow, and once the premium has decayed `premiumBps` is 0 and
        // the whole branch is skipped for the rest of the token's life.
        //
        // GUARDED ON THE RECIPIENT EXISTING, which is the whole of the fix for the burn this
        // used to be. `platformCut` is paid with `super._update(from, platformRecipient, ...)`,
        // and `platformRecipient` is zero on any token whose deployer never called `setPolicy`
        // - so an unconditional slice sent the premium to `address(0)`, which OZ's `_update`
        // treats as a BURN. Measured on a directly-deployed token at 30% launch / 2% base over
        // a 1,000,000e18 buy: 56,000e18 destroyed and `totalSupply()` moved, breaking the ERC20
        // supply invariant on a token that the header promises "charges no platform fee at
        // all". Unreachable through `Launchpad` (it always calls `setPolicy` and asserts it
        // landed) but this is the token's own guarantee to make. With no recipient there is no
        // slice, the creator keeps the whole premium, and the trader pays exactly what they
        // paid before - which is what "no platform fee at all" has to mean.
        uint256 premiumBps = taxBps - baseTaxBps;
        if (premiumBps != 0 && platformRecipient != address(0)) {
            // The launch-tax premium is a snipe deterrent, not creator revenue, so the
            // current 100% policy sends it to the platform treasury (the deployer); the
            // base rate stays with the creator. One division expresses that immutable
            // policy exactly and avoids divide-then-multiply precision loss.
            // `<= creatorCut` by construction (premiumBps <= taxBps), clamped anyway because the
            // overflow guard above may already have shrunk `creatorCut`.
            uint256 antiSnipeCut = (value * premiumBps) / 10000;
            if (antiSnipeCut > creatorCut) antiSnipeCut = creatorCut;
            creatorCut -= antiSnipeCut;
            platformCut += antiSnipeCut;
        }
        // The platform's share of the CREATOR's cut (owner decision 2026-10-17, cap 50%), a move between
        // the two buckets: the trader pays the same. Only where a platform recipient exists.
        if (creatorCut != 0 && platformRecipient != address(0)) {
            uint256 share = (creatorCut * platformShareBps()) / 10000;
            creatorCut -= share;
            platformCut += share;
        }
    }

    /// @dev Keep the dividend distributor's holder-share view in sync on transfers.
    function _syncShares(address a) private {
        address d = distributor;
        if (d != address(0) && a != address(0)) IDividendSink(d).setBalance(a, balanceOf(a));
    }
}
