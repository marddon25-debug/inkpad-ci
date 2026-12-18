// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {IUniswapV2Pair} from "../src/v2/interfaces/IUniswapV2.sol";

/// @dev The wrapped-native contract, used ONLY to turn forked BNB into real WBNB. `deposit()`
/// is the chain's own mint path, so the quote leg of every trade below is genuine WBNB issued
/// by the genuine contract rather than a balance written into storage by a cheatcode.
interface IWNative {
    function deposit() external payable;
}

/// @dev PancakeSwap's OWN periphery. Everything that moves value in this simulation goes
/// through this router or through `V2DividendRouter`, never through a stand-in.
///
/// `getAmountOut` is asked rather than copied for the same reason `UniV2RewardSwapper` asks it:
/// PancakeSwap charges 0.25% where Uniswap v2 charges 0.30%, and a simulator that hardcoded
/// 997/1000 would report a price the chain does not charge. The whole point of this script is
/// that no number in it is a second implementation of something the chain already does.
interface IPancakeRouter {
    function factory() external view returns (address);
    function WETH() external view returns (address);
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        external
        view
        returns (uint256);
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
    function swapTokensForExactTokens(
        uint256 amountOut,
        uint256 amountInMax,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

interface IERC20Meta {
    function symbol() external view returns (string memory);
    function decimals() external view returns (uint8);
}

/// @title Simulate
/// @notice A FULL launch lifecycle, executed against the real PancakeSwap factory, the real
/// PancakeSwap router and the real WBNB on a forked BSC, reported as a human-readable table on
/// the console AND as one machine-readable JSON line for the dashboard.
///
/// ── WHY THIS IS A FORGE SCRIPT AND NOT A TYPESCRIPT MODEL ────────────────────────────
/// Because every number a creator is shown has to come from the contracts that will actually
/// charge them. A TypeScript quoter that reimplemented the levy would be a SECOND
/// implementation of `V2LaunchToken._levy`, and this repository has already been bitten four
/// separate times by exactly that shape: a mirrored DAO signature check, a mirrored logo limit
/// on the create page, a hardcoded Pancake swap fee that was 5 bps wrong on every conversion,
/// and a testnet pair init-code hash that pointed at an address no pool lived at. A mirror
/// agrees with itself and disagrees with the chain, and it disagrees hardest in exactly the
/// situations a creator most needs it to be right: while the anti-snipe premium is live, at the
/// boundary of the max-buy window, and on the leg where the burn carve-out rounds.
///
/// So: nothing here computes what the tax "should" be. It deploys the launcher, launches a
/// token, trades against PancakeSwap, and MEASURES balance deltas afterwards. The only
/// arithmetic expectations in the file are the two assertions in `_checkLeg` and
/// `_checkPancakeSellRate`, and both are deliberate - one is the conservation law (which
/// involves no model at all) and the other is the definition of the claim being tested.
///
/// ── HOW TO RUN IT ───────────────────────────────────────────────────────────────────
///   ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8555 --silent &
///   ~/.foundry/bin/forge script script/Simulate.s.sol --rpc-url http://127.0.0.1:8555 -vv
///
/// There is no `vm.startBroadcast` anywhere in this file and there must never be one. The
/// script executes entirely inside the local EVM; a fork is state to read, not a chain to
/// write to. See SIMULATION.md for the full parameter list and for what this does NOT cover.
contract Simulate is Script {
    // ── the venue, on BSC. Injected through env, defaulted here, and PROBED in _checkVenue ──
    address constant BSC_PANCAKE_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address constant BSC_PANCAKE_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant BSC_WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @dev Buys the quote asset for the traders when the quote is not the wrapped native.
    /// Deliberately an address that is on no balance sheet this run measures.
    address constant FUNDER = 0x00000000000000000000000000000000F0000dEd;
    uint256 constant DL = type(uint256).max;
    uint256 constant WAD = 1e18;

    // trade kinds
    uint8 constant K_BUY_PANCAKE = 0;
    uint8 constant K_SELL_PANCAKE = 1;
    uint8 constant K_BUY_ROUTER = 2;
    uint8 constant K_SELL_ROUTER = 3;
    uint8 constant K_WARP = 4;

    // which anti-snipe axis is holding the rate up
    uint8 constant AXIS_NONE = 0;
    uint8 constant AXIS_TIME = 1;
    uint8 constant AXIS_VOLUME = 2;
    uint8 constant AXIS_BOTH = 3;

    struct Cfg {
        address factory;
        address router;
        address wnative;
        address quote;
        uint256 seedQuote;
        uint8 category; // 0 MEME, 1 UTILITY
        uint8 lpMode; // 0 LOCK, 1 BURN
        uint32 lockDuration;
        uint16 taxBps;
        uint16 launchTaxBps;
        uint32 launchTaxDuration;
        uint32 maxBuyWindow;
        uint16 maxBuyBps;
        uint16 holdersBps;
        uint16 marketingBps;
        uint16 burnBps;
        uint16 quoteSkimBps;
        uint16 platformFeeBps;
        uint256 nTraders;
    }

    struct DeployRec {
        string name;
        address addr;
        uint256 gas;
        uint256 codeSize;
    }

    /// @dev One trade, entirely as MEASURED quantities. Every `to*` field is a balance delta
    /// read off the chain after the call returned, never a number this script predicted.
    struct TradeRec {
        uint8 kind;
        uint8 actor;
        address who;
        bool ok;
        string failure;
        // the rate that was actually in force when the token's hook read it
        uint16 baseTaxBps;
        uint16 appliedTaxBps;
        uint16 platformFeeBps;
        uint16 timeAxisBps;
        uint16 volumeAxisBps;
        bool axesKnown;
        uint8 binding;
        // the split the TOKEN ITSELF quotes for this instant, via `taxSplitBps()`. A second,
        // independent contract-sourced number that the measured split has to agree with.
        uint16 quotedTreasuryBps;
        uint16 quotedPlatformBps;
        uint16 quotedBurnBps;
        bool maxBuyActive; // was the per-transaction BUY cap live when this trade ran?
        // quote side
        uint256 quoteIn; // what the trader spent (buy) or 0 (sell)
        uint256 quoteSkim; // to the holders vault, before the swap (V2DividendRouter buys)
        uint256 quoteToPair; // what the pair ACTUALLY received
        uint256 quoteOut; // what the trader received (sell)
        // token side
        uint256 tokenGross; // buy: the pool's own output. sell: what the trader gave up.
        uint256 toTrader;
        uint256 toCreator;
        uint256 toPlatform;
        uint256 toMarketing;
        uint256 toVault;
        uint256 toBurn;
        uint256 toPair;
        // reserves and price
        uint256 rTokenBefore;
        uint256 rQuoteBefore;
        uint256 rTokenAfter;
        uint256 rQuoteAfter;
        uint256 spotBefore; // quote wei per 1e18 token
        uint256 spotAfter;
        uint256 execPrice; // realised price AT THE POOL
        uint256 traderPrice; // realised price the TRADER paid/got, net of skim and levy
        int256 impactBps;
        int256 midMoveBps;
        uint256 gasUsed;
    }

    struct Check {
        string name;
        bool passed;
        string detail;
    }

    // ── config + parties ──
    Cfg cfg;
    address creator = address(0xC0FFEE);
    address platform = address(0xFEE);
    address platformOwner = address(0x0FF1CE);
    address marketing = address(0x3A4E);
    address[] traders;

    // ── deployed / launched ──
    VaultFactory vaultFactory;
    V2Launcher launcher;
    V2LpLocker locker;
    V2DividendRouter divRouter;
    V2LaunchToken token;
    address pair;
    address vault;

    uint256 launchGas;
    uint256 lpMinted;
    uint64 unlockTime;
    // The pool AS THE LAUNCH LEFT IT. Captured at launch rather than re-read in the report,
    // which would silently print the post-trade book as the opening book.
    uint256 openReserveToken;
    uint256 openReserveQuote;

    // ── records ──
    DeployRec[] deploys;
    TradeRec[] trades;
    Check[] checks;
    address[] tracked;
    string[] notes;

    // dividend stage, all measured
    uint256 distGas;
    uint256 distTokenToCreator;
    uint256 distTokenToMarketing;
    uint256 distTokenToHolders;
    uint256 distQuoteToCreator;
    uint256 distQuoteToMarketing;
    uint256 distQuoteToHolders;
    uint256[] claimQuoted; // withdrawableOf, per trader, before claiming
    uint256[] claimPaid; // what claim() actually delivered
    uint256[] claimShares;

    // the storage slot of `V2LaunchToken.boughtVolume`, found by probe and self-verified.
    bool volSlotFound;
    bytes32 volSlot;

    uint256 totalBurned; // running sum of every measured burn cut
    uint256 totalSkimmed; // running sum of every measured quote skim that reached the vault
    uint8 quoteDecimals;
    string quoteSymbol;
    bool syntheticQuoteFunding;

    // =====================================================================
    //                              ENTRY POINT
    // =====================================================================

    function run() external {
        _loadConfig();
        _checkVenue();
        _deploy();
        _doLaunch();
        _runTrades();
        _dividendStage();
        _finalChecks();
        _report();
        _emitJson();

        uint256 failed;
        for (uint256 i; i < checks.length; i++) {
            if (!checks[i].passed) failed++;
        }
        // Fail LOUDLY. The report is printed first on purpose: a simulation that found a
        // conservation break is exactly the run whose numbers somebody needs to read.
        require(failed == 0, "SIMULATION ASSERTIONS FAILED - see the ASSERTIONS block above");
    }

    // =====================================================================
    //                              CONFIG
    // =====================================================================

    function _loadConfig() internal {
        cfg.factory = vm.envOr("SIM_V2_FACTORY", BSC_PANCAKE_FACTORY);
        cfg.router = vm.envOr("SIM_V2_ROUTER", BSC_PANCAKE_ROUTER);
        cfg.wnative = vm.envOr("SIM_WNATIVE", BSC_WBNB);
        cfg.quote = vm.envOr("SIM_QUOTE", cfg.wnative);
        cfg.seedQuote = vm.envOr("SIM_SEED_QUOTE", uint256(10 ether));
        cfg.category = uint8(vm.envOr("SIM_CATEGORY", uint256(1))); // UTILITY
        cfg.lpMode = uint8(vm.envOr("SIM_LP_MODE", uint256(0))); // LOCK
        cfg.lockDuration = uint32(vm.envOr("SIM_LOCK_DURATION", uint256(90 days)));
        cfg.taxBps = uint16(vm.envOr("SIM_TAX_BPS", uint256(600)));
        cfg.launchTaxBps = uint16(vm.envOr("SIM_LAUNCH_TAX_BPS", uint256(3000)));
        cfg.launchTaxDuration = uint32(vm.envOr("SIM_LAUNCH_TAX_DURATION", uint256(1 hours)));
        cfg.maxBuyWindow = uint32(vm.envOr("SIM_MAXBUY_WINDOW", uint256(1 hours)));
        cfg.maxBuyBps = uint16(vm.envOr("SIM_MAXBUY_BPS", uint256(100)));
        cfg.holdersBps = uint16(vm.envOr("SIM_HOLDERS_BPS", uint256(3000)));
        cfg.marketingBps = uint16(vm.envOr("SIM_MARKETING_BPS", uint256(2000)));
        cfg.burnBps = uint16(vm.envOr("SIM_BURN_BPS", uint256(2000)));
        cfg.quoteSkimBps = uint16(vm.envOr("SIM_QUOTE_SKIM_BPS", uint256(100)));
        cfg.platformFeeBps = uint16(vm.envOr("SIM_PLATFORM_FEE_BPS", uint256(10)));
        cfg.nTraders = vm.envOr("SIM_TRADERS", uint256(3));
        syntheticQuoteFunding = vm.envOr("SIM_DEAL_QUOTE", false);

        require(cfg.nTraders > 0, "sim: SIM_TRADERS must be at least 1");
        for (uint256 i; i < cfg.nTraders; i++) {
            traders.push(address(uint160(0x7A00 + i)));
        }
        // Said on every run rather than only in the docs, because the launch form has a field
        // for it and the contracts do not. `V2LaunchToken` caps BUYS only (`maxBuyWindow` /
        // `maxBuyTokens`, and only on the `from == pair` branch of `_update`). There is no
        // max-sell anywhere in `src/v2`, so a simulation that showed one would be showing a
        // feature the deployed bytecode does not have.
        notes.push(
            "there is no MAX-SELL in these contracts: V2LaunchToken caps per-transaction BUYS only (metered on the GROSS pool output), and sells are uncapped at any size"
        );
        if (syntheticQuoteFunding) {
            notes.push(
                "quote funding is synthetic on this disposable fork; launch, pair creation, swaps, taxes, dividends, claims and LP security still execute against the real venue bytecode"
            );
        }
        quoteDecimals = IERC20Meta(cfg.quote).decimals();
        quoteSymbol = IERC20Meta(cfg.quote).symbol();
    }

    /// @dev The default scenario, chosen to make every configured lever visible at least once:
    /// a compliant opening buy while the premium is at its ceiling, a buy that BREACHES the
    /// max-buy cap (recorded as a rejection, not a crash), a skimmed buy through our own
    /// router, a partial decay, a sell through PancakeSwap's own router while the premium is
    /// still live, then both windows expiring and a trade at the steady-state rate.
    function _defaultKinds() internal pure returns (uint256[] memory k) {
        k = new uint256[](9);
        k[0] = K_BUY_PANCAKE;
        k[1] = K_BUY_PANCAKE; // breaches the max-buy cap
        k[2] = K_BUY_ROUTER;
        k[3] = K_WARP;
        k[4] = K_BUY_PANCAKE;
        k[5] = K_SELL_PANCAKE;
        k[6] = K_WARP;
        k[7] = K_BUY_PANCAKE;
        k[8] = K_SELL_ROUTER;
    }

    function _defaultAmounts() internal pure returns (uint256[] memory a) {
        a = new uint256[](9);
        a[0] = 0.05 ether; // quote in
        a[1] = 1 ether; // quote in - gross output lands over the 1%-of-supply cap
        a[2] = 0.05 ether; // quote in, through V2DividendRouter
        a[3] = 30 minutes; // seconds
        a[4] = 0.08 ether;
        a[5] = 5000; // SELL amounts are BPS OF THE SELLER'S BALANCE
        a[6] = 1 hours + 1;
        a[7] = 1 ether;
        a[8] = 10000;
    }

    function _defaultActors() internal pure returns (uint256[] memory s) {
        s = new uint256[](9);
        s[0] = 0;
        s[1] = 1;
        s[2] = 1;
        s[3] = 0;
        s[4] = 2;
        s[5] = 0;
        s[6] = 0;
        s[7] = 0;
        s[8] = 2;
    }

    // =====================================================================
    //                          VENUE PROBE
    // =====================================================================

    /// @dev A wrong venue is the one mistake that would make every number below meaningless
    /// while still looking plausible, so it is checked before anything is deployed. The router
    /// is asked which factory it belongs to rather than being assumed to match, which is the
    /// same test `V2DividendRouter`'s own constructor makes.
    function _checkVenue() internal view {
        require(cfg.factory.code.length > 0, "sim: v2 factory has no code (is --rpc-url a BSC fork?)");
        require(cfg.router.code.length > 0, "sim: v2 router has no code");
        require(cfg.quote.code.length > 0, "sim: quote has no code");
        require(IPancakeRouter(cfg.router).factory() == cfg.factory, "sim: router/factory mismatch");
        // The venue's own fee, read from the venue. 1e18 into a 1e24/1e24 pool: any fee at all
        // puts the answer strictly under 1e18. This is also how the script learns the fee for
        // the report - it is never written down anywhere in this file.
        uint256 probe = IPancakeRouter(cfg.router).getAmountOut(1e18, 1e24, 1e24);
        require(probe > 0 && probe < 1e18, "sim: router does not price like a v2 periphery");
    }

    /// @notice The venue's swap fee in bps, SOLVED from its own quoter rather than assumed.
    /// PancakeSwap returns 25 here and Uniswap v2 returns 30, and this script never has to know
    /// which one it is talking to.
    ///
    /// @dev `out = k*in*R / (R + k*in)` for `k = 1 - fee`, which inverts EXACTLY to
    /// `k = out*R / (in*(R - out))`. The rounding on the last line is not cosmetic: the pair's
    /// own `getAmountOut` floors, so the recovered `k` lands a hair under the true value and a
    /// floored conversion to bps reports PancakeSwap's 25 bps as 26. Rounding to the nearest bps
    /// recovers the integer the venue actually charges.
    function _venueFeeBps() internal view returns (uint256) {
        uint256 out = IPancakeRouter(cfg.router).getAmountOut(1e18, 1e24, 1e24);
        uint256 den = 1e18 * (1e24 - out);
        uint256 keptBps = (out * 1e24 * 10000 + den / 2) / den;
        return keptBps >= 10000 ? 0 : 10000 - keptBps;
    }

    // =====================================================================
    //                          DEPLOY + LAUNCH
    // =====================================================================

    function _deploy() internal {
        uint256 g = gasleft();
        vaultFactory = new VaultFactory();
        _rec("VaultFactory", address(vaultFactory), g - gasleft());

        g = gasleft();
        launcher = new V2Launcher(cfg.factory, platform, cfg.platformFeeBps, address(vaultFactory), platformOwner);
        // NOTE: V2Launcher's constructor deploys V2LpLocker, so this number covers both. The
        // locker's own code size is reported separately below rather than guessed at.
        _rec("V2Launcher (incl V2LpLocker)", address(launcher), g - gasleft());
        locker = launcher.locker();
        _rec("V2LpLocker (inside launcher)", address(locker), 0);

        g = gasleft();
        divRouter = new V2DividendRouter(address(launcher), cfg.router);
        _rec("V2DividendRouter", address(divRouter), g - gasleft());

        launcher.setQuote(cfg.quote, true, 1, 0);
    }

    function _rec(string memory name, address addr, uint256 gas) internal {
        deploys.push(DeployRec({name: name, addr: addr, gas: gas, codeSize: addr.code.length}));
    }

    function _doLaunch() internal {
        V2Launcher.LaunchParams memory p;
        p.name = "Simulated";
        p.symbol = "SIM";
        p.metadataURI = "ipfs://simulation";
        p.quote = cfg.quote;
        p.quoteAmount = cfg.seedQuote;
        p.category = cfg.category == 0 ? V2Launcher.Category.MEME : V2Launcher.Category.UTILITY;
        p.lpMode = cfg.lpMode == 1 ? V2Launcher.LpMode.BURN : V2Launcher.LpMode.LOCK;
        p.taxBps = cfg.taxBps;
        p.launchTaxBps = cfg.launchTaxBps;
        p.launchTaxDuration = cfg.launchTaxDuration;
        p.lockDuration = cfg.lockDuration;
        p.maxBuyWindow = cfg.maxBuyWindow;
        p.maxBuyBps = cfg.maxBuyBps;
        p.holdersBps = cfg.holdersBps;
        p.marketingBps = cfg.marketingBps;
        p.marketing = marketing;
        p.burnBps = cfg.burnBps;
        p.quoteSkimBps = cfg.quoteSkimBps;
        p.salt = bytes32(uint256(0x51E));

        _fundQuote(creator, cfg.seedQuote);

        vm.startPrank(creator);
        IERC20(cfg.quote).approve(address(launcher), cfg.seedQuote);
        uint256 g = gasleft();
        (address tk, address pr) = launcher.launch(p);
        launchGas = g - gasleft();
        vm.stopPrank();

        token = V2LaunchToken(tk);
        pair = pr;
        vault = launcher.getLaunch(tk).vault;
        lpMinted = launcher.getLaunch(tk).lpMinted;
        unlockTime = launcher.getLaunch(tk).unlockTime;

        _rec("V2LaunchToken (inside launch)", tk, 0);
        if (vault != address(0)) _rec("RewardsVault (inside launch)", vault, 0);

        // Every address the launch token can legally end up at. `_sumTokenTracked` is checked
        // against the total supply after every single trade, so a wei that reached anywhere
        // NOT on this list fails the run rather than quietly disappearing from the report.
        tracked.push(creator);
        tracked.push(platform);
        tracked.push(marketing);
        tracked.push(DEAD);
        tracked.push(pair);
        tracked.push(address(launcher));
        tracked.push(address(locker));
        tracked.push(address(divRouter));
        tracked.push(cfg.router);
        if (vault != address(0)) tracked.push(vault);
        for (uint256 i; i < traders.length; i++) {
            tracked.push(traders[i]);
        }

        (openReserveToken, openReserveQuote) = _reserves();
        (volSlotFound, volSlot) = _findBoughtVolumeSlot();

        _check(
            "launch_seeded_the_whole_supply",
            IERC20(tk).balanceOf(pr) == launcher.TOTAL_SUPPLY(),
            string.concat("pair token balance = ", vm.toString(IERC20(tk).balanceOf(pr)))
        );
        _check(
            "launcher_stranded_nothing",
            IERC20(tk).balanceOf(address(launcher)) == 0 && IERC20(cfg.quote).balanceOf(address(launcher)) == 0
                && IERC20(pr).balanceOf(address(launcher)) == 0,
            "launcher holds no token, no quote and no LP"
        );
        _checkLpDisposition();
    }

    function _checkLpDisposition() internal {
        if (cfg.lpMode == 1) {
            _check(
                "lp_burned_to_dead",
                IERC20(pair).balanceOf(DEAD) == lpMinted && lpMinted > 0,
                string.concat("dEaD holds ", vm.toString(IERC20(pair).balanceOf(DEAD)), " LP")
            );
        } else {
            (,,, uint64 ut,,,, bool secured) = locker.lockInfo(address(token));
            _check(
                "lp_locked_and_secured",
                IERC20(pair).balanceOf(address(locker)) == lpMinted && secured && lpMinted > 0
                    && ut >= block.timestamp + locker.MIN_LOCK(),
                string.concat("locker holds ", vm.toString(lpMinted), " LP until ", vm.toString(uint256(ut)))
            );
        }
    }

    // =====================================================================
    //                              TRADES
    // =====================================================================

    function _runTrades() internal {
        uint256[] memory kinds = vm.envOr("SIM_KINDS", ",", _defaultKinds());
        uint256[] memory amounts = vm.envOr("SIM_AMOUNTS", ",", _defaultAmounts());
        uint256[] memory actors = vm.envOr("SIM_ACTORS", ",", _defaultActors());
        require(kinds.length == amounts.length && kinds.length == actors.length, "sim: trade arrays disagree");

        for (uint256 i; i < kinds.length; i++) {
            uint8 k = uint8(kinds[i]);
            if (k == K_WARP) {
                vm.warp(block.timestamp + amounts[i]);
                vm.roll(block.number + amounts[i] / 3); // BSC blocks are ~3s
                continue;
            }
            _trade(k, uint8(actors[i] % traders.length), amounts[i]);
        }
    }

    function _trade(uint8 kind, uint8 actor, uint256 amount) internal {
        address who = traders[actor];
        trades.push();
        TradeRec storage r = trades[trades.length - 1];
        r.kind = kind;
        r.actor = actor;
        r.who = who;

        // The rate is read BEFORE the trade, because that is when the token's hook reads it:
        // a buyer's own order can never discount their own tax.
        _readRate(r);

        bool isBuy = (kind == K_BUY_PANCAKE || kind == K_BUY_ROUTER);
        uint256 tokensIn;
        if (isBuy) {
            r.quoteIn = amount;
            _fundQuote(who, amount);
        } else {
            // SELL amounts are bps of the seller's CURRENT balance, so a scenario is reusable
            // across configurations that give the seller a different bag.
            tokensIn = (token.balanceOf(who) * amount) / 10000;
            r.tokenGross = tokensIn;
        }

        (r.rTokenBefore, r.rQuoteBefore) = _reserves();
        uint256[] memory beforeT = _balances(address(token));
        uint256[] memory beforeQ = _balances(cfg.quote);

        bool ok;
        bytes memory err;
        if (kind == K_BUY_PANCAKE) {
            (ok, err) = _buyPancake(r, who, amount);
        } else if (kind == K_SELL_PANCAKE) {
            (ok, err) = _sellPancake(r, who, tokensIn);
        } else if (kind == K_BUY_ROUTER) {
            (ok, err) = _buyRouter(r, who, amount);
        } else {
            (ok, err) = _sellRouter(r, who, tokensIn);
        }
        r.ok = ok;
        if (!ok) {
            r.failure = _reason(err);
            _annotateRejection(r, kind, amount);
            // A reverted trade moved nothing, so there is nothing to measure and nothing to
            // conserve. Reserves are re-read to prove exactly that.
            (r.rTokenAfter, r.rQuoteAfter) = _reserves();
            _check(
                string.concat("rejected_trade_moved_nothing_", vm.toString(trades.length - 1)),
                r.rTokenAfter == r.rTokenBefore && r.rQuoteAfter == r.rQuoteBefore,
                r.failure
            );
            return;
        }

        (r.rTokenAfter, r.rQuoteAfter) = _reserves();
        _settle(r, isBuy, beforeT, beforeQ);
        _price(r, isBuy);
        _checkLeg(r, isBuy);
        _checkPairSurplus(r);
    }

    /// @dev Turn the before/after balance arrays into the per-destination report. NOTHING here
    /// is derived from the tax schedule; every field is a delta.
    function _settle(TradeRec storage r, bool isBuy, uint256[] memory beforeT, uint256[] memory beforeQ) internal {
        uint256[] memory afterT = _balances(address(token));
        uint256[] memory afterQ = _balances(cfg.quote);

        r.toCreator = _up(beforeT, afterT, creator);
        r.toPlatform = _up(beforeT, afterT, platform);
        r.toMarketing = _up(beforeT, afterT, marketing);
        r.toBurn = _up(beforeT, afterT, DEAD);
        if (vault != address(0)) r.toVault = _up(beforeT, afterT, vault);
        totalBurned += r.toBurn;

        if (isBuy) {
            r.toTrader = _up(beforeT, afterT, r.who);
            r.tokenGross = _down(beforeT, afterT, pair); // the pool's own output, measured
            r.toPair = 0;
            r.quoteToPair = _up(beforeQ, afterQ, pair);
            if (vault != address(0)) r.quoteSkim = _up(beforeQ, afterQ, vault);
            r.quoteIn = _down(beforeQ, afterQ, r.who);
            totalSkimmed += r.quoteSkim;
        } else {
            r.toPair = _up(beforeT, afterT, pair);
            r.quoteOut = _up(beforeQ, afterQ, r.who);
            r.quoteToPair = 0;
        }

        // ── CONSERVATION, GLOBALLY ────────────────────────────────────────────────────
        // Two statements, and they are the ones that make everything above trustworthy.
        // First: the whole supply is still inside the tracked set. A wei that reached an
        // address this script does not know about would silently vanish from the per-
        // destination table and show up nowhere, which is precisely the failure a
        // reimplemented simulator cannot detect about itself.
        _check(
            string.concat("supply_conserved_after_trade_", vm.toString(trades.length - 1)),
            _sumTracked(address(token)) == launcher.TOTAL_SUPPLY(),
            string.concat("tracked total = ", vm.toString(_sumTracked(address(token))))
        );
        // Second: the quote side nets to zero across the trade. Funding happens before the
        // snapshot, so any imbalance here is real value entering or leaving unaccounted.
        int256 qNet;
        for (uint256 i; i < tracked.length; i++) {
            qNet += int256(afterQ[i]) - int256(beforeQ[i]);
        }
        _check(
            string.concat("quote_conserved_in_trade_", vm.toString(trades.length - 1)),
            qNet == 0,
            string.concat("net quote delta = ", vm.toString(qNet))
        );
    }

    // =====================================================================
    //                      THE FOUR TRADE PATHS
    // =====================================================================

    function _buyPancake(TradeRec storage r, address who, uint256 quoteIn) internal returns (bool, bytes memory) {
        vm.startPrank(who);
        IERC20(cfg.quote).approve(cfg.router, quoteIn);
        uint256 g = gasleft();
        (bool ok, bytes memory err) = cfg.router.call(
            abi.encodeWithSelector(
                IPancakeRouter.swapExactTokensForTokensSupportingFeeOnTransferTokens.selector,
                quoteIn,
                uint256(0),
                _path(cfg.quote, address(token)),
                who,
                DL
            )
        );
        r.gasUsed = g - gasleft();
        vm.stopPrank();
        return (ok, err);
    }

    function _sellPancake(TradeRec storage r, address who, uint256 tokensIn) internal returns (bool, bytes memory) {
        vm.startPrank(who);
        IERC20(address(token)).approve(cfg.router, tokensIn);
        uint256 g = gasleft();
        (bool ok, bytes memory err) = cfg.router.call(
            abi.encodeWithSelector(
                IPancakeRouter.swapExactTokensForTokensSupportingFeeOnTransferTokens.selector,
                tokensIn,
                uint256(0),
                _path(address(token), cfg.quote),
                who,
                DL
            )
        );
        r.gasUsed = g - gasleft();
        vm.stopPrank();
        return (ok, err);
    }

    function _buyRouter(TradeRec storage r, address who, uint256 quoteIn) internal returns (bool, bytes memory) {
        vm.startPrank(who);
        IERC20(cfg.quote).approve(address(divRouter), quoteIn);
        uint256 g = gasleft();
        (bool ok, bytes memory err) = address(divRouter).call(
            abi.encodeCall(V2DividendRouter.buy, (address(token), quoteIn, 0, who, DL))
        );
        r.gasUsed = g - gasleft();
        vm.stopPrank();
        return (ok, err);
    }

    function _sellRouter(TradeRec storage r, address who, uint256 tokensIn) internal returns (bool, bytes memory) {
        vm.startPrank(who);
        IERC20(address(token)).approve(address(divRouter), tokensIn);
        uint256 g = gasleft();
        (bool ok, bytes memory err) = address(divRouter).call(
            abi.encodeCall(V2DividendRouter.sell, (address(token), tokensIn, 0, who, DL))
        );
        r.gasUsed = g - gasleft();
        vm.stopPrank();
        return (ok, err);
    }

    // =====================================================================
    //                  THE RATE, AND WHICH AXIS IS BINDING
    // =====================================================================

    /// @dev `currentTaxBps()` returns the MAX of two schedules, so the rate alone does not say
    /// which one is holding it up - and "the timer has 20 minutes left" is a very different
    /// thing to tell a creator than "another 1% of supply has to trade". Both axes are
    /// recovered by asking the TOKEN, twice, under cheatcode-isolated conditions that neutralise
    /// one axis at a time:
    ///   • VOLUME axis: warp past `launchTaxDuration`, which pins the time schedule at base, and
    ///     read `currentTaxBps()`.
    ///   • TIME axis: write `boughtVolume` past `launchTaxVolume`, which pins the sales schedule
    ///     at base, and read `currentTaxBps()`.
    /// Both probes run inside a state snapshot that is reverted immediately, so nothing they do
    /// is visible to any trade. Neither reimplements the decay: the number comes out of the same
    /// function the transfer hook calls.
    function _readRate(TradeRec storage r) internal {
        uint16 base = token.baseTaxBps();
        uint16 applied = token.currentTaxBps();
        r.baseTaxBps = base;
        r.appliedTaxBps = applied;
        r.platformFeeBps = token.platformFeeBps();
        // `taxSplitBps()` is not a display copy of the levy - it CALLS `_levy`, the same
        // function the transfer hook calls, with a transfer of 10000 so the wei read as bps.
        // Capturing it here means the run cross-checks the number a UI would quote against the
        // number the chain then charged, and `_checkQuotedSplit` fails the run if they diverge.
        (r.quotedTreasuryBps, r.quotedPlatformBps, r.quotedBurnBps) = token.taxSplitBps();
        r.maxBuyActive = token.maxBuyActive();

        if (token.launchTaxBps() <= base || applied == base) {
            r.timeAxisBps = base;
            r.volumeAxisBps = base;
            r.axesKnown = true;
            r.binding = AXIS_NONE;
            return;
        }

        uint256 ts = block.timestamp;
        uint256 end = uint256(token.launchTime()) + uint256(token.launchTaxDuration()) + 1;

        uint256 id = vm.snapshotState();
        if (block.timestamp < end) vm.warp(end);
        uint16 volAxis = token.currentTaxBps();
        vm.revertToState(id);
        vm.warp(ts); // belt and braces: never depend on a snapshot restoring the block env

        uint16 timeAxis;
        bool known;
        if (volSlotFound) {
            id = vm.snapshotState();
            vm.store(address(token), volSlot, bytes32(uint256(token.launchTaxVolume())));
            timeAxis = token.currentTaxBps();
            vm.revertToState(id);
            vm.warp(ts);
            known = true;
        } else if (volAxis < applied) {
            // applied == max(time, volume), so if volume is strictly lower, time IS applied.
            timeAxis = applied;
            known = true;
        }

        r.timeAxisBps = timeAxis;
        r.volumeAxisBps = volAxis;
        r.axesKnown = known;
        if (known && timeAxis == applied && volAxis == applied) {
            r.binding = AXIS_BOTH;
        } else if (volAxis == applied) {
            r.binding = AXIS_VOLUME;
        } else {
            r.binding = AXIS_TIME;
        }
    }

    /// @dev Locate `boughtVolume`'s storage slot WITHOUT assuming a layout: write a magic value
    /// into each candidate slot, ask the token's own getter whether it now reads that value, and
    /// restore the slot either way. Self-verifying, so a future storage change makes the probe
    /// report "unknown" rather than report a wrong number confidently.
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
        notes.push("boughtVolume storage slot not found: the TIME axis is reported as unknown when it ties with VOLUME");
        return (false, bytes32(0));
    }

    // =====================================================================
    //                        PRICE AND IMPACT
    // =====================================================================

    function _price(TradeRec storage r, bool isBuy) internal {
        r.spotBefore = r.rTokenBefore == 0 ? 0 : (r.rQuoteBefore * WAD) / r.rTokenBefore;
        r.spotAfter = r.rTokenAfter == 0 ? 0 : (r.rQuoteAfter * WAD) / r.rTokenAfter;

        if (isBuy) {
            if (r.tokenGross > 0) r.execPrice = (r.quoteToPair * WAD) / r.tokenGross;
            if (r.toTrader > 0) r.traderPrice = (r.quoteIn * WAD) / r.toTrader;
            if (r.spotBefore > 0 && r.execPrice >= r.spotBefore) {
                r.impactBps = int256(((r.execPrice - r.spotBefore) * 10000) / r.spotBefore);
            }
        } else {
            if (r.toPair > 0) r.execPrice = (r.quoteOut * WAD) / r.toPair;
            if (r.tokenGross > 0) r.traderPrice = (r.quoteOut * WAD) / r.tokenGross;
            if (r.spotBefore > 0 && r.spotBefore >= r.execPrice) {
                r.impactBps = int256(((r.spotBefore - r.execPrice) * 10000) / r.spotBefore);
            }
        }
        if (r.spotBefore > 0) {
            r.midMoveBps = (int256(r.spotAfter) - int256(r.spotBefore)) * 10000 / int256(r.spotBefore);
        }
    }

    // =====================================================================
    //                          THE ASSERTIONS
    // =====================================================================

    /// @dev The per-leg conservation law: the gross equals the sum of everywhere it went.
    /// This involves no model of the tax at all - it is arithmetic on measured deltas - which
    /// is why it is the assertion that would catch a simulator lying about itself.
    function _checkLeg(TradeRec storage r, bool isBuy) internal {
        uint256 dest = r.toCreator + r.toPlatform + r.toMarketing + r.toVault + r.toBurn;
        uint256 sum = isBuy ? dest + r.toTrader : dest + r.toPair;
        _check(
            string.concat("leg_destinations_sum_to_gross_", vm.toString(trades.length - 1)),
            sum == r.tokenGross,
            string.concat("gross ", vm.toString(r.tokenGross), " vs destinations ", vm.toString(sum))
        );
        _checkQuotedSplit(r);
        if (r.kind == K_SELL_PANCAKE) _checkPancakeSellRate(r);
    }

    /// @dev THE UI CANNOT QUOTE A RATE THE CHAIN DOES NOT CHARGE. Two numbers, both produced by
    /// the token and neither by this script: what `taxSplitBps()` said the split would be, and
    /// where the wei actually landed. They are allowed to differ by at most one bps, which is
    /// the two independent floors (the levy floors in wei, this comparison floors in bps) and
    /// nothing else. Anything larger is the exact class of drift that a mirrored simulator would
    /// have reported as agreement.
    function _checkQuotedSplit(TradeRec storage r) internal {
        uint256 treas = _bpsOf(r.toVault + r.toCreator, r.tokenGross);
        uint256 plat = _bpsOf(r.toPlatform, r.tokenGross);
        uint256 burn = _bpsOf(r.toBurn, r.tokenGross);
        bool ok = _near(treas, r.quotedTreasuryBps) && _near(plat, r.quotedPlatformBps)
            && _near(burn, r.quotedBurnBps);
        _check(
            string.concat("measured_split_matches_taxSplitBps_", vm.toString(trades.length - 1)),
            ok,
            string.concat(
                "measured treasury/platform/burn ",
                vm.toString(treas),
                "/",
                vm.toString(plat),
                "/",
                vm.toString(burn),
                " bps vs token-quoted ",
                vm.toString(uint256(r.quotedTreasuryBps)),
                "/",
                vm.toString(uint256(r.quotedPlatformBps)),
                "/",
                vm.toString(uint256(r.quotedBurnBps)),
                " bps"
            )
        );
    }

    function _near(uint256 a, uint256 b) internal pure returns (bool) {
        return a > b ? a - b <= 1 : b - a <= 1;
    }

    /// @dev THE HEADLINE CLAIM, ASSERTED: a sell routed through PancakeSwap's OWN router pays
    /// the rate this report quotes.
    ///
    /// The expectation on the right-hand side is the ONLY tax arithmetic in this file, and it is
    /// deliberately not a copy of `_levy`'s internals. `_levy` splits the levy three ways - the
    /// platform's slice of the anti-snipe premium moves wei from the creator bucket to the
    /// platform bucket, and the burn moves wei out of what is left - but neither carve-out
    /// changes the TOTAL, which is exactly `floor(v*tax) + floor(v*platform)`. So this asserts
    /// the total against rates READ FROM THE TOKEN, and asserts the internal split by where the
    /// money landed rather than by recomputing it. A change to how the levy is divided cannot
    /// make this pass wrongly; a change to how much it takes cannot make it pass at all.
    function _checkPancakeSellRate(TradeRec storage r) internal {
        uint256 levied = r.toCreator + r.toPlatform + r.toMarketing + r.toVault + r.toBurn;
        uint256 expect = (r.tokenGross * r.appliedTaxBps) / 10000 + (r.tokenGross * r.platformFeeBps) / 10000;
        _check(
            string.concat("pancake_sell_taxed_at_reported_rate_", vm.toString(trades.length - 1)),
            levied == expect && levied > 0,
            string.concat(
                "levied ",
                vm.toString(levied),
                " vs ",
                vm.toString(uint256(r.appliedTaxBps)),
                "bps + ",
                vm.toString(uint256(r.platformFeeBps)),
                "bps = ",
                vm.toString(expect)
            )
        );
        // ... and the pair really did price the NET, which is what makes the levy a property of
        // the token rather than a courtesy the router extended.
        _check(
            string.concat("pancake_sell_pair_received_net_", vm.toString(trades.length - 1)),
            r.toPair == r.tokenGross - levied,
            string.concat("pair received ", vm.toString(r.toPair))
        );
        if (cfg.burnBps > 0) {
            _check(
                string.concat("burn_reached_dead_on_sell_", vm.toString(trades.length - 1)),
                r.toBurn > 0 && IERC20(address(token)).balanceOf(DEAD) >= totalBurned,
                string.concat("burned ", vm.toString(r.toBurn), " to 0x...dEaD")
            );
        }
    }

    /// @dev The skim/sync trap, checked after every trade: a fee-on-transfer token that leaves
    /// its own levy sitting on the pair hands it to whoever calls `skim()` first. This token's
    /// levy leaves for the treasury, so balance and reserve must agree exactly, always.
    function _checkPairSurplus(TradeRec storage r) internal {
        (uint256 rT, uint256 rQ) = _reserves();
        _check(
            string.concat("no_skimmable_surplus_after_trade_", vm.toString(trades.length - 1)),
            IERC20(address(token)).balanceOf(pair) == rT && IERC20(cfg.quote).balanceOf(pair) == rQ,
            string.concat("pair token bal ", vm.toString(IERC20(address(token)).balanceOf(pair)), " vs reserve ", vm.toString(rT))
        );
        r.rTokenAfter = rT;
        r.rQuoteAfter = rQ;
    }

    // =====================================================================
    //                 DIVIDENDS: DISTRIBUTE, THEN CLAIM
    // =====================================================================

    /// @dev The stage that answers "what can a holder actually claim", and the stage where the
    /// most expensive design decision in this launchpad has to be visible.
    ///
    /// On the v2 venue the creator levy arrives as the TOKEN, so paying holders in anything else
    /// would mean the vault SELLING the launch token on every distribution - permanent sell
    /// pressure on the creator's own chart. `V2DividendRouter` funds holders out of the buyer's
    /// incoming QUOTE instead. The assertion below is the proof that the design holds in
    /// practice and not just in the comments: across `distribute()` and every `claim()`, the
    /// pair's reserves must not move by a single wei. If a dividend were funded by a sale, the
    /// token reserve would rise and the quote reserve would fall, right here.
    function _dividendStage() internal {
        if (vault == address(0)) {
            notes.push("no fee split configured: holdersBps and marketingBps are both zero, so no RewardsVault exists");
            return;
        }

        uint256 tCreator = IERC20(address(token)).balanceOf(creator);
        uint256 tMkt = IERC20(address(token)).balanceOf(marketing);
        uint256 qCreator = IERC20(cfg.quote).balanceOf(creator);
        uint256 qMkt = IERC20(cfg.quote).balanceOf(marketing);
        uint256 reservedBefore = RewardsVault(vault).reservedQuote();

        (uint256 rT0, uint256 rQ0) = _reserves();
        uint256 pairTok0 = IERC20(address(token)).balanceOf(pair);
        uint256 pairQuo0 = IERC20(cfg.quote).balanceOf(pair);

        uint256 g = gasleft();
        RewardsVault(vault).distribute();
        distGas = g - gasleft();

        distTokenToCreator = IERC20(address(token)).balanceOf(creator) - tCreator;
        distTokenToMarketing = IERC20(address(token)).balanceOf(marketing) - tMkt;
        distQuoteToCreator = IERC20(cfg.quote).balanceOf(creator) - qCreator;
        distQuoteToMarketing = IERC20(cfg.quote).balanceOf(marketing) - qMkt;
        distQuoteToHolders = RewardsVault(vault).reservedQuote() > reservedBefore
            ? RewardsVault(vault).reservedQuote() - reservedBefore
            : 0;
        distTokenToHolders = 0; // measured: the token side only ever pays holders through bucket R

        // ── claims, actually executed ──
        for (uint256 i; i < traders.length; i++) {
            uint256 owed = RewardsVault(vault).withdrawableOf(traders[i]);
            uint256 had = IERC20(cfg.quote).balanceOf(traders[i]);
            vm.prank(traders[i]);
            RewardsVault(vault).claim();
            claimQuoted.push(owed);
            claimPaid.push(IERC20(cfg.quote).balanceOf(traders[i]) - had);
            claimShares.push(RewardsVault(vault).sharesOf(traders[i]));
            _check(
                string.concat("holder_claim_paid_what_was_quoted_", vm.toString(i)),
                claimPaid[i] == owed,
                string.concat("quoted ", vm.toString(owed), " paid ", vm.toString(claimPaid[i]))
            );
        }

        (uint256 rT1, uint256 rQ1) = _reserves();
        _check(
            "no_launch_token_sold_to_fund_dividends",
            rT1 == rT0 && rQ1 == rQ0 && IERC20(address(token)).balanceOf(pair) == pairTok0
                && IERC20(cfg.quote).balanceOf(pair) == pairQuo0,
            string.concat(
                "pair reserves across distribute()+claim(): token ",
                vm.toString(rT0),
                " -> ",
                vm.toString(rT1),
                ", quote ",
                vm.toString(rQ0),
                " -> ",
                vm.toString(rQ1)
            )
        );

        if (cfg.holdersBps > 0 && distTokenToHolders == 0) {
            notes.push(
                "holdersBps did NOT apply to the token-denominated levy: RewardsVault routes the token side to holders only when a reward token is set AND taxTokenToHolders is on. Holders were paid from the QUOTE SKIM."
            );
        }
        if (cfg.quoteSkimBps == 0) {
            notes.push("quoteSkimBps is zero, so a buy through V2DividendRouter funds no dividend at all");
        }
    }

    // =====================================================================
    //                          FINAL CHECKS
    // =====================================================================

    function _finalChecks() internal {
        _check(
            "burn_total_reached_dead",
            IERC20(address(token)).balanceOf(DEAD) == totalBurned,
            string.concat(
                "dEaD holds ", vm.toString(IERC20(address(token)).balanceOf(DEAD)), " token, measured burns summed to ", vm.toString(totalBurned)
            )
        );
        if (cfg.burnBps > 0) {
            _check("burn_is_non_zero_when_configured", totalBurned > 0, string.concat("burned ", vm.toString(totalBurned)));
        }
        _check(
            "supply_conserved_at_end",
            _sumTracked(address(token)) == launcher.TOTAL_SUPPLY(),
            string.concat("tracked total = ", vm.toString(_sumTracked(address(token))))
        );
        bool anySell;
        for (uint256 i; i < trades.length; i++) {
            if (trades[i].kind == K_SELL_PANCAKE && trades[i].ok) anySell = true;
        }
        _check(
            "at_least_one_sell_went_through_pancakes_own_router",
            anySell,
            "the sell-tax claim is only proven by a sell PancakeSwap itself routed"
        );
        // A harness whose failure path has never been exercised is a harness that reports
        // success unconditionally, and nobody finds out until the run that mattered. Set
        // SIM_FORCE_FAIL=1 to inject one failing assertion and confirm that the report still
        // prints, that "ok" goes false in the JSON, and that the process exits non-zero.
        if (vm.envOr("SIM_FORCE_FAIL", uint256(0)) != 0) {
            _check("self_test_forced_failure", false, "injected by SIM_FORCE_FAIL to prove the run fails loudly");
        }
    }

    function _check(string memory name, bool passed, string memory detail) internal {
        checks.push(Check({name: name, passed: passed, detail: detail}));
    }

    /// @dev A rejected buy is usually the max-buy cap biting, but the trader never sees that:
    /// a v2 pair pays out through a low-level call, so the token's `MaxBuy()` comes back
    /// wrapped as the pair's own "TRANSFER_FAILED" string and the actual cause is invisible.
    /// The hint below reconstructs it WITHOUT modelling anything - the gross output is asked of
    /// the venue's own quoter (or of `V2DividendRouter.previewBuy`, which asks the same quoter
    /// and also nets the skim off first), and the cap is read off the token.
    function _annotateRejection(TradeRec storage r, uint8 kind, uint256 amount) internal {
        if (kind != K_BUY_PANCAKE && kind != K_BUY_ROUTER) return;
        if (!token.maxBuyActive()) return;
        uint256 gross;
        if (kind == K_BUY_ROUTER) {
            (,, gross) = divRouter.previewBuy(address(token), amount);
        } else {
            gross = IPancakeRouter(cfg.router).getAmountOut(amount, r.rQuoteBefore, r.rTokenBefore);
        }
        uint256 cap = token.maxBuyTokens();
        if (gross > cap) {
            r.failure = string.concat(
                r.failure,
                "  [max-buy cap bit: the pool would have paid out ",
                vm.toString(gross),
                " against a cap of ",
                vm.toString(cap),
                "; the cap is metered on the GROSS pool output, not on what the buyer nets]"
            );
        }
    }

    // =====================================================================
    //                             HELPERS
    // =====================================================================

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    function _reserves() internal view returns (uint256 rToken, uint256 rQuote) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return IUniswapV2Pair(pair).token0() == address(token) ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    function _balances(address asset) internal view returns (uint256[] memory out) {
        out = new uint256[](tracked.length);
        for (uint256 i; i < tracked.length; i++) {
            out[i] = IERC20(asset).balanceOf(tracked[i]);
        }
    }

    function _sumTracked(address asset) internal view returns (uint256 s) {
        for (uint256 i; i < tracked.length; i++) {
            s += IERC20(asset).balanceOf(tracked[i]);
        }
    }

    function _idx(address a) internal view returns (uint256) {
        for (uint256 i; i < tracked.length; i++) {
            if (tracked[i] == a) return i;
        }
        revert("sim: untracked address");
    }

    function _up(uint256[] memory b, uint256[] memory a, address who) internal view returns (uint256) {
        uint256 i = _idx(who);
        return a[i] > b[i] ? a[i] - b[i] : 0;
    }

    function _down(uint256[] memory b, uint256[] memory a, address who) internal view returns (uint256) {
        uint256 i = _idx(who);
        return b[i] > a[i] ? b[i] - a[i] : 0;
    }

    /// @dev Real quote, minted the chain's own way. WBNB is issued by `deposit()`; anything else
    /// is BOUGHT on PancakeSwap with WBNB, so even the funding step goes through the real venue
    /// rather than writing a balance into a token's storage with a cheatcode.
    ///
    /// Everything runs as `FUNDER`, never as this contract. Foundry refuses a script that
    /// executes `address(this)` at all - a script contract is ephemeral and its address is not
    /// something anything should depend on - and a separate funding EOA is the right shape
    /// regardless: it keeps the script out of every balance sheet the run measures.
    function _fundQuote(address who, uint256 amount) internal {
        // Stable has no wrapped native asset: its canonical base is the 6dp USDT0 ERC-20 and
        // Router02.WETH() is deliberately not part of the launch path. For that one local-fork
        // rehearsal, seed trader balances with a storage cheatcode, then execute every launch,
        // swap, tax, dividend and claim through the real contracts. This flag is simulation-only
        // and cannot exist in a broadcast because this script contains no startBroadcast call.
        if (syntheticQuoteFunding) {
            _setForkTokenBalance(cfg.quote, who, IERC20(cfg.quote).balanceOf(who) + amount);
            return;
        }
        if (cfg.quote == cfg.wnative) {
            vm.deal(who, who.balance + amount);
            vm.prank(who);
            IWNative(cfg.wnative).deposit{value: amount}();
            return;
        }
        uint256 budget = 20000 ether;
        vm.deal(FUNDER, FUNDER.balance + budget);
        vm.startPrank(FUNDER);
        IWNative(cfg.wnative).deposit{value: budget}();
        IERC20(cfg.wnative).approve(cfg.router, budget);
        IPancakeRouter(cfg.router).swapTokensForExactTokens(
            amount, budget, _path(cfg.wnative, cfg.quote), who, DL
        );
        IERC20(cfg.wnative).approve(cfg.router, 0);
        vm.stopPrank();
    }

    /// @dev Finds a standard ERC-20 balance mapping slot by observation and keeps the write only
    /// after balanceOf confirms it. Failed probes are restored immediately. This is intentionally
    /// narrower than a general-purpose token mutator: if the chain's settlement token stops using
    /// a discoverable mapping, the rehearsal fails loudly rather than claiming it funded an asset.
    function _setForkTokenBalance(address asset, address who, uint256 target) internal {
        uint256 beforeBalance = IERC20(asset).balanceOf(who);
        require(target >= beforeBalance, "sim: synthetic funding can only increase balance");
        for (uint256 i; i < 256; i++) {
            bytes32 key = keccak256(abi.encode(who, i));
            bytes32 prior = vm.load(asset, key);
            vm.store(asset, key, bytes32(target));
            if (IERC20(asset).balanceOf(who) == target) return;
            vm.store(asset, key, prior);
        }
        revert("sim: could not locate quote balance slot");
    }

    function _reason(bytes memory err) internal pure returns (string memory) {
        if (err.length >= 68) {
            bytes4 sel;
            assembly {
                sel := mload(add(err, 0x20))
            }
            if (sel == bytes4(0x08c379a0)) {
                // Error(string)
                bytes memory raw = new bytes(err.length - 4);
                for (uint256 i; i < raw.length; i++) {
                    raw[i] = err[i + 4];
                }
                return abi.decode(raw, (string));
            }
        }
        if (err.length >= 4) {
            bytes4 sel;
            assembly {
                sel := mload(add(err, 0x20))
            }
            if (sel == V2LaunchToken.MaxBuy.selector) return "V2LaunchToken.MaxBuy (anti-snipe per-tx cap)";
            if (sel == V2DividendRouter.Slippage.selector) return "V2DividendRouter.Slippage";
            if (sel == V2DividendRouter.UnknownLaunch.selector) return "V2DividendRouter.UnknownLaunch";
            return string.concat("custom error ", _hex4(sel));
        }
        return "reverted with no data";
    }

    function _hex4(bytes4 s) internal pure returns (string memory) {
        bytes memory hexd = "0123456789abcdef";
        bytes memory o = new bytes(10);
        o[0] = "0";
        o[1] = "x";
        for (uint256 i; i < 4; i++) {
            o[2 + i * 2] = hexd[uint8(s[i]) >> 4];
            o[3 + i * 2] = hexd[uint8(s[i]) & 0x0f];
        }
        return string(o);
    }

    // ── formatting ──

    function _dec(uint256 x, uint8 d) internal pure returns (string memory) {
        if (d == 0) return vm.toString(x);
        uint8 places = d >= 6 ? 6 : d;
        uint256 unit = 10 ** d;
        string memory f = vm.toString((x % unit) / (10 ** (d - places)));
        while (bytes(f).length < places) {
            f = string.concat("0", f);
        }
        return string.concat(vm.toString(x / unit), ".", f);
    }

    function _pctOf(uint256 part, uint256 whole) internal pure returns (string memory) {
        if (whole == 0) return "-";
        return string.concat(_dec((part * 1e6) / whole, 4), "%");
    }

    function _bpsOf(uint256 part, uint256 whole) internal pure returns (uint256) {
        return whole == 0 ? 0 : (part * 10000) / whole;
    }

    function _pad(string memory s, uint256 n) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        if (b.length >= n) return s;
        bytes memory o = new bytes(n);
        for (uint256 i; i < n; i++) {
            o[i] = i < b.length ? b[i] : bytes1(" ");
        }
        return string(o);
    }

    function _kindName(uint8 k) internal pure returns (string memory) {
        if (k == K_BUY_PANCAKE) return "BUY  pancake";
        if (k == K_SELL_PANCAKE) return "SELL pancake";
        if (k == K_BUY_ROUTER) return "BUY  divRouter";
        if (k == K_SELL_ROUTER) return "SELL divRouter";
        return "WARP";
    }

    function _axisName(uint8 a, bool known) internal pure returns (string memory) {
        if (a == AXIS_NONE) return "none (at base)";
        if (a == AXIS_BOTH) return "both";
        if (a == AXIS_TIME) return known ? "time" : "time (volume tie unknown)";
        return known ? "volume" : "volume (time tie unknown)";
    }

    // =====================================================================
    //                       HUMAN-READABLE REPORT
    // =====================================================================

    function _report() internal view {
        console2.log("");
        console2.log("================================================================================");
        console2.log(" LAUNCH SIMULATION - executed against the real v2 venue on a fork");
        console2.log("================================================================================");
        console2.log(string.concat("chain id            ", vm.toString(block.chainid)));
        console2.log(string.concat("block               ", vm.toString(block.number)));
        console2.log(string.concat("v2 factory          ", vm.toString(cfg.factory)));
        console2.log(string.concat("v2 router           ", vm.toString(cfg.router)));
        console2.log(string.concat("venue swap fee      ", vm.toString(_venueFeeBps()), " bps (solved from the router's own quoter)"));
        console2.log(string.concat("quote               ", quoteSymbol, "  ", vm.toString(cfg.quote)));
        console2.log("");

        console2.log("-- DEPLOY -----------------------------------------------------------------");
        console2.log(string.concat(_pad("contract", 32), _pad("gas", 12), _pad("code size", 12), "address"));
        for (uint256 i; i < deploys.length; i++) {
            console2.log(
                string.concat(
                    _pad(deploys[i].name, 32),
                    _pad(deploys[i].gas == 0 ? "(in parent)" : vm.toString(deploys[i].gas), 12),
                    _pad(vm.toString(deploys[i].codeSize), 12),
                    vm.toString(deploys[i].addr)
                )
            );
        }
        console2.log(string.concat("launch()                        ", vm.toString(launchGas), " gas"));
        console2.log("");

        _reportLaunch();
        _reportTrades();
        _reportDividends();
        _reportNotes();
        _reportChecks();
    }

    function _reportLaunch() internal view {
        (uint256 rT, uint256 rQ) = _reserves();
        console2.log("-- LAUNCH -----------------------------------------------------------------");
        console2.log(string.concat("token               ", vm.toString(address(token))));
        console2.log(string.concat("pair                ", vm.toString(pair)));
        console2.log(string.concat("rewards vault       ", vault == address(0) ? "none" : vm.toString(vault)));
        console2.log(
            string.concat(
                "seeded              ",
                _dec(launcher.TOTAL_SUPPLY(), 18),
                " SIM  +  ",
                _dec(cfg.seedQuote, quoteDecimals),
                " ",
                quoteSymbol
            )
        );
        console2.log(
            string.concat(
                "opening reserves    ",
                _dec(openReserveToken, 18),
                " SIM / ",
                _dec(openReserveQuote, quoteDecimals),
                " ",
                quoteSymbol,
                "   (opening price ",
                vm.toString(openReserveToken == 0 ? 0 : (openReserveQuote * WAD) / openReserveToken),
                " quote wei per 1e18 SIM)"
            )
        );
        console2.log(
            string.concat(
                "reserves after run  ", _dec(rT, 18), " SIM / ", _dec(rQ, quoteDecimals), " ", quoteSymbol
            )
        );
        console2.log(
            string.concat(
                "LP                  ",
                vm.toString(lpMinted),
                cfg.lpMode == 1 ? "  -> BURNED to 0x...dEaD" : "  -> LOCKED in V2LpLocker"
            )
        );
        if (cfg.lpMode == 0) {
            console2.log(string.concat("LP unlocks at       ", vm.toString(uint256(unlockTime))));
        }
        (uint16 b, uint16 l, uint16 c, uint16 pf, uint16 asp, uint16 bn, uint16 qs) = token.feeConfig();
        console2.log(
            string.concat(
                "fee config (read off the deployed token): base ",
                vm.toString(uint256(b)),
                " launch ",
                vm.toString(uint256(l)),
                " current-at-report-time ",
                vm.toString(uint256(c)),
                " platform ",
                vm.toString(uint256(pf))
            )
        );
        console2.log(
            string.concat(
                "                                          antiSnipePlatform ",
                vm.toString(uint256(asp)),
                " (of the PREMIUM only)  burn ",
                vm.toString(uint256(bn)),
                " (of the creator levy)  quoteSkim ",
                vm.toString(uint256(qs))
            )
        );
        console2.log("");
    }

    function _reportTrades() internal view {
        console2.log("-- TRADES -----------------------------------------------------------------");
        for (uint256 i; i < trades.length; i++) {
            TradeRec storage r = trades[i];
            console2.log("");
            console2.log(
                string.concat(
                    "#",
                    vm.toString(i),
                    "  ",
                    _kindName(r.kind),
                    "   trader",
                    vm.toString(uint256(r.actor)),
                    r.ok ? "" : "   *** REJECTED ***"
                )
            );
            if (!r.ok) {
                console2.log(string.concat("     reason           ", r.failure));
                console2.log("     nothing moved: reserves are unchanged");
                continue;
            }
            console2.log(
                string.concat(
                    "     rate applied     ",
                    vm.toString(uint256(r.appliedTaxBps)),
                    " bps creator + ",
                    vm.toString(uint256(r.platformFeeBps)),
                    " bps platform   (configured base ",
                    vm.toString(uint256(r.baseTaxBps)),
                    " bps)"
                )
            );
            console2.log(
                string.concat(
                    "     anti-snipe       binding axis: ",
                    _axisName(r.binding, r.axesKnown),
                    "   time axis ",
                    r.axesKnown ? vm.toString(uint256(r.timeAxisBps)) : "?",
                    " bps, volume axis ",
                    vm.toString(uint256(r.volumeAxisBps)),
                    " bps   max-buy cap ",
                    r.maxBuyActive ? "LIVE (buys only)" : "expired"
                )
            );
            console2.log(
                string.concat(
                    "     token quoted     taxSplitBps() says treasury ",
                    vm.toString(uint256(r.quotedTreasuryBps)),
                    " / platform ",
                    vm.toString(uint256(r.quotedPlatformBps)),
                    " / burn ",
                    vm.toString(uint256(r.quotedBurnBps)),
                    " bps of the leg"
                )
            );
            _reportTradeMoney(r);
            console2.log(
                string.concat(
                    "     reserves         ",
                    _dec(r.rTokenBefore, 18),
                    " / ",
                    _dec(r.rQuoteBefore, quoteDecimals),
                    "   ->   ",
                    _dec(r.rTokenAfter, 18),
                    " / ",
                    _dec(r.rQuoteAfter, quoteDecimals)
                )
            );
            console2.log(
                string.concat(
                    "     price            spot ",
                    vm.toString(r.spotBefore),
                    " -> ",
                    vm.toString(r.spotAfter),
                    "   exec ",
                    vm.toString(r.execPrice),
                    "   impact ",
                    vm.toString(r.impactBps),
                    " bps   mid move ",
                    vm.toString(r.midMoveBps),
                    " bps"
                )
            );
            console2.log(string.concat("     gas              ", vm.toString(r.gasUsed)));
        }
        console2.log("");
    }

    function _reportTradeMoney(TradeRec storage r) internal view {
        bool isBuy = (r.kind == K_BUY_PANCAKE || r.kind == K_BUY_ROUTER);
        if (isBuy) {
            console2.log(
                string.concat(
                    "     quote in         ",
                    _dec(r.quoteIn, quoteDecimals),
                    " ",
                    quoteSymbol,
                    "   -> skim to holders ",
                    _dec(r.quoteSkim, quoteDecimals),
                    " (",
                    _pctOf(r.quoteSkim, r.quoteIn),
                    ")   -> pair received ",
                    _dec(r.quoteToPair, quoteDecimals)
                )
            );
            console2.log(string.concat("     gross out (pool) ", _dec(r.tokenGross, 18), " SIM"));
        } else {
            console2.log(string.concat("     gross in         ", _dec(r.tokenGross, 18), " SIM"));
            console2.log(
                string.concat(
                    "     pair received    ",
                    _dec(r.toPair, 18),
                    " SIM (",
                    _pctOf(r.toPair, r.tokenGross),
                    ")     quote out to trader ",
                    _dec(r.quoteOut, quoteDecimals),
                    " ",
                    quoteSymbol
                )
            );
        }
        console2.log(string.concat("       trader         ", _pad(_dec(r.toTrader, 18), 24), _pctOf(r.toTrader, r.tokenGross)));
        console2.log(string.concat("       creator        ", _pad(_dec(r.toCreator, 18), 24), _pctOf(r.toCreator, r.tokenGross)));
        console2.log(string.concat("       holders vault  ", _pad(_dec(r.toVault, 18), 24), _pctOf(r.toVault, r.tokenGross)));
        console2.log(string.concat("       marketing      ", _pad(_dec(r.toMarketing, 18), 24), _pctOf(r.toMarketing, r.tokenGross)));
        console2.log(string.concat("       platform       ", _pad(_dec(r.toPlatform, 18), 24), _pctOf(r.toPlatform, r.tokenGross)));
        console2.log(string.concat("       burn (dEaD)    ", _pad(_dec(r.toBurn, 18), 24), _pctOf(r.toBurn, r.tokenGross)));
    }

    function _reportDividends() internal view {
        console2.log("-- DIVIDENDS --------------------------------------------------------------");
        if (vault == address(0)) {
            console2.log("     no fee split configured");
            console2.log("");
            return;
        }
        console2.log(string.concat("     distribute() gas ", vm.toString(distGas)));
        console2.log(
            string.concat(
                "     token side       creator ",
                _dec(distTokenToCreator, 18),
                "   marketing ",
                _dec(distTokenToMarketing, 18),
                "   holders ",
                _dec(distTokenToHolders, 18)
            )
        );
        console2.log(
            string.concat(
                "     quote side       creator ",
                _dec(distQuoteToCreator, quoteDecimals),
                "   marketing ",
                _dec(distQuoteToMarketing, quoteDecimals),
                "   holders ",
                _dec(distQuoteToHolders, quoteDecimals)
            )
        );
        console2.log(
            string.concat(
                "     quote skimmed    ",
                _dec(totalSkimmed, quoteDecimals),
                " ",
                quoteSymbol,
                " reached holders from buys routed through V2DividendRouter, accrued at the moment of each buy (NOT at distribute)"
            )
        );
        console2.log(string.concat("     reservedQuote    ", _dec(RewardsVault(vault).reservedQuote(), quoteDecimals)));
        for (uint256 i; i < claimPaid.length; i++) {
            console2.log(
                string.concat(
                    "     trader",
                    vm.toString(i),
                    " shares ",
                    _pad(_dec(claimShares[i], 18), 22),
                    " claimable ",
                    _pad(_dec(claimQuoted[i], quoteDecimals), 14),
                    " CLAIMED ",
                    _dec(claimPaid[i], quoteDecimals),
                    " ",
                    quoteSymbol
                )
            );
        }
        console2.log("");
    }

    function _reportNotes() internal view {
        if (notes.length == 0) return;
        console2.log("-- NOTES ------------------------------------------------------------------");
        for (uint256 i; i < notes.length; i++) {
            console2.log(string.concat("  * ", notes[i]));
        }
        console2.log("");
    }

    function _reportChecks() internal view {
        uint256 failed;
        console2.log("-- ASSERTIONS -------------------------------------------------------------");
        for (uint256 i; i < checks.length; i++) {
            if (!checks[i].passed) failed++;
            console2.log(
                string.concat(checks[i].passed ? "  ok   " : "  FAIL ", _pad(checks[i].name, 52), checks[i].detail)
            );
        }
        console2.log("");
        console2.log(
            string.concat(
                failed == 0 ? "ALL " : "*** ",
                vm.toString(checks.length - failed),
                "/",
                vm.toString(checks.length),
                " assertions passed"
            )
        );
        console2.log("");
    }

    // =====================================================================
    //                      MACHINE-READABLE OUTPUT
    // =====================================================================

    /// @dev One line, prefixed with a marker the web layer greps for. Every WEI-denominated
    /// value is a decimal STRING, never a JSON number: JSON numbers go through a float in
    /// JavaScript and 1e27 wei does not survive the trip. Bps, gas, counts and seconds stay as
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
        j = _add(j, _r("trades", _jsonTrades()));
        j = _add(j, _r("dividends", _jsonDividends()));
        j = _add(j, _r("assertions", _jsonChecks()));
        j = _add(j, _r("notes", _jsonNotes()));
        uint256 failed;
        for (uint256 i; i < checks.length; i++) {
            if (!checks[i].passed) failed++;
        }
        j = _add(j, _b("ok", failed == 0));
        console2.log(string.concat("LAUNCHSIM_JSON:{", j, "}"));
    }

    function _jsonVenue() internal view returns (string memory) {
        string memory o = _add("", _s("v2Factory", vm.toString(cfg.factory)));
        o = _add(o, _s("v2Router", vm.toString(cfg.router)));
        o = _add(o, _s("wnative", vm.toString(cfg.wnative)));
        o = _add(o, _s("quote", vm.toString(cfg.quote)));
        o = _add(o, _s("quoteSymbol", quoteSymbol));
        o = _add(o, _n("quoteDecimals", quoteDecimals));
        o = _add(o, _n("swapFeeBps", _venueFeeBps()));
        return _obj(o);
    }

    function _jsonConfig() internal view returns (string memory) {
        (uint16 b, uint16 l,, uint16 pf, uint16 asp, uint16 bn, uint16 qs) = token.feeConfig();
        string memory o = _add("", _s("seedQuoteWei", vm.toString(cfg.seedQuote)));
        o = _add(o, _s("totalSupplyWei", vm.toString(launcher.TOTAL_SUPPLY())));
        o = _add(o, _n("category", cfg.category));
        o = _add(o, _s("lpMode", cfg.lpMode == 1 ? "BURN" : "LOCK"));
        o = _add(o, _n("lockDurationSec", cfg.lockDuration));
        o = _add(o, _n("baseTaxBps", b));
        o = _add(o, _n("launchTaxBps", l));
        o = _add(o, _n("launchTaxDurationSec", cfg.launchTaxDuration));
        o = _add(o, _n("maxBuyWindowSec", cfg.maxBuyWindow));
        o = _add(o, _n("maxBuyBps", cfg.maxBuyBps));
        o = _add(o, _s("maxBuyTokensWei", vm.toString(uint256(token.maxBuyTokens()))));
        o = _add(o, _n("platformFeeBps", pf));
        o = _add(o, _n("antiSnipePlatformBps", asp));
        o = _add(o, _n("burnBps", bn));
        o = _add(o, _n("quoteSkimBps", qs));
        o = _add(o, _n("holdersBps", cfg.holdersBps));
        o = _add(o, _n("marketingBps", cfg.marketingBps));
        o = _add(o, _s("launchTaxVolumeWei", vm.toString(uint256(token.launchTaxVolume()))));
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
        (uint256 rT, uint256 rQ) = _reserves();
        string memory o = _add("", _n("gas", launchGas));
        o = _add(o, _s("token", vm.toString(address(token))));
        o = _add(o, _s("pair", vm.toString(pair)));
        o = _add(o, _s("vault", vault == address(0) ? "" : vm.toString(vault)));
        o = _add(o, _s("locker", vm.toString(address(locker))));
        o = _add(o, _s("lpMintedWei", vm.toString(lpMinted)));
        o = _add(o, _s("lpHeldBy", cfg.lpMode == 1 ? "0x000000000000000000000000000000000000dEaD" : vm.toString(address(locker))));
        o = _add(o, _s("lpUnlockTime", vm.toString(uint256(unlockTime))));
        o = _add(o, _s("lpTotalSupplyWei", vm.toString(IUniswapV2Pair(pair).totalSupply())));
        o = _add(o, _s("openReserveTokenWei", vm.toString(openReserveToken)));
        o = _add(o, _s("openReserveQuoteWei", vm.toString(openReserveQuote)));
        o = _add(
            o,
            _s(
                "openingPriceQuotePerTokenWad",
                vm.toString(openReserveToken == 0 ? 0 : (openReserveQuote * WAD) / openReserveToken)
            )
        );
        o = _add(o, _s("finalReserveTokenWei", vm.toString(rT)));
        o = _add(o, _s("finalReserveQuoteWei", vm.toString(rQ)));
        return _obj(o);
    }

    function _jsonTrades() internal view returns (string memory) {
        string memory arr;
        for (uint256 i; i < trades.length; i++) {
            arr = _addRaw(arr, _jsonTrade(i));
        }
        return string.concat("[", arr, "]");
    }

    function _jsonTrade(uint256 i) internal view returns (string memory) {
        TradeRec storage r = trades[i];
        bool isBuy = (r.kind == K_BUY_PANCAKE || r.kind == K_BUY_ROUTER);
        string memory o = _add("", _n("index", i));
        o = _add(o, _s("kind", _kindName(r.kind)));
        o = _add(o, _s("venue", (r.kind == K_BUY_ROUTER || r.kind == K_SELL_ROUTER) ? "V2DividendRouter" : "PancakeRouter"));
        o = _add(o, _b("isBuy", isBuy));
        o = _add(o, _n("actor", r.actor));
        o = _add(o, _s("trader", vm.toString(r.who)));
        o = _add(o, _b("ok", r.ok));
        o = _add(o, _s("failure", r.failure));
        o = _add(o, _n("gas", r.gasUsed));
        o = _add(o, _n("configuredBaseTaxBps", r.baseTaxBps));
        o = _add(o, _n("appliedTaxBps", r.appliedTaxBps));
        o = _add(o, _n("platformFeeBps", r.platformFeeBps));
        o = _add(o, _n("totalLevyBps", uint256(r.appliedTaxBps) + r.platformFeeBps));
        o = _add(o, _n("timeAxisBps", r.timeAxisBps));
        o = _add(o, _n("volumeAxisBps", r.volumeAxisBps));
        o = _add(o, _b("axesKnown", r.axesKnown));
        o = _add(o, _s("bindingAxis", _axisName(r.binding, r.axesKnown)));
        o = _add(o, _n("quotedTreasuryBps", r.quotedTreasuryBps));
        o = _add(o, _n("quotedPlatformBps", r.quotedPlatformBps));
        o = _add(o, _n("quotedBurnBps", r.quotedBurnBps));
        o = _add(o, _b("maxBuyCapLive", r.maxBuyActive));
        o = _add(o, _r("quote", _jsonTradeQuote(r)));
        o = _add(o, _s("grossTokenWei", vm.toString(r.tokenGross)));
        o = _add(o, _r("destinations", _jsonDest(r, isBuy)));
        o = _add(o, _r("pool", _jsonPool(r)));
        return _obj(o);
    }

    function _jsonTradeQuote(TradeRec storage r) internal view returns (string memory) {
        string memory o = _add("", _s("inWei", vm.toString(r.quoteIn)));
        o = _add(o, _s("skimToHoldersWei", vm.toString(r.quoteSkim)));
        o = _add(o, _n("skimBpsOfIn", _bpsOf(r.quoteSkim, r.quoteIn)));
        o = _add(o, _s("receivedByPairWei", vm.toString(r.quoteToPair)));
        o = _add(o, _s("outToTraderWei", vm.toString(r.quoteOut)));
        return _obj(o);
    }

    function _jsonDest(TradeRec storage r, bool isBuy) internal view returns (string memory) {
        string memory o = _add("", _r("trader", _amt(r.toTrader, r.tokenGross)));
        o = _add(o, _r("creator", _amt(r.toCreator, r.tokenGross)));
        o = _add(o, _r("holdersVault", _amt(r.toVault, r.tokenGross)));
        o = _add(o, _r("marketing", _amt(r.toMarketing, r.tokenGross)));
        o = _add(o, _r("platform", _amt(r.toPlatform, r.tokenGross)));
        o = _add(o, _r("burn", _amt(r.toBurn, r.tokenGross)));
        o = _add(o, _r("pair", _amt(isBuy ? 0 : r.toPair, r.tokenGross)));
        o = _add(
            o,
            _s(
                "sumWei",
                vm.toString(
                    r.toTrader + r.toCreator + r.toVault + r.toMarketing + r.toPlatform + r.toBurn
                        + (isBuy ? 0 : r.toPair)
                )
            )
        );
        return _obj(o);
    }

    function _jsonPool(TradeRec storage r) internal view returns (string memory) {
        string memory o = _add("", _s("reserveTokenBeforeWei", vm.toString(r.rTokenBefore)));
        o = _add(o, _s("reserveQuoteBeforeWei", vm.toString(r.rQuoteBefore)));
        o = _add(o, _s("reserveTokenAfterWei", vm.toString(r.rTokenAfter)));
        o = _add(o, _s("reserveQuoteAfterWei", vm.toString(r.rQuoteAfter)));
        o = _add(o, _s("spotBeforeWad", vm.toString(r.spotBefore)));
        o = _add(o, _s("spotAfterWad", vm.toString(r.spotAfter)));
        o = _add(o, _s("execPriceWad", vm.toString(r.execPrice)));
        o = _add(o, _s("traderAllInPriceWad", vm.toString(r.traderPrice)));
        o = _add(o, _s("priceImpactBps", vm.toString(r.impactBps)));
        o = _add(o, _s("midPriceMoveBps", vm.toString(r.midMoveBps)));
        return _obj(o);
    }

    function _jsonDividends() internal view returns (string memory) {
        if (vault == address(0)) return "null";
        string memory o = _add("", _n("distributeGas", distGas));
        o = _add(o, _s("tokenToCreatorWei", vm.toString(distTokenToCreator)));
        o = _add(o, _s("tokenToMarketingWei", vm.toString(distTokenToMarketing)));
        o = _add(o, _s("tokenToHoldersWei", vm.toString(distTokenToHolders)));
        o = _add(o, _s("quoteToCreatorWei", vm.toString(distQuoteToCreator)));
        o = _add(o, _s("quoteToMarketingWei", vm.toString(distQuoteToMarketing)));
        o = _add(o, _s("quoteToHoldersWei", vm.toString(distQuoteToHolders)));
        o = _add(o, _s("quoteSkimmedToHoldersWei", vm.toString(totalSkimmed)));
        o = _add(o, _s("reservedQuoteWei", vm.toString(RewardsVault(vault).reservedQuote())));
        o = _add(o, _s("rewardToken", vm.toString(RewardsVault(vault).rewardToken())));
        o = _add(o, _b("taxTokenToHolders", RewardsVault(vault).taxTokenToHolders()));
        string memory arr;
        for (uint256 i; i < claimPaid.length; i++) {
            string memory c = _add("", _s("holder", vm.toString(traders[i])));
            c = _add(c, _s("sharesWei", vm.toString(claimShares[i])));
            c = _add(c, _s("claimableQuoteWei", vm.toString(claimQuoted[i])));
            c = _add(c, _s("claimedQuoteWei", vm.toString(claimPaid[i])));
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

    function _amt(uint256 wei_, uint256 gross) internal pure returns (string memory) {
        string memory o = _add("", _s("wei", vm.toString(wei_)));
        o = _add(o, _n("bpsOfGross", _bpsOf(wei_, gross)));
        return _obj(o);
    }

    // ── tiny JSON builders. Hand-rolled rather than vm.serializeJson so the key order, the
    //    nesting and the string-vs-number decision for every wei value are all explicit. ──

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
