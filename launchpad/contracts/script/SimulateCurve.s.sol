// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {IUniswapV2Pair} from "../src/v2/interfaces/IUniswapV2.sol";

/// @dev The wrapped-native contract. `deposit()` is the chain's own mint path, so every wei of
/// base in this run is genuine WBNB issued by the genuine contract rather than a balance
/// written into storage by a cheatcode.
interface IWNative {
    function deposit() external payable;
}

/// @dev PancakeSwap's OWN periphery, used for the AFTER-GRADUATION legs. The whole product
/// claim being tested here is that the creator tax applies on a route that is not ours, so
/// those legs have to go through the router a real buyer would use.
interface IPancakeRouter {
    function factory() external view returns (address);
    function WETH() external view returns (address);
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
}

interface IERC20Meta {
    function symbol() external view returns (string memory);
    function decimals() external view returns (uint8);
}

/// @title SimulateCurve
/// @notice THE BONDING-CURVE HALF OF THE LAUNCH SIMULATOR, executed end to end against a
/// forked BNB Chain: a real `Launchpad`, a real `CurveGraduator`, PancakeSwap's real factory,
/// PancakeSwap's real pair code, PancakeSwap's real router and real WBNB.
///
/// `Simulate.s.sol` covers the OTHER mechanic - a V3LP-style launch seeded straight into a
/// pair by `V2Launcher`. It has no bonding curve and no graduation in it at all, which left a
/// creator able to simulate the venue they might not choose and not the one they will. This
/// script is that gap, and it is a separate file rather than a mode of the other one because
/// the two mechanics share no token contract, no tax function and no venue lifecycle:
/// `V2LaunchToken._levy` is a five-way split at a pair from birth, while a curve launch is
/// `Launchpad._effectiveTax` for its whole bonding phase and `LaunchToken.currentTaxBps` only
/// afterwards. Folding them together would mean an if-else through every reporting line and a
/// single JSON shape that lies about half its own fields.
///
/// ── THE RULE, INHERITED VERBATIM FROM Simulate.s.sol ─────────────────────────────────
/// Nothing here computes what a fee "should" be. Every rate in the report is recovered from a
/// balance delta the EVM produced, or read out of the same getter the transfer hook calls.
/// The two places that look like arithmetic are conservation laws (in == out) and the
/// deterministic-ratio identity, and neither is a model of anything.
///
/// That rule has teeth on this path specifically, because a curve launch is taxed by TWO
/// different contracts at two different times and it is very easy to describe the wrong one:
///
///   • DURING the bonding phase the pad charges `_effectiveTax`, which decays on the TIME axis
///     ONLY. The token's own levy is dormant, because `LaunchToken.pair` is still zero: the
///     pair address exists (it is claimed at launch, virgin) but nothing has been named to the
///     token yet, so `_update` takes its untaxed branch on every curve payout.
///   • AT graduation `_graduateV2` calls `setV2Pair`, and from that instant the TOKEN's
///     two-axis schedule is the one that charges - on buys AND, uniquely to this venue, on
///     sells. Its SALES axis is driven by `boughtVolume`, which is still ZERO, because no
///     token was ever bought off a pool during the bonding phase.
///
/// The consequence is measured rather than asserted from the source: the first buyer on the
/// freshly graduated pair can pay the FULL launch tax even when the clock ran out hours
/// earlier. A creator setting a 30% anti-snipe premium needs to see that, and no summary of
/// "the launch tax decays over an hour" would ever have told them.
///
/// ── HOW TO RUN IT ───────────────────────────────────────────────────────────────────
///   pkill -f "anvil --fork-url" ; ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8558 --silent &
///   sleep 20 ; ~/.foundry/bin/forge script script/SimulateCurve.s.sol --rpc-url http://127.0.0.1:8558 -vv
///
/// There is no `vm.startBroadcast` in this file and there must never be one. A fork is state
/// to READ; the script executes entirely inside the local EVM.
contract SimulateCurve is Script {
    // ── the venue, on BSC. Defaulted here, overridable by env, and PROBED in _checkVenue ──
    address constant BSC_PANCAKE_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address constant BSC_PANCAKE_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant BSC_WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    /// UNISWAP's v3 factory on BSC, not PancakeSwap's. `Launchpad.FEE_TIER` is 3000 and
    /// PancakeSwap v3 never enabled that tier, so a pad built on Pancake's factory cannot be
    /// constructed at all. See the note on the same constant in test/BscGraduation.t.sol.
    address constant BSC_UNIV3_FACTORY = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant DL = type(uint256).max;
    uint256 constant WAD = 1e18;
    uint256 constant GRAD_LP_SUPPLY = 200_000_000 ether; // Launchpad.GRAD_LP_SUPPLY (internal there)

    // step kinds, as the driver spells them
    uint8 constant K_BUY = 0; // buy off the curve, amount = base wei
    uint8 constant K_SELL = 1; // sell back to the curve, amount = bps of the actor's balance
    uint8 constant K_WAIT = 2; // let time pass, amount = seconds

    // record kinds, as the report spells them
    uint8 constant R_BUY = 0;
    uint8 constant R_SELL = 1;
    uint8 constant R_WAIT = 2;
    uint8 constant R_GRAD_BUY = 3;

    uint8 constant P_BUY = 0;
    uint8 constant P_SELL = 1;

    struct Cfg {
        address factory; // PancakeSwap v2 factory
        address router; // PancakeSwap v2 router
        address v3factory; // the pad's v3 argument (inert on this path, but constructor-checked)
        address wnative;
        uint8 category; // 0 MEME, 1 UTILITY
        uint8 lpMode; // 0 LOCK, 1 BURN
        uint32 lockDuration;
        uint16 tradeFeeBps; // the pad's platform fee, per curve trade
        uint16 taxBps;
        uint16 launchTaxBps;
        uint32 launchTaxDuration;
        uint16 holdersBps;
        uint16 marketingBps;
        uint256 parkQuote; // incumbent parked in the pair before graduation (0 = none)
        uint256 gradBuy; // the buy sent to finish the raise
        uint32 gradAfter; // seconds to wait before that buy
        uint256 postBuy; // quote sent through PancakeSwap's own router after graduation
        uint16 postSellBps; // bps of that buyer's bag sold back through the same router
        uint256 nTraders;
    }

    struct DeployRec {
        string name;
        address addr;
        uint256 gas;
        uint256 codeSize;
    }

    /// @dev One step of the bonding phase, entirely as MEASURED quantities. A `wait` carries
    /// no money at all; it exists so the rate probe at that timestamp has somewhere to live
    /// and so the creator sees time as a step in the same timeline as the trades.
    struct CurveRec {
        uint8 kind;
        uint8 actor;
        address who;
        bool ok;
        string failure;
        uint64 atSec; // seconds since the launch transaction
        // ── the rate, MEASURED ────────────────────────────────────────────────────────
        uint16 padRateBps; // what the pad charged (from balances) or would charge (probe)
        bool padRateFromTrade; // true = recovered from this step's own balance deltas
        uint16 padRateAfterVolumeBps; // the same rate after a large buy, under a reverted snapshot
        bool padVolumeProbed;
        uint16 tokenRateBps; // LaunchToken.currentTaxBps() right now
        uint16 tokenTimeAxisBps;
        uint16 tokenVolumeAxisBps;
        bool tokenAxesKnown;
        bool tokenLevyLive; // is the token's own levy armed yet? (pair named)
        uint256 boughtVolume;
        // ── money ─────────────────────────────────────────────────────────────────────
        uint256 baseInWei; // buy: what the trader sent
        uint256 platformFeeWei; // measured feeRecipient delta, NET of any surplus in the same tx
        uint256 surplusInStepWei; // graduation surplus paid to the SAME address in this step
        uint256 refundWei; // buy: base handed back when the curve clamped at the supply cap
        uint256 grossTokenWei; // buy: the curve's own output, pre-tax
        uint256 tokensInWei; // sell: what the trader gave up
        uint256 grossBaseWei; // sell: the curve's own output, pre-fee and pre-tax
        uint256 taxWei; // buy: tokens to the tax sink. sell: base to the tax sink.
        uint256 toTraderTokenWei;
        uint256 toTraderBaseWei;
        // ── the curve itself ──────────────────────────────────────────────────────────
        uint256 vBaseBefore;
        uint256 vTokenBefore;
        uint256 realBaseBefore;
        uint256 vBaseAfter;
        uint256 vTokenAfter;
        uint256 realBaseAfter;
        uint256 priceBeforeWad; // base wei per 1e18 token, off the virtual reserves
        uint256 priceAfterWad;
        uint256 execPriceWad; // what this step actually paid or got, per token
        uint256 progressBps; // realBase against GRAD_BASE_TARGET, after the step
        uint256 gasUsed;
        bool graduatedHere;
    }

    /// @dev One trade AFTER graduation, through PancakeSwap's own router.
    struct PostRec {
        uint8 kind;
        address who;
        bool ok;
        string failure;
        uint64 atSec;
        uint16 rateBps; // MEASURED from balances
        uint16 quotedRateBps; // currentTaxBps() read immediately before the call
        uint16 timeAxisBps;
        uint16 volumeAxisBps;
        bool axesKnown;
        uint256 boughtVolumeBefore;
        uint256 boughtVolumeAfter;
        uint256 quoteInWei;
        uint256 quoteOutWei;
        uint256 grossTokenWei; // buy: what the pair paid out. sell: what the trader sent.
        uint256 toTraderWei;
        uint256 toVaultWei;
        uint256 toPairWei;
        uint256 rTokenBefore;
        uint256 rQuoteBefore;
        uint256 rTokenAfter;
        uint256 rQuoteAfter;
        uint256 spotBeforeWad;
        uint256 spotAfterWad;
        uint256 execPriceWad;
        uint256 gasUsed;
    }

    struct Grad {
        bool happened;
        bool deferred;
        uint64 atSec;
        uint256 raiseWei; // the base that backed the LP
        uint256 lpMintedWei; // MEASURED at the destination, not the number mint() returned
        address lpHeldBy;
        uint64 unlockTime;
        bool lockSecured;
        uint256 lpTotalSupplyWei;
        uint256 lockedLpBps; // the graduator's own answer
        uint256 parkerLpWei;
        uint256 openReserveTokenWei;
        uint256 openReserveQuoteWei;
        uint256 openPriceWad;
        uint160 gradSqrt;
        uint160 pairSqrtAfter;
        uint256 surplusQuoteWei;
        uint256 surplusTokenBurnedWei;
        address surplusTo;
        /// The part of the surplus that is the LAUNCH'S OWN RAISE rather than an incumbent's
        /// money. Reported because it is not zero and the graduator's header says it is: the
        /// pool is bounded to an exact lattice point, so a raise that overshot the target by a
        /// few wei of `ceilDiv` rounding leaves that dust behind. Measured, and asserted to
        /// stay dust, so a change that turns it into real money fails this run.
        uint256 raiseNotInPoolWei;
        /// The curve's LAST marginal price, and the price the pool then opened at. They are
        /// not the same number and the difference is structural rather than a rounding tail:
        /// the curve's marginal price is `virtualBase / virtualToken` and the pool is funded
        /// with the REAL raise against the reserved supply, so the marginal price steps DOWN
        /// at the migration by exactly the virtual reserve the curve was seeded with. Measured
        /// and reported because a chart that draws the step without naming it invites the
        /// reader to guess, and the obvious guess ("the last buyer is underwater") is wrong:
        /// the last buyer paid an AVERAGE far below either number.
        uint256 curveLastPriceWad;
        uint256 openVsCurveLastBps; // the pool's opening price as bps of the curve's last
        uint256 gas;
    }

    struct Check {
        string name;
        bool passed;
        string detail;
    }

    // ── config + parties ──
    Cfg cfg;
    address creator = address(0xC0FFEE);
    address platform = address(0xFEE); // the pad's feeRecipient AND the graduator's surplusTo
    address platformOwner = address(0x0FF1CE);
    address marketing = address(0x3A4E);
    address parker = address(0x6817E);
    address sniper = address(0x5417E); // the account that trades the pair the instant it opens
    address prober = address(0x9403E); // never on a balance sheet this run reports
    address[] traders;

    // ── deployed / launched ──
    Launchpad pad;
    CurveGraduator grad;
    V2LpLocker locker;
    VaultFactory vaultFactory;
    LaunchToken token;
    RewardsVault vault;
    address pair;

    /// Did the pad accept this graduator? False means nothing after `_deploy` ran at all.
    bool wired;
    uint256 launchGas;
    uint64 launchTime;
    uint256 openVirtualBase;
    uint256 openVirtualToken;
    bool pairVirginAtLaunch;
    uint256 pairSupplyAtLaunch;

    // ── records ──
    DeployRec[] deploys;
    CurveRec[] curve;
    PostRec[] post;
    Grad gradRec;
    Check[] checks;
    string[] notes;

    // dividends, all measured
    bool distributed;
    uint256 distGas;
    uint256 distTokenToCreator;
    uint256 distTokenToMarketing;
    uint256 distTokenToHolders; // what bucket R actually grew by
    uint256 distQuoteToHolders;
    uint256[] claimQuoted; // bucket R (the launch token), quoted before claiming
    uint256[] claimPaid; // bucket R, what claimReward() actually delivered
    uint256[] claimQuoteQuoted; // the QUOTE bucket, quoted before claiming
    uint256[] claimQuotePaid; // the QUOTE bucket, what claim() actually delivered
    uint256[] claimShares;

    // the storage slot of `LaunchToken.boughtVolume`, found by probe and self-verified
    bool volSlotFound;
    bytes32 volSlot;

    uint8 baseDecimals;
    string baseSymbol;

    // =====================================================================
    //                              ENTRY POINT
    // =====================================================================

    function run() external {
        _loadConfig();
        _checkVenue();
        _deploy();
        // A pad that refused this graduator has no curve to launch, so everything downstream
        // would be executed against a venue nobody chose. It is REPORTED as absent instead,
        // and the run still fails loudly at the bottom.
        if (wired) {
            _doLaunch();
            _runCurve();
            _park();
            _graduate();
            _postGraduation();
            _dividends();
            _finalChecks();
        }
        _report();
        _emitJson();

        uint256 failed;
        for (uint256 i; i < checks.length; i++) {
            if (!checks[i].passed) failed++;
        }
        // Loud, and after the report on purpose: a run that found a conservation break is
        // exactly the run whose numbers somebody needs to read.
        require(failed == 0, "CURVE SIMULATION ASSERTIONS FAILED - see the ASSERTIONS block above");
    }

    // =====================================================================
    //                              CONFIG
    // =====================================================================

    function _loadConfig() internal {
        cfg.factory = vm.envOr("SIM_V2_FACTORY", BSC_PANCAKE_FACTORY);
        cfg.router = vm.envOr("SIM_V2_ROUTER", BSC_PANCAKE_ROUTER);
        cfg.v3factory = vm.envOr("SIM_V3_FACTORY", BSC_UNIV3_FACTORY);
        cfg.wnative = vm.envOr("SIM_WNATIVE", BSC_WBNB);
        cfg.category = uint8(vm.envOr("SIM_CATEGORY", uint256(1))); // UTILITY
        cfg.lpMode = uint8(vm.envOr("SIM_LP_MODE", uint256(0))); // LOCK
        cfg.lockDuration = uint32(vm.envOr("SIM_LOCK_DURATION", uint256(90 days)));
        cfg.tradeFeeBps = uint16(vm.envOr("SIM_TRADE_FEE_BPS", uint256(10)));
        cfg.taxBps = uint16(vm.envOr("SIM_TAX_BPS", uint256(600)));
        cfg.launchTaxBps = uint16(vm.envOr("SIM_LAUNCH_TAX_BPS", uint256(3000)));
        cfg.launchTaxDuration = uint32(vm.envOr("SIM_LAUNCH_TAX_DURATION", uint256(1 hours)));
        cfg.holdersBps = uint16(vm.envOr("SIM_HOLDERS_BPS", uint256(3000)));
        cfg.marketingBps = uint16(vm.envOr("SIM_MARKETING_BPS", uint256(2000)));
        cfg.parkQuote = vm.envOr("SIM_PARK_QUOTE", uint256(1 ether));
        cfg.gradBuy = vm.envOr("SIM_GRAD_BUY", uint256(12 ether));
        cfg.gradAfter = uint32(vm.envOr("SIM_GRAD_AFTER", uint256(0)));
        cfg.postBuy = vm.envOr("SIM_POST_BUY", uint256(0.25 ether));
        cfg.postSellBps = uint16(vm.envOr("SIM_POST_SELL_BPS", uint256(10000)));
        cfg.nTraders = vm.envOr("SIM_TRADERS", uint256(3));

        require(cfg.nTraders > 0, "sim: SIM_TRADERS must be at least 1");
        for (uint256 i; i < cfg.nTraders; i++) {
            traders.push(address(uint160(0x7A00 + i)));
        }

        baseDecimals = IERC20Meta(cfg.wnative).decimals();
        baseSymbol = IERC20Meta(cfg.wnative).symbol();

        // Said on every run rather than only in the docs, because the create form has a field
        // for it and the CURVE path does not read it. `Launchpad.armMaxBuy` exists and a curve
        // buy is capped by `maxBuyTokens` - but nothing in `launch()` ever arms it, so a curve
        // launch ships with the cap OFF unless somebody calls `armMaxBuy` afterwards. This
        // script does not call it, so no step below is cap-limited and none of them claim to be.
        notes.push(
            "the per-transaction max-buy cap is NOT armed by launch() on the curve path: Launchpad.armMaxBuy is a separate call, so every curve buy in this run was uncapped"
        );
        notes.push(
            "the pad's curve tax has ONE axis. Launchpad._effectiveTax reads only elapsed time; the token's SALES axis cannot move during the bonding phase because no token is bought off a pool. Both statements are measured below, not taken from the source"
        );
    }

    /// @dev The default bonding phase, chosen so every lever is visible at least once: an
    /// opening buy while the premium is at its ceiling, a second buy that shows the price
    /// moving, a wait that takes the timer down a step, a partial sell back into the curve,
    /// another wait past the end of the premium, and a last buy at the steady-state rate.
    function _defaultKinds() internal pure returns (uint8[] memory k) {
        k = new uint8[](7);
        k[0] = K_BUY;
        k[1] = K_BUY;
        k[2] = K_WAIT;
        k[3] = K_BUY;
        k[4] = K_SELL;
        k[5] = K_WAIT;
        k[6] = K_BUY;
    }

    function _defaultAmounts() internal pure returns (uint256[] memory a) {
        a = new uint256[](7);
        a[0] = 0.05 ether;
        a[1] = 0.25 ether;
        a[2] = 20 minutes;
        a[3] = 0.5 ether;
        a[4] = 4000; // bps of the actor's balance
        a[5] = 50 minutes; // lands past the default 1h premium window
        a[6] = 0.4 ether;
    }

    function _defaultActors() internal pure returns (uint8[] memory a) {
        a = new uint8[](7);
        a[0] = 0;
        a[1] = 1;
        a[2] = 0;
        a[3] = 2;
        a[4] = 0;
        a[5] = 0;
        a[6] = 1;
    }

    function _steps() internal view returns (uint8[] memory kinds, uint256[] memory amounts, uint8[] memory actors) {
        uint256[] memory k = vm.envOr("SIM_KINDS", ",", new uint256[](0));
        if (k.length == 0) return (_defaultKinds(), _defaultAmounts(), _defaultActors());
        uint256[] memory a = vm.envOr("SIM_AMOUNTS", ",", new uint256[](0));
        uint256[] memory c = vm.envOr("SIM_ACTORS", ",", new uint256[](0));
        require(a.length == k.length && c.length == k.length, "sim: SIM_KINDS/AMOUNTS/ACTORS length mismatch");
        kinds = new uint8[](k.length);
        actors = new uint8[](k.length);
        amounts = a;
        for (uint256 i; i < k.length; i++) {
            kinds[i] = uint8(k[i]);
            actors[i] = uint8(c[i] % cfg.nTraders);
        }
    }

    // =====================================================================
    //                          VENUE + DEPLOY
    // =====================================================================

    /// @dev Prove the fork really is the chain this run claims to be executing against,
    /// before anything is deployed onto it. Each of these has been wrong at least once.
    function _checkVenue() internal {
        _check("fork_has_pancake_factory_code", cfg.factory.code.length > 0, vm.toString(cfg.factory));
        _check("fork_has_pancake_router_code", cfg.router.code.length > 0, vm.toString(cfg.router));
        _check("fork_has_wrapped_native_code", cfg.wnative.code.length > 0, vm.toString(cfg.wnative));
        _check("fork_has_a_v3_factory_with_the_pads_tier", cfg.v3factory.code.length > 0, vm.toString(cfg.v3factory));
        bool routerAgrees;
        try IPancakeRouter(cfg.router).factory() returns (address f) {
            routerAgrees = f == cfg.factory;
        } catch {}
        _check("router_and_factory_are_the_same_deployment", routerAgrees, "router.factory() == the factory we launch into");
    }

    function _deploy() internal {
        uint256 g = gasleft();
        vaultFactory = new VaultFactory();
        _rec("VaultFactory", address(vaultFactory), g - gasleft());

        g = gasleft();
        // The custom-curve floor is a deploy input with no default anywhere (see DeployMainnet).
        pad = new Launchpad(
            cfg.v3factory, cfg.wnative, platform, cfg.tradeFeeBps, 0, 5000, address(vaultFactory),
            vm.envUint("MIN_CURVE_VIRTUAL_BASE")
        );
        _rec("Launchpad", address(pad), g - gasleft());

        g = gasleft();
        grad = new CurveGraduator(address(pad), cfg.factory, GRAD_LP_SUPPLY, platformOwner);
        _rec("CurveGraduator", address(grad), g - gasleft());

        locker = grad.locker();
        _rec("V2LpLocker", address(locker), 0);

        // ASKED BEFORE IT IS WIRED, and the order is the whole point.
        //
        // `setGraduator` REVERTS with `Cfg()` on a graduator whose mint lattice does not reduce
        // to the pad's own (GRAD_BASE_TARGET : GRAD_LP_SUPPLY). Calling it first and asserting
        // the agreement afterwards - which is what this did - makes the assertion unfailable:
        // any run that reaches it has already been proved correct by the revert that did not
        // happen. A mutation that gave the graduator a different lattice killed the whole
        // script with a bare `Cfg()` and never reached a single check. Asking first turns that
        // into a NAMED failure and a report a reader can act on.
        bool agrees = grad.agreesWithRatio(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY);
        _check(
            "graduator_reduces_to_the_pads_own_ratio",
            agrees,
            "the graduator's mint lattice against the pad's (GRAD_BASE_TARGET : GRAD_LP_SUPPLY)"
        );
        if (agrees) pad.setGraduator(address(grad));
        wired = pad.graduator() == address(grad);
        _check("pad_accepted_the_graduator", wired, vm.toString(address(grad)));
        if (!wired) {
            notes.push(
                "the pad refused this graduator, so nothing after the deployment was executed: no launch, no curve, no graduation. Everything below is absent rather than estimated"
            );
        }
    }

    function _rec(string memory name, address a, uint256 g) internal {
        deploys.push(DeployRec(name, a, g, a.code.length));
    }

    // =====================================================================
    //                              LAUNCH
    // =====================================================================

    function _doLaunch() internal {
        vm.prank(creator);
        uint256 g = gasleft();
        address tk = pad.launch(
            Launchpad.LaunchParams({
                name: "Curve Sim",
                symbol: "CSIM",
                metadataURI: "ipfs://curve-sim",
                mode: Launchpad.Mode.CURVE,
                category: cfg.category == 0 ? Launchpad.Category.MEME : Launchpad.Category.UTILITY,
                taxBps: cfg.taxBps,
                lpMode: cfg.lpMode == 1 ? Launchpad.LpMode.BURN : Launchpad.LpMode.LOCK,
                launchTaxBps: cfg.launchTaxBps,
                launchTaxDuration: cfg.launchTaxDuration,
                quote: address(0),
                lockDuration: cfg.lockDuration,
                holdersBps: cfg.holdersBps,
                marketingBps: cfg.marketingBps,
                marketing: marketing
            })
        );
        launchGas = g - gasleft();
        token = LaunchToken(tk);
        launchTime = uint64(block.timestamp);

        Launchpad.LaunchView memory v = pad.getLaunch(tk);
        pair = v.pool;
        vault = RewardsVault(v.vault);
        openVirtualBase = v.virtualBase;
        openVirtualToken = v.virtualToken;
        gradRec.gradSqrt = _padGradSqrt(tk);

        // THE PAIR IS CLAIMED AT LAUNCH, AND IT IS VIRGIN. Both halves matter: claimed, so a
        // griefer cannot create it first on their own terms; virgin, so the opening price
        // this run reports is one the launch chose rather than one it inherited.
        pairSupplyAtLaunch = IUniswapV2Pair(pair).totalSupply();
        pairVirginAtLaunch = pairSupplyAtLaunch == 0;
        _check("graduation_pair_claimed_at_launch", pair != address(0) && pair.code.length > 0, vm.toString(pair));
        _check("graduation_pair_was_virgin", pairVirginAtLaunch, string.concat("pair LP supply at launch = ", vm.toString(pairSupplyAtLaunch)));
        _check("launch_is_a_curve_on_the_v2_venue", v.mode == Launchpad.Mode.CURVE && v.gradV2, "mode CURVE, gradVenue set");
        _check(
            "whole_supply_is_held_by_the_pad",
            IERC20(tk).balanceOf(address(pad)) == pad.TOTAL_SUPPLY(),
            string.concat("pad holds ", vm.toString(IERC20(tk).balanceOf(address(pad))))
        );
        // The token's own levy is NOT armed yet, and the whole two-regime story below depends
        // on it. Asserted at launch rather than described.
        _check("token_levy_is_dormant_during_the_curve", token.pair() == address(0) && !token.v2Venue(), "LaunchToken.pair is unset until graduation");

        (volSlotFound, volSlot) = _findBoughtVolumeSlot();
        if (address(vault) == address(0)) {
            notes.push("no RewardsVault was deployed: holdersBps and marketingBps are both zero, so the creator tax goes straight to the creator");
        }
    }

    /// @dev The graduation price the pad recorded, recomputed the way the pad computes it
    /// (through the pad's OWN encoder, on the pad's OWN constants). Not a second
    /// implementation: it is the same STATICCALL with the same arguments.
    function _padGradSqrt(address tk) internal view returns (uint160) {
        bool t0 = tk < cfg.wnative;
        return t0
            ? pad.snapper().encodeSqrtPrice(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY)
            : pad.snapper().encodeSqrtPrice(GRAD_LP_SUPPLY, pad.GRAD_BASE_TARGET());
    }

    // =====================================================================
    //                           THE BONDING PHASE
    // =====================================================================

    function _runCurve() internal {
        (uint8[] memory kinds, uint256[] memory amounts, uint8[] memory actors) = _steps();
        for (uint256 i; i < kinds.length; i++) {
            if (pad.getLaunch(address(token)).graduated) {
                notes.push("the bonding phase ended early: the curve hit its target before the configured steps ran out, so the remaining steps were not executed");
                break;
            }
            if (kinds[i] == K_WAIT) {
                vm.warp(block.timestamp + amounts[i]);
                _pushWait();
            } else if (kinds[i] == K_SELL) {
                _curveSell(actors[i], amounts[i]);
            } else {
                _curveBuy(R_BUY, traders[actors[i]], actors[i], amounts[i]);
            }
        }
    }

    /// @dev A step that moves no money, so the rate at this timestamp is still sampled and
    /// still appears on the timeline. Time passing IS an event on a decaying premium.
    function _pushWait() internal {
        curve.push();
        CurveRec storage r = curve[curve.length - 1];
        r.kind = R_WAIT;
        r.who = address(0);
        r.ok = true;
        r.atSec = uint64(block.timestamp - launchTime);
        _sampleRates(r);
        Launchpad.LaunchView memory v = pad.getLaunch(address(token));
        r.vBaseBefore = v.virtualBase;
        r.vTokenBefore = v.virtualToken;
        r.realBaseBefore = v.realBase;
        r.vBaseAfter = v.virtualBase;
        r.vTokenAfter = v.virtualToken;
        r.realBaseAfter = v.realBase;
        r.priceBeforeWad = _curvePrice(v);
        r.priceAfterWad = r.priceBeforeWad;
        r.progressBps = _progress(v.realBase);
    }

    function _curveBuy(uint8 kind, address who, uint8 actor, uint256 baseIn) internal {
        curve.push();
        CurveRec storage r = curve[curve.length - 1];
        r.kind = kind;
        r.actor = actor;
        r.who = who;
        r.atSec = uint64(block.timestamp - launchTime);
        _sampleRates(r);

        Launchpad.LaunchView memory before = pad.getLaunch(address(token));
        r.vBaseBefore = before.virtualBase;
        r.vTokenBefore = before.virtualToken;
        r.realBaseBefore = before.realBase;
        r.priceBeforeWad = _curvePrice(before);
        r.baseInWei = baseIn;

        address sink = _taxSink();
        uint256 feeBefore = IERC20(cfg.wnative).balanceOf(platform);
        uint256 sinkBefore = IERC20(address(token)).balanceOf(sink);
        uint256 tokBefore = IERC20(address(token)).balanceOf(who);

        _fund(who, baseIn);
        uint256 quoteBefore = IERC20(cfg.wnative).balanceOf(who);

        // THE GRADUATOR PAYS ITS SURPLUS TO THE PAD'S OWN feeRecipient - the same address that
        // collects the trade fee - so on the graduating buy those two payments arrive in ONE
        // balance delta. Splitting them by address is impossible (`CurveGraduator.surplusTo` IS
        // `IPad(pad).feeRecipient()`), so they are split by the graduator's own `Surplus` event
        // instead. This is not a detail: the first run of this script reported the graduating
        // buy as charging a 891 bps platform fee, because a 1 WBNB surplus had been counted as
        // part of a 0.069 WBNB fee, and the base-conservation assertion was the thing that
        // caught it. Recording starts HERE, after the rate probes above have been reverted, so
        // nothing a probe emitted can be read back as this trade's.
        vm.recordLogs();
        vm.startPrank(who);
        IERC20(cfg.wnative).approve(address(pad), baseIn);
        uint256 g = gasleft();
        try pad.buy(address(token), baseIn, 0, DL) returns (uint256 gross) {
            r.gasUsed = g - gasleft();
            r.ok = true;
            r.grossTokenWei = gross;
        } catch Error(string memory why) {
            r.gasUsed = g - gasleft();
            r.failure = why;
        } catch (bytes memory raw) {
            r.gasUsed = g - gasleft();
            r.failure = _selector(raw);
        }
        vm.stopPrank();
        Vm.Log[] memory logs = vm.getRecordedLogs();

        Launchpad.LaunchView memory aft = pad.getLaunch(address(token));
        r.vBaseAfter = aft.virtualBase;
        r.vTokenAfter = aft.virtualToken;
        r.realBaseAfter = aft.realBase;
        r.priceAfterWad = _curvePrice(aft);
        r.progressBps = _progress(aft.realBase);
        r.graduatedHere = aft.graduated && !before.graduated;
        if (r.graduatedHere) _decodeMigration(logs);
        // Netted out of the fee below ONLY when it really did land in the same balance. The
        // graduator constructs `surplusTo` from `IPad(pad).feeRecipient()`, so on this codebase
        // they are always the same address - but subtracting unconditionally turns any future
        // divergence into an arithmetic panic that takes the whole report down and explains
        // nothing. Asserted as a property instead, so a divergence is REPORTED rather than
        // fatal, and the fee stays measurable either way.
        r.surplusInStepWei = r.graduatedHere && gradRec.surplusTo == platform ? gradRec.surplusQuoteWei : 0;
        if (r.graduatedHere) {
            _check(
                "surplus_went_to_the_pads_own_fee_recipient",
                gradRec.surplusQuoteWei == 0 || gradRec.surplusTo == platform,
                string.concat("surplusTo ", vm.toString(gradRec.surplusTo), " vs the pad's feeRecipient ", vm.toString(platform))
            );
        }

        if (!r.ok) return;

        // SATURATING, because the event is a CLAIM and the balance is the FACT.
        //
        // `Surplus` names the address the graduator intended to pay; it is emitted next to the
        // transfer, not derived from it, so a graduator that emitted one recipient and paid
        // another would have this script subtracting money that never arrived. Trusting it
        // unconditionally is not merely optimistic, it is fatal: a mutation that paid the
        // surplus to the creator instead made this line underflow and took the entire report
        // down with a bare arithmetic panic, which tells a reader nothing at all. Clamping
        // leaves the fee measurable, and the two assertions that care - the buy's base
        // conservation and `surplus_reached_the_platform_and_not_the_parker` - then both fail
        // and NAME the problem.
        uint256 platformDelta = IERC20(cfg.wnative).balanceOf(platform) - feeBefore;
        uint256 netted = r.surplusInStepWei > platformDelta ? platformDelta : r.surplusInStepWei;
        r.platformFeeWei = platformDelta - netted;
        r.taxWei = IERC20(address(token)).balanceOf(sink) - sinkBefore;
        r.toTraderTokenWei = IERC20(address(token)).balanceOf(who) - tokBefore;
        // The refund is what came BACK, measured as the trader's own quote balance minus what
        // they were left holding. It is non-zero only when the curve clamped at the supply cap.
        uint256 quoteAfter = IERC20(cfg.wnative).balanceOf(who);
        r.refundWei = quoteAfter > (quoteBefore - baseIn) ? quoteAfter - (quoteBefore - baseIn) : 0;
        // The rate the pad ACTUALLY charged this buy, out of two balance deltas. This is the
        // number the whole page rests on and nothing computed it.
        if (r.grossTokenWei > 0) {
            uint16 probed = r.padRateBps; // what the probe measured a moment ago, same timestamp
            r.padRateBps = _bpsOf(r.taxWei, r.grossTokenWei);
            r.padRateFromTrade = true;
            uint256 spent = baseIn - r.refundWei;
            r.execPriceWad = r.toTraderTokenWei == 0 ? 0 : (spent * WAD) / r.toTraderTokenWei;
            // Two independent executions of the same rate, at the same instant, cross-checked
            // as the EXACT integer identity the levy implements rather than as two rounded
            // percentages that happen to print the same.
            _check(
                string.concat("curve_buy_", vm.toString(curve.length - 1), "_charged_the_rate_the_probe_measured"),
                probed > 0 && r.taxWei == (r.grossTokenWei * probed) / 10000,
                string.concat("probe said ", vm.toString(uint256(probed)), " bps; the trade paid ", vm.toString(r.taxWei), " of ", vm.toString(r.grossTokenWei))
            );
        }
        _checkBuyConservation(r);
    }

    /// @dev The migration's own account of itself, decoded off the graduator's events in the
    /// transaction that triggered it. Read here rather than in `_graduate` because the numbers
    /// are needed to net the surplus out of the same step's platform fee.
    function _decodeMigration(Vm.Log[] memory logs) internal {
        bytes32 sMigrated = keccak256("Migrated(address,address,uint256,uint256)");
        bytes32 sSurplus = keccak256("Surplus(address,address,uint256,uint256)");
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(grad) || logs[i].topics.length < 3) continue;
            if (logs[i].topics[0] == sMigrated) {
                (uint256 lpKept, uint256 lpTotal) = abi.decode(logs[i].data, (uint256, uint256));
                gradRec.lpMintedWei = lpKept;
                gradRec.lpTotalSupplyWei = lpTotal;
            } else if (logs[i].topics[0] == sSurplus) {
                (uint256 q, uint256 t) = abi.decode(logs[i].data, (uint256, uint256));
                gradRec.surplusQuoteWei = q;
                gradRec.surplusTokenBurnedWei = t;
                gradRec.surplusTo = address(uint160(uint256(logs[i].topics[2])));
            }
        }
    }

    function _curveSell(uint8 actor, uint256 bps) internal {
        address who = traders[actor];
        curve.push();
        CurveRec storage r = curve[curve.length - 1];
        r.kind = R_SELL;
        r.actor = actor;
        r.who = who;
        r.atSec = uint64(block.timestamp - launchTime);
        _sampleRates(r);

        Launchpad.LaunchView memory before = pad.getLaunch(address(token));
        r.vBaseBefore = before.virtualBase;
        r.vTokenBefore = before.virtualToken;
        r.realBaseBefore = before.realBase;
        r.priceBeforeWad = _curvePrice(before);

        uint256 bal = IERC20(address(token)).balanceOf(who);
        uint256 amt = (bal * bps) / 10000;
        r.tokensInWei = amt;

        address sink = _taxSink();
        uint256 feeBefore = IERC20(cfg.wnative).balanceOf(platform);
        uint256 sinkBefore = IERC20(cfg.wnative).balanceOf(sink);
        uint256 baseBefore = IERC20(cfg.wnative).balanceOf(who);

        vm.startPrank(who);
        IERC20(address(token)).approve(address(pad), amt);
        uint256 g = gasleft();
        try pad.sell(address(token), amt, 0, DL) returns (uint256 out) {
            r.gasUsed = g - gasleft();
            r.ok = true;
            r.toTraderBaseWei = out;
        } catch Error(string memory why) {
            r.gasUsed = g - gasleft();
            r.failure = why;
        } catch (bytes memory raw) {
            r.gasUsed = g - gasleft();
            r.failure = _selector(raw);
        }
        vm.stopPrank();

        Launchpad.LaunchView memory aft = pad.getLaunch(address(token));
        r.vBaseAfter = aft.virtualBase;
        r.vTokenAfter = aft.virtualToken;
        r.realBaseAfter = aft.realBase;
        r.priceAfterWad = _curvePrice(aft);
        r.progressBps = _progress(aft.realBase);
        if (!r.ok) return;

        r.platformFeeWei = IERC20(cfg.wnative).balanceOf(platform) - feeBefore;
        r.taxWei = IERC20(cfg.wnative).balanceOf(sink) - sinkBefore;
        uint256 got = IERC20(cfg.wnative).balanceOf(who) - baseBefore;
        r.toTraderBaseWei = got;
        r.grossBaseWei = got + r.platformFeeWei + r.taxWei;
        if (r.grossBaseWei > 0) {
            uint16 probed = r.padRateBps;
            r.padRateBps = _bpsOf(r.taxWei, r.grossBaseWei);
            r.padRateFromTrade = true;
            _check(
                string.concat("curve_sell_", vm.toString(curve.length - 1), "_charged_the_rate_the_probe_measured"),
                probed > 0 && r.taxWei == (r.grossBaseWei * probed) / 10000,
                string.concat("probe said ", vm.toString(uint256(probed)), " bps; the trade paid ", vm.toString(r.taxWei), " of ", vm.toString(r.grossBaseWei))
            );
        }
        r.execPriceWad = amt == 0 ? 0 : (got * WAD) / amt;
        _check(
            string.concat("curve_sell_", vm.toString(curve.length - 1), "_conserved_the_base_it_paid_out"),
            r.grossBaseWei == got + r.platformFeeWei + r.taxWei && r.realBaseBefore - r.realBaseAfter == r.grossBaseWei,
            string.concat("gross ", vm.toString(r.grossBaseWei), " = trader ", vm.toString(got), " + fee ", vm.toString(r.platformFeeWei), " + tax ", vm.toString(r.taxWei))
        );
    }

    /// @dev in == out, on the leg the creator is being shown. Nothing here is a model: both
    /// sides are sums of balance deltas that were read off the chain a moment ago.
    function _checkBuyConservation(CurveRec storage r) internal {
        uint256 outSum = r.toTraderTokenWei + r.taxWei;
        _check(
            string.concat("curve_buy_", vm.toString(curve.length - 1), "_conserved_the_tokens_it_sold"),
            outSum == r.grossTokenWei,
            string.concat("gross ", vm.toString(r.grossTokenWei), " = trader ", vm.toString(r.toTraderTokenWei), " + tax ", vm.toString(r.taxWei))
        );
        uint256 consumed = r.realBaseAfter > r.realBaseBefore ? r.realBaseAfter - r.realBaseBefore : 0;
        _check(
            string.concat("curve_buy_", vm.toString(curve.length - 1), "_conserved_the_base_it_took"),
            r.baseInWei == consumed + r.platformFeeWei + r.refundWei,
            string.concat(
                "in ", vm.toString(r.baseInWei), " = curve ", vm.toString(consumed), " + fee ", vm.toString(r.platformFeeWei), " + refund ", vm.toString(r.refundWei)
            )
        );
        // AND THE PLATFORM'S SHARE OF IT IS BOUNDED, which the conservation law above cannot
        // say on its own. That law is satisfied by ANY split of the input between the curve,
        // the fee recipient and the buyer, so it holds just as happily when the refund is paid
        // to the platform instead of to the buyer - which is a real bug shape (the last buyer
        // of a curve is handed back several base of unspent money) and a mutation of exactly
        // that survived until this check existed. The bound is the pad's OWN fee rate, read
        // off the pad, applied to what the buyer actually sent.
        _check(
            string.concat("curve_buy_", vm.toString(curve.length - 1), "_platform_took_no_more_than_its_fee_rate"),
            r.platformFeeWei <= (r.baseInWei * pad.tradeFeeBps()) / 10000,
            string.concat(
                "platform took ", vm.toString(r.platformFeeWei), " out of ", vm.toString(r.baseInWei), " at ", vm.toString(uint256(pad.tradeFeeBps())), " bps"
            )
        );
    }

    // =====================================================================
    //                        THE RATE, SAMPLED BY EXECUTION
    // =====================================================================

    /// @dev Every rate on the curve half of the timeline, recovered without modelling any of
    /// them, and WITHOUT leaving a trace on the run.
    ///
    ///   • `padRateBps` - the pad's curve tax at this instant. There is no getter for it
    ///     (`_effectiveTax` is internal), so it is MEASURED: inside a snapshot, a tiny buy is
    ///     executed and the tax sink's delta is divided by the curve's own gross output. The
    ///     snapshot is reverted immediately, so the probe moves nothing and costs the run
    ///     nothing. When the step is itself a trade, the trade's own deltas replace this and
    ///     `padRateFromTrade` says so.
    ///   • `padRateAfterVolumeBps` - the same measurement, taken again after a LARGE buy in
    ///     the same reverted snapshot. This is the volume axis, tested rather than assumed:
    ///     if buying a large slice of the remaining supply does not move the rate, the pad's
    ///     curve premium provably has no sales axis, at this timestamp, on this deployment.
    ///   • the three token numbers - `currentTaxBps()` and the two axes it is the max of,
    ///     recovered by neutralising one axis at a time under a snapshot, exactly as
    ///     Simulate.s.sol does. During the bonding phase this is the schedule that is WAITING,
    ///     not the one charging, and `tokenLevyLive` is what says which.
    ///
    /// EVERY RESULT IS CARRIED OUT ON THE STACK, and that is not a style choice. `r` is a
    /// STORAGE pointer, and `vm.revertToState` rolls back this script's own storage exactly as
    /// it rolls back the token's: an earlier version of this function wrote the probe's answer
    /// straight into `r.padRateBps` inside the snapshot, and the revert erased it. It failed
    /// silently in the only way that matters - every `wait` step reported a 0 bps launch tax,
    /// which is a decay chart of a premium that was never there. The probe cross-check below
    /// is what caught it.
    function _sampleRates(CurveRec storage r) internal {
        bool levyLive = token.pair() != address(0);
        uint256 bought = token.boughtVolume();
        (uint16 tRate, uint16 tTime, uint16 tVol, bool tKnown) = _tokenAxes();

        uint16 padRate;
        uint16 padAfterVol;
        bool volProbed;
        if (!pad.getLaunch(address(token)).graduated) {
            uint256 id = vm.snapshotState();
            (bool ok, uint16 rate) = _probePadRate();
            vm.revertToState(id);
            if (ok) padRate = rate;

            // The volume axis, executed rather than reasoned about. Spend a real slice of what
            // is left of the raise, then re-measure at the SAME timestamp.
            uint256 target = pad.GRAD_BASE_TARGET();
            uint256 realBase = pad.getLaunch(address(token)).realBase;
            if (ok && realBase + 0.02 ether < target) {
                uint256 push = (target - realBase) / 2;
                uint256 ts = block.timestamp;
                id = vm.snapshotState();
                _fund(prober, push);
                vm.startPrank(prober);
                IERC20(cfg.wnative).approve(address(pad), push);
                try pad.buy(address(token), push, 0, DL) {} catch {}
                vm.stopPrank();
                uint16 rate2;
                bool ok2;
                if (!pad.getLaunch(address(token)).graduated) (ok2, rate2) = _probePadRate();
                vm.revertToState(id);
                vm.warp(ts); // never depend on a snapshot restoring the block env
                if (ok2) {
                    padAfterVol = rate2;
                    volProbed = true;
                }
            }
        }

        r.tokenLevyLive = levyLive;
        r.boughtVolume = bought;
        r.tokenRateBps = tRate;
        r.tokenTimeAxisBps = tTime;
        r.tokenVolumeAxisBps = tVol;
        r.tokenAxesKnown = tKnown;
        r.padRateBps = padRate;
        r.padRateAfterVolumeBps = padAfterVol;
        r.padVolumeProbed = volProbed;
    }

    /// @dev One tiny buy, measured, by an account on no balance sheet this run reports.
    /// CALLER MUST have taken a snapshot: this really does trade.
    function _probePadRate() internal returns (bool, uint16) {
        uint256 amt = 0.001 ether;
        address sink = _taxSink();
        uint256 sinkBefore = IERC20(address(token)).balanceOf(sink);
        _fund(prober, amt);
        vm.startPrank(prober);
        IERC20(cfg.wnative).approve(address(pad), amt);
        uint256 gross;
        bool ok;
        try pad.buy(address(token), amt, 0, DL) returns (uint256 out) {
            gross = out;
            ok = true;
        } catch {}
        vm.stopPrank();
        if (!ok || gross == 0) return (false, 0);
        uint256 tax = IERC20(address(token)).balanceOf(sink) - sinkBefore;
        return (true, _bpsOf(tax, gross));
    }

    /// @dev The token's own two axes, recovered under cheatcode-isolated conditions that
    /// neutralise one at a time. Neither reimplements the decay: the number comes out of the
    /// same `currentTaxBps()` the transfer hook calls.
    function _tokenAxes() internal returns (uint16 applied, uint16 timeAxis, uint16 volAxis, bool known) {
        uint16 b = token.baseTaxBps();
        applied = token.currentTaxBps();
        if (token.launchTaxBps() <= b || applied == b) return (applied, b, b, true);

        uint256 ts = block.timestamp;
        uint256 end = uint256(token.launchTime()) + uint256(token.launchTaxDuration()) + 1;

        uint256 id = vm.snapshotState();
        if (block.timestamp < end) vm.warp(end);
        volAxis = token.currentTaxBps(); // time pinned at base, so this is the sales axis alone
        vm.revertToState(id);
        vm.warp(ts);

        if (volSlotFound) {
            id = vm.snapshotState();
            vm.store(address(token), volSlot, bytes32(uint256(token.launchTaxVolume())));
            timeAxis = token.currentTaxBps(); // sales pinned at base, so this is the timer alone
            vm.revertToState(id);
            vm.warp(ts);
            known = true;
        } else if (volAxis < applied) {
            // applied == max(time, volume), so a strictly lower volume axis means time IS applied.
            timeAxis = applied;
            known = true;
        }
    }

    /// @dev Locate `boughtVolume`'s slot WITHOUT assuming a layout: write a magic value into
    /// each candidate, ask the token's own getter whether it now reads that value, and restore
    /// the slot either way. Self-verifying, so a storage change makes the probe say "unknown"
    /// rather than confidently report a wrong number.
    function _findBoughtVolumeSlot() internal returns (bool, bytes32) {
        uint256 magic = 0x51E51E51E5;
        for (uint256 i; i < 32; i++) {
            bytes32 s = bytes32(i);
            bytes32 cur = vm.load(address(token), s);
            vm.store(address(token), s, bytes32(magic));
            bool hit = token.boughtVolume() == magic;
            vm.store(address(token), s, cur);
            if (hit) return (true, s);
        }
        notes.push("boughtVolume storage slot not found: the token's TIME axis is reported as unknown wherever it ties with the SALES axis");
        return (false, bytes32(0));
    }

    // =====================================================================
    //                    THE PARK, AND THEN THE GRADUATION
    // =====================================================================

    /// @dev An incumbent, on the real pair, before the launch gets there. Quote-heavy against
    /// one wei of token, which is the shape that maximises the surplus: the deterministic
    /// ratio is bounded by the TOKEN side, so quote is the leg the graduation cannot absorb.
    ///
    /// This is not a hypothetical any more, which is why it is in the simulator: the surplus
    /// it strands is real money that moves to a real address at graduation, and a creator
    /// looking at "how much of my pool is locked" is entitled to see the number a park makes
    /// of it BEFORE they launch.
    function _park() internal {
        if (cfg.parkQuote == 0 || pad.getLaunch(address(token)).graduated) return;
        // One wei of token has to come from somewhere, and only a curve buyer has any.
        address donor;
        for (uint256 i; i < traders.length; i++) {
            if (IERC20(address(token)).balanceOf(traders[i]) > 1) donor = traders[i];
        }
        if (donor == address(0)) {
            notes.push("the park was skipped: no trader held a token to seed the incumbent position with");
            return;
        }
        _fund(parker, cfg.parkQuote);
        vm.prank(donor);
        IERC20(address(token)).transfer(parker, 1);
        vm.startPrank(parker);
        IERC20(cfg.wnative).transfer(pair, cfg.parkQuote);
        IERC20(address(token)).transfer(pair, 1);
        try IUniswapV2Pair(pair).mint(parker) {} catch {
            notes.push("the park did not take: the pair refused the incumbent mint, so the graduation below is unparked");
        }
        vm.stopPrank();
    }

    /// @dev The buy that finishes the raise, and the migration it triggers.
    ///
    /// Deliberately OVER-SIZED rather than computed to land exactly on the target. Sizing it
    /// exactly would mean reimplementing `_curveBuy`'s clamp, and the over-sized version
    /// exercises the refund path instead - which is a real behaviour a creator should see: the
    /// last buyer is handed back the base the curve could not sell them, plus the trade fee
    /// charged on it.
    function _graduate() internal {
        if (pad.getLaunch(address(token)).graduated) {
            gradRec.happened = true;
            return;
        }
        if (cfg.gradAfter > 0) {
            vm.warp(block.timestamp + cfg.gradAfter);
            _pushWait();
        }

        uint256 quoteBefore = IERC20(cfg.wnative).balanceOf(platform);
        uint256 deadBefore = IERC20(address(token)).balanceOf(DEAD);
        uint64 at = uint64(block.timestamp - launchTime);

        // `_curveBuy` records the logs and decodes the migration out of them, because it needs
        // the surplus to keep its own base-conservation honest. See `_decodeMigration`.
        _curveBuy(R_GRAD_BUY, traders[0], 0, cfg.gradBuy);

        Launchpad.LaunchView memory v = pad.getLaunch(address(token));
        gradRec.happened = v.graduated;
        gradRec.atSec = at;
        gradRec.gas = curve[curve.length - 1].gasUsed;
        gradRec.raiseWei = curve[curve.length - 1].realBaseAfter;

        if (!v.graduated) {
            gradRec.deferred = true;
            notes.push("THE MIGRATION DID NOT HAPPEN. The graduating buy went through and the raise is complete, but CurveGraduator.graduate reported a deferral, so everything after this point is missing rather than estimated");
            _check("curve_graduated", false, "the launch is still on the curve after the graduating buy");
            return;
        }
        // The base this launch collected, which is what backed the LP. Read off the pad's own
        // view after the migration: the v2 path leaves `realBase` alone, so it is still the
        // raise rather than a residue.
        gradRec.raiseWei = v.realBase;

        // ── what the CHAIN says, measured independently of the migration's own events ──
        (uint256 rQ, uint256 rT) = _reserves();
        gradRec.openReserveQuoteWei = rQ;
        gradRec.openReserveTokenWei = rT;
        gradRec.openPriceWad = rT == 0 ? 0 : (rQ * WAD) / rT;
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        gradRec.pairSqrtAfter = pad.snapper().encodeSqrtPrice(r1, r0);
        gradRec.lpTotalSupplyWei = IUniswapV2Pair(pair).totalSupply();
        gradRec.lockedLpBps = grad.lockedLpBps(address(token));
        gradRec.curveLastPriceWad = curve[curve.length - 1].priceAfterWad;
        gradRec.openVsCurveLastBps =
            gradRec.curveLastPriceWad == 0 ? 0 : (gradRec.openPriceWad * 10000) / gradRec.curveLastPriceWad;
        gradRec.parkerLpWei = IERC20(pair).balanceOf(parker);
        gradRec.surplusTo = gradRec.surplusTo == address(0) ? platform : gradRec.surplusTo;

        if (cfg.lpMode == 1) {
            gradRec.lpHeldBy = DEAD;
            gradRec.lpMintedWei = IERC20(pair).balanceOf(DEAD);
            gradRec.unlockTime = 0;
        } else {
            gradRec.lpHeldBy = address(locker);
            gradRec.lpMintedWei = IERC20(pair).balanceOf(address(locker));
            (,,, uint64 ut,,,, bool secured) = locker.lockInfo(address(token));
            gradRec.unlockTime = ut;
            gradRec.lockSecured = secured;
        }

        uint256 platformGained = IERC20(cfg.wnative).balanceOf(platform) - quoteBefore;
        uint256 deadGained = IERC20(address(token)).balanceOf(DEAD) - deadBefore;

        _check("curve_graduated", true, string.concat("migrated at +", vm.toString(uint256(at)), "s"));
        _check(
            "pool_opened_on_the_deterministic_price",
            gradRec.pairSqrtAfter == gradRec.gradSqrt && rQ * GRAD_LP_SUPPLY == rT * pad.GRAD_BASE_TARGET(),
            string.concat("sqrt ", vm.toString(uint256(gradRec.pairSqrtAfter)), " vs gradSqrt ", vm.toString(uint256(gradRec.gradSqrt)))
        );
        // WHAT THE CONTRACT ACTUALLY GUARANTEES, which is not quite what its header claims.
        //
        // `CurveGraduator`'s note on the surplus says the leftover quote "is provably never the
        // launch's raise (the pool takes the whole raise first, at every park size)". Measured
        // on a real PancakeSwap pair, that is off by a rounding tail: the pool is bounded to an
        // exact lattice point of (GRAD_BASE_TARGET : GRAD_LP_SUPPLY), so it takes exactly the
        // TARGET, while `realBase` can sit a few wei ABOVE the target because `_curveSell`
        // ceil-divides the reserve in the pool's favour. This run measured 4 wei of the raise
        // going out as surplus rather than into the pool.
        //
        // Four wei is dust and nothing here calls it a bug. It is asserted as dust anyway,
        // with a bound six orders of magnitude above what was observed, because the difference
        // between "a rounding tail" and "a leak" is a number nobody was checking.
        gradRec.raiseNotInPoolWei = gradRec.raiseWei > rQ ? gradRec.raiseWei - rQ : 0;
        _check(
            "pool_took_at_least_the_whole_graduation_target",
            rQ >= pad.GRAD_BASE_TARGET(),
            string.concat("pool holds ", vm.toString(rQ), " against a target of ", vm.toString(pad.GRAD_BASE_TARGET()))
        );
        _check(
            "none_of_the_raise_left_as_surplus_beyond_a_rounding_tail",
            gradRec.raiseNotInPoolWei <= 1e9,
            string.concat(
                "raise ", vm.toString(gradRec.raiseWei), " vs pool ", vm.toString(rQ), " = ", vm.toString(gradRec.raiseNotInPoolWei), " wei not in the pool"
            )
        );
        if (cfg.lpMode == 1) {
            _check("lp_was_burned_beyond_everyone", gradRec.lpMintedWei > 0 && IERC20(pair).balanceOf(address(locker)) == 0, string.concat("dEaD holds ", vm.toString(gradRec.lpMintedWei), " LP"));
        } else {
            _check(
                "lp_is_locked_and_the_locker_can_back_it",
                gradRec.lpMintedWei > 0 && gradRec.lockSecured && gradRec.unlockTime >= block.timestamp + locker.MIN_LOCK(),
                string.concat("locker holds ", vm.toString(gradRec.lpMintedWei), " LP until ", vm.toString(uint256(gradRec.unlockTime)))
            );
        }
        // THE NUMBER A LAUNCH PAGE MUST NOT GET WRONG. `lockedLpBps` is a share of the PAIR,
        // not of the launch's own liquidity, and a park dilutes it. Checked against the
        // parker's own balance, which is an independent read.
        uint256 parkerBps = gradRec.lpTotalSupplyWei == 0 ? 0 : (gradRec.parkerLpWei * 10000) / gradRec.lpTotalSupplyWei;
        _check(
            "lockedLpBps_leaves_out_exactly_the_incumbents_share",
            gradRec.lockedLpBps + parkerBps >= 9999 && gradRec.lockedLpBps + parkerBps <= 10000,
            string.concat("locked ", vm.toString(gradRec.lockedLpBps), " bps + parker ", vm.toString(parkerBps), " bps")
        );
        _check(
            "graduator_kept_nothing",
            IERC20(address(token)).balanceOf(address(grad)) == 0 && IERC20(cfg.wnative).balanceOf(address(grad)) == 0
                && IERC20(pair).balanceOf(address(grad)) == 0,
            "graduator holds no token, no quote and no LP"
        );
        _check(
            "pad_is_holding_no_base_it_cannot_attribute",
            IERC20(cfg.wnative).balanceOf(address(pad)) == 0,
            string.concat("pad holds ", vm.toString(IERC20(cfg.wnative).balanceOf(address(pad))), " after the only launch graduated")
        );
        if (gradRec.surplusQuoteWei > 0) {
            _check(
                "surplus_reached_the_platform_and_not_the_parker",
                platformGained >= gradRec.surplusQuoteWei && IERC20(cfg.wnative).balanceOf(parker) == 0,
                string.concat("platform gained ", vm.toString(platformGained), " against a surplus of ", vm.toString(gradRec.surplusQuoteWei))
            );
        }
        if (gradRec.surplusTokenBurnedWei > 0) {
            _check(
                "surplus_token_was_burned",
                deadGained >= gradRec.surplusTokenBurnedWei,
                string.concat("dEaD gained ", vm.toString(deadGained), " token")
            );
        }
        // The regime change itself, asserted rather than described.
        _check("token_levy_armed_at_graduation", token.pair() == pair && token.v2Venue(), "setV2Pair named the pair and armed the sell tax");
    }

    // =====================================================================
    //                  AFTER GRADUATION: PANCAKESWAP'S OWN ROUTER
    // =====================================================================

    /// @dev The claim the whole venue exists to make: the creator tax applies on a route that
    /// is NOT ours. Both legs go through PancakeSwap's own router, which knows nothing about
    /// this launch and calls no function of ours.
    function _postGraduation() internal {
        if (!gradRec.happened) return;
        if (cfg.postBuy > 0) _routerBuy(sniper, cfg.postBuy);
        if (cfg.postSellBps > 0) _routerSell(sniper, cfg.postSellBps);
    }

    function _routerBuy(address who, uint256 amt) internal {
        post.push();
        PostRec storage r = post[post.length - 1];
        r.kind = P_BUY;
        r.who = who;
        r.atSec = uint64(block.timestamp - launchTime);
        r.quoteInWei = amt;
        _postRates(r);

        (uint256 rQ, uint256 rT) = _reserves();
        r.rQuoteBefore = rQ;
        r.rTokenBefore = rT;
        r.spotBeforeWad = rT == 0 ? 0 : (rQ * WAD) / rT;

        address sink = _taxSink();
        uint256 sinkBefore = IERC20(address(token)).balanceOf(sink);
        uint256 tokBefore = IERC20(address(token)).balanceOf(who);
        uint256 pairTokBefore = IERC20(address(token)).balanceOf(pair);

        _fund(who, amt);
        vm.startPrank(who);
        IERC20(cfg.wnative).approve(cfg.router, amt);
        uint256 g = gasleft();
        try IPancakeRouter(cfg.router).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amt, 0, _path(cfg.wnative, address(token)), who, DL
        ) {
            r.gasUsed = g - gasleft();
            r.ok = true;
        } catch Error(string memory why) {
            r.gasUsed = g - gasleft();
            r.failure = why;
        } catch (bytes memory raw) {
            r.gasUsed = g - gasleft();
            r.failure = _selector(raw);
        }
        vm.stopPrank();

        (rQ, rT) = _reserves();
        r.rQuoteAfter = rQ;
        r.rTokenAfter = rT;
        r.spotAfterWad = rT == 0 ? 0 : (rQ * WAD) / rT;
        r.boughtVolumeAfter = token.boughtVolume();
        if (!r.ok) return;

        r.toVaultWei = IERC20(address(token)).balanceOf(sink) - sinkBefore;
        r.toTraderWei = IERC20(address(token)).balanceOf(who) - tokBefore;
        // The pool's OWN output, measured on the pool: it is what left the pair, and the levy
        // was taken out of that in flight.
        r.grossTokenWei = pairTokBefore - IERC20(address(token)).balanceOf(pair);
        if (r.grossTokenWei > 0) {
            r.rateBps = _bpsOf(r.toVaultWei, r.grossTokenWei);
            r.execPriceWad = r.toTraderWei == 0 ? 0 : (amt * WAD) / r.toTraderWei;
        }
        _check(
            string.concat("pancake_buy_", vm.toString(post.length - 1), "_was_levied_on_a_route_that_is_not_ours"),
            r.toVaultWei > 0 && r.toTraderWei + r.toVaultWei == r.grossTokenWei,
            string.concat("gross ", vm.toString(r.grossTokenWei), " = trader ", vm.toString(r.toTraderWei), " + tax ", vm.toString(r.toVaultWei))
        );
        // The EXACT identity, not two rounded percentages that happen to print alike: the levy
        // is `value * currentTaxBps() / 10000`, and this asserts that the wei which actually
        // reached the vault is that expression evaluated on the rate the token quoted a moment
        // earlier, through a router that has never heard of this launch.
        _check(
            string.concat("pancake_buy_", vm.toString(post.length - 1), "_charged_the_rate_the_token_quoted"),
            r.toVaultWei == (r.grossTokenWei * r.quotedRateBps) / 10000,
            string.concat(
                "levied ", vm.toString(r.toVaultWei), " on ", vm.toString(r.grossTokenWei), " at the quoted ", vm.toString(uint256(r.quotedRateBps)), " bps"
            )
        );
    }

    function _routerSell(address who, uint16 bps) internal {
        post.push();
        PostRec storage r = post[post.length - 1];
        r.kind = P_SELL;
        r.who = who;
        r.atSec = uint64(block.timestamp - launchTime);
        _postRates(r);

        (uint256 rQ, uint256 rT) = _reserves();
        r.rQuoteBefore = rQ;
        r.rTokenBefore = rT;
        r.spotBeforeWad = rT == 0 ? 0 : (rQ * WAD) / rT;

        uint256 amt = (IERC20(address(token)).balanceOf(who) * bps) / 10000;
        r.grossTokenWei = amt;
        address sink = _taxSink();
        uint256 sinkBefore = IERC20(address(token)).balanceOf(sink);
        uint256 pairTokBefore = IERC20(address(token)).balanceOf(pair);
        uint256 quoteBefore = IERC20(cfg.wnative).balanceOf(who);

        vm.startPrank(who);
        IERC20(address(token)).approve(cfg.router, amt);
        uint256 g = gasleft();
        try IPancakeRouter(cfg.router).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amt, 0, _path(address(token), cfg.wnative), who, DL
        ) {
            r.gasUsed = g - gasleft();
            r.ok = true;
        } catch Error(string memory why) {
            r.gasUsed = g - gasleft();
            r.failure = why;
        } catch (bytes memory raw) {
            r.gasUsed = g - gasleft();
            r.failure = _selector(raw);
        }
        vm.stopPrank();

        (rQ, rT) = _reserves();
        r.rQuoteAfter = rQ;
        r.rTokenAfter = rT;
        r.spotAfterWad = rT == 0 ? 0 : (rQ * WAD) / rT;
        r.boughtVolumeAfter = token.boughtVolume();
        if (!r.ok) return;

        r.toVaultWei = IERC20(address(token)).balanceOf(sink) - sinkBefore;
        r.toPairWei = IERC20(address(token)).balanceOf(pair) - pairTokBefore;
        r.quoteOutWei = IERC20(cfg.wnative).balanceOf(who) - quoteBefore;
        if (amt > 0) {
            r.rateBps = _bpsOf(r.toVaultWei, amt);
            r.execPriceWad = (r.quoteOutWei * WAD) / amt;
        }
        // THE ONE THING A V3 GRADUATION CANNOT DO. A v2 pair reads its own balance after the
        // fact and simply prices a smaller input, so the leg INTO the pool can carry a levy.
        _check(
            "pancake_sell_was_taxed_on_the_way_into_the_pool",
            r.toVaultWei > 0 && r.toPairWei + r.toVaultWei == amt,
            string.concat("sent ", vm.toString(amt), " = pair ", vm.toString(r.toPairWei), " + tax ", vm.toString(r.toVaultWei))
        );
        _check(
            "pancake_sell_charged_the_rate_the_token_quoted",
            r.toVaultWei == (amt * r.quotedRateBps) / 10000,
            string.concat("levied ", vm.toString(r.toVaultWei), " on ", vm.toString(amt), " at the quoted ", vm.toString(uint256(r.quotedRateBps)), " bps")
        );
    }

    function _postRates(PostRec storage r) internal {
        r.quotedRateBps = token.currentTaxBps();
        r.boughtVolumeBefore = token.boughtVolume();
        (, r.timeAxisBps, r.volumeAxisBps, r.axesKnown) = _tokenAxes();
    }

    // =====================================================================
    //                              DIVIDENDS
    // =====================================================================

    /// @dev The half that had to be fixed last round: on the v2 venue every wei of creator tax
    /// arrives as the launch TOKEN, so a vault paying holders only in quote pays them nothing,
    /// for ever. `_graduateV2` calls `reflectTokenTax()` to answer that, and this stage is
    /// where the answer is either shown working or shown missing.
    function _dividends() internal {
        if (address(vault) == address(0) || !gradRec.happened) return;

        _check(
            "holders_are_paid_in_something_that_exists_on_this_venue",
            vault.taxTokenToHolders() && vault.rewardAsset() == address(token),
            string.concat("rewardAsset ", vm.toString(vault.rewardAsset()), ", taxTokenToHolders ", vault.taxTokenToHolders() ? "true" : "false")
        );

        uint256 cBefore = IERC20(address(token)).balanceOf(creator);
        uint256 mBefore = IERC20(address(token)).balanceOf(marketing);
        uint256 rBefore = vault.reservedReward();
        uint256 qBefore = vault.reservedQuote();
        uint256 g = gasleft();
        vault.distribute();
        distGas = g - gasleft();
        distributed = true;
        distTokenToCreator = IERC20(address(token)).balanceOf(creator) - cBefore;
        distTokenToMarketing = IERC20(address(token)).balanceOf(marketing) - mBefore;
        distTokenToHolders = vault.reservedReward() - rBefore;
        // BOTH BUCKETS ARE LIVE ON A GRADUATED CURVE, and reporting only one would understate
        // what a holder is owed. The QUOTE bucket is funded by the creator tax on curve SELLS,
        // which the pad levies in base while the launch is still bonding; the TOKEN bucket is
        // funded by the levy on the pair afterwards. Two assets, two entry points, and a holder
        // has to call both - which is precisely why `claim` and `claimReward` are separate
        // functions rather than one, so a reward asset that will not pay one holder cannot
        // block the plain quote dividend they are unconditionally entitled to.
        distQuoteToHolders = vault.reservedQuote() - qBefore;

        for (uint256 i; i < traders.length; i++) {
            claimShares.push(vault.sharesOf(traders[i]));
            claimQuoted.push(vault.rewardWithdrawableOf(traders[i]));
            uint256 before = IERC20(address(token)).balanceOf(traders[i]);
            vm.prank(traders[i]);
            try vault.claimReward() {} catch {}
            claimPaid.push(IERC20(address(token)).balanceOf(traders[i]) - before);

            claimQuoteQuoted.push(vault.withdrawableOf(traders[i]));
            uint256 qb = IERC20(cfg.wnative).balanceOf(traders[i]);
            vm.prank(traders[i]);
            try vault.claim() {} catch {}
            claimQuotePaid.push(IERC20(cfg.wnative).balanceOf(traders[i]) - qb);
        }

        uint256 paid;
        uint256 quoted;
        uint256 qPaid;
        uint256 qQuoted;
        for (uint256 i; i < claimPaid.length; i++) {
            paid += claimPaid[i];
            quoted += claimQuoted[i];
            qPaid += claimQuotePaid[i];
            qQuoted += claimQuoteQuoted[i];
        }
        _check(
            "every_holder_claim_paid_exactly_what_it_quoted",
            paid == quoted && qPaid == qQuoted,
            string.concat(
                "token: claimed ", vm.toString(paid), " of a quoted ", vm.toString(quoted),
                "; quote: claimed ", vm.toString(qPaid), " of a quoted ", vm.toString(qQuoted)
            )
        );
        if (cfg.holdersBps > 0) {
            _check(
                "holders_actually_received_a_dividend_on_the_v2_venue",
                distTokenToHolders > 0 && paid > 0,
                string.concat("booked ", vm.toString(distTokenToHolders), " to holders, ", vm.toString(paid), " of it claimed in this run")
            );
        }
        _check(
            "the_vault_is_still_solvent_for_what_it_owes",
            IERC20(address(token)).balanceOf(address(vault)) >= vault.reservedReward(),
            string.concat("vault holds ", vm.toString(IERC20(address(token)).balanceOf(address(vault))), " against reserved ", vm.toString(vault.reservedReward()))
        );
    }

    // =====================================================================
    //                            FINAL CHECKS
    // =====================================================================

    function _finalChecks() internal {
        // ── the two-regime story, asserted on measured numbers rather than told ──
        uint16 opening;
        uint16 closing;
        bool sawPremium;
        bool volumeInert = true;
        bool volumeTested;
        // Did the premium pass THROUGH any value between its ceiling and its floor, or did it
        // sit at the ceiling and then fall off a cliff when the window expired? Two very
        // different products, and "it came down over time" cannot tell them apart: a schedule
        // that never steps still ends at base the instant the timer runs out. A mutation that
        // removed the stepping survived every other assertion in this file.
        bool sawIntermediate;
        bool monotone = true;
        uint16 prev;
        for (uint256 i; i < curve.length; i++) {
            CurveRec storage r = curve[i];
            if (i == 0) opening = r.padRateBps;
            if (r.padRateBps > 0) closing = r.padRateBps;
            if (r.padRateBps > cfg.taxBps) sawPremium = true;
            if (r.padRateBps > cfg.taxBps && r.padRateBps < cfg.launchTaxBps) sawIntermediate = true;
            if (r.padRateBps > 0) {
                if (prev != 0 && r.padRateBps > prev) monotone = false;
                prev = r.padRateBps;
            }
            if (r.padVolumeProbed && r.padRateBps > cfg.taxBps) {
                volumeTested = true;
                if (r.padRateAfterVolumeBps != r.padRateBps) volumeInert = false;
            }
        }
        if (cfg.launchTaxBps > cfg.taxBps && cfg.launchTaxDuration > 0) {
            _check(
                "the_curve_premium_started_at_the_configured_ceiling",
                opening == cfg.launchTaxBps,
                string.concat("first measured curve rate ", vm.toString(uint256(opening)), " bps against a configured ", vm.toString(uint256(cfg.launchTaxBps)))
            );
            if (sawPremium) {
                _check(
                    "the_curve_premium_came_down_over_time",
                    closing < opening,
                    string.concat("opened at ", vm.toString(uint256(opening)), " bps, last measured ", vm.toString(uint256(closing)), " bps")
                );
                _check(
                    "the_curve_premium_never_went_back_up",
                    monotone,
                    "every measured curve rate was at or below the one before it"
                );
            }
            // Only meaningful when the schedule HAS a middle: the pad steps 500 bps at a time,
            // so a premium within one step of the base rate has nothing to pass through, and a
            // run whose samples all land outside the window never looks at one. Both are said
            // rather than silently skipped.
            if (uint256(cfg.launchTaxBps) - cfg.taxBps > 500) {
                if (sawIntermediate) {
                    _check(
                        "the_curve_premium_stepped_down_rather_than_cliffing",
                        true,
                        "a sample landed strictly between the ceiling and the base rate, so the decay has a middle"
                    );
                } else {
                    _check(
                        "the_curve_premium_stepped_down_rather_than_cliffing",
                        false,
                        string.concat(
                            "no sample landed between ", vm.toString(uint256(cfg.taxBps)), " and ", vm.toString(uint256(cfg.launchTaxBps)),
                            " bps: the premium held its ceiling and then dropped straight to base"
                        )
                    );
                }
            }
            if (volumeTested) {
                // MEASURED, not read off the source: buying a large slice of the remaining
                // raise inside a reverted snapshot did not move the rate the pad then charged.
                _check(
                    "buying_volume_does_not_move_the_curve_premium",
                    volumeInert,
                    "a large buy at the same timestamp left the pad's curve rate unchanged, so the bonding phase decays on time alone"
                );
            } else {
                notes.push("the volume-axis probe never ran on a step where the premium was live, so 'the curve premium is time-only' is not claimed for this run");
            }
        }

        // ── what a graduation sniper actually pays ──
        if (gradRec.happened && post.length > 0 && post[0].ok && cfg.launchTaxBps > cfg.taxBps) {
            PostRec storage first = post[0];
            bool clockDone = first.axesKnown && first.timeAxisBps <= cfg.taxBps;
            if (clockDone) {
                _check(
                    "a_fresh_pair_re_arms_the_premium_even_after_the_clock_ran_out",
                    first.rateBps == cfg.launchTaxBps && first.volumeAxisBps == cfg.launchTaxBps,
                    string.concat(
                        "the timer is spent (", vm.toString(uint256(first.timeAxisBps)),
                        " bps) but the first buy on the pair paid ", vm.toString(uint256(first.rateBps)),
                        " bps, because boughtVolume was still ", vm.toString(first.boughtVolumeBefore)
                    )
                );
            }
            _check(
                "the_first_pair_buy_moved_the_sales_axis",
                first.boughtVolumeAfter > first.boughtVolumeBefore,
                string.concat("boughtVolume ", vm.toString(first.boughtVolumeBefore), " -> ", vm.toString(first.boughtVolumeAfter))
            );
        }

        _check(
            "the_run_never_left_the_prober_holding_anything",
            IERC20(address(token)).balanceOf(prober) == 0 && IERC20(cfg.wnative).balanceOf(prober) == 0,
            "every rate probe was reverted with its snapshot"
        );
    }

    // =====================================================================
    //                              HELPERS
    // =====================================================================

    function _check(string memory name, bool passed, string memory detail) internal {
        checks.push(Check(name, passed, detail));
    }

    /// @dev Recover a rate in bps from two measured amounts, ROUNDED rather than floored.
    ///
    /// This is bookkeeping of a division, not a model of a fee, and the rounding direction is
    /// load-bearing. Both levies compute `fee = value * rate / 10000` with Solidity's floor, so
    /// the measured fee sits in `(value*rate/10000 - 1, value*rate/10000]`, and dividing back
    /// with a floor lands one bps LOW almost every time: the first run of this script reported
    /// a 30.00% launch tax as "2999 bps" on every single leg, which would have had a creator
    /// reading a rate no contract charges. Rounding to nearest recovers the exact configured
    /// bps for any `whole` over 20000 wei, and every amount here is 1e18-scaled.
    ///
    /// The number is for DISPLAY. What the run actually certifies is the exact identity
    /// `part == whole * rate / 10000`, asserted separately wherever a quoted rate exists.
    function _bpsOf(uint256 part, uint256 whole) internal pure returns (uint16) {
        if (whole == 0) return 0;
        uint256 bps = (part * 10000 + whole / 2) / whole;
        return bps > type(uint16).max ? type(uint16).max : uint16(bps);
    }

    function _taxSink() internal view returns (address) {
        return address(vault) == address(0) ? creator : address(vault);
    }

    function _fund(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWNative(cfg.wnative).deposit{value: amt}();
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    function _reserves() internal view returns (uint256 rQuote, uint256 rToken) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return IUniswapV2Pair(pair).token0() == address(token) ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
    }

    /// @dev The curve's marginal price, off the reserves the pad itself reports. Quote wei per
    /// 1e18 token, so it is directly comparable with the pool price after graduation.
    function _curvePrice(Launchpad.LaunchView memory v) internal pure returns (uint256) {
        return v.virtualToken == 0 ? 0 : (v.virtualBase * WAD) / v.virtualToken;
    }

    function _progress(uint256 realBase) internal view returns (uint256) {
        uint256 target = pad.GRAD_BASE_TARGET();
        uint256 bps = (realBase * 10000) / target;
        return bps > 10000 ? 10000 : bps;
    }

    function _selector(bytes memory raw) internal pure returns (string memory) {
        if (raw.length < 4) return "reverted";
        bytes4 s = bytes4(raw[0]) | (bytes4(raw[1]) >> 8) | (bytes4(raw[2]) >> 16) | (bytes4(raw[3]) >> 24);
        if (s == bytes4(keccak256("NotCurve()"))) return "NotCurve";
        if (s == bytes4(keccak256("Slippage()"))) return "Slippage";
        if (s == bytes4(keccak256("MaxBuy()"))) return "MaxBuy";
        if (s == bytes4(keccak256("CBase()"))) return "CBase";
        if (s == bytes4(keccak256("Zero()"))) return "Zero";
        if (s == bytes4(keccak256("Expired()"))) return "Expired";
        if (s == bytes4(keccak256("AlreadyGrad()"))) return "AlreadyGrad";
        return "reverted";
    }

    // =====================================================================
    //                              REPORT
    // =====================================================================

    function _report() internal view {
        console2.log("");
        console2.log("=============== CURVE LIFECYCLE, EXECUTED ON A FORK ===============");
        console2.log("token / pair:", address(token), pair);
        console2.log("raise target / raised:", pad.GRAD_BASE_TARGET(), gradRec.raiseWei);
        console2.log("");
        console2.log("-- BONDING PHASE --");
        for (uint256 i; i < curve.length; i++) {
            CurveRec storage r = curve[i];
            console2.log(
                string.concat(
                    "+",
                    vm.toString(uint256(r.atSec)),
                    "s ",
                    r.kind == R_WAIT ? "wait " : (r.kind == R_SELL ? "sell " : (r.kind == R_GRAD_BUY ? "GRAD " : "buy  ")),
                    r.ok ? "" : string.concat("REJECTED(", r.failure, ") "),
                    "rate ",
                    vm.toString(uint256(r.padRateBps)),
                    "bps  progress ",
                    vm.toString(r.progressBps),
                    "bps"
                )
            );
        }
        console2.log("");
        console2.log("-- GRADUATION --");
        console2.log("lp minted / held by:", gradRec.lpMintedWei, gradRec.lpHeldBy);
        console2.log("lockedLpBps / surplus:", gradRec.lockedLpBps, gradRec.surplusQuoteWei);
        console2.log("");
        console2.log("-- AFTER GRADUATION, ON PANCAKESWAP'S OWN ROUTER --");
        for (uint256 i; i < post.length; i++) {
            PostRec storage r = post[i];
            console2.log(
                string.concat(
                    r.kind == P_BUY ? "buy  " : "sell ",
                    r.ok ? "" : string.concat("REJECTED(", r.failure, ") "),
                    "levied ",
                    vm.toString(uint256(r.rateBps)),
                    "bps (time axis ",
                    vm.toString(uint256(r.timeAxisBps)),
                    ", sales axis ",
                    vm.toString(uint256(r.volumeAxisBps)),
                    ")"
                )
            );
        }
        console2.log("");
        console2.log("-- ASSERTIONS --");
        for (uint256 i; i < checks.length; i++) {
            console2.log(string.concat(checks[i].passed ? "ok   " : "FAIL ", checks[i].name, ": ", checks[i].detail));
        }
    }

    // =====================================================================
    //                          MACHINE-READABLE REPORT
    // =====================================================================

    /// @dev One line behind a start-of-line marker the web layer greps for. Every
    /// WEI-denominated value is a decimal STRING: JSON numbers go through a float in
    /// JavaScript and 1e27 wei does not survive that. Bps, gas, counts and seconds stay
    /// numbers because they are all comfortably under 2^53.
    function _emitJson() internal view {
        string memory j = _add("", _n("version", 1));
        j = _add(j, _n("chainId", block.chainid));
        j = _add(j, _s("blockNumber", vm.toString(block.number)));
        j = _add(j, _s("timestamp", vm.toString(block.timestamp)));
        j = _add(j, _r("venue", _jsonVenue()));
        j = _add(j, _r("config", _jsonConfig()));
        j = _add(j, _r("deploy", _jsonDeploys()));
        j = _add(j, _r("launch", _jsonLaunch()));
        j = _add(j, _r("curve", _jsonCurve()));
        j = _add(j, _r("graduation", _jsonGrad()));
        j = _add(j, _r("post", _jsonPost()));
        j = _add(j, _r("dividends", _jsonDividends()));
        j = _add(j, _r("assertions", _jsonChecks()));
        j = _add(j, _r("notes", _jsonNotes()));
        uint256 failed;
        for (uint256 i; i < checks.length; i++) {
            if (!checks[i].passed) failed++;
        }
        j = _add(j, _b("ok", failed == 0));
        console2.log(string.concat("CURVESIM_JSON:{", j, "}"));
    }

    function _jsonVenue() internal view returns (string memory) {
        string memory o = _add("", _s("v2Factory", vm.toString(cfg.factory)));
        o = _add(o, _s("v2Router", vm.toString(cfg.router)));
        o = _add(o, _s("v3Factory", vm.toString(cfg.v3factory)));
        o = _add(o, _s("base", vm.toString(cfg.wnative)));
        o = _add(o, _s("baseSymbol", baseSymbol));
        o = _add(o, _n("baseDecimals", baseDecimals));
        return _obj(o);
    }

    function _jsonConfig() internal view returns (string memory) {
        string memory o = _add("", _n("category", cfg.category));
        o = _add(o, _s("lpMode", cfg.lpMode == 1 ? "BURN" : "LOCK"));
        o = _add(o, _n("lockDurationSec", cfg.lockDuration));
        o = _add(o, _n("tradeFeeBps", cfg.tradeFeeBps));
        o = _add(o, _n("baseTaxBps", cfg.taxBps));
        o = _add(o, _n("launchTaxBps", cfg.launchTaxBps));
        o = _add(o, _n("launchTaxDurationSec", cfg.launchTaxDuration));
        o = _add(o, _n("holdersBps", cfg.holdersBps));
        o = _add(o, _n("marketingBps", cfg.marketingBps));
        o = _add(o, _s("parkQuoteWei", vm.toString(cfg.parkQuote)));
        o = _add(o, _s("gradBuyWei", vm.toString(cfg.gradBuy)));
        o = _add(o, _s("postBuyWei", vm.toString(cfg.postBuy)));
        o = _add(o, _n("postSellBps", cfg.postSellBps));
        o = _add(o, _s("gradBaseTargetWei", vm.toString(pad.GRAD_BASE_TARGET())));
        o = _add(o, _s("gradLpSupplyWei", vm.toString(GRAD_LP_SUPPLY)));
        o = _add(o, _s("totalSupplyWei", vm.toString(pad.TOTAL_SUPPLY())));
        // Read off the token, so it is absent rather than invented on a run that never
        // launched one (a pad that refused the graduator stops after the deployment).
        o = _add(o, _s("launchTaxVolumeWei", address(token) == address(0) ? "0" : vm.toString(uint256(token.launchTaxVolume()))));
        return _obj(o);
    }

    function _jsonDeploys() internal view returns (string memory) {
        string memory arr;
        for (uint256 i; i < deploys.length; i++) {
            string memory o = _add("", _s("name", deploys[i].name));
            o = _add(o, _s("address", vm.toString(deploys[i].addr)));
            o = _add(o, _n("gas", deploys[i].gas));
            o = _add(o, _n("codeSize", deploys[i].codeSize));
            arr = _addRaw(arr, _obj(o));
        }
        return string.concat("[", arr, "]");
    }

    function _jsonLaunch() internal view returns (string memory) {
        string memory o = _add("", _n("gas", launchGas));
        o = _add(o, _s("token", vm.toString(address(token))));
        o = _add(o, _s("pair", vm.toString(pair)));
        o = _add(o, _s("vault", address(vault) == address(0) ? "" : vm.toString(address(vault))));
        o = _add(o, _s("locker", vm.toString(address(locker))));
        o = _add(o, _s("graduator", vm.toString(address(grad))));
        o = _add(o, _b("pairVirginAtLaunch", pairVirginAtLaunch));
        o = _add(o, _s("openVirtualBaseWei", vm.toString(openVirtualBase)));
        o = _add(o, _s("openVirtualTokenWei", vm.toString(openVirtualToken)));
        o = _add(o, _s("openPriceWad", vm.toString(openVirtualToken == 0 ? 0 : (openVirtualBase * WAD) / openVirtualToken)));
        return _obj(o);
    }

    function _jsonCurve() internal view returns (string memory) {
        string memory arr;
        for (uint256 i; i < curve.length; i++) {
            arr = _addRaw(arr, _jsonCurveStep(i));
        }
        return string.concat("[", arr, "]");
    }

    function _jsonCurveStep(uint256 i) internal view returns (string memory) {
        CurveRec storage r = curve[i];
        string memory o = _add("", _n("index", i));
        o = _add(o, _s("kind", r.kind == R_WAIT ? "wait" : (r.kind == R_SELL ? "sell" : (r.kind == R_GRAD_BUY ? "gradBuy" : "buy"))));
        o = _add(o, _n("atSec", r.atSec));
        o = _add(o, _n("actor", r.actor));
        o = _add(o, _s("who", r.who == address(0) ? "" : vm.toString(r.who)));
        o = _add(o, _b("ok", r.ok));
        o = _add(o, _s("failure", r.failure));
        o = _add(o, _n("gas", r.gasUsed));
        o = _add(o, _n("padRateBps", r.padRateBps));
        o = _add(o, _b("padRateFromTrade", r.padRateFromTrade));
        o = _add(o, _n("padRateAfterVolumeBps", r.padRateAfterVolumeBps));
        o = _add(o, _b("padVolumeProbed", r.padVolumeProbed));
        o = _add(o, _n("platformFeeBps", cfg.tradeFeeBps));
        o = _add(o, _n("tokenRateBps", r.tokenRateBps));
        o = _add(o, _n("tokenTimeAxisBps", r.tokenTimeAxisBps));
        o = _add(o, _n("tokenVolumeAxisBps", r.tokenVolumeAxisBps));
        o = _add(o, _b("tokenAxesKnown", r.tokenAxesKnown));
        o = _add(o, _b("tokenLevyLive", r.tokenLevyLive));
        o = _add(o, _s("boughtVolumeWei", vm.toString(r.boughtVolume)));
        o = _add(o, _s("baseInWei", vm.toString(r.baseInWei)));
        o = _add(o, _s("platformFeeWei", vm.toString(r.platformFeeWei)));
        o = _add(o, _s("surplusInStepWei", vm.toString(r.surplusInStepWei)));
        o = _add(o, _s("refundWei", vm.toString(r.refundWei)));
        o = _add(o, _s("grossTokenWei", vm.toString(r.grossTokenWei)));
        o = _add(o, _s("tokensInWei", vm.toString(r.tokensInWei)));
        o = _add(o, _s("grossBaseWei", vm.toString(r.grossBaseWei)));
        o = _add(o, _s("taxWei", vm.toString(r.taxWei)));
        o = _add(o, _s("toTraderTokenWei", vm.toString(r.toTraderTokenWei)));
        o = _add(o, _s("toTraderBaseWei", vm.toString(r.toTraderBaseWei)));
        o = _add(o, _s("realBaseBeforeWei", vm.toString(r.realBaseBefore)));
        o = _add(o, _s("realBaseAfterWei", vm.toString(r.realBaseAfter)));
        o = _add(o, _s("virtualBaseAfterWei", vm.toString(r.vBaseAfter)));
        o = _add(o, _s("virtualTokenAfterWei", vm.toString(r.vTokenAfter)));
        o = _add(o, _s("priceBeforeWad", vm.toString(r.priceBeforeWad)));
        o = _add(o, _s("priceAfterWad", vm.toString(r.priceAfterWad)));
        o = _add(o, _s("execPriceWad", vm.toString(r.execPriceWad)));
        o = _add(o, _n("progressBps", r.progressBps));
        o = _add(o, _b("graduatedHere", r.graduatedHere));
        return _obj(o);
    }

    function _jsonGrad() internal view returns (string memory) {
        string memory o = _add("", _b("happened", gradRec.happened));
        o = _add(o, _b("deferred", gradRec.deferred));
        o = _add(o, _n("atSec", gradRec.atSec));
        o = _add(o, _n("gas", gradRec.gas));
        o = _add(o, _s("raiseWei", vm.toString(gradRec.raiseWei)));
        o = _add(o, _s("lpMintedWei", vm.toString(gradRec.lpMintedWei)));
        o = _add(o, _s("lpHeldBy", gradRec.lpHeldBy == address(0) ? "" : vm.toString(gradRec.lpHeldBy)));
        o = _add(o, _s("lpHeldByLabel", cfg.lpMode == 1 ? "burned to 0x...dEaD" : "V2LpLocker"));
        o = _add(o, _s("unlockTime", vm.toString(uint256(gradRec.unlockTime))));
        o = _add(o, _b("lockSecured", gradRec.lockSecured));
        o = _add(o, _s("lpTotalSupplyWei", vm.toString(gradRec.lpTotalSupplyWei)));
        o = _add(o, _n("lockedLpBps", gradRec.lockedLpBps));
        o = _add(o, _s("parkerLpWei", vm.toString(gradRec.parkerLpWei)));
        o = _add(o, _s("openReserveTokenWei", vm.toString(gradRec.openReserveTokenWei)));
        o = _add(o, _s("openReserveQuoteWei", vm.toString(gradRec.openReserveQuoteWei)));
        o = _add(o, _s("openPriceWad", vm.toString(gradRec.openPriceWad)));
        o = _add(o, _s("gradSqrt", vm.toString(uint256(gradRec.gradSqrt))));
        o = _add(o, _s("pairSqrtAfter", vm.toString(uint256(gradRec.pairSqrtAfter))));
        o = _add(o, _s("surplusQuoteWei", vm.toString(gradRec.surplusQuoteWei)));
        o = _add(o, _s("surplusTokenBurnedWei", vm.toString(gradRec.surplusTokenBurnedWei)));
        o = _add(o, _s("surplusTo", gradRec.surplusTo == address(0) ? "" : vm.toString(gradRec.surplusTo)));
        o = _add(o, _s("raiseNotInPoolWei", vm.toString(gradRec.raiseNotInPoolWei)));
        o = _add(o, _s("curveLastPriceWad", vm.toString(gradRec.curveLastPriceWad)));
        o = _add(o, _n("openVsCurveLastBps", gradRec.openVsCurveLastBps));
        return _obj(o);
    }

    function _jsonPost() internal view returns (string memory) {
        string memory arr;
        for (uint256 i; i < post.length; i++) {
            PostRec storage r = post[i];
            string memory o = _add("", _n("index", i));
            o = _add(o, _s("kind", r.kind == P_BUY ? "buy" : "sell"));
            o = _add(o, _s("venue", "PancakeRouter"));
            o = _add(o, _n("atSec", r.atSec));
            o = _add(o, _s("who", vm.toString(r.who)));
            o = _add(o, _b("ok", r.ok));
            o = _add(o, _s("failure", r.failure));
            o = _add(o, _n("gas", r.gasUsed));
            o = _add(o, _n("rateBps", r.rateBps));
            o = _add(o, _n("quotedRateBps", r.quotedRateBps));
            o = _add(o, _n("timeAxisBps", r.timeAxisBps));
            o = _add(o, _n("volumeAxisBps", r.volumeAxisBps));
            o = _add(o, _b("axesKnown", r.axesKnown));
            o = _add(o, _s("boughtVolumeBeforeWei", vm.toString(r.boughtVolumeBefore)));
            o = _add(o, _s("boughtVolumeAfterWei", vm.toString(r.boughtVolumeAfter)));
            o = _add(o, _s("quoteInWei", vm.toString(r.quoteInWei)));
            o = _add(o, _s("quoteOutWei", vm.toString(r.quoteOutWei)));
            o = _add(o, _s("grossTokenWei", vm.toString(r.grossTokenWei)));
            o = _add(o, _s("toTraderWei", vm.toString(r.toTraderWei)));
            o = _add(o, _s("toVaultWei", vm.toString(r.toVaultWei)));
            o = _add(o, _s("toPairWei", vm.toString(r.toPairWei)));
            o = _add(o, _s("reserveTokenBeforeWei", vm.toString(r.rTokenBefore)));
            o = _add(o, _s("reserveQuoteBeforeWei", vm.toString(r.rQuoteBefore)));
            o = _add(o, _s("reserveTokenAfterWei", vm.toString(r.rTokenAfter)));
            o = _add(o, _s("reserveQuoteAfterWei", vm.toString(r.rQuoteAfter)));
            o = _add(o, _s("spotBeforeWad", vm.toString(r.spotBeforeWad)));
            o = _add(o, _s("spotAfterWad", vm.toString(r.spotAfterWad)));
            o = _add(o, _s("execPriceWad", vm.toString(r.execPriceWad)));
            arr = _addRaw(arr, _obj(o));
        }
        return string.concat("[", arr, "]");
    }

    function _jsonDividends() internal view returns (string memory) {
        if (address(vault) == address(0) || !distributed) return "null";
        string memory o = _add("", _n("distributeGas", distGas));
        o = _add(o, _s("rewardAsset", vm.toString(vault.rewardAsset())));
        o = _add(o, _b("taxTokenToHolders", vault.taxTokenToHolders()));
        o = _add(o, _s("tokenToCreatorWei", vm.toString(distTokenToCreator)));
        o = _add(o, _s("tokenToMarketingWei", vm.toString(distTokenToMarketing)));
        o = _add(o, _s("tokenToHoldersWei", vm.toString(distTokenToHolders)));
        o = _add(o, _s("quoteToHoldersWei", vm.toString(distQuoteToHolders)));
        string memory arr;
        for (uint256 i; i < claimPaid.length; i++) {
            string memory c = _add("", _s("holder", vm.toString(traders[i])));
            c = _add(c, _s("sharesWei", vm.toString(claimShares[i])));
            c = _add(c, _s("claimableWei", vm.toString(claimQuoted[i])));
            c = _add(c, _s("claimedWei", vm.toString(claimPaid[i])));
            c = _add(c, _s("claimableQuoteWei", vm.toString(claimQuoteQuoted[i])));
            c = _add(c, _s("claimedQuoteWei", vm.toString(claimQuotePaid[i])));
            arr = _addRaw(arr, _obj(c));
        }
        o = _add(o, _r("holders", string.concat("[", arr, "]")));
        return _obj(o);
    }

    function _jsonChecks() internal view returns (string memory) {
        string memory arr;
        for (uint256 i; i < checks.length; i++) {
            string memory o = _add("", _s("name", checks[i].name));
            o = _add(o, _b("passed", checks[i].passed));
            o = _add(o, _s("detail", checks[i].detail));
            arr = _addRaw(arr, _obj(o));
        }
        return string.concat("[", arr, "]");
    }

    function _jsonNotes() internal view returns (string memory) {
        string memory arr;
        for (uint256 i; i < notes.length; i++) {
            arr = _addRaw(arr, string.concat("\"", notes[i], "\""));
        }
        return string.concat("[", arr, "]");
    }

    // ── tiny JSON builders, hand-rolled so the string-vs-number decision for every wei
    //    value is explicit rather than a property of vm.serializeJson. ──

    function _add(string memory acc, string memory kv) internal pure returns (string memory) {
        return bytes(acc).length == 0 ? kv : string.concat(acc, ",", kv);
    }

    function _addRaw(string memory acc, string memory v) internal pure returns (string memory) {
        return bytes(acc).length == 0 ? v : string.concat(acc, ",", v);
    }

    function _obj(string memory body) internal pure returns (string memory) {
        return string.concat("{", body, "}");
    }

    function _s(string memory k, string memory v) internal pure returns (string memory) {
        return string.concat("\"", k, "\":\"", v, "\"");
    }

    function _n(string memory k, uint256 v) internal pure returns (string memory) {
        return string.concat("\"", k, "\":", vm.toString(v));
    }

    function _b(string memory k, bool v) internal pure returns (string memory) {
        return string.concat("\"", k, "\":", v ? "true" : "false");
    }

    function _r(string memory k, string memory rawJson) internal pure returns (string memory) {
        return string.concat("\"", k, "\":", rawJson);
    }
}
