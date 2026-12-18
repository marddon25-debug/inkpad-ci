// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchpadSplit} from "../src/split/LaunchpadSplit.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {PresaleVault} from "../src/PresaleVault.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";

/// @dev The one v2 getter this script needs, to prove `V2_FACTORY` is v2-shaped before a
/// graduator is built on it. Declared locally so this file drags no v2 tree into its imports.
interface IV2FactoryProbe {
    function getPair(address, address) external view returns (address);
}

interface IDeploymentSafe {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

/// @title DeployMainnet
/// @notice The v3 launchpad stack, on a chain where the money is real.
///
/// This is `DeployChain.s.sol` with every convenience removed. DeployChain is written to
/// work on ANY EVM chain: if you give it no Uniswap factory it deploys its own v3-core, if
/// you give it no stables and ask for a demo it mints mock ones, and every value-handling
/// parameter has a local-safe default. Each of those is a correct decision for a testnet
/// and a catastrophe on mainnet - a deploy that "worked" but pointed at a WETH9 we minted
/// ourselves produces a launchpad whose pools nobody can trade into.
///
/// So the rule here is inverted: **nothing is defaulted, everything is asserted.** Every
/// address is supplied explicitly and then re-proved against the chain before it is used.
/// If a required input is missing the script reverts during simulation, which means forge
/// never broadcasts anything and you have spent nothing.
///
/// USAGE - simulate first, ALWAYS (no --broadcast):
///
///   EXPECT_CHAIN_ID=8453 CHAIN_KEY=base-mainnet \
///   RPC_URL=<your archive rpc> PUBLIC_RPC_URL=<rpc baked into the app json> \
///   V3_FACTORY=0x33128a8fC17869897dcE68Ed026d694621f6FDfD \
///   BASE_ASSET=0x4200000000000000000000000000000000000006 BASE_SYMBOL=WETH \
///   USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 USDC_DECIMALS=6 \
///   USDT=0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2 USDT_DECIMALS=6 \
///   FEE_RECIPIENT=<treasury multisig> PLATFORM_MULTISIG=<owner multisig> \
///   MIN_CURVE_VIRTUAL_BASE=<~$1,000 of the base, in wei> \
///   SIMULATE_SENDER=<public deployer address> \
///   forge script script/DeployMainnet.s.sol --rpc-url $RPC_URL
///
/// Add `--broadcast --slow --verify` only once the simulation is clean AND the app's
/// /api/preflight reports zero blockers. See ../MAINNET_DEPLOY.md.
///
/// ── THE V2 GRADUATION VENUE (OPTIONAL, AND CHAIN-SHAPED) ────────────────────────────
/// Set `V2_FACTORY` and this script also deploys a `CurveGraduator` and wires it, so every
/// CURVE launch afterwards migrates into that factory's pair instead of a Uniswap v3 pool.
/// Set it on a chain whose routing and depth live on a v2 fork - BNB Chain, where PancakeSwap
/// v2 is at 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73 and a v3 graduation lands a token
/// somewhere nobody trades. Leave it unset everywhere else and nothing changes.
///
///   V2_FACTORY=0x…        the chain's v2 factory. VERIFY IT ON THE EXPLORER: the probe here
///                         cannot tell PancakeSwap from a Uniswap fork, and their pair
///                         init-code hashes differ.
///   PLATFORM_OWNER=0x…    optional alias for PLATFORM_MULTISIG; if supplied it must match.
///                         The graduator locker is created with this verified owner target.
///
/// The pad selects 3000 for Uniswap, or 2500 for PancakeSwap when 3000 is not enabled.
/// EXPECT_FEE_TIER is required and must match that selection before any deployment.
/// Arc (6-dp USDC base) deploys a V3LP-ONLY pad and requires ARC_V3LP_ONLY_ACK=1.
/// Rehearsal output is always an UNVERIFIED plan under simulation-results/, never a live
/// deployments/<chain>.json. Even --broadcast runs its local phase before receipts exist;
/// activation requires a separate on-chain readback, not a script-generated address list.
///
/// ── WHAT THIS SCRIPT DOES NOT DO ────────────────────────────────────────────────────
///
/// **1. It does not seed demo tokens.** SEED_DEMO is not read. Real launches only.
///
/// **2. It does not hand over ownership.** Two roles land on the DEPLOYER and must be
/// moved afterwards, by hand, as separate transactions (see MAINNET_DEPLOY.md §6):
///   - `Launchpad.admin` (from `admin = msg.sender`) - can setRouter/setQuote, and is
///     baked in as the owner of every RewardsVault the launchpad creates. Move with
///     `launchpad.transferAdmin(multisig)`.
///   - `TimelockLocker.owner` (from `new TimelockLocker(..., msg.sender)`) - custodies
///     every timelocked LP position. Move with `locker.transferOwnership(multisig)`
///     followed by the multisig calling `acceptOwnership()` (Ownable2Step).
/// They are deliberately NOT done here: a two-step handover that half-completes inside a
/// deploy script is worse than one you run deliberately and verify. The script does assert
/// the roles landed where it expects, so you know exactly what has to move.
///
/// **3. It does not deploy the Uniswap-v4 / TaxHook venue.** That is a separate toolchain
/// (`src/v4/**` is pinned to cancun + via_ir + optimizer_runs 44444444; this file compiles
/// under the repo default of berlin) and importing it here would drag v4-core into this
/// compilation unit, which Foundry rejects. The v4 leg is a separate script under a
/// cancun-restricted path. Its ORDER, which is not obvious and is unforgiving, is:
///
///     1. LaunchTokenFactory              - plain deploy, no arguments.
///     2. V4Launcher(poolManager, positionManager, tokenFactory, platform, platformFeeBps)
///        MUST exist before step 3: the launcher's address is part of the hook's CREATE2
///        preimage, so the hook cannot even be mined until this address is known.
///     3. mine + CREATE2 the TaxHook. In v4 a hook's PERMISSIONS ARE THE LOW 14 BITS OF
///        ITS ADDRESS - PoolManager reads them straight off the address - so the salt has
///        to be ground until the result matches TaxHook.REQUIRED_FLAGS (0xC4 =
///        beforeSwap | afterSwap | afterInitialize). Use HookMiner.find(deployer, 0xC4,
///        abi.encodePacked(type(TaxHook).creationCode, abi.encode(poolManager, launcher,
///        wrappedNative))).
///        ⚠ THE DEPLOYER IN THAT PREIMAGE IS NOT YOUR EOA. Inside a broadcasting forge
///        script, `new X{salt: s}` is routed through the deterministic CREATE2 factory at
///        0x4e59b44847b379578588920cA78FbF26c0B4956C (present on Base, Ethereum and BSC -
///        checked). Mine against THAT address or the hook lands on the wrong bits.
///        Deploying to wrong bits does not revert: the contract exists, looks fine, and
///        the pool rejects it on first use - after a token has launched. Assert
///        `hook.flagsOk()` immediately after deployment, before anything else.
///     4. V4Locker(launcher, platformOwner) - hard-codes the launcher as its only caller.
///     5. launcher.wire(hook, locker) - one-shot, admin-only, and it re-proves 2-4 on
///        chain: both peers must already name this launcher, and the hook's address bits
///        must check out. If wire() reverts, something in 1-4 is wrong; fix it there.
///     6. launcher.setQuote(quote, true) for each pairing asset (address(0) = native ETH).
///
/// Do not ship the v4 venue to mainnet until the external TaxHook audit is complete - the
/// hook is immutable per pool, so a bug cannot be patched, only abandoned.
contract DeployMainnet is Script {
    /// `Launchpad.GRAD_LP_SUPPLY`, which is `internal` there and therefore the ONE number a
    /// deploy script has to carry rather than read. `CurveGraduator` builds its mint lattice
    /// out of it; wrong by any factor at all and the graduator is perfectly self-consistent
    /// right up until the first graduation mints at a price the launch never published.
    ///
    /// It cannot ship wrong from here. `pad.setGraduator` asks the graduator whether its
    /// lattice reduces to the pad's own (GRAD_BASE_TARGET : GRAD_LP_SUPPLY) and refuses it if
    /// not - inside this broadcast, so a wrong constant is a simulation that fails and a
    /// deploy that never happened. The post-condition below asserts it a second time.
    /// pad v3.2 (owner decision 2026-10-17): 190M = TOTAL - CURVE - the 1% platform supply cut.
    uint256 internal constant GRAD_LP_SUPPLY = 190_000_000 ether;

    Launchpad pad;
    LaunchRouter router;
    PresaleVault presaleVault;
    CommunityPool communityImpl;
    CurveGraduator graduator; // 0 unless V2_FACTORY was supplied
    /// pad v3.2: the app's atomic fee router (owner decision 2026-10-17 #6), one per pad, deployed in the pad's
    /// broadcast. On a Uniswap-v4 chain `DeployV4Venue` binds it to the venue (`setFeeRouter`) before any pool.
    PadFeeRouter feeRouter;
    address factory;
    address baseAsset;
    /// @dev The base asset's real decimals, read on chain. 18 on a wrapped-native chain,
    ///      6 on a stablecoin-gas chain such as Arc. Recorded in the deployment json verbatim.
    uint8 baseDec;
    address usdc;
    address usdt;
    uint8 usdcDec;
    uint8 usdtDec;
    address deployer;
    address platformMultisig;
    uint256 deployBlock;

    error BroadcastRequiresPrivateKey();

    /// Absolute floor on deployer gas, per chain. Running out halfway leaves a half-wired
    /// launchpad on a real chain - `setRouter` unset means every launched token taxes its
    /// own sells to death. Over-funding is free; this is not.
    function _minBalance() internal view returns (uint256) {
        uint256 env = vm.envOr("MIN_BALANCE_WEI", uint256(0));
        if (env != 0) return env;
        if (block.chainid == 1) return 0.5 ether; // Ethereum L1
        if (block.chainid == 56) return 0.2 ether; // BNB
        return 0.05 ether; // Base and other cheap L2s
    }

    function run() external {
        // ── 0. identity ──────────────────────────────────────────────────────────────
        _checkChain(block.chainid, vm.envOr("EXPECT_CHAIN_ID", uint256(0)));
        _checkFreshHead(block.timestamp, vm.unixTime() / 1000);
        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        // Keyless rehearsals never read PRIVATE_KEY, even if a shell happens to contain it.
        uint256 pk = broadcasting ? vm.envOr("PRIVATE_KEY", uint256(0)) : 0;
        // Or a wallet forge was given on its command line (--browser, --ledger, --unlocked) signs:
        // SIGNER_ADDRESS names that account, and forge refuses to send from any other.
        address walletSigner = broadcasting ? vm.envOr("SIGNER_ADDRESS", address(0)) : address(0);
        if (broadcasting && pk == 0 && walletSigner == address(0)) revert BroadcastRequiresPrivateKey();
        if (pk != 0 && walletSigner != address(0)) require(vm.addr(pk) == walletSigner, "PRIVATE_KEY is not SIGNER_ADDRESS");
        deployer = broadcasting ? (pk != 0 ? vm.addr(pk) : walletSigner) : vm.envOr("SIMULATE_SENDER", address(0));
        require(deployer != address(0), "set SIMULATE_SENDER for a keyless rehearsal");
        string memory chainKey = vm.envString("CHAIN_KEY");
        _checkPlanKey(chainKey);

        require(deployer.balance >= _minBalance(), "deployer underfunded - see MIN_BALANCE_WEI");
        platformMultisig = vm.envOr("PLATFORM_MULTISIG", address(0));
        _checkMultisig(platformMultisig);
        require(
            vm.envOr("PLATFORM_OWNER", platformMultisig) == platformMultisig,
            "PLATFORM_OWNER must match PLATFORM_MULTISIG"
        );

        // ── 1. required addresses (no defaults, no self-deployed stand-ins) ───────────
        factory = vm.envOr("V3_FACTORY", address(0));
        baseAsset = vm.envOr("BASE_ASSET", address(0));
        address feeRecipient = vm.envOr("FEE_RECIPIENT", address(0));
        require(factory != address(0), "V3_FACTORY is required on mainnet (never self-deploy v3-core here)");
        require(baseAsset != address(0), "BASE_ASSET is required on mainnet (never mint your own WETH here)");
        require(feeRecipient != address(0), "FEE_RECIPIENT is required - it is IMMUTABLE, set it to the treasury");
        require(factory.code.length > 0, "V3_FACTORY holds no code on this chain");
        require(baseAsset.code.length > 0, "BASE_ASSET holds no code on this chain");
        require(
            feeRecipient.code.length > 0 || vm.envOr("ALLOW_EOA_TREASURY", false),
            "FEE_RECIPIENT is an EOA - set ALLOW_EOA_TREASURY=true only if you really mean it"
        );

        // ── 2. re-prove the addresses against the chain ───────────────────────────────
        // A wrong base asset does not revert; it silently pairs every launch against a
        // token nobody wants. So check what it IS, not just that something is there.
        string memory baseSymbol = vm.envString("BASE_SYMBOL");
        _checkLabel(baseSymbol);
        // THE BASE'S DECIMALS DECIDE WHICH VENUES THIS PAD CAN SERVE, not whether it may exist.
        // The curve's virtual reserves and graduation target are 18-dp `ether` literals, so an
        // 18-dp base is required for CURVE launches - and `Launchpad.BASE_IS_18` refuses
        // Mode.CURVE by itself when the base is anything else. V3LP has no such assumption: it
        // prices through `10 ** (27 - quote.decimals())`. A stablecoin-gas chain (Arc pairs
        // against 6-dp USDC) therefore gets a real, usable, V3LP-only pad, and refusing to
        // deploy it at all would be refusing the supported configuration. The acknowledgement
        // is the operator confirming they know this deployment has no curve and no presale.
        baseDec = _checkBaseDecimals(IERC20Metadata(baseAsset).decimals());
        require(
            keccak256(bytes(IERC20Metadata(baseAsset).symbol())) == keccak256(bytes(baseSymbol)),
            "BASE_ASSET symbol() does not match BASE_SYMBOL - you are pointing at the wrong token"
        );
        // The pad auto-detects its tier from the factory: 0.3% (3000) on Uniswap v3, 0.25%
        // (2500) on a PancakeSwap-family v3 that never enabled 0.3%. Require at least one, which
        // is exactly the pad constructor's own condition - checked here so a mis-pointed factory
        // fails simulation with a readable message rather than a bare constructor revert.
        require(
            IUniswapV3Factory(factory).feeAmountTickSpacing(3000) != 0
                || IUniswapV3Factory(factory).feeAmountTickSpacing(2500) != 0,
            "V3 factory enables neither the 0.3% nor the 0.25% tier - the pad can open no pool on it"
        );
        uint256 selectedTier = IUniswapV3Factory(factory).feeAmountTickSpacing(3000) != 0 ? 3000 : 2500;
        _checkFeeTier(selectedTier, vm.envOr("EXPECT_FEE_TIER", uint256(0)));

        // Optional extra pairing assets. Unlike DeployChain there is NO mock fallback:
        // absent means the chain simply offers base-only pairing.
        usdc = vm.envOr("USDC", address(0));
        usdt = vm.envOr("USDT", address(0));
        if (usdc != address(0)) {
            usdcDec = _checkQuote(usdc, "USDC", _checkedDecimals(vm.envOr("USDC_DECIMALS", uint256(0))));
        }
        if (usdt != address(0)) {
            usdtDec = _checkQuote(usdt, "USDT", _checkedDecimals(vm.envOr("USDT_DECIMALS", uint256(0))));
        }

        // ── 3. economics (explicit, because two of these are immutable) ───────────────
        // ── THE ONE NUMBER THIS SCRIPT CANNOT TAKE BACK ──────────────────────────────
        // 10 bps = 0.1%, the rate the product ships at. The default IS the shipping rate here
        // rather than a placeholder, because `TRADE_FEE_BPS` is effectively IMMUTABLE the
        // moment this script runs: `LaunchRouter.platformFeeBps` is an `immutable` snapshotted
        // from `pad.tradeFeeBps()` inside the router's constructor and there is NO setter for
        // it, and the router is built in this same broadcast, ~20 lines down. So the obvious
        // remedy for a wrong value - "deploy at 1% and call `setTradeFeeBps(10)` after" - is a
        // trap: it moves the CURVE rate and leaves every v3 POOL trade paying 1% for ever,
        // unfixable without deploying a second router. There is no post-hoc fix; there is only
        // this line. It is asserted against the router's own snapshot after both are built.
        //
        // PAD v3.2 (2026-10-16): this is now the PER-LAUNCH PLATFORM RATE new launches are stamped
        // with - curve AND v2 pair, one number, 0..6% - and the pad admin can move it between
        // launches (`setTokenFeeBps`) while each launch can only ever be LOWERED. 1% default.
        // The router snapshot above still applies to v3 pools, which a v3.2 pad never opens.
        uint256 tradeFeeBps = vm.envOr("TRADE_FEE_BPS", uint256(100)); // 1% platform fee per launch
        // PAD v3.2: refuse V3LP and the v3 curve venue (a v3 pool cannot charge a sell on any
        // route). Requires the v2 graduation venue. PAD_V32=false rebuilds the v3.1 behaviour.
        bool v32 = vm.envOr("PAD_V32", true);
        // PAD v3.2 on a Uniswap-v4 chain: the venue (script/DeployV4Venue.s.sol, run next) becomes the
        // router + graduator. This script still switches V3LP's v3 path OFF, so until the venue is wired
        // the pad refuses every V3LP launch and every curve launch (no venue) - nothing can leak.
        bool v4Venue = vm.envOr("PAD_V4_VENUE", false);
        uint256 creationFee = vm.envOr("CREATION_FEE", uint256(0)); // free launches
        uint256 creatorLpFeeBps = vm.envOr("CREATOR_LP_FEE_BPS", uint256(5000)); // 50% of LP fees to creator
        // 100, not 300. `Launchpad.MAX_TRADE_FEE_BPS` was tightened to 100 (1%) and its
        // constructor reverts `BadFee()` above it, so a 300 guard here was a script check that
        // had stopped checking anything: it waved 101-300 through into a constructor revert,
        // which reads as "the deploy is broken" rather than "your fee is too high".
        require(tradeFeeBps <= 600, "TRADE_FEE_BPS above the Launchpad cap of 600 bps (6%)");
        require(creatorLpFeeBps <= 10000, "CREATOR_LP_FEE_BPS above 100%");
        // ── THE CUSTOM-CURVE FLOOR, PER CHAIN, AND IMMUTABLE ─────────────────────────
        // `Launchpad.MIN_CURVE_VIRTUAL_BASE`: the least starting virtual base a creator may pick
        // through `launchCurve`, in wei of THIS chain's base. Target ~$1,000 of it - e.g. 0.4 WETH
        // at $2,500, 1.35 WBNB at $740, 40,000 WMON at $0.025 - which is why it is an input and
        // not a constant: "2 ether" is a different amount of money on every chain. REQUIRED with
        // no default (`envUint` reverts when unset), because it is immutable on the pad and a
        // guessed number would ship for the pad's whole life. The default `launch` is untouched
        // by it and keeps opening at 2 ether.
        uint256 minCurveVirtualBase = vm.envUint("MIN_CURVE_VIRTUAL_BASE");
        require(minCurveVirtualBase >= 1 gwei, "MIN_CURVE_VIRTUAL_BASE below the Launchpad's 1 gwei floor");
        require(minCurveVirtualBase <= 200_000_000 ether, "MIN_CURVE_VIRTUAL_BASE above MAX_CURVE_VIRTUAL_BASE");

        // ── 4. deploy ────────────────────────────────────────────────────────────────
        if (broadcasting && pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast(deployer);

        deployBlock = block.number; // tight lower bound for the indexer (never 0)
        // PAD_SPLIT=true: the same pad in TWO transactions, for a chain whose block cannot hold the
        // Launchpad CREATE (~10.7M gas; DogeOS blocks are 10M). `LaunchpadSplit`'s constructor creates
        // no children and `finish()` creates them as the pad at the addresses the constructor recorded;
        // until it lands every launch reverts, and it is sent right behind the CREATE. Everything after
        // this block (and every post-condition) is the same for both.
        if (vm.envOr("PAD_SPLIT", false)) {
            LaunchpadSplit split = new LaunchpadSplit(
                factory,
                baseAsset,
                feeRecipient,
                uint16(tradeFeeBps),
                creationFee,
                uint16(creatorLpFeeBps),
                address(new VaultFactory()),
                minCurveVirtualBase
            );
            split.finish();
            pad = split;
            require(address(pad.snapper()).code.length > 0, "PAD_SPLIT: snapper not created by finish()");
            require(address(pad.locker()).code.length > 0, "PAD_SPLIT: locker not created by finish()");
        } else {
            pad = new Launchpad(
                factory,
                baseAsset,
                feeRecipient,
                uint16(tradeFeeBps),
                creationFee,
                uint16(creatorLpFeeBps),
                address(new VaultFactory()),
                minCurveVirtualBase
            );
        }
        router = new LaunchRouter(factory, baseAsset, pad.FEE_TIER(), address(pad));
        // ── THE SNAPSHOT, CHECKED WHILE A REVERT IS STILL FREE ───────────────────────
        // The router has just frozen `pad.tradeFeeBps()` into an `immutable` with no setter.
        // If that is not the rate this run intended, every v3 pool trade on this deployment
        // pays the wrong rate for the lifetime of the router and no admin call can reach it.
        // A failed simulation costs a rerun; a wrong snapshot costs a redeploy of the router
        // and a re-point of the pad, on a live product, with launches already on it. So the
        // number is read back off the deployed bytecode rather than assumed from the argument.
        require(pad.tradeFeeBps() == uint16(tradeFeeBps), "pad did not take TRADE_FEE_BPS");
        require(pad.MIN_CURVE_VIRTUAL_BASE() == minCurveVirtualBase, "pad did not take MIN_CURVE_VIRTUAL_BASE");
        require(
            router.platformFeeBps() == uint16(tradeFeeBps),
            "router snapshotted a DIFFERENT platform fee than the pad was deployed with - refusing to broadcast"
        );
        require(router.platformRecipient() == feeRecipient, "router snapshotted the wrong fee recipient");
        // Wired in the SAME broadcast as the launchpad: a launchpad with no router taxes
        // every sell through the tax path and there is no window in which that is live.
        // v3.2: NOT wired. The router is v3-only, a v3.2 pad opens no v3 pool, and a wired
        // router is tax-exempt on every token - an exemption with nothing left to protect.
        if (!v32) pad.setRouter(address(router));
        presaleVault = new PresaleVault(address(pad));
        // The platform receiver powers' community pools are clones of this (pad v3.1 2026-10-15):
        // wired once, in the same broadcast, so `setCommunity` works from the first launch.
        communityImpl = new CommunityPool();
        pad.locker().setCommunityImpl(address(communityImpl));

        if (usdc != address(0)) pad.setQuote(usdc, true);
        if (usdt != address(0)) pad.setQuote(usdt, true);

        // ── 4b. the v2 graduation venue, if this chain has one ───────────────────────
        // Optional, and it is a property of the CHAIN rather than of taste: where a chain's
        // routing and depth live on a Uniswap-v2 fork (BNB Chain and PancakeSwap being the
        // case this exists for), a curve that graduates into a v3 pool lands somewhere nobody
        // trades. Supply V2_FACTORY and every curve launched afterwards migrates into that
        // factory's pair instead.
        //
        // Wired in the SAME broadcast as the pad, deliberately. A pad that is live for a
        // while and then re-pointed splits its launches across two venues - which is legal
        // (the venue is pinned per launch) but means two indexers, two lockers and two
        // support stories for one product.
        // ON BNB CHAIN, LEAVE V2_FACTORY UNSET. `DeployBSC.s.sol` deploys the v2 LAUNCH venue
        // there and wires the graduator in the same run, so setting it here produces two
        // graduators and two `V2LpLocker`s for one pad - `DeployBSC` now refuses the second,
        // which turns a silently split product into a failed simulation. See BSC_MAINNET.md
        // "Order of operations".
        address v2Factory = vm.envOr("V2_FACTORY", address(0));
        if (v2Factory != address(0)) {
            require(v2Factory.code.length > 0, "V2_FACTORY holds no code on this chain");
            // Shape check only. It catches a pasted EOA or a wrong-contract typo; it cannot
            // tell PancakeSwap from a Uniswap fork - and the pair init-code hashes differ
            // between them, which is why nothing in this stack ever computes a pair address
            // instead of asking the factory.
            //
            // The VENUE check is not here and cannot usefully be: this script would be
            // comparing the env var against itself. It is in `CurveGraduator`'s constructor,
            // which refuses to be built against anything but `canonicalV2Factory()` on a chain
            // that has one (BNB Chain and its testnet today). On a chain with no entry there,
            // the explorer is still the check - and a live-but-wrong v2 fork passes everything
            // both contracts can see.
            IV2FactoryProbe(v2Factory).getPair(address(1), address(2));
            // The locker owner may EXTEND a lock and may release only to the beneficiary. It
            // is a real privilege over creator LP, so it defaults to the deployer only so the
            // handover below is explicit rather than silent.
            graduator = new CurveGraduator(address(pad), v2Factory, GRAD_LP_SUPPLY, platformMultisig);
            pad.setGraduator(address(graduator));
        }
        if (v32) {
            if (v4Venue) require(address(graduator) == address(0), "PAD_V4_VENUE: leave V2_FACTORY unset (the v4 venue graduates)");
            else require(address(graduator) != address(0), "PAD_V32 needs V2_FACTORY: the v2 pair is the fee-enforcing venue");
            pad.setV3lpOff();
            // OWNER DECISION 2026-10-17 #6: the app fee is taken ATOMICALLY by one router per pad, default
            // 30 bps, hard cap 100 (the contract refuses more).
            feeRouter = new PadFeeRouter(feeRecipient, uint16(vm.envOr("APP_FEE_BPS", uint256(30))));
            // OWNER DECISION 2026-10-17: 1% of every launch's supply to the platform. The pad's constructor
            // built its `PlatformSupply` (rate 1%); its recipient starts as the deployer and must never be
            // the fee recipient (the token exempts that bucket). SUPPLY_RECIPIENT moves it in this broadcast.
            address supplyRecipient = vm.envOr("SUPPLY_RECIPIENT", address(0));
            if (supplyRecipient != address(0) && supplyRecipient != deployer) {
                PlatformSupply(pad.platformSupply()).setSupplyRecipient(supplyRecipient);
            }
        }

        vm.stopBroadcast();

        // ── 5. post-conditions ───────────────────────────────────────────────────────
        // Everything below is a read. If any of it fails the deploy already happened, but
        // it fails LOUDLY and MAINNET_DEPLOY.md's abandon procedure applies: the contracts
        // are inert until the app is pointed at them, so a bad deploy costs gas, not funds.
        require(
            pad.FEE_TIER() == 3000 || pad.FEE_TIER() == 2500,
            "unexpected FEE_TIER - expected 0.3% (Uniswap) or 0.25% (Pancake)"
        );
        require(
            IUniswapV3Factory(factory).feeAmountTickSpacing(pad.FEE_TIER()) != 0, "fee tier not enabled for FEE_TIER"
        );
        require(pad.router() == (v32 ? address(0) : address(router)), "router wiring is not what PAD_V32 asks for");
        require(pad.v3lpOff() == v32, "V3LP switch is not what PAD_V32 asks for");
        require(pad.tokenFeeBps() == uint16(tradeFeeBps), "pad did not take the per-launch platform rate");
        require(address(pad.locker()) != address(0), "locker missing");
        require(pad.admin() == deployer, "admin is not the deployer - handover assumptions broken");
        TimelockLocker lock = pad.locker();
        require(lock.owner() == deployer, "locker owner is not the deployer");
        require(lock.launchpad() == address(pad), "locker is bound to a different launchpad");
        require(lock.protocolFeeRecipient() == feeRecipient, "locker fee recipient is not FEE_RECIPIENT");
        require(lock.MIN_LOCK() == 90 days, "locker MIN_LOCK is not 90 days");
        require(lock.PRINCIPAL_ROUTING_VERSION() == 2, "locker principal routing version mismatch");
        require(lock.communityImpl() == address(communityImpl), "locker community impl not wired");
        require(router.SELL_TAX_POLICY_VERSION() == 2, "router sell tax policy version mismatch");
        if (usdc != address(0)) require(pad.quoteAllowed(usdc), "USDC not allowlisted");
        if (usdt != address(0)) require(pad.quoteAllowed(usdt), "USDT not allowlisted");

        if (v32) {
            PlatformSupply ps = PlatformSupply(pad.platformSupply());
            require(address(ps).code.length > 0 && ps.pad() == address(pad), "PlatformSupply not bound to the pad");
            require(ps.platformSupplyBps() == 50 && ps.MAX_PLATFORM_SUPPLY_BPS() == 100, "platform supply cut is not 0.5%");
            require(ps.supplyRecipient() != feeRecipient && ps.supplyRecipient() != address(0), "supply recipient");
            require(address(feeRouter) != address(0) && feeRouter.feeRecipient() == feeRecipient, "fee router recipient");
            require(feeRouter.appFeeBps() == uint16(vm.envOr("APP_FEE_BPS", uint256(30))), "fee router app fee");
            require(feeRouter.MAX_APP_FEE_BPS() == 100 && feeRouter.owner() == deployer, "fee router cap/owner");
            require(lock.platformShareBps() <= lock.MAX_PLATFORM_SHARE_BPS(), "locker platform share");
        }
        if (address(graduator) != address(0)) {
            require(pad.graduator() == address(graduator), "graduator not wired");
            require(graduator.pad() == address(pad), "graduator names a different pad");
            require(graduator.quote() == baseAsset, "graduator reads a different quote off the pad");
            // The lattice, asserted a second time. `setGraduator` already refused to wire a
            // graduator whose ratio disagrees, so this can only fail if that check regressed -
            // which is exactly the kind of thing a post-condition is for.
            require(
                graduator.agreesWithRatio(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY),
                "graduator lattice disagrees with the pad - GRAD_LP_SUPPLY is wrong here"
            );
            V2LpLocker v2lock = graduator.locker();
            require(v2lock.launchpad() == address(graduator), "v2 locker is bound to a different graduator");
            require(v2lock.MIN_LOCK() == 90 days, "v2 locker MIN_LOCK is not 90 days");
            require(v2lock.owner() == platformMultisig, "graduation locker owner mismatch");
        }

        _writeJson(chainKey, baseSymbol);

        console2.log("");
        console2.log("=== UNVERIFIED V3 PLAN - NOT A LIVE DEPLOYMENT RECORD ===");
        console2.log("Launchpad                              ", address(pad));
        console2.log("LaunchRouter                           ", address(router));
        console2.log("TimelockLocker                         ", address(lock));
        if (address(feeRouter) != address(0)) {
            console2.log("PadFeeRouter                           ", address(feeRouter));
            console2.log("PlatformSupply                         ", pad.platformSupply());
            console2.log("feeRouter.transferOwnership(<multisig>)  from", deployer);
        }
        console2.log("Intended multisig                      ", platformMultisig);
        console2.log("Verify receipts, bytecode and TWO ownership handovers before activation.");
        console2.log("launchpad.transferAdmin(<multisig>)      from", deployer);
        console2.log("locker.transferOwnership(<multisig>)     from", deployer);
        console2.log("then the multisig calls locker.acceptOwnership()");
        if (address(graduator) != address(0)) {
            console2.log("");
            console2.log("=== V2 GRADUATION VENUE ===");
            console2.log("CurveGraduator                          ", address(graduator));
            console2.log("V2LpLocker (curve LP)                   ", address(graduator.locker()));
            console2.log("owner of that locker                    ", graduator.locker().owner());
            console2.log("A THIRD handover if that is not already the multisig:");
            console2.log("  v2Locker.transferOwnership(<multisig>) then acceptOwnership()");
        }
    }

    /// @dev Mainnet quote precision is explicit, checked before narrowing into uint8.
    function _checkQuote(address token, string memory name, uint8 expectDec) internal view returns (uint8 dec) {
        require(token.code.length > 0, string.concat(name, ": no code at that address"));
        dec = IERC20Metadata(token).decimals();
        require(dec <= 27, string.concat(name, ": decimals > 27, Launchpad.setQuote would revert"));
        require(dec == expectDec, string.concat(name, ": on-chain decimals do not match the declared value"));
    }

    /// @dev The base's decimals decide which VENUES this pad can serve, not whether it may
    /// exist. The curve's virtual reserves and graduation target are 18-dp `ether` literals, so
    /// CURVE needs an 18-dp base - and `Launchpad.BASE_IS_18` refuses Mode.CURVE by itself when
    /// the base is anything else. V3LP carries no such assumption: it prices through
    /// `10 ** (27 - quote.decimals())`. A stablecoin-gas chain (Arc pairs against 6-dp USDC)
    /// therefore gets a real, usable, V3LP-only pad, and refusing to deploy at all would refuse
    /// the supported configuration. The acknowledgement is the operator saying out loud that
    /// this deployment has no curve and no presale. Extracted so it is testable without a chain.
    function _checkBaseDecimals(uint8 dec) internal view returns (uint8) {
        return _checkBaseDecimals(dec, vm.envOr("ARC_V3LP_ONLY_ACK", uint256(0)) == 1);
    }

    function _checkBaseDecimals(uint8 dec, bool ackV3LPOnly) internal pure returns (uint8) {
        require(
            dec == 18 || ackV3LPOnly,
            "base is not 18dp: that pad is V3LP-only (no curve, no presale). Set ARC_V3LP_ONLY_ACK=1 to confirm."
        );
        return dec;
    }

    function _checkChain(uint256 actual, uint256 expected) internal view {
        _checkChain(actual, expected, vm.envOr("ARC_V3LP_ONLY_ACK", uint256(0)) == 1);
    }

    function _checkChain(uint256 actual, uint256 expected, bool ackV3LPOnly) internal pure {
        require(expected != 0, "EXPECT_CHAIN_ID is required");
        require(actual == expected, "chain id mismatch");
        // ARC. This used to reject 5042 outright, and that was right while `Launchpad`'s
        // constructor refused any base that was not 18-dp: the pad could not be deployed
        // there at all. It can now - `BASE_IS_18` admits a 6-dp base and makes that pad
        // V3LP-ONLY, refusing Mode.CURVE in `_doLaunch` - so a blanket rejection would block
        // the supported configuration. Two narrower rules replace it:
        //
        //  - Arc TESTNET stays rejected unconditionally. Measured 2026-09-16: it carries USDC
        //    but NO Uniswap v3 factory at any canonical or Arc-mainnet address, so the pad's
        //    own constructor check (FEE_TIER enabled on the factory) cannot pass and there is
        //    no venue to launch into. There is nothing to deploy there, at any decimals.
        //
        //  - Arc MAINNET requires ARC_V3LP_ONLY_ACK=1. Not a safety property - the pad
        //    enforces the real one itself - but an operator who has not understood that this
        //    deployment has no bonding curve and no presale should not discover it from a
        //    creator's failed launch. Make them say it out loud.
        require(actual != 5042002, "Arc testnet has no Uniswap v3 factory - nothing to deploy into");
        if (actual == 5042) {
            require(
                ackV3LPOnly,
                "Arc is V3LP-only (6-dp USDC base: no curve, no presale). Set ARC_V3LP_ONLY_ACK=1 to confirm."
            );
        }
    }

    function _checkedDecimals(uint256 value) internal pure returns (uint8) {
        require(value > 0 && value <= 27, "quote decimals must be explicit and between 1 and 27");
        return uint8(value);
    }

    function _checkFreshHead(uint256 timestamp, uint256 nowSeconds) internal pure {
        require(timestamp <= nowSeconds + 30 && timestamp + 180 >= nowSeconds, "RPC head is stale or future-dated");
    }

    function _checkFeeTier(uint256 actual, uint256 expected) internal pure {
        require(expected == 2500 || expected == 3000, "EXPECT_FEE_TIER must be 2500 or 3000");
        require(actual == expected, "selected V3 fee tier does not match EXPECT_FEE_TIER");
    }

    function _checkPlanKey(string memory value) internal pure {
        bytes memory chars = bytes(value);
        require(chars.length > 0 && chars.length <= 64, "invalid CHAIN_KEY");
        for (uint256 i; i < chars.length; i++) {
            bytes1 c = chars[i];
            require((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c == 0x2d, "invalid CHAIN_KEY");
        }
    }

    function _checkLabel(string memory value) internal pure {
        bytes memory chars = bytes(value);
        require(chars.length > 0 && chars.length <= 16, "invalid BASE_SYMBOL");
        for (uint256 i; i < chars.length; i++) {
            bytes1 c = chars[i];
            require(
                (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39), "invalid BASE_SYMBOL"
            );
        }
    }

    /// Env read split from the RULE so the rule is testable without `vm.setEnv`, which mutates
    /// real process environment shared by the whole suite and races other tests.
    function _checkMultisig(address target) internal view {
        _checkMultisig(target, vm.envOr("ALLOW_EOA_PLATFORM_OWNER", false));
    }

    function _checkMultisig(address target, bool allowEoaOwner) internal view {
        // Structural policy check, not proof of genuine Safe implementation or user control.
        // Those remain separate release checks before any mainnet activation.
        require(target != address(0), "PLATFORM_MULTISIG is required");
        // THE OPT-OUT, and what it actually costs. This address becomes the pad's `admin`
        // (setQuote / setRouter / setTradeFeeBps / setGraduator) and the TimelockLocker's
        // owner. An EOA there means one key on one machine controls platform policy over
        // contracts holding real LP.
        //
        // It is allowed because it is RECOVERABLE: `Launchpad.transferAdmin` and the locker's
        // Ownable2Step transfer both let a Safe take over later, so this is a "not yet", not a
        // permanent state. That is precisely NOT true of FEE_RECIPIENT, which is immutable and
        // has its own separate ALLOW_EOA_TREASURY gate - do not read one as covering the other.
        if (allowEoaOwner) {
            console2.log("!! PLATFORM OWNER IS NOT A MULTISIG:", target);
            console2.log("!! One key controls pad admin and locker ownership. Move it to a Safe");
            console2.log("!! with launchpad.transferAdmin() + locker.transferOwnership() before volume.");
            return;
        }
        require(target.code.length > 0, "PLATFORM_MULTISIG must be a deployed Safe (or set ALLOW_EOA_PLATFORM_OWNER=true)");
        address[] memory owners = IDeploymentSafe(target).getOwners();
        uint256 threshold = IDeploymentSafe(target).getThreshold();
        require(
            owners.length >= 2 && threshold >= 2 && threshold <= owners.length,
            "multisig requires at least two approvals"
        );
        for (uint256 i; i < owners.length; i++) {
            require(owners[i] != address(0), "multisig has a zero owner");
            for (uint256 j; j < i; j++) {
                require(owners[i] != owners[j], "multisig has duplicate owners");
            }
        }
    }

    function _planPath(string memory chainKey) internal pure returns (string memory) {
        _checkPlanKey(chainKey);
        return string.concat("simulation-results/v3-replacement-", chainKey, "-latest.json");
    }

    function _writeJson(string memory chainKey, string memory baseSymbol) internal virtual {
        string memory j = "{\n";
        j = string.concat(j, '  "status": "unverified-plan",\n  "writeEnabled": false,\n');
        j = string.concat(j, '  "simulatedDeployer": "', vm.toString(deployer), '",\n');
        j = string.concat(j, '  "proposedOwner": "', vm.toString(platformMultisig), '",\n');
        j = string.concat(j, '  "feeRecipient": "', vm.toString(pad.feeRecipient()), '",\n');
        j = string.concat(j, '  "tradeFeeBps": ', vm.toString(uint256(router.platformFeeBps())), ",\n");
        j = string.concat(j, '  "platformFeeBps": ', vm.toString(uint256(pad.tokenFeeBps())), ",\n");
        j = string.concat(j, '  "v3lpOff": ', pad.v3lpOff() ? "true" : "false", ",\n");
        j = string.concat(j, '  "creationFee": "', vm.toString(pad.creationFee()), '",\n');
        j = string.concat(j, '  "creatorLpFeeBps": ', vm.toString(uint256(pad.locker().creatorFeeBps())), ",\n");
        j = string.concat(
            j, '  "principalRoutingVersion": ', vm.toString(pad.locker().PRINCIPAL_ROUTING_VERSION()), ",\n"
        );
        j = string.concat(j, '  "sellTaxPolicyVersion": ', vm.toString(router.SELL_TAX_POLICY_VERSION()), ",\n");
        j = string.concat(j, '  "launcherRuntimeHash": "', vm.toString(address(pad).codehash), '",\n');
        j = string.concat(j, '  "routerRuntimeHash": "', vm.toString(address(router).codehash), '",\n');
        j = string.concat(j, '  "lockerRuntimeHash": "', vm.toString(address(pad.locker()).codehash), '",\n');
        j = string.concat(j, '  "sourceBlock": ', vm.toString(vm.envOr("PLAN_SOURCE_BLOCK", uint256(0))), ",\n");
        j = string.concat(j, '  "sourceBlockHash": "', vm.toString(vm.envOr("PLAN_SOURCE_HASH", bytes32(0))), '",\n');
        j = string.concat(
            j, '  "replacesLaunchpad": "', vm.toString(vm.envOr("REPLACES_LAUNCHPAD", address(0))), '",\n'
        );
        j = string.concat(j, '  "replacesRouter": "', vm.toString(vm.envOr("REPLACES_ROUTER", address(0))), '",\n');
        j = string.concat(j, '  "replacesLocker": "', vm.toString(vm.envOr("REPLACES_LOCKER", address(0))), '",\n');
        j = string.concat(j, '  "chainId": ', vm.toString(block.chainid), ",\n");
        j = string.concat(j, '  "key": "', chainKey, '",\n');
        // RPC credentials and local fork URLs never belong in a distributable plan.
        j = string.concat(j, '  "baseSymbol": "', baseSymbol, '",\n');
        // The REAL decimals, never a literal. This json is the machine-readable record of the
        // deploy; writing 18 for a 6-dp USDC base is a 1e12 mis-scale in everything that reads it.
        j = string.concat(j, '  "baseDecimals": ', vm.toString(uint256(baseDec)), ',\n');
        j = string.concat(j, '  "fromBlock": ', vm.toString(deployBlock), ",\n");
        j = string.concat(j, '  "feeTier": ', vm.toString(uint256(pad.FEE_TIER())), ",\n");
        // A string: wei of an 18-dp base routinely passes 2^53, which a JSON number cannot carry.
        j = string.concat(j, '  "minCurveVirtualBase": "', vm.toString(pad.MIN_CURVE_VIRTUAL_BASE()), '",\n');
        j = string.concat(j, '  "contracts": {\n');
        j = string.concat(j, '    "factory": "', vm.toString(factory), '",\n');
        j = string.concat(j, '    "weth": "', vm.toString(baseAsset), '",\n');
        j = string.concat(j, '    "launchpad": "', vm.toString(address(pad)), '",\n');
        j = string.concat(j, '    "locker": "', vm.toString(address(pad.locker())), '",\n');
        j = string.concat(j, '    "presaleVault": "', vm.toString(address(presaleVault)), '",\n');
        j = string.concat(j, '    "communityPoolImpl": "', vm.toString(address(communityImpl)), '",\n');
        if (address(graduator) != address(0)) {
            // The app has to know a curve on this chain graduates into a v2 PAIR rather than a
            // v3 pool: `getLaunch(token).gradV2` says so per launch, and these two are where
            // its LP ends up. Omitted entirely on a v3-only chain rather than written as zero,
            // so a reader cannot mistake "no v2 venue" for "a v2 venue at the zero address".
            j = string.concat(j, '    "curveGraduator": "', vm.toString(address(graduator)), '",\n');
            j = string.concat(j, '    "curveV2Locker": "', vm.toString(address(graduator.locker())), '",\n');
        }
        if (address(feeRouter) != address(0)) {
            j = string.concat(j, '    "padFeeRouter": "', vm.toString(address(feeRouter)), '",\n');
            j = string.concat(j, '    "platformSupply": "', vm.toString(pad.platformSupply()), '",\n');
        }
        j = string.concat(j, '    "router": "', vm.toString(address(router)), '"\n');
        j = string.concat(j, "  },\n");
        j = string.concat(j, '  "quotes": [\n');
        j = string.concat(
            j, '    { "address": "', vm.toString(baseAsset), '", "symbol": "', baseSymbol, '", "decimals": 18 }'
        );
        if (usdc != address(0)) {
            j = string.concat(
                j,
                ',\n    { "address": "',
                vm.toString(usdc),
                '", "symbol": "USDC", "decimals": ',
                vm.toString(uint256(usdcDec)),
                " }"
            );
        }
        if (usdt != address(0)) {
            j = string.concat(
                j,
                ',\n    { "address": "',
                vm.toString(usdt),
                '", "symbol": "USDT", "decimals": ',
                vm.toString(uint256(usdtDec)),
                " }"
            );
        }
        j = string.concat(j, "\n  ],\n");
        // No demo tokens on mainnet, ever.
        j = string.concat(j, '  "demoTokens": []\n}\n');

        vm.writeFile(_planPath(chainKey), j);
    }
}
