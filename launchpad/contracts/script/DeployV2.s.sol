// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {V2TokenDeployer} from "../src/v2/V2TokenDeployer.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

interface IV2FactoryProbe {
    function feeTo() external view returns (address);
    function getPair(address, address) external view returns (address);
}

interface IV2RouterProbe {
    function factory() external view returns (address);
}

/// @title DeployV2
/// @notice Deploys the Uniswap-v2 launch venue: `V2Launcher` (which constructs its own
/// `V2LpLocker`) plus, optionally, a fresh `VaultFactory`.
///
/// ── THE ONE ADDRESS THAT MUST BE RIGHT ──────────────────────────────────────────────
/// `V2_FACTORY`. It is injected and never derived, because the venue is NOT the same
/// contract everywhere: BSC runs PancakeSwap v2, most other chains run a Uniswap v2 fork,
/// and their PAIR INIT-CODE HASHES differ - which is why nothing in `src/v2` uses the
/// periphery's `pairFor` CREATE2 formula and everything asks the factory instead. Some
/// convenience values, none of which this script trusts:
///
///   Ethereum mainnet  Uniswap v2     0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f
///   BSC               PancakeSwap v2 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73
///
/// VERIFY THE ADDRESS ON THE CHAIN'S OWN EXPLORER BEFORE DEPLOYING. This list is a
/// convenience, not an oracle, and a wrong factory means the launcher seeds a pool nobody
/// trades on. `deploy()` probes the address for code and for the v2 factory ABI, which
/// catches a typo but cannot tell one honest fork from another.
///
/// ── USAGE ───────────────────────────────────────────────────────────────────────────
///   V2_FACTORY=0x…              (required)
///   V2_ROUTER=0x…               deploy V2DividendRouter too; its factory must match
///   EXPECT_CHAIN_ID=8453         required for broadcast; checked if set in a dry run
///   SIMULATE_SENDER=0x…          public sender address for a keyless dry run. Ignored when
///                               PRIVATE_KEY is set; forbidden for `--broadcast`.
///   FEE_RECIPIENT=0x…           platform fee + creation fee land here (default: deployer)
///   PLATFORM_FEE_BPS=10         charged per taxed leg, on the token; <= 200. 10 mirrors
///                               the v3 path's 0.1%/trade rate. It is copied into each
///                               token's `immutable` at launch, so a wrong value here is
///                               wrong for the life of every token minted under it.
///   PLATFORM_OWNER=0x…          owns V2LpLocker: may EXTEND a lock, never shorten it, and
///                               may release only to the beneficiary (default: deployer)
///   VAULT_FACTORY=0x…           reuse the v3 deployment's VaultFactory; a fresh one is
///                               deployed if unset. RewardsVault is chain-agnostic and the
///                               two venues can share it safely - each vault is per-token.
///   QUOTE_1=0x… QUOTE_1_MIN=…   allow-listed pairing asset + its MINIMUM opening liquidity
///   QUOTE_1_FEE=…               flat creation fee in that quote (default 0)
///                               … up to QUOTE_4. Both amounts are in the quote's OWN units
///                               (1e18 for WETH, 1e6 for USDC), which is why they are
///                               per-quote and not one global constant.
///
///   EXPECT_CHAIN_ID=… V2_FACTORY=0x… V2_ROUTER=0x… \
///     forge script script/DeployV2.s.sol --rpc-url $RPC_URL --private-key $PK
///
/// Run it WITHOUT `--broadcast` first and read the plan it prints. `vm.startBroadcast`
/// records transactions; it does not send them unless `--broadcast` is passed.
///
/// ── WHY QUOTE_n_MIN IS NOT OPTIONAL ─────────────────────────────────────────────────
/// A v3 launch seeds SINGLE-SIDED: the whole supply, zero quote, priced by where the tick
/// range sits. A v2 pair has no ranges - `mint` on an empty pair is `sqrt(a0*a1)`, which is
/// zero unless both legs are funded - so a v2 launch's opening price IS the ratio of the two
/// legs. With no floor, a launch can open at a price that one wei moves. The launcher
/// rejects `quoteAmount < minLiquidity`, so setting a real number here is what makes the
/// opening book meaningful.
contract DeployV2 is Script {
    struct QuoteSetup {
        address quote;
        uint256 minLiquidity;
        uint256 creationFee;
    }

    struct Cfg {
        address v2Factory;
        address v2Router; // optional; when set, deploy the complete buy-side dividend route
        address feeRecipient;
        uint16 platformFeeBps;
        address platformOwner;
        address vaultFactory; // 0 = deploy a fresh one
        QuoteSetup[] quotes;
    }

    struct Deployment {
        address launcher;
        address locker;
        address vaultFactory;
        address dividendRouter;
    }

    error NoFactory();
    error NotAV2Factory();
    error NotAV2Router();
    error RouterFactoryMismatch();
    error QuoteHasNoCode();
    error MissingSigner();
    error BroadcastRequiresPrivateKey();

    /// @notice The whole deployment, as a plain function so it can be exercised by
    /// `test/V2Deploy.t.sol` against a local factory instead of only ever being proven by
    /// running it against a live chain.
    function deploy(Cfg memory c) public returns (Deployment memory d) {
        if (c.v2Factory.code.length == 0) revert NoFactory();
        // Cheap shape check. It catches a pasted EOA or a wrong-contract typo; it cannot
        // tell PancakeSwap from Uniswap, so the operator still has to check the explorer.
        try IV2FactoryProbe(c.v2Factory).getPair(address(1), address(2)) returns (address) {}
        catch {
            revert NotAV2Factory();
        }
        if (c.v2Router != address(0)) {
            if (c.v2Router.code.length == 0) revert NotAV2Router();
            try IV2RouterProbe(c.v2Router).factory() returns (address routerFactory) {
                if (routerFactory != c.v2Factory) revert RouterFactoryMismatch();
            } catch {
                revert NotAV2Router();
            }
        }

        d.vaultFactory = c.vaultFactory == address(0) ? address(new VaultFactory()) : c.vaultFactory;

        V2Launcher launcher =
            new V2Launcher(c.v2Factory, c.feeRecipient, c.platformFeeBps, d.vaultFactory, c.platformOwner);
        d.launcher = address(launcher);
        d.locker = address(launcher.locker());
        if (c.v2Router != address(0)) {
            d.dividendRouter = address(new V2DividendRouter(address(launcher), c.v2Router));
        }

        for (uint256 i; i < c.quotes.length; i++) {
            QuoteSetup memory q = c.quotes[i];
            if (q.quote == address(0)) continue;
            if (q.quote.code.length == 0) revert QuoteHasNoCode();
            launcher.setQuote(q.quote, true, q.minLiquidity, q.creationFee);
        }
    }

    function run() external {
        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        _checkChain(block.chainid, vm.envOr("EXPECT_CHAIN_ID", uint256(0)), broadcasting);
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (broadcasting && pk == 0) revert BroadcastRequiresPrivateKey();
        address deployer = pk == 0 ? vm.envOr("SIMULATE_SENDER", address(0)) : vm.addr(pk);
        if (deployer == address(0)) revert MissingSigner();

        Cfg memory c;
        c.v2Factory = vm.envAddress("V2_FACTORY");
        c.v2Router = vm.envOr("V2_ROUTER", address(0));
        c.feeRecipient = vm.envOr("FEE_RECIPIENT", deployer);
        // 10 bps = 0.1%, the shipping rate. `V2LaunchToken.platformFeeBps` is `immutable`
        // per token and copied from this at each launch, so `setPlatformFeeBps` afterwards
        // reaches no token already minted. The default is where the rate is decided.
        c.platformFeeBps = _checkedFee(vm.envOr("PLATFORM_FEE_BPS", uint256(10)));
        c.platformOwner = vm.envOr("PLATFORM_OWNER", deployer);
        c.vaultFactory = vm.envOr("VAULT_FACTORY", address(0));
        c.quotes = _readQuotes();

        console2.log("v2 factory      ", c.v2Factory);
        console2.log("v2 router       ", c.v2Router);
        console2.log("fee recipient   ", c.feeRecipient);
        console2.log("platform fee bps", uint256(c.platformFeeBps));
        console2.log("locker owner    ", c.platformOwner);
        for (uint256 i; i < c.quotes.length; i++) {
            console2.log("quote           ", c.quotes[i].quote);
            console2.log("  min liquidity ", c.quotes[i].minLiquidity);
            console2.log("  creation fee  ", c.quotes[i].creationFee);
        }

        if (pk == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(pk);
        Deployment memory d = deploy(c);
        vm.stopBroadcast();

        console2.log("V2Launcher      ", d.launcher);
        console2.log("V2LpLocker      ", d.locker);
        // Owner decisions 2026-10-17, as deployed: LP = 90 days to the platform (mode 3 only),
        // 1% of supply to FEE_RECIPIENT per launch (settable 0..100 for future launches),
        // platform share of the creator levy 0 until the admin calls setPlatformShareBps (cap 5000).
        console2.log("platformSupplyBps", uint256(V2Launcher(d.launcher).platformSupplyBps()));
        console2.log("platformShareBps ", uint256(V2Launcher(d.launcher).platformShareBps()));
        console2.log("VaultFactory    ", d.vaultFactory);
        if (d.dividendRouter == address(0)) {
            console2.log("V2DividendRouter not requested (set V2_ROUTER for the complete route)");
        } else {
            console2.log("V2DividendRouter", d.dividendRouter);
        }
        // V2Launcher DELEGATECALLs into this library, so its address is baked into the
        // launcher's RUNTIME bytecode. `forge script` deploys and links it automatically -
        // which is why the deploy works without a line for it anywhere - but the address then
        // exists only inside the broadcast file, and an explorer recompiling from source
        // cannot guess it. Verification fails with a bytecode mismatch that reads like a
        // wrong compiler setting. `address(Lib)` resolves to whatever THIS run linked.
        console2.log("V2TokenDeployer ", address(V2TokenDeployer), " (library - needed to VERIFY)");
        console2.log("");
        console2.log("Post-deploy checklist:");
        console2.log(" 1. confirm V2Launcher.factory() is the chain's REAL v2 factory");
        console2.log(" 2. hand V2Launcher.admin to the multisig  (transferAdmin)");
        console2.log(" 3. hand V2LpLocker ownership to the multisig (2-step transferOwnership/acceptOwnership)");
        console2.log(" 4. the app must trade via swapExactTokensForTokensSupportingFeeOnTransferTokens");
        console2.log("    and size amountOutMin NET of V2LaunchToken.totalFeeBps()");
        console2.log(" 5. verify V2Launcher WITH THE LIBRARY ADDRESS, or it will not verify at all:");
        console2.log("    forge verify-contract <V2Launcher> src/v2/V2Launcher.sol:V2Launcher \\");
        console2.log("      --libraries src/v2/V2TokenDeployer.sol:V2TokenDeployer:<V2TokenDeployer above>");
        console2.log(" 6. this script deploys the v2 LAUNCH venue only. A bonding-curve Launchpad");
        console2.log("    graduating onto this chain's v2 needs a CurveGraduator too - see");
        console2.log("    DeployMainnet.s.sol (V2_FACTORY) or DeployBSC.s.sol (LAUNCHPAD).");
    }

    function _checkChain(uint256 chainId, uint256 expectedChainId, bool broadcasting) internal pure {
        // Local tests and keyless dry runs may omit the expected chain. A real broadcast
        // must declare its target explicitly, before any signer or transaction is prepared.
        require(!broadcasting || expectedChainId != 0, "EXPECT_CHAIN_ID required for broadcast");
        require(expectedChainId == 0 || chainId == expectedChainId, "wrong chain");
    }

    function _checkedFee(uint256 fee) internal pure returns (uint16) {
        // V2Launcher caps platform fees at 200 bps. Check the full environment value first:
        // narrowing 65_546 to uint16 would otherwise silently turn it into an allowed 10.
        require(fee <= 200, "platform fee exceeds 200 bps");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(fee);
    }

    function _readQuotes() internal view returns (QuoteSetup[] memory out) {
        QuoteSetup[] memory tmp = new QuoteSetup[](4);
        uint256 n;
        for (uint256 i = 1; i <= 4; i++) {
            string memory k = string.concat("QUOTE_", vm.toString(i));
            address q = vm.envOr(k, address(0));
            if (q == address(0)) continue;
            // No default: a floor of zero is the failure mode this parameter exists to stop,
            // so an unset one is an operator error rather than something to guess around.
            uint256 min = vm.envUint(string.concat(k, "_MIN"));
            tmp[n++] = QuoteSetup(q, min, vm.envOr(string.concat(k, "_FEE"), uint256(0)));
        }
        out = new QuoteSetup[](n);
        for (uint256 i; i < n; i++) {
            out[i] = tmp[i];
        }
    }
}
