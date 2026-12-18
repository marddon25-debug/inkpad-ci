// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {V2TokenDeployer} from "../src/v2/V2TokenDeployer.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {IUniswapV2Factory, IUniswapV2Pair, IUniswapV2Router02} from "../src/v2/interfaces/IUniswapV2.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @dev The two getters that separate PancakeSwap from a Uniswap-v2 fork. Uniswap v2's own
/// factory has NEITHER, so a successful `INIT_CODE_PAIR_HASH()` call is itself a signal.
interface IPancakeExtras {
    function INIT_CODE_PAIR_HASH() external view returns (bytes32);
    function allPairsLength() external view returns (uint256);
    function feeToSetter() external view returns (address);
}

/// @dev `WETH()` is not on the shared router interface because nothing in `src/v2` needs it.
/// This script does: it is how a router is proved to be bound to the wrapped native we
/// think it is.
interface IRouterWeth {
    function WETH() external view returns (address);
}

/// @title DeployBSC
/// @notice The BNB Chain leg of the launch: the **Uniswap-v2 venue on PancakeSwap v2**,
/// plus a read-only `check()` that re-proves every BSC address this product depends on.
///
/// ── WHY BSC GETS ITS OWN SCRIPT ─────────────────────────────────────────────────────
/// `DeployV2.s.sol` is chain-agnostic: it takes `V2_FACTORY` from the environment and
/// probes it for a v2-shaped ABI. That probe is honest about its own limit - it "cannot
/// tell one honest fork from another". On BSC that gap is the whole risk, because BSC is
/// the one chain where the v2 venue is **not** Uniswap:
///
///   • the dominant venue is **PancakeSwap v2**, at its own factory and router addresses;
///   • PancakeSwap v2's swap fee is **0.25% (numerator 9975/10000)**, not Uniswap's 0.30%
///     (997/1000) - any sizing that assumed 30 bps is wrong here, in the trader's favour
///     by 5 bps per hop, which is enough to make a `amountOutMin` computed off the wrong
///     constant either leave money on the table or, on a multi-hop, revert;
///   • the pair **init-code hash differs**, so the periphery `pairFor` CREATE2 formula
///     computes a pair address that does not exist. (`src/v2` never uses it - it asks the
///     factory. This script proves the hash anyway, because it is the cheapest single
///     fingerprint that says "this is PancakeSwap and not something wearing its ABI".)
///   • the **Binance-Peg stablecoins are 18-decimal, not 6**. A quote floor or a fee
///     amount copied from the Base/Ethereum runbook is wrong by a factor of 10^12.
///   • BSC has its **own** Uniswap v3 deployment at its own factory address; Ethereum's
///     `0x1F98...F984` is not it.
///
/// Every one of those is asserted below against the live chain. Nothing is trusted because
/// a list said so - including the lists in this file's own comments.
///
/// ── WHAT THIS SCRIPT DEPLOYS, AND WHAT IT DELIBERATELY DOES NOT ─────────────────────
/// Deploys: `VaultFactory` (unless one is supplied), `V2Launcher`, and the `V2LpLocker`
/// the launcher constructs for itself. That is the whole v2 LAUNCH venue.
///
/// Plus, when `LAUNCHPAD` is supplied, the v2 GRADUATION venue: a `CurveGraduator` bound to
/// that pad, wired with `setGraduator`, so every bonding-curve launch afterwards migrates
/// into a PancakeSwap v2 pair instead of a Uniswap v3 pool. Those are two different products
/// - one launches straight onto a pair, the other runs a curve first - and on BNB Chain both
/// have to end up on PancakeSwap, because that is where the routing is.
///
/// `forge script` deploys and links `V2TokenDeployer` on its own (it is a library and
/// `V2Launcher` carries an unlinked reference to it). That works, but it is invisible: the
/// address exists only inside the broadcast file, and **explorer verification of V2Launcher
/// FAILS without it**, because the library address is baked into the runtime bytecode. So it
/// is printed below, with the exact `forge verify-contract` flag, and repeated in
/// `BSC_MAINNET.md`.
///
/// Does NOT deploy the v3 stack. `DeployMainnet.s.sol` already does that, it is the audited
/// path, and duplicating it here would create two copies that drift. `BSC_MAINNET.md` gives
/// the exact BSC parameter block for it. ⚠ Its `V3_FACTORY` on this chain is UNISWAP's
/// (`UNISWAP_V3_FACTORY` below), never PancakeSwap's: `Launchpad.FEE_TIER` is 3000 and
/// PancakeSwap v3's ladder is 100/500/2500/10000, so a pad built on Pancake's factory can
/// open no pool at all. `check()` proves both halves of that against the live chain.
///
/// Does NOT deploy **v4**. `src/v4/**` is FROZEN pending external audit (`V4_HOOK_FROZEN.md`).
/// The hook is immutable per pool and routes fee value, so a bug in it cannot be patched,
/// only abandoned. **BSC ships v2 + v3 only.**
///
/// ── USAGE ───────────────────────────────────────────────────────────────────────────
/// Step 1, verify the chain (reads only, no key, no broadcast, costs nothing):
///
///   forge script script/DeployBSC.s.sol --sig "check()" --rpc-url $BSC_RPC
///
/// Step 2, simulate the deploy (still no `--broadcast`, so still nothing is sent):
///
///   FEE_RECIPIENT=0x… PLATFORM_OWNER=0x… PRIVATE_KEY=0x… \
///   forge script script/DeployBSC.s.sol --rpc-url $BSC_RPC
///
/// Step 3 is in `BSC_MAINNET.md`, and it is the only step that spends anything.
///
/// ── ENVIRONMENT ─────────────────────────────────────────────────────────────────────
///   FEE_RECIPIENT=0x…       REQUIRED, IMMUTABLE. Platform fee + creation fees land here.
///   PLATFORM_OWNER=0x…      REQUIRED. Becomes the `V2LpLocker` owner (may extend a lock,
///                           never shorten it, and may release only to the beneficiary).
///   PLATFORM_FEE_BPS=10     Per taxed leg, on the token. <= 200. 10 mirrors the v3 path's
///                           0.1%. Copied into each token's `immutable` at launch.
///   VAULT_FACTORY=0x…       Reuse the v3 deployment's VaultFactory. Fresh one if unset.
///   MIN_LIQ_WBNB=…          Minimum opening quote leg, in WBNB wei. Default 1e18 (1 BNB).
///   MIN_LIQ_USDC=…          …in USDC units. **18 dp on BSC.** Default 500e18.
///   MIN_LIQ_USDT=…          …in USDT units. **18 dp on BSC.** Default 500e18.
///   FEE_WBNB / FEE_USDC / FEE_USDT   Flat creation fee per quote, same units. Default 0.
///   ALLOW_EOA_TREASURY=true Only if `FEE_RECIPIENT` really is meant to be an EOA.
///   MIN_BALANCE_WEI=…       Override the 0.2 BNB deployer floor.
///   LAUNCHPAD=0x…           An ALREADY-DEPLOYED `Launchpad` (from `DeployMainnet.s.sol`) to
///                           attach the bonding-curve graduation venue to. Deploys a
///                           `CurveGraduator` against PancakeSwap v2 and calls
///                           `setGraduator`, so curve launches after this point migrate onto
///                           PancakeSwap. Requires `PRIVATE_KEY` to still be that pad's
///                           `admin`; asserted before anything is broadcast. Omit it and the
///                           v2 launch venue deploys on its own, exactly as before.
contract DeployBSC is Script {
    // ─────────────────────────────────────────────────────────────────────────────────
    //  BNB CHAIN ADDRESSES
    // ─────────────────────────────────────────────────────────────────────────────────
    // Every constant below was read off BNB Chain itself on 2026-07-31 (chain id 56,
    // head ~113,235,179, public RPC https://bsc-rpc.publicnode.com) - `eth_getCode`
    // non-empty, plus the specific `eth_call` quoted on each line. They are ALSO re-proved
    // at runtime by `check()`, which is what actually gates the deploy. Treat the comments
    // as provenance, not as authority.

    uint256 internal constant BSC_CHAIN_ID = 56;

    /// PancakeSwap v2 factory. On-chain: allPairsLength() = 2,654,738;
    /// feeToSetter() = 0xcEba60280fb0ecd9A5A26A1552B90944770a4a0e; feeTo() is NON-ZERO,
    /// i.e. the protocol's 1/6-of-fees LP mint is switched on (see `check()`).
    address internal constant PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;

    /// PancakeSwap v2 router (`PancakeRouter`). On-chain: factory() returns the address
    /// above and WETH() returns WBNB - both asserted, because a router bound to a DIFFERENT
    /// factory silently trades on a different venue than the one we seeded.
    address internal constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;

    /// PancakeSwap's pair init-code hash. Uniswap v2's is
    /// 0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f - different, which
    /// is exactly why `src/v2` asks the factory for pair addresses instead of computing them.
    bytes32 internal constant PANCAKE_V2_INIT_CODE_HASH =
        0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5;

    /// PancakeSwap v2 charges 25 bps, Uniswap v2 charges 30. `check()` does not take this
    /// on faith: it solves for the numerator from the router's own quote (see `_feeBps`).
    uint256 internal constant PANCAKE_V2_FEE_BPS = 25;

    /// WBNB. On-chain: symbol() = "WBNB", name() = "Wrapped BNB", decimals() = 18.
    address internal constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;

    /// Binance-Peg USD Coin. On-chain: symbol() = "USDC", decimals() = **18**.
    address internal constant USDC = 0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d;
    /// Binance-Peg Tether USD. On-chain: symbol() = "USDT", decimals() = **18**.
    address internal constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    /// The 18 in those two lines is the single most expensive number on this page.
    uint8 internal constant BSC_STABLE_DECIMALS = 18;

    /// Uniswap v3 factory ON BNB CHAIN. NOT Ethereum's 0x1F98431c8aD98523631AE4a59f267346ea31F984.
    /// On-chain: feeAmountTickSpacing(3000) = 60 (also 100/1, 500/10, 10000/200).
    address internal constant UNISWAP_V3_FACTORY = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;
    uint24 internal constant V3_FEE_TIER = 3000; // must equal Launchpad.FEE_TIER

    /// PancakeSwap v3's factory. NOT a deploy input - it is here so `check()` can prove the
    /// trap rather than only warn about it. Its fee ladder is 100/500/2500/10000, i.e. it does
    /// NOT enable 3000, which is the only tier `Launchpad` opens pools on.
    address internal constant PANCAKE_V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;

    /// `Launchpad.GRAD_LP_SUPPLY`, `internal` there and therefore carried here. It is the one
    /// `CurveGraduator` constructor argument that cannot be read off the pad, and a wrong one
    /// produces a graduator that looks perfectly healthy until the first graduation mints at a
    /// price no launch ever published. `pad.setGraduator` refuses it inside this broadcast.
    uint256 internal constant GRAD_LP_SUPPLY = 200_000_000 ether;

    /// Deterministic CREATE2 factory. Checked because a v4 hook would have to be mined
    /// against it - and because its absence would be a sign the RPC is not really BSC.
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// Multicall3, same address as everywhere else. The app's batch reads need it.
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;

    /// A probe token address that provably has no PancakeSwap pair, used only to simulate
    /// `createPair` locally. Chosen to be an address with no code and no plausible owner.
    address internal constant PAIR_PROBE = 0x00000000000000000000000000000000DEaDBE01;

    // ─────────────────────────────────────────────────────────────────────────────────
    //  READ-ONLY VERIFICATION
    // ─────────────────────────────────────────────────────────────────────────────────

    /// @notice Prove every BSC address, on BSC, before anything is deployed.
    /// @dev Reverts on the first thing that is not what this file claims. Run it on its own
    /// (`--sig "check()"`, no `--broadcast`, no key) and it sends nothing; `run()` calls it
    /// first so a deploy cannot skip it.
    ///
    /// One call in here is not a `view`: the `createPair` probe. It runs INSIDE a state
    /// snapshot that is reverted immediately, and OUTSIDE any `startBroadcast` window, so
    /// forge has nothing to record and nothing to send. See `_probePairCreation`.
    function check() public {
        require(block.chainid == BSC_CHAIN_ID, "not BNB Chain: block.chainid != 56");

        _requireCode(PANCAKE_V2_FACTORY, "PancakeSwap v2 factory");
        _requireCode(PANCAKE_V2_ROUTER, "PancakeSwap v2 router");
        _requireCode(WBNB, "WBNB");
        _requireCode(USDC, "USDC");
        _requireCode(USDT, "USDT");
        _requireCode(UNISWAP_V3_FACTORY, "Uniswap v3 factory (BSC)");
        _requireCode(CREATE2_DEPLOYER, "deterministic CREATE2 factory");
        _requireCode(MULTICALL3, "Multicall3");

        // ── 1. the venue is PancakeSwap, and the router belongs to THIS factory ───────
        // A router pointing at another factory is the quiet catastrophe: seeding would go
        // to our pair while every trade the app routes goes somewhere else entirely.
        require(
            IUniswapV2Router02(PANCAKE_V2_ROUTER).factory() == PANCAKE_V2_FACTORY,
            "router.factory() is not the PancakeSwap v2 factory"
        );
        require(IRouterWeth(PANCAKE_V2_ROUTER).WETH() == WBNB, "router.WETH() is not WBNB");
        require(
            IPancakeExtras(PANCAKE_V2_FACTORY).INIT_CODE_PAIR_HASH() == PANCAKE_V2_INIT_CODE_HASH,
            "factory init-code hash is not PancakeSwap's - this is a different v2 fork"
        );
        uint256 pairs = IPancakeExtras(PANCAKE_V2_FACTORY).allPairsLength();
        require(pairs > 100_000, "factory has almost no pairs - this is not the live PancakeSwap");

        // `feeTo` being set means PancakeSwap's protocol cut is ON: the pair mints LP to
        // that address on the next mint/burn after a swap. It does NOT dilute a lock (the
        // dilution is of everyone pro-rata, and our LP is already minted), but it is the
        // reason `V2LpLocker`'s share of the pool drifts down slightly over time, and the
        // runbook should not pretend otherwise.
        address feeTo = IUniswapV2Factory(PANCAKE_V2_FACTORY).feeTo();
        console2.log("PancakeSwap protocol fee (feeTo)  ", feeTo);

        // ── 2. the 25-bps trap, measured rather than believed ─────────────────────────
        uint256 feeBps = _feeBps(WBNB, USDT);
        console2.log("measured v2 swap fee (bps)        ", feeBps);
        require(feeBps == PANCAKE_V2_FEE_BPS, "measured swap fee is not 25 bps - fee math tuned for 30 bps is wrong here");

        // ── 3. tokens, and the 18-decimal trap ───────────────────────────────────────
        _requireToken(WBNB, "WBNB", 18);
        _requireToken(USDC, "USDC", BSC_STABLE_DECIMALS);
        _requireToken(USDT, "USDT", BSC_STABLE_DECIMALS);

        // ── 4. Uniswap v3 on BSC, at ITS address, with our tier enabled ───────────────
        require(
            IUniswapV3Factory(UNISWAP_V3_FACTORY).feeAmountTickSpacing(V3_FEE_TIER) != 0,
            "BSC Uniswap v3: the 0.3% (3000) tier is not enabled"
        );
        // ...and the trap that makes the line above worth having. "The v3 factory on BSC"
        // reads like PancakeSwap here, and PancakeSwap v3 does not enable 0.3% - so a pad
        // built on it can open NO pool: every V3LP launch reverts inside `createPool`, and so
        // does every curve the moment a graduator is unwired. `Launchpad`'s constructor now
        // refuses that factory outright. Reported rather than required, because the failure
        // this guards against is choosing the wrong address, not Pancake changing its mind.
        int24 cakeTier = IUniswapV3Factory(PANCAKE_V3_FACTORY).feeAmountTickSpacing(V3_FEE_TIER);
        console2.log("PancakeSwap v3 tickSpacing(3000)  ", int256(cakeTier));
        if (cakeTier == 0) {
            console2.log("  ^ 0 = as expected. DO NOT pass PancakeSwap v3 as Launchpad's V3_FACTORY.");
            console2.log("    Use UNISWAP_V3_FACTORY below; the pad's constructor rejects the other one.");
        }

        // ── 5. the pair-creation path, simulated ─────────────────────────────────────
        address predicted = _probePairCreation();
        require(predicted != address(0), "createPair simulation returned the zero address");
        console2.log("createPair simulation OK, would be ", predicted);

        console2.log("");
        console2.log("=== BNB Chain verified ===");
        console2.log("v2 factory (PancakeSwap)          ", PANCAKE_V2_FACTORY);
        console2.log("v2 router   (PancakeSwap)         ", PANCAKE_V2_ROUTER);
        console2.log("v2 pairs on the factory           ", pairs);
        console2.log("WBNB                              ", WBNB);
        console2.log("USDC (18 dp)                      ", USDC);
        console2.log("USDT (18 dp)                      ", USDT);
        console2.log("v3 factory (Uniswap, BSC)         ", UNISWAP_V3_FACTORY);
    }

    /// @dev Solve the constant-product formula for the fee numerator the router actually
    /// applies, using the router's OWN quote against the pair's OWN reserves. Both reads
    /// happen in one call frame, so they are the same block by construction and no price
    /// move can slip between them.
    ///
    /// Uniswap v2:   out = in*997  * rOut / (rIn*1000  + in*997)
    /// PancakeSwap:  out = in*9975 * rOut / (rIn*10000 + in*9975)
    ///
    /// Rather than test the two hypotheses, search the whole plausible range and report
    /// what the chain says. If a fork ever ships 20 or 30 bps, this prints the real number
    /// instead of silently failing an equality test against a guess.
    function _feeBps(address tokenIn, address tokenOut) internal view returns (uint256) {
        address pair = IUniswapV2Factory(PANCAKE_V2_FACTORY).getPair(tokenIn, tokenOut);
        require(pair != address(0), "no reference pair to measure the fee against");

        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        bool inIsToken0 = IUniswapV2Pair(pair).token0() == tokenIn;
        uint256 rIn = inIsToken0 ? uint256(r0) : uint256(r1);
        uint256 rOut = inIsToken0 ? uint256(r1) : uint256(r0);
        require(rIn > 1e18 && rOut > 0, "reference pair is too thin to measure a fee from");

        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        uint256 amountIn = 1e18;
        uint256[] memory amounts = IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(amountIn, path);
        uint256 observed = amounts[1];

        // 9900..10000 covers 0 through 100 bps. Anything outside that is not a v2 clone.
        for (uint256 num = 10_000; num >= 9_900; num--) {
            uint256 inWithFee = amountIn * num;
            if (inWithFee * rOut / (rIn * 10_000 + inWithFee) == observed) return 10_000 - num;
        }
        revert("could not solve for the swap fee - the router is not a plain v2 clone");
    }

    /// @dev Prove `createPair` would succeed for a token that has no pair yet.
    ///
    /// This is the only non-view call in `check()`, and it is fenced twice: it runs inside
    /// `vm.snapshotState()` / `vm.revertToState()`, so the fork is byte-identical afterwards,
    /// and it runs outside every `startBroadcast` window, so forge never records it as a
    /// transaction. Simulating locally is the point - the alternative is finding out that
    /// the path reverts during the first real launch.
    function _probePairCreation() internal returns (address predicted) {
        require(
            IUniswapV2Factory(PANCAKE_V2_FACTORY).getPair(PAIR_PROBE, WBNB) == address(0),
            "the probe address already has a pair - pick another PAIR_PROBE"
        );
        uint256 snap = vm.snapshotState();
        predicted = IUniswapV2Factory(PANCAKE_V2_FACTORY).createPair(PAIR_PROBE, WBNB);
        require(IUniswapV2Pair(predicted).factory() == PANCAKE_V2_FACTORY, "created pair disowns the factory");
        require(vm.revertToState(snap), "could not revert the createPair probe");
        // Belt and braces: after the revert the chain must look untouched.
        require(
            IUniswapV2Factory(PANCAKE_V2_FACTORY).getPair(PAIR_PROBE, WBNB) == address(0),
            "the createPair probe was not reverted"
        );
    }

    function _requireCode(address a, string memory what) internal view {
        require(a.code.length > 0, string.concat(what, ": no code at that address on this chain"));
    }

    function _requireToken(address token, string memory sym, uint8 dec) internal view {
        require(
            keccak256(bytes(IERC20Metadata(token).symbol())) == keccak256(bytes(sym)),
            string.concat(sym, ": on-chain symbol() does not match - wrong token address")
        );
        require(
            IERC20Metadata(token).decimals() == dec,
            string.concat(sym, ": on-chain decimals() does not match the declared value")
        );
    }

    // ─────────────────────────────────────────────────────────────────────────────────
    //  DEPLOY
    // ─────────────────────────────────────────────────────────────────────────────────

    struct Quote {
        address token;
        string symbol;
        uint256 minLiquidity;
        uint256 creationFee;
    }

    /// @dev The deployer gas floor. BSC is cheap - the whole v2 + v3 deploy is well under
    /// 0.05 BNB at the 0.05-0.1 gwei BSC has been running at - so 0.2 BNB is roughly a
    /// 10x cushion. That is deliberate: running out of gas between `V2Launcher` and its
    /// `setQuote` calls leaves a launcher with no allow-listed quote, which is inert but
    /// confusing, and topping up costs nothing next to re-deploying.
    function _minBalance() internal view returns (uint256) {
        uint256 env = vm.envOr("MIN_BALANCE_WEI", uint256(0));
        return env != 0 ? env : 0.2 ether;
    }

    function run() external {
        // ── 0. verify the chain BEFORE reading a key ─────────────────────────────────
        check();

        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        require(deployer.balance >= _minBalance(), "deployer underfunded - see MIN_BALANCE_WEI");

        // ── 1. required, and two of them are immutable once deployed ─────────────────
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        address platformOwner = vm.envAddress("PLATFORM_OWNER");
        require(feeRecipient != address(0), "FEE_RECIPIENT is required and IMMUTABLE");
        require(platformOwner != address(0), "PLATFORM_OWNER is required - it owns the LP locker");
        require(
            feeRecipient.code.length > 0 || vm.envOr("ALLOW_EOA_TREASURY", false),
            "FEE_RECIPIENT is an EOA - set ALLOW_EOA_TREASURY=true only if you really mean it"
        );
        require(
            platformOwner.code.length > 0 || vm.envOr("ALLOW_EOA_TREASURY", false),
            "PLATFORM_OWNER is an EOA - the LP locker owner should be a multisig"
        );

        // 10 bps = 0.1%, the rate the product ships at, and the default has to BE it. The
        // launcher's own `platformFeeBps` is settable, but `V2LaunchToken.platformFeeBps` is
        // `immutable` PER TOKEN and copied from this value at each launch - so every token
        // minted between a wrong deploy and somebody noticing charges the wrong rate for the
        // rest of its life, and `setPlatformFeeBps` reaches none of them. The default is where
        // that is decided, not the env var somebody remembers to set.
        uint16 platformFeeBps = uint16(vm.envOr("PLATFORM_FEE_BPS", uint256(10)));
        require(platformFeeBps <= 200, "PLATFORM_FEE_BPS above the V2Launcher cap of 200");
        address vaultFactoryIn = vm.envOr("VAULT_FACTORY", address(0));
        if (vaultFactoryIn != address(0)) _requireCode(vaultFactoryIn, "VAULT_FACTORY");

        // ── 2. quotes, in each token's OWN units ─────────────────────────────────────
        // The defaults below are 18 dp for ALL THREE, which is correct on BSC and would be
        // wrong on Base or Ethereum. `_requireToken` above has already proved the decimals,
        // so a copied 500e6 floor cannot slip through unnoticed - it would simply be a
        // 0.0000000005 USDC floor, which is why the floors are echoed before broadcasting.
        Quote[] memory quotes = new Quote[](3);
        quotes[0] = Quote(WBNB, "WBNB", vm.envOr("MIN_LIQ_WBNB", uint256(1e18)), vm.envOr("FEE_WBNB", uint256(0)));
        quotes[1] = Quote(USDC, "USDC", vm.envOr("MIN_LIQ_USDC", uint256(500e18)), vm.envOr("FEE_USDC", uint256(0)));
        quotes[2] = Quote(USDT, "USDT", vm.envOr("MIN_LIQ_USDT", uint256(500e18)), vm.envOr("FEE_USDT", uint256(0)));
        for (uint256 i; i < quotes.length; i++) {
            require(quotes[i].minLiquidity > 0, "a quote floor of zero lets a launch open at a price one wei moves");
            console2.log(quotes[i].symbol);
            console2.log("  min opening liquidity (raw)     ", quotes[i].minLiquidity);
            console2.log("  creation fee (raw)              ", quotes[i].creationFee);
        }
        console2.log("deployer                          ", deployer);
        console2.log("fee recipient (IMMUTABLE)         ", feeRecipient);
        console2.log("LP locker owner                   ", platformOwner);
        console2.log("platform fee bps                  ", uint256(platformFeeBps));

        // The bonding-curve pad this chain's curve launches should graduate INTO PancakeSwap
        // from. Optional and separate from everything above: `V2Launcher` launches straight
        // onto a pair, `Launchpad` runs a curve first, and only the second one needs a
        // graduator. Deploy the pad with `DeployMainnet.s.sol` first, then pass it here.
        address padAddr = vm.envOr("LAUNCHPAD", address(0));
        if (padAddr != address(0)) {
            _requireCode(padAddr, "LAUNCHPAD");
            require(Launchpad(padAddr).admin() == deployer, "LAUNCHPAD admin is not this deployer - cannot wire it");
            require(Launchpad(padAddr).FEE_TIER() == V3_FEE_TIER, "LAUNCHPAD FEE_TIER is not 3000");
            require(
                address(Launchpad(padAddr).base()) == WBNB,
                "LAUNCHPAD base is not WBNB - the graduator would pair against the wrong asset"
            );
            // ALREADY GRADUATING? Then this run would deploy a SECOND CurveGraduator with a
            // SECOND V2LpLocker and re-point the pad at it, orphaning the first - and the
            // documented order for this chain (`DeployMainnet` with V2_FACTORY, then this
            // script with LAUNCHPAD) walks straight into it, because the first script wires a
            // graduator of its own. Nothing is lost when it happens (the venue is pinned per
            // LAUNCH, so launches already open keep migrating into the first graduator's
            // pairs and its locker still holds their LP) and that is exactly what makes it
            // expensive: two live graduators, two lockers holding creator LP, and every
            // "where is my liquidity" answer starting with "which one". Refuse instead. To
            // MOVE a live pad to a new graduator, do it deliberately with a one-line
            // `cast send <pad> "setGraduator(address)"`, having read
            // BSC_MAINNET.md's "Re-pointing a live pad".
            require(
                Launchpad(padAddr).graduator() == address(0),
                "LAUNCHPAD already has a graduator - re-pointing it here would orphan the live one"
            );
        }

        // ── 3. deploy ────────────────────────────────────────────────────────────────
        vm.startBroadcast(pk);

        address vaultFactory = vaultFactoryIn == address(0) ? address(new VaultFactory()) : vaultFactoryIn;
        V2Launcher launcher = new V2Launcher(PANCAKE_V2_FACTORY, feeRecipient, platformFeeBps, vaultFactory, platformOwner);
        for (uint256 i; i < quotes.length; i++) {
            launcher.setQuote(quotes[i].token, true, quotes[i].minLiquidity, quotes[i].creationFee);
        }

        CurveGraduator graduator;
        if (padAddr != address(0)) {
            graduator = new CurveGraduator(padAddr, PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
            Launchpad(padAddr).setGraduator(address(graduator));
        }

        vm.stopBroadcast();

        // ── 4. post-conditions ───────────────────────────────────────────────────────
        // All reads. If one fails the deploy already happened - but the contracts are inert
        // until the app is pointed at them, so it costs gas, not funds. See BSC_MAINNET.md
        // "Abandoning".
        V2LpLocker locker = launcher.locker();
        require(address(launcher.factory()) == PANCAKE_V2_FACTORY, "launcher is not bound to PancakeSwap v2");
        require(launcher.feeRecipient() == feeRecipient, "fee recipient did not land");
        require(launcher.platformFeeBps() == platformFeeBps, "platform fee did not land");
        require(launcher.vaultFactory() == vaultFactory, "vault factory did not land");
        require(launcher.admin() == deployer, "admin is not the deployer - handover assumptions broken");
        require(address(locker) != address(0), "locker missing");
        require(locker.launchpad() == address(launcher), "locker is bound to a different launcher");
        require(locker.owner() == platformOwner, "locker owner is not PLATFORM_OWNER");
        require(locker.MIN_LOCK() == 90 days, "locker MIN_LOCK is not 90 days");
        for (uint256 i; i < quotes.length; i++) {
            require(launcher.quoteAllowed(quotes[i].token), string.concat(quotes[i].symbol, " not allow-listed"));
            require(
                launcher.minLiquidityOf(quotes[i].token) == quotes[i].minLiquidity,
                string.concat(quotes[i].symbol, " floor did not land")
            );
        }

        if (address(graduator) != address(0)) {
            require(Launchpad(padAddr).graduator() == address(graduator), "graduator not wired onto the pad");
            require(graduator.pad() == padAddr, "graduator names a different pad");
            require(graduator.quote() == WBNB, "graduator did not read WBNB off the pad");
            require(address(graduator.factory()) == PANCAKE_V2_FACTORY, "graduator is not bound to PancakeSwap v2");
            require(
                graduator.agreesWithRatio(Launchpad(padAddr).GRAD_BASE_TARGET(), GRAD_LP_SUPPLY),
                "graduator lattice disagrees with the pad - GRAD_LP_SUPPLY is wrong in this file"
            );
            V2LpLocker curveLocker = graduator.locker();
            require(curveLocker.launchpad() == address(graduator), "curve LP locker is bound to something else");
            require(curveLocker.owner() == platformOwner, "curve LP locker owner is not PLATFORM_OWNER");
        }

        console2.log("");
        console2.log("=== V2 VENUE DEPLOYED ON BNB CHAIN ===");
        console2.log("V2Launcher                        ", address(launcher));
        console2.log("V2LpLocker                        ", address(locker));
        console2.log("VaultFactory                      ", vaultFactory);
        if (address(graduator) != address(0)) {
            console2.log("CurveGraduator                    ", address(graduator));
            console2.log("  wired onto Launchpad            ", padAddr);
            console2.log("  V2LpLocker for graduated curves ", address(graduator.locker()));
        } else {
            console2.log("CurveGraduator                     (not deployed - set LAUNCHPAD to wire one)");
            console2.log("  WITHOUT IT, curve launches on that pad graduate into a UNISWAP V3 pool,");
            console2.log("  which on BNB Chain is a venue with no routing and no depth.");
        }
        console2.log("");
        console2.log("=== VERIFICATION NEEDS THE LIBRARY ADDRESS ===");
        // V2Launcher DELEGATECALLs into V2TokenDeployer, so the library address is baked into
        // its runtime bytecode. `forge script` deployed and linked it automatically - which is
        // why the deploy worked - but an explorer re-compiling from source has no way to guess
        // it, and verification fails with a bytecode mismatch that looks like a wrong compiler
        // setting. `address(Lib)` resolves to whatever this run linked, so this line is the
        // deployment's own answer rather than a number copied from a previous one.
        console2.log("V2TokenDeployer (library)         ", address(V2TokenDeployer));
        console2.log("  forge verify-contract <V2Launcher> src/v2/V2Launcher.sol:V2Launcher \\");
        console2.log("    --libraries src/v2/V2TokenDeployer.sol:V2TokenDeployer:<the address above>");
        console2.log("");
        console2.log("STILL OUTSTANDING - one handover:");
        console2.log("  launcher.transferAdmin(<multisig>)   from", deployer);
        console2.log("  (V2LpLocker ownership is already", platformOwner, ")");
        if (address(graduator) != address(0)) {
            console2.log("  the graduator's own V2LpLocker owner is already", platformOwner);
            console2.log("  Launchpad.admin is still", deployer, "- transferAdmin it separately");
        }
        console2.log("");
        console2.log("The app MUST sell through");
        console2.log("  swapExactTokensForTokensSupportingFeeOnTransferTokens");
        console2.log("on", PANCAKE_V2_ROUTER);
        console2.log("with amountOutMin sized NET of V2LaunchToken.totalFeeBps() AND 25 bps of venue fee.");
    }
}
