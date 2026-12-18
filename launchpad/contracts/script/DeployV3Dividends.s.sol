// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";

import {V3DividendRouter} from "../src/v3/V3DividendRouter.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";

interface IPadProbe {
    function factory() external view returns (address);
}

interface IQuoterProbe {
    function factory() external view returns (address);
}

/// @title DeployV3Dividends
/// @notice Deploys `V3DividendRouter`, the venue adapter that lets a `RewardsVault` pay its
/// holders in an asset whose liquidity lives on a concentrated-liquidity venue.
///
/// ── IT ADDS, IT DOES NOT REPLACE ────────────────────────────────────────────────────
/// Nothing already deployed changes. `RewardsVault.setSwapper` is `onlyCreator`, so a creator
/// points their own vault at this router with one call and every other launch keeps whatever
/// it had. `VaultFactory` is deliberately NOT touched: the live one at
/// 0x57eE13493991b1C83F89C84aB85A491ccCEDb451 has no `createV3Swapper`, and adding one would
/// mean redeploying a contract the pad already depends on to gain a convenience.
///
/// ── WHY THERE ARE TWO QUOTERS AND NOT ONE ───────────────────────────────────────────
/// Measured on BNB Chain at block 113,776,988: six of the ten curated tokenised equities
/// (TSLAB, GOOGLB, MSFTB, METAB, QQQB, NVDAon) have NO Uniswap v3 pool with liquidity at all,
/// and four of those are only reachable on PancakeSwap's 2500 tier, which the Uniswap factory
/// does not even enable. A single-venue router does not pay them a worse price, it pays them
/// nothing. So the router takes a LIST of venues, each with its OWN quoter and its OWN fee
/// ladder, and the ladders are genuinely different:
///
///   Uniswap v3    BSC  100 / 500 / 3000 / 10000     (feeAmountTickSpacing(2500) == 0)
///   PancakeSwap v3 BSC 100 / 500 / 2500 / 10000     (feeAmountTickSpacing(3000) == 0)
///
///   BNB Chain (56)  Launchpad      0xD12334077e0f44EF4A467794AaC1cf38312E7e67
///                   Uniswap v3     0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7  (factory)
///                   Uniswap v3     0x78D78E420Da98ad378D7799bE8f4AF69033EB077  (QuoterV2)
///                   PancakeSwap v3 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865  (factory)
///                   PancakeSwap v3 0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997  (QuoterV2)
///                   WBNB           0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c
///                   USDT           0x55d398326f99059fF775485246999027B3197955  (the hop)
///
/// Every one of those was read live at chain id 56 and is re-checked by `check()` below. The
/// list is a convenience, not an oracle.
///
/// ── USAGE ───────────────────────────────────────────────────────────────────────────
///   PAD=0x…            required. The launchpad whose v3 factory MUST be one of the venues.
///   QUOTER=0x…         required. The pad's own venue's QuoterV2.
///   FEE_TIERS=100,500,3000,10000
///                      that venue's candidate tiers. Each is checked against ITS OWN
///                      factory's `feeAmountTickSpacing` and a disabled one FAILS THE DEPLOY.
///   QUOTER2=0x…        optional second venue's QuoterV2. Set it: on BNB Chain it is the
///                      difference between reaching four of the curated equities and ten.
///   FEE_TIERS2=100,500,2500,10000
///                      the SECOND venue's ladder. Not the same list. Sharing one list is the
///                      single most likely mistake here and both factories reject it.
///   HOP=0x…            intermediate asset; 0 = direct routes only. Set it to USDT. The depth
///                      for every tokenised equity on this chain is against USDT, and a pass
///                      that measured them against WBNB concluded they were dead.
///   QUOTE_GAS=3000000  per-candidate gas budget for pricing, used only during a route SCAN.
///                      A bound on a griefing pool, not a performance knob; must be a
///                      MEASUREMENT. Real quotes on this chain ran 79,330 to 158,175 gas,
///                      with one live pool at 731,962 and the thin WBNB/NVDAB 100 pool at
///                      1,547,001, so 3,000,000 is the worst of those with headroom.
///   MAX_ROUTE_AGE=86400
///                      how long a cached route stays fresh. Expiry does not disable a route,
///                      it asks the next conversion that brings scan gas to re-measure it.
///   MAX_DRIFT_BPS=1000 how far a cached pool's price may have moved, in bps ON THE SQUARE
///                      ROOT, since the scan that chose it. This is the bound between a route
///                      that honestly won its scan and a pool somebody moved afterwards.
///   PROBE_IN / PROBE_OUT / PROBE_AMOUNT
///                      a route that must price at deploy time (default WBNB -> USDT, 0.01).
///                      A venue that cannot answer costs a failed deployment here instead of
///                      a dividend that degrades to quote for ever.
///
///   forge script script/DeployV3Dividends.s.sol --rpc-url $RPC_URL --private-key $PK
///
/// Run it WITHOUT `--broadcast` first and read the plan it prints. `vm.startBroadcast`
/// records transactions; it does not send them unless `--broadcast` is passed.
///
/// ── AFTER DEPLOYMENT: SEED THE ROUTES ───────────────────────────────────────────────
/// The constructor seeds the probe's own pair and nothing else. `refreshRoute` is
/// PERMISSIONLESS, so a UI, a keeper or the creator can install the route for a payout asset
/// the moment it is chosen; a conversion that arrives with no cached route at all reverts and
/// the vault pays that round in quote. This script does not call it, because which assets a
/// launch will pay in is not a deployment-time fact.
contract DeployV3Dividends is Script {
    struct Cfg {
        address pad;
        address quoter;
        uint24[] tiers;
        address quoter2;
        uint24[] tiers2;
        address hop;
        uint256 quoteGas;
        uint32 maxRouteAge;
        uint16 maxDriftBps;
        address probeIn;
        address probeOut;
        uint256 probeAmount;
    }

    function run() external {
        Cfg memory c = _cfg();
        check(c);

        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();

        V3DividendRouter router = new V3DividendRouter(
            c.pad, _venues(c), c.hop, c.quoteGas, c.maxRouteAge, c.maxDriftBps, c.probeIn, c.probeOut, c.probeAmount
        );

        vm.stopBroadcast();

        console2.log("");
        console2.log("V3DividendRouter :", address(router));
        console2.log("  hop            :", router.hop());
        console2.log("  quoteGas       :", router.quoteGas());
        console2.log("  maxRouteAge    :", uint256(router.maxRouteAge()));
        console2.log("  maxDriftBps    :", uint256(router.maxDriftBps()));
        console2.log("  scanFloor      :", router.scanFloor());
        for (uint256 v; v < router.venueCount(); v++) {
            (address f, address q, uint24[] memory t) = router.venueAt(v);
            console2.log("  venue          :", v);
            console2.log("    factory      :", f);
            console2.log("    quoter       :", q);
            for (uint256 i; i < t.length; i++) console2.log("    tier         :", uint256(t[i]));
        }
        console2.log("");
        console2.log("WIRING (per launch, by the CREATOR, not by us):");
        console2.log("  vault.setSwapper(router, slippageBps)   slippageBps <= 3000");
        console2.log("  vault.setRewardToken(asset, includeTokenTax)");
        console2.log("THEN, by anyone, once per pair:");
        console2.log("  router.refreshRoute(quote, asset, typicalSkim)");
        console2.log("Nothing already deployed changes. This script wires nothing itself.");
    }

    // =====================================================================
    //                          PRE-FLIGHT
    // =====================================================================

    /// @notice Everything the constructor cannot check for itself, checked before we spend a
    /// deployment on it. The constructor's own checks are the load-bearing ones; these are
    /// here so a typo prints a sentence instead of a revert selector.
    function check(Cfg memory c) public view {
        require(c.pad.code.length != 0, "PAD: no code");
        require(c.quoter.code.length != 0, "QUOTER: no code");

        address padFactory = IPadProbe(c.pad).factory();
        address quoterFactory = IQuoterProbe(c.quoter).factory();
        console2.log("pad.factory()    :", padFactory);
        console2.log("quoter.factory() :", quoterFactory);
        require(padFactory != address(0), "PAD: factory() is zero");
        require(padFactory == quoterFactory, "QUOTER is not the PAD's own venue - see the header");
        require(padFactory.code.length != 0, "factory: no code");
        _checkLadder(padFactory, c.tiers, "FEE_TIERS");

        if (c.quoter2 != address(0)) {
            require(c.quoter2.code.length != 0, "QUOTER2: no code");
            address f2 = IQuoterProbe(c.quoter2).factory();
            console2.log("quoter2.factory():", f2);
            require(f2 != address(0) && f2.code.length != 0, "QUOTER2: factory has no code");
            require(f2 != padFactory, "QUOTER2 is the same venue as QUOTER");
            require(c.tiers2.length != 0, "FEE_TIERS2: empty while QUOTER2 is set");
            _checkLadder(f2, c.tiers2, "FEE_TIERS2");
        } else {
            console2.log("WARNING: QUOTER2 unset. ONE venue only.");
            console2.log("  On BNB Chain that loses TSLAB, GOOGLB, MSFTB, METAB, QQQB and NVDAon,");
            console2.log("  which have no Uniswap v3 pool with liquidity at all.");
        }

        require(c.probeIn != c.probeOut && c.probeAmount != 0, "PROBE: degenerate");
        require(c.probeIn.code.length != 0 && c.probeOut.code.length != 0, "PROBE: no code");
        // The probe route needs at least one pool to exist somewhere, or the constructor's own
        // probe fails and the deployment is wasted. Existence only: whether it PRICES is the
        // constructor's question, and it asks the quoter.
        bool any;
        for (uint256 i; i < c.tiers.length; i++) {
            if (IUniswapV3Factory(padFactory).getPool(c.probeIn, c.probeOut, c.tiers[i]) != address(0)) any = true;
        }
        if (c.quoter2 != address(0)) {
            address f2 = IQuoterProbe(c.quoter2).factory();
            for (uint256 i; i < c.tiers2.length; i++) {
                if (IUniswapV3Factory(f2).getPool(c.probeIn, c.probeOut, c.tiers2[i]) != address(0)) any = true;
            }
        }
        require(any, "PROBE: no pool on any candidate tier of any venue");

        if (c.hop != address(0)) {
            require(c.hop.code.length != 0, "HOP: no code");
            require(c.hop != c.probeIn, "HOP: equal to PROBE_IN makes the hop check vacuous");
        } else {
            console2.log("WARNING: HOP unset. Direct routes only.");
            console2.log("  On BNB Chain that loses the tokenised equities, FDUSD and XAUt0,");
            console2.log("  whose depth is against USDT and not against the pairing asset.");
        }
    }

    /// @dev Each candidate tier, asked of THAT VENUE'S OWN factory. Printed as well as
    /// required, because the interesting failure is not "it reverted" but "the ladder you were
    /// told about is not the ladder this factory enables".
    function _checkLadder(address factory, uint24[] memory tiers, string memory label) internal view {
        console2.log(label, "against", factory);
        for (uint256 i; i < tiers.length; i++) {
            int24 spacing = IUniswapV3Factory(factory).feeAmountTickSpacing(tiers[i]);
            console2.log("  tier", uint256(tiers[i]));
            console2.log("    tickSpacing", int256(spacing));
            require(spacing != 0, "a tier this factory does not enable");
        }
    }

    // =====================================================================
    //                          CONFIG
    // =====================================================================

    function _venues(Cfg memory c) internal pure returns (V3DividendRouter.VenueInit[] memory v) {
        uint256 n = c.quoter2 == address(0) ? 1 : 2;
        v = new V3DividendRouter.VenueInit[](n);
        v[0] = V3DividendRouter.VenueInit({quoter: c.quoter, tiers: c.tiers});
        if (n == 2) v[1] = V3DividendRouter.VenueInit({quoter: c.quoter2, tiers: c.tiers2});
    }

    function _cfg() internal view returns (Cfg memory c) {
        c.pad = vm.envAddress("PAD");
        c.quoter = vm.envAddress("QUOTER");
        c.quoter2 = vm.envOr("QUOTER2", address(0));
        c.hop = vm.envOr("HOP", address(0));
        c.quoteGas = vm.envOr("QUOTE_GAS", uint256(3_000_000));
        c.maxRouteAge = uint32(vm.envOr("MAX_ROUTE_AGE", uint256(1 days)));
        c.maxDriftBps = uint16(vm.envOr("MAX_DRIFT_BPS", uint256(1000)));
        c.probeIn = vm.envOr("PROBE_IN", address(0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c));
        c.probeOut = vm.envOr("PROBE_OUT", address(0x55d398326f99059fF775485246999027B3197955));
        c.probeAmount = vm.envOr("PROBE_AMOUNT", uint256(1e16));

        c.tiers = _tiers("FEE_TIERS", _uniswapBscTiers());
        c.tiers2 = _tiers("FEE_TIERS2", _pancakeBscTiers());
    }

    function _tiers(string memory key, uint256[] memory fallbackTiers) internal view returns (uint24[] memory out) {
        uint256[] memory raw = vm.envOr(key, ",", fallbackTiers);
        out = new uint24[](raw.length);
        for (uint256 i; i < raw.length; i++) {
            require(raw[i] != 0 && raw[i] <= type(uint24).max, "FEE_TIERS: out of range");
            out[i] = uint24(raw[i]);
        }
    }

    /// The four tiers the Uniswap v3 BNB Chain factory actually enables, read live at chain id
    /// 56. 2500 is absent on purpose and is not an omission - it is PancakeSwap's.
    function _uniswapBscTiers() private pure returns (uint256[] memory t) {
        t = new uint256[](4);
        t[0] = 100;
        t[1] = 500;
        t[2] = 3000;
        t[3] = 10000;
    }

    /// PancakeSwap v3's BNB Chain ladder, read live at chain id 56. 3000 is absent, and four
    /// of the curated tokenised equities are only reachable on the 2500 that replaces it.
    function _pancakeBscTiers() private pure returns (uint256[] memory t) {
        t = new uint256[](4);
        t[0] = 100;
        t[1] = 500;
        t[2] = 2500;
        t[3] = 10000;
    }
}
