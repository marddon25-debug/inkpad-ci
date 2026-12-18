// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev RewardsVault's share-tracking hook. Same selector the v3 `LaunchToken` calls, so a
/// v2 launch can reuse the audited vault verbatim. Declared locally rather than imported:
/// importing `RewardsVault.sol` would pull it (and Ownable, SafeERC20, SafeCast) into this
/// compilation unit for one function signature.
interface IDividendSink {
    function setBalance(address account, uint256 newBalance) external;
}

/// @dev The one launcher read the levy makes: the platform's live share of the creator levy
/// (owner decision 2026-10-17). Declared locally for the same reason as `IDividendSink`.
interface IV2LauncherShare {
    function platformShareBps() external view returns (uint16);
}

/// @title V2LaunchToken
/// @notice The launch token for the **Uniswap-v2 venue**, and the reason that venue exists.
///
/// ── WHY THIS IS NOT `LaunchToken` ────────────────────────────────────────────────────
/// `src/LaunchToken.sol` taxes exactly ONE direction: a transfer where the pool is the
/// SENDER (a buy). That is not a preference, it is forced by Uniswap v3, whose `swap`
/// computes what the pool must receive and reverts if the token delivers a wei less - so a
/// v3 token that taxed sells could not be sold at all. The v3 path therefore moves the sell
/// tax off-token into `LaunchRouter`, which means a sell routed through Uniswap's own
/// router, 1inch, CoW, or any aggregator pays **zero**. The tax is a suggestion.
///
/// A Uniswap-v2 pair does not pre-compute what it is owed. `swap()` reads its OWN balance
/// after the caller has paid and derives `amountIn` from the delta, so a token that keeps a
/// slice on the way in is merely a smaller trade - the constant-product check still holds
/// exactly. That single property is what lets this token tax **both directions at the token
/// level**, where no router can route around it:
///
///   • BUY  - `from == pair`. The pair sends the full amount out (its balance drops by
///            exactly `value`, so K is untouched); the levy comes out of what the BUYER
///            receives. Identical mechanic to the v3 token.
///   • SELL - `to == pair`. The levy is taken before the pair sees it, so the pair credits
///            the seller for the NET. This is the direction v3 structurally cannot do.
///
/// ── WHAT "UNAVOIDABLE" IS BACKED BY ─────────────────────────────────────────────────
/// A tax is only as unavoidable as the exemption list, so this token has no `setExempt`.
/// None. The exempt set is fixed in the constructor (the launcher, this contract, and the
/// platform fee recipient) plus ONE address added by the one-shot `setDistributor`. Both
/// `setPair` and `setDistributor` are single-use and are called inside the launch
/// transaction, after which nothing about this token's policy can be changed by anyone -
/// launcher, creator, platform or admin. Note in particular that the CREATOR IS NOT
/// EXEMPT: they pay the same sell tax as everyone else, which is the difference between a
/// tax and a courtesy.
///
/// ── THE SKIM/SYNC TRAP THIS TOKEN AVOIDS ─────────────────────────────────────────────
/// The classic way a fee-on-transfer token loses money to a sandwicher is by sending its
/// own fee TO THE PAIR (the "auto-liquidity" pattern): the pair's balance then exceeds its
/// reserves, and anyone may `sync()` to bake that surplus into the price or `skim()` to
/// simply take it. Here the levy leaves for `treasury` / `platformRecipient`, and
/// `setPair`, `setDistributor` and the constructor all refuse to let either of those BE the
/// pair - so this token never leaves an unaccounted balance on the pair for anyone to skim.
///
/// ── ANTI-SNIPE ──────────────────────────────────────────────────────────────────────
/// Identical to `LaunchToken`: an elevated launch tax that decays along TWO axes, and the
/// HIGHER of the two wins, so it only relaxes once BOTH the clock has run and real volume
/// has been absorbed. Plus a per-transaction max-buy cap, fixed at construction (so it can
/// never be sprung on existing holders) and metered on the GROSS pool output (a net cap
/// would silently widen as the tax rate rises).
///
/// ── THE MAX-SELL CAP, AND WHY IT IS FENCED HARDER THAN EVERYTHING ELSE HERE ─────────
/// The mirror of the max-buy: a per-transaction ceiling on `to == pair`, so one wallet
/// cannot unload its whole bag into thin opening liquidity. Same shape, same immutability,
/// same GROSS metering.
///
/// It is also, in the wrong hands, **the honeypot primitive** - "you can buy but you cannot
/// sell" is a 1-wei cap or a 10-year window away, and that is the single commonest scam
/// construction on BSC. So the bounds are not launcher policy that a future launcher could
/// relax; they are enforced in THIS constructor, which is the same bytecode the buyer's
/// trade is charged by:
///   • the window may not exceed `MAX_SELL_WINDOW` (1 day, the buy side's ceiling);
///   • the cap may not be smaller than `MIN_SELL_BPS` of supply (0.1%, the buy side's floor);
///   • window and size are set together or not at all, so neither can be quietly disarmed;
///   • both are `immutable`, so nobody can tighten them after people have bought.
/// A token deployed by something that is not `V2Launcher` gets exactly the same fence.
///
/// And it is PUBLISHED, not merely bounded: `sellLimit()` renders as "sells capped at N bps
/// for H hours, until <timestamp>" from one chain read. Legitimate use benefits from that
/// being legible; abuse is exposed by it.
contract V2LaunchToken is ERC20 {
    // ── identity ──
    address public immutable creator;
    address public immutable launchpad; // the V2Launcher that deployed this token
    string public metadataURI;

    // ── tax schedule (all fixed at construction) ──
    uint16 public immutable baseTaxBps; // steady-state creator tax (<= category cap)
    uint16 public immutable launchTaxBps; // elevated creator tax at launch
    uint32 public immutable launchTaxDuration; // TIME axis, seconds (0 = off)
    uint128 public immutable launchTaxVolume; // SALES axis, tokens (0 = off)
    uint64 public immutable launchTime;

    // -- platform fee: the v3 path's per-trade fee, moved from the router onto the token --
    // On v3 this lives in LaunchRouter and is skipped by every other venue. Here it rides
    // the same transfer hook as the creator tax, so it is collected on a raw Uniswap trade.
    address public immutable platformRecipient;
    uint16 public immutable platformFeeBps;

    /// @notice The platform's share of the ANTI-SNIPE PREMIUM, in bps of that premium.
    ///
    /// WHAT IT IS CHARGED ON, precisely: `currentTaxBps() - baseTaxBps`. Not the whole levy,
    /// and not a wider window. The base tax is the creator's steady-state revenue and the
    /// platform already takes `platformFeeBps` on every leg for it; the premium is the extra
    /// that exists ONLY to make the first minutes unprofitable for a sniper, and it is the
    /// platform that pays for the machinery making that premium enforceable on every route
    /// (this hook, the max-buy cap, the two-axis decay). So the platform is paid out of what
    /// the anti-snipe collects, and out of nothing else. The arithmetic consequence is the
    /// one a creator should be able to check on a napkin: once the premium has decayed to
    /// zero this line is exactly zero for the rest of the token's life, because zero percent
    /// of nothing is nothing. There is no cliff and no window to remember.
    ///
    /// 100%, AND IT CANNOT BE RAISED. This is a `constant`, so the number is in the deployed
    /// bytecode of a token that has no setter for anything and no proxy - the same property
    /// that makes the tax schedule itself unchangeable after launch (see `setPair` /
    /// `setDistributor`, both one-shot). A cap enforced by a variable plus a `require` would
    /// only be as strong as whoever can write the variable; here nobody can. `V2Launcher`
    /// mirrors it and emits it in `LaunchFees` so a creator reads the number before they pay,
    /// not after.
    ///
    /// It was lower and is now 100%, and only the RATE moved: the base it is charged on, the decay
    /// that retires that base, and the clamp below are all untouched. What a creator gives up
    /// is bounded by construction - `premiumBps <= taxBps` and this is a fifth of that, so the
    /// worst case is the anti-snipe premium and never a wei of the base tax - and it
    /// is bounded IN TIME by the same two axes as before: the moment `currentTaxBps()` reaches
    /// `baseTaxBps` this line is worth exactly zero for the rest of the token's life.
    uint16 public constant ANTI_SNIPE_PLATFORM_BPS = 10000; // 100% of the launch-tax premium, to the deployer
    /// @notice Hard cap on the platform's share of the creator levy (50%), enforced here as well
    /// as on the launcher's setter so the token's own guarantee does not depend on the launcher.
    uint16 public constant MAX_PLATFORM_SHARE_BPS = 5000;

    // ── optional burn, carved out of the creator's own levy ──
    /// @notice Share of the creator levy destroyed on every taxed leg, in bps of that levy.
    /// Zero (the default) means the feature is not present at all. Capped by
    /// `V2Launcher.MAX_BURN_BPS` and fixed here at construction, so a launch that advertised
    /// "3% tax, half of it burned" cannot quietly stop burning later.
    uint16 public immutable burnBps;

    /// @notice The dividend skim `V2DividendRouter` takes off a buyer's INCOMING QUOTE, in
    /// bps, before the swap. Recorded here and nowhere else, and this token never spends it.
    ///
    /// WHY THE CONFIG LIVES ON THE TOKEN RATHER THAN ON THE LAUNCHER. It is a promise to
    /// holders, so it should be exactly as hard to forge as the tax is. This contract is the
    /// only one in the launch with no owner, no admin and no setters; `V2Launcher` has a
    /// transferable `admin`, and a record that an admin can rewrite is a promise an admin can
    /// rewrite. The router reads it here in one `staticcall` and takes the number at face
    /// value because nothing can have changed it.
    ///
    /// THE HONEST LIMIT, stated where the number lives: a buy that goes STRAIGHT to the
    /// PancakeSwap pair pays zero skim. Only something in the path can take a cut of the
    /// quote, and on a raw pair swap there is nothing in the path but the pair. That is why
    /// the token-level tax above is a separate lever and stays: the tax is unavoidable and
    /// costs the chart, the skim is avoidable and does not. A creator can run either, both,
    /// or neither, and `feeConfig()` reports both so a UI can say which is which.
    uint16 public immutable quoteSkimBps;

    // ── anti-snipe max-buy (per transaction, gross) ──
    uint32 public immutable maxBuyWindow; // seconds from launch (0 = off)
    uint128 public immutable maxBuyTokens; // cap per buy (0 = off)

    // ── per-transaction max-SELL (gross). 0/0 = off, and off is the default. ──
    uint32 public immutable maxSellWindow; // seconds from launch (0 = off)
    uint128 public immutable maxSellTokens; // cap per sell (0 = off)

    /// @notice Hard ceiling on `maxSellWindow`. One day, the same ceiling `V2Launcher` puts
    /// on the max-BUY window, and it is a `constant` in a contract with no setters and no
    /// proxy because a duration bound that an admin can move is not a bound. A cap that
    /// outlives the day it launched stops being anti-snipe and starts being a cage.
    uint32 public constant MAX_SELL_WINDOW = 1 days;

    /// @notice Floor on `maxSellTokens`, in bps of the launch supply. 0.1%, mirroring
    /// `V2Launcher.MIN_MAXBUY_BPS`. This is THE anti-honeypot number: without it a launch
    /// could ship a 1-wei sell cap, which is "you cannot sell" written in a way that passes a
    /// naive scanner looking only for a `blacklist` mapping.
    uint16 public constant MIN_SELL_BPS = 10;

    uint256 public boughtVolume; // cumulative tokens bought off the pair - drives the SALES axis

    address public treasury; // receives the creator tax (creator, or the RewardsVault)
    address public pair; // the v2 pair; a BUY is a transfer FROM here, a SELL a transfer TO here
    address public distributor; // RewardsVault - tracks holder shares for dividends
    mapping(address => bool) public taxExempt;

    // SALES axis window as a fraction of supply. Self-derived (not a parameter) so it is
    // byte-for-byte the same policy `LaunchToken` applies on the v3 path.
    uint16 private constant LAUNCH_SALES_WINDOW_BPS = 200; // 2% of supply
    uint256 private constant ONE = 1e18; // fixed-point scale for the sales-axis fraction
    uint16 private constant TAX_STEP = 500; // the launch tax steps down 5% at a time

    /// @notice Where burned tokens go. 0x…dEaD, NEVER address(0) - see `_update`.
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    error NotLaunchpad();
    error AlreadySet();
    error ZeroAddress();
    error PairIsASink();
    error MaxBuy();
    error BadConfig();
    /// A sell over the per-transaction cap while the cap is live.
    error MaxSell();
    /// A sell cap with a window but no size, or a size but no window: half a setting, which
    /// would either do nothing or never expire.
    error SellCapPairing();
    /// `maxSellWindow > MAX_SELL_WINDOW`.
    error SellCapWindow();
    /// `maxSellTokens` under `MIN_SELL_BPS` of supply - the honeypot shape.
    error SellCapFloor();

    /// @dev Packed because the launcher forwards it straight through; also keeps the
    /// constructor's stack shallow enough to read.
    struct Config {
        string name;
        string symbol;
        string metadataURI;
        uint256 supply;
        address creator;
        address treasury; // 0 = the creator
        uint16 baseTaxBps;
        uint16 launchTaxBps;
        uint32 launchTaxDuration;
        uint32 maxBuyWindow;
        uint128 maxBuyTokens;
        uint32 maxSellWindow; // 0 = off, and off unless both this and maxSellTokens are set
        uint128 maxSellTokens; // 0 = off; >= MIN_SELL_BPS of `supply` when on
        address platformRecipient;
        uint16 platformFeeBps;
        uint16 burnBps; // share of the creator levy destroyed; 0 = off
        uint16 quoteSkimBps; // V2DividendRouter's buy-side dividend skim; 0 = off
    }

    constructor(Config memory c) ERC20(c.name, c.symbol) {
        if (c.creator == address(0) || c.platformRecipient == address(0)) revert ZeroAddress();
        // The launcher enforces the real policy caps; these two are the token's own floor
        // under them, so a token deployed by anything else still cannot claim to burn 300%
        // of a levy or skim more quote than a buyer brought.
        if (c.burnBps > 10000 || c.quoteSkimBps > 10000) revert BadConfig();
        burnBps = c.burnBps;
        quoteSkimBps = c.quoteSkimBps;
        creator = c.creator;
        launchpad = msg.sender;
        metadataURI = c.metadataURI;
        baseTaxBps = c.baseTaxBps;
        launchTaxBps = c.launchTaxBps;
        launchTaxDuration = c.launchTaxDuration;
        // Only meaningful when the launch tax is actually elevated.
        launchTaxVolume =
            c.launchTaxBps > c.baseTaxBps ? uint128((c.supply * LAUNCH_SALES_WINDOW_BPS) / 10000) : 0;
        launchTime = uint64(block.timestamp);
        maxBuyWindow = c.maxBuyWindow;
        maxBuyTokens = c.maxBuyTokens;

        // ── THE ANTI-HONEYPOT FENCE, and it lives here rather than only in the launcher ──
        // The max-BUY side is bounded by `V2Launcher._validate` alone, and that is adequate
        // for it: the worst a bad max-buy does is make a token annoying to acquire, and a
        // buyer who cannot buy has lost nothing. The sell side is not symmetric. An
        // unbounded sell cap IS the honeypot - money goes in and cannot come out - so its
        // bounds have to hold for every V2LaunchToken in existence, not merely for the ones
        // this launcher happened to mint. Enforcing them in the constructor means the
        // guarantee a buyer gets is a property of the bytecode they are trading against,
        // checkable by anyone who reads it, and it survives a future launcher whose policy
        // has drifted. The launcher checks the same three things first so a creator gets a
        // named error instead of a failed CREATE2; these are the wall behind that.
        if ((c.maxSellWindow == 0) != (c.maxSellTokens == 0)) revert SellCapPairing();
        if (c.maxSellWindow > MAX_SELL_WINDOW) revert SellCapWindow();
        // Against `c.supply` - the mint that is about to happen - and not `totalSupply()`,
        // which is still zero on this line. Burns go to dEaD rather than to address(0)
        // (see `_levy`), so the supply this is measured against is also the supply for ever.
        if (c.maxSellTokens != 0 && uint256(c.maxSellTokens) < (c.supply * MIN_SELL_BPS) / 10000) {
            revert SellCapFloor();
        }
        maxSellWindow = c.maxSellWindow;
        maxSellTokens = c.maxSellTokens;

        platformRecipient = c.platformRecipient;
        platformFeeBps = c.platformFeeBps;
        treasury = c.treasury == address(0) ? c.creator : c.treasury;

        // THE ENTIRE EXEMPT SET, and it is not extensible.
        //  • msg.sender - the launcher, which must move the whole supply into the pair to
        //    seed it. It holds nothing afterwards and has no function that could move this
        //    token again, so the exemption is spent the instant the launch ends.
        //  • address(this) - so an accidental self-transfer can never be double-levied.
        // (`setDistributor` later exempts the RewardsVault, a contract that cannot trade.)
        //
        // NOT `platformRecipient` (owner decision 2026-10-17). It used to be exempt, on the
        // argument that its balance was only ever collected fee. Since the launcher now sends
        // it 1% of TOTAL supply at creation (`V2Launcher.platformSupplyBps`), an exemption
        // would hand the platform an untaxed exit, outside the anti-snipe max-buy/max-sell
        // windows, for a bag every other holder pays the levy and the limits on. So the
        // platform is an ordinary holder here: its sells through the pair pay the creator
        // levy and respect the limits like anyone's. Deliberately NOT the creator or the
        // treasury either: exempting the biggest holder is the hole this venue closes.
        taxExempt[msg.sender] = true;
        taxExempt[address(this)] = true;

        _mint(msg.sender, c.supply); // to the launcher; no further minting, ever
    }

    modifier onlyLaunchpad() {
        if (msg.sender != launchpad) revert NotLaunchpad();
        _;
    }

    /// @notice Arm the tax by naming the pair. One-shot: the launcher calls it in the launch
    /// transaction, immediately AFTER the initial liquidity has been minted, and it can
    /// never be called again - not to repoint the tax at a different pool, not to disarm it.
    /// @dev Seeding before this call is what keeps the initial mint untaxed without needing
    /// an exemption, and refusing a pair that is already a fee sink is what keeps the
    /// skim/sync surplus at zero (see the contract notes).
    function setPair(address p) external onlyLaunchpad {
        if (pair != address(0)) revert AlreadySet();
        if (p == address(0)) revert ZeroAddress();
        if (p == treasury || p == platformRecipient || taxExempt[p]) revert PairIsASink();
        pair = p;
    }

    /// @notice Wire the dividend distributor (RewardsVault) and route the creator tax to it.
    /// One-shot, launcher-only, called in the launch transaction.
    function setDistributor(address d) external onlyLaunchpad {
        if (distributor != address(0)) revert AlreadySet();
        if (d == address(0)) revert ZeroAddress();
        if (d == pair) revert PairIsASink();
        distributor = d;
        treasury = d; // the tax now accrues to the vault, which splits it
        taxExempt[d] = true; // the vault's own fee flows must not be re-levied
    }

    /// @notice The creator tax in effect right now, in bps. The elevated launch tax comes
    /// down two ways and the HIGHER of the two wins, so it relaxes only when BOTH allow:
    ///   • TIME  - steps down 5% at a time over equal slices of `launchTaxDuration`.
    ///   • SALES - decays LINEARLY over the first `launchTaxVolume` tokens bought off the
    ///     pair, so a bot cannot flood volume in block 0 to outrun the timer.
    /// Byte-for-byte the schedule `LaunchToken.currentTaxBps()` applies on v3, so the two
    /// venues decay identically and one UI renders both.
    function currentTaxBps() public view returns (uint16) {
        uint16 base = baseTaxBps;
        if (launchTaxBps <= base) return base;
        uint256 extra = uint256(launchTaxBps) - base;

        uint256 timeTax = base;
        if (launchTaxDuration != 0) {
            uint256 elapsed = block.timestamp - launchTime;
            if (elapsed < launchTaxDuration) {
                uint256 steps = (extra + TAX_STEP - 1) / TAX_STEP; // ceil → the last step reaches base
                uint256 idx = (elapsed * steps) / launchTaxDuration; // 0 .. steps-1
                uint256 t = uint256(launchTaxBps) - idx * TAX_STEP;
                timeTax = t > base ? t : base;
            }
        }

        uint256 salesTax = base;
        if (launchTaxVolume != 0) {
            uint256 bought = boughtVolume;
            if (bought < launchTaxVolume) {
                uint256 volFrac = ((uint256(launchTaxVolume) - bought) * ONE) / launchTaxVolume;
                salesTax = base + (extra * volFrac) / ONE;
            }
        }

        return uint16(timeTax >= salesTax ? timeTax : salesTax);
    }

    /// @notice The total bps skimmed off a taxed transfer right now: creator tax + platform
    /// fee. What a trader actually loses per leg, and what a UI should quote.
    /// @dev Unchanged by the anti-snipe platform slice and by the burn. Both are carve-outs
    /// from the creator's own levy, i.e. they redirect wei that was already being taken -
    /// the trader's cost is identical either way. Use `taxSplitBps` to see where it goes.
    function totalFeeBps() external view returns (uint16) {
        return uint16(uint256(currentTaxBps()) + platformFeeBps);
    }

    /// @notice Where a taxed leg's levy goes RIGHT NOW, in bps of the transferred amount:
    /// the treasury (creator/RewardsVault), the platform, and the burn. Sums to
    /// `totalFeeBps()`, and it is the honest answer to "what does the platform take from me".
    ///
    /// @dev NOT A SECOND COPY OF THE ARITHMETIC - it calls `_levy`, the same function the
    /// transfer hook calls, with a transfer of 10000 so the wei it returns read as bps. That
    /// distinction is the whole point of the refactor: a display function that re-derives the
    /// split can drift from the one that charges it, and a UI quoting a rate the token no
    /// longer levies is worse than no UI at all. There is one implementation and this is a
    /// view of it.
    function taxSplitBps() public view returns (uint16 toTreasury, uint16 toPlatform, uint16 toBurn) {
        (uint256 c, uint256 p, uint256 b) = _levy(10000, currentTaxBps());
        return (uint16(c), uint16(p), uint16(b));
    }

    /// @notice Every fee lever this launch carries, in one call, so a creator (and the UI
    /// they read) can see the whole picture before they pay for it and after.
    ///
    /// `antiSnipePlatform` is the platform's bps OF THE PREMIUM, not of the trade: it applies
    /// to `currentTax - baseTax` and is therefore worth nothing once that has decayed to zero.
    ///
    /// `quoteSkim` is the dividend cut `V2DividendRouter` takes off a buyer's incoming quote.
    /// AVOIDABLE by construction - a buy sent straight to the pair pays none of it - which is
    /// the price of a dividend that never sells the launch token. The creator tax is the
    /// unavoidable lever, and it is unavoidable precisely because it costs the chart. A UI
    /// showing these two side by side is showing the whole tradeoff.
    function feeConfig()
        external
        view
        returns (
            uint16 baseTax,
            uint16 launchTax,
            uint16 currentTax,
            uint16 platformFee,
            uint16 antiSnipePlatform,
            uint16 burn,
            uint16 quoteSkim
        )
    {
        return (
            baseTaxBps,
            launchTaxBps,
            currentTaxBps(),
            platformFeeBps,
            ANTI_SNIPE_PLATFORM_BPS,
            burnBps,
            quoteSkimBps
        );
    }

    /// @notice One-call snapshot of the anti-snipe state, for UIs and monitoring.
    function antiSnipe()
        external
        view
        returns (
            uint16 currentTax,
            uint16 baseTax,
            uint16 launchTax,
            uint256 timeLeft,
            uint256 volumeLeft,
            uint256 maxBuyLeft
        )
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
        if (maxBuyWindow != 0) {
            uint256 elapsed = block.timestamp - launchTime;
            maxBuyLeft = elapsed < maxBuyWindow ? maxBuyWindow - elapsed : 0;
        }
    }

    /// @notice Is the per-transaction buy cap binding at this instant?
    function maxBuyActive() public view returns (bool) {
        return maxBuyTokens != 0 && maxBuyWindow != 0 && block.timestamp < uint256(launchTime) + maxBuyWindow;
    }

    /// @notice Is the per-transaction SELL cap binding at this instant?
    function maxSellActive() public view returns (bool) {
        return maxSellTokens != 0 && maxSellWindow != 0 && block.timestamp < uint256(launchTime) + maxSellWindow;
    }

    /// @notice THE SELL CAP AS A CHAIN-READ FACT, for the launch page and for any scanner
    /// that wants to grade this token without trusting a website.
    ///
    /// This view is not a convenience, it is half the safety argument. A max-sell that a
    /// buyer can see - "sells capped at 100 bps for 6 hours, until 14:20 UTC" - is a
    /// disclosed anti-dump rule they can price. The identical mechanism undisclosed is a
    /// honeypot. `MAX_SELL_WINDOW` and `MIN_SELL_BPS` bound how bad it can be; this bounds
    /// how surprising it can be, and the two together are what make the feature shippable.
    ///
    /// @param capped did this launch ship a sell cap AT ALL (as opposed to right now).
    /// @param maxTokens the per-transaction ceiling, in token wei, GROSS of the tax.
    /// @param bpsOfSupply the same number as a share of supply - what a UI should render.
    /// Never rounds to a misleading 0: the constructor floors it at `MIN_SELL_BPS`.
    /// @param window seconds from launch that the cap applies for.
    /// @param endsAt the unix time it stops binding, for ever. 0 when uncapped.
    /// @param activeNow whether a sell submitted in this block would be measured against it.
    function sellLimit()
        external
        view
        returns (
            bool capped,
            uint128 maxTokens,
            uint16 bpsOfSupply,
            uint32 window,
            uint64 endsAt,
            bool activeNow
        )
    {
        capped = maxSellTokens != 0 && maxSellWindow != 0;
        maxTokens = maxSellTokens;
        window = maxSellWindow;
        if (capped) {
            // Clamped at 100%, because a cap at or above supply cannot bind and reporting
            // "3,700%" would be both true and useless. The truncating cast is why this is
            // a clamp and not a comment: `V2Launcher` never asks for more than 10000 bps,
            // but a token deployed directly could, and a uint16 that wrapped would render a
            // loose cap as a tight one - the one direction this view must never lie in.
            // The zero-supply guard is for the same class of caller: a scanner reading this
            // must get an answer, not a revert out of a view, whoever deployed the token.
            uint256 ts = totalSupply();
            uint256 bps = ts == 0 ? 10000 : (uint256(maxSellTokens) * 10000) / ts;
            bpsOfSupply = bps > 10000 ? 10000 : uint16(bps);
            endsAt = launchTime + maxSellWindow;
        }
        activeNow = maxSellActive();
    }

    // =====================================================================
    //                       THE TAX ITSELF
    // =====================================================================

    function _update(address from, address to, uint256 value) internal override {
        address p = pair;
        // A leg is taxed iff the pair is on exactly one end of it and neither end is exempt.
        // `from == p` covers buys AND liquidity removal (a v2 `burn` pays out of the pair);
        // `to == p` covers sells AND liquidity additions. Both are deliberately in scope:
        // an untaxed exit disguised as an add/remove is the standard way around this kind of
        // tax, and the launcher's own seeding sidesteps it by minting BEFORE `setPair`.
        if (p != address(0) && value != 0 && (from == p || to == p) && !taxExempt[from] && !taxExempt[to]) {
            if (from == p) {
                // Anti-snipe cap, metered on the GROSS pool output (pre-levy) on purpose:
                // a net cap widens as the tax rises, which would let a 30%-launch-tax
                // sniper pull 1.43x the slice the creator configured.
                //
                // KNOWN, BOUNDED SIDE EFFECT: a transfer OUT of the pair is also how v2 pays
                // a liquidity REMOVAL, so during the cap window an outsized `burn` reverts
                // too. Nothing is trapped by it - the launch's own LP is locked or burned
                // (it is not removing anything), the window is capped at 1 day by the
                // launcher, and any other LP holder can exit in slices or simply wait.
                if (maxBuyActive() && value > maxBuyTokens) revert MaxBuy();
            } else {
                // `to == p`, by the branch condition above: a SELL, and the direction the v3
                // path structurally cannot meter at all.
                //
                // GROSS for the opposite reason to the buy side, landing in the same place.
                // Here `value` is what the seller HANDS the pair, before the levy comes out
                // of it - so metering it measures the size of the bag being dumped, which is
                // the thing being capped. A NET cap would widen exactly as the anti-snipe tax
                // rose (a 1% cap becomes 1.43% under a 30% launch tax), and that is backwards:
                // the minutes when the tax is highest are the minutes when the book is
                // thinnest and the cap is most needed.
                //
                // SAME KNOWN SIDE EFFECT AS THE BUY SIDE, stated rather than discovered: a
                // transfer INTO the pair is also how v2 is paid for an ADD of liquidity, so
                // during the window an outsized add reverts too. Nothing is trapped - the
                // would-be LP keeps their tokens, the window is at most a day, and adding in
                // slices works - but a launch page should say so.
                if (maxSellActive() && value > maxSellTokens) revert MaxSell();
            }
            // Read the rate from volume bought SO FAR, so a buyer's own order can never
            // discount their own tax; only then does this trade advance the SALES axis.
            uint256 taxBps = currentTaxBps();
            if (from == p && launchTaxVolume != 0) boughtVolume += value;

            (uint256 creatorCut, uint256 platformCut, uint256 burnCut) = _levy(value, taxBps);

            if (creatorCut != 0) {
                super._update(from, treasury, creatorCut);
                _syncShares(treasury);
            }
            if (platformCut != 0) {
                super._update(from, platformRecipient, platformCut);
                _syncShares(platformRecipient);
            }
            if (burnCut != 0) {
                super._update(from, BURN_ADDRESS, burnCut);
                // A no-op against `RewardsVault`, which excludes dEaD before it can hold
                // anything. Called regardless: the token must not depend on a property of a
                // distributor contract it does not own, and the cost lands only on launches
                // that opted into the burn.
                _syncShares(BURN_ADDRESS);
            }
            value -= creatorCut + platformCut + burnCut;
        }
        super._update(from, to, value);
        _syncShares(from);
        _syncShares(to);
    }

    /// @dev THE LEVY, IN ONE PLACE. Splitting `value` at rate `taxBps` into the three
    /// destinations a taxed leg has. `_update` charges it and `taxSplitBps` displays it, and
    /// they are the same function on purpose - see the note on that view.
    ///
    /// @return creatorCut to `treasury` (the creator, or the RewardsVault once wired).
    /// @return platformCut to `platformRecipient`: the flat per-leg fee PLUS the platform's
    /// share of the anti-snipe premium.
    /// @return burnCut to 0x…dEaD.
    function _levy(uint256 value, uint256 taxBps)
        internal
        view
        returns (uint256 creatorCut, uint256 platformCut, uint256 burnCut)
    {
        creatorCut = (value * taxBps) / 10000;
        platformCut = (value * platformFeeBps) / 10000;
        // Cannot bind under the caps the launcher enforces (creator <= 30%, platform <= 2%),
        // but a levy that could exceed the transfer would underflow the caller's subtraction,
        // and "unreachable" is not a reason to leave it unguarded. Applied BEFORE the two
        // carve-outs below, so both are carved out of an already-sane creator cut and neither
        // can re-inflate the total past `value`.
        if (creatorCut + platformCut > value) {
            creatorCut = creatorCut > value ? value : creatorCut;
            platformCut = value - creatorCut;
        }

        // ── the platform's slice of the ANTI-SNIPE PREMIUM ────────────────────────────
        // A move BETWEEN the two existing buckets, not a third levy: the trader pays exactly
        // what they paid before this line existed. `taxBps >= baseTaxBps` always
        // (`currentTaxBps` returns the max of two schedules that both floor at base), so the
        // subtraction cannot underflow, and once the premium has decayed `premiumBps` is 0
        // and the whole branch is skipped for the rest of the token's life.
        uint256 premiumBps = taxBps - baseTaxBps;
        if (premiumBps != 0) {
            // The current policy routes the whole launch premium to the platform
            // (`ANTI_SNIPE_PLATFORM_BPS == 10000`). Keep the arithmetic to one division:
            // the previous divide-then-multiply form lost precision and obscured that
            // invariant. Clamped because the overflow guard above may already have shrunk
            // `creatorCut` beneath the premium.
            uint256 antiSnipeCut = (value * premiumBps) / 10000;
            if (antiSnipeCut > creatorCut) antiSnipeCut = creatorCut;
            creatorCut -= antiSnipeCut;
            platformCut += antiSnipeCut;
        }

        // ── the burn, carved out of what is left of the creator's levy ────────────────
        // TO 0x…dEaD, AND NOT A REAL BURN, and the reason is the vault rather than taste.
        // `RewardsVault.rewardMagCeiling()` derives the largest safe value of an accumulator
        // from `token.totalSupply()`, and that accumulator NEVER RESETS - `magCorrectionR`
        // keeps summing terms against it for the life of the token. A bound that only holds
        // if it never loosens is the only kind that works there, and a shrinking supply
        // loosens it: burn 90% and the ceiling rises tenfold, retroactively re-authorising
        // products that were already written down under the old one. Sending to dEaD holds
        // `totalSupply()` at its launch value for ever, so the ceiling is a launch-time
        // constant an indexer can compute once.
        //
        // OZ's `_burn()` would be wrong for a second, independent reason: it calls
        // `_update(from, address(0), value)`, i.e. straight back into the transfer hook, with
        // `from` still the pair - so the whole taxed branch would re-enter and levy the levy,
        // recursively. `super._update(from, address(0), …)` dodges that but not the ceiling.
        //
        // Two things fall out for free. dEaD is `excluded` in the vault's constructor, so
        // burned supply earns no dividends and `totalShares` drops by exactly the burn -
        // which is the correct direction: every remaining holder's share of the NEXT accrual
        // goes up, and none of the corrections already written move. And the ERC-20
        // `Transfer` to dEaD is the burn event, so `balanceOf(dEaD)` is a running total any
        // explorer already reads without this contract emitting anything extra.
        if (burnBps != 0 && creatorCut != 0) {
            burnCut = (creatorCut * burnBps) / 10000;
            creatorCut -= burnCut;
        }

        // ── the platform's share of the CREATOR's levy (owner decision 2026-10-17) ────
        // Of what actually reaches `treasury` (the creator, or the RewardsVault that splits it
        // to holders / marketing / creator) - after the burn, which is supply destroyed and
        // nobody's revenue. A move between buckets: the trader pays exactly the same. The rate
        // is the launcher's owner-settable `platformShareBps` (hard cap 50%), READ LIVE on every
        // taxed leg, so a change applies to this launcher's existing launches as well as new
        // ones - the same model as the Arc pad's `LaunchToken.platformShareBps`.
        if (creatorCut != 0) {
            uint256 share = (creatorCut * platformShareBps()) / 10000;
            creatorCut -= share;
            platformCut += share;
        }
    }

    /// @notice The platform's live share of this token's CREATOR levy, in bps: the launcher's
    /// `platformShareBps()` (owner-settable, cap 50%). A failing or malformed read counts as 0
    /// and a value above the cap is clamped to it, so the launcher can never break a transfer
    /// or take more than half of the creator's part.
    function platformShareBps() public view returns (uint16) {
        (bool ok, bytes memory r) =
            launchpad.staticcall(abi.encodeWithSelector(IV2LauncherShare.platformShareBps.selector));
        if (!ok || r.length < 32) return 0;
        uint256 v = abi.decode(r, (uint256));
        return v > MAX_PLATFORM_SHARE_BPS ? MAX_PLATFORM_SHARE_BPS : uint16(v);
    }

    /// @dev Keep the dividend distributor's holder-share view in sync on every transfer.
    function _syncShares(address a) private {
        address d = distributor;
        if (d != address(0) && a != address(0)) IDividendSink(d).setBalance(a, balanceOf(a));
    }
}
