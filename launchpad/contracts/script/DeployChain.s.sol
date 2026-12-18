// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {PresaleVault} from "../src/PresaleVault.sol";
import {WETH9} from "../src/WETH9.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";

interface IWETH {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice Chain-parameterized deploy. The launchpad is self-contained - if no
/// Uniswap-v3 factory / base asset is supplied for the chain, it deploys its own
/// v3-core factory and a WETH9, so it works on ANY EVM chain. Base supplies the
/// real Base Uniswap-v3 factory + real WETH so tokens trade on Base's real DEX.
///
///   V3_FACTORY=0x33128a8fC17869897dcE68Ed026d694621f6FDfD \
///   BASE_ASSET=0x4200000000000000000000000000000000000006 \
///   CHAIN_KEY=base RPC_URL=<broadcast rpc> PUBLIC_RPC_URL=<rpc baked into the app json> \
///   BASE_SYMBOL=WETH SEED_DEMO=true FEE_RECIPIENT=<treasury> CREATION_FEE=0 \
///   forge script script/DeployChain.s.sol --rpc-url $RPC_URL --private-key $PK --broadcast --slow
///
/// SEED_DEMO defaults to FALSE - a real deploy neither mints demo tokens nor
/// spends working capital unless you opt in. All value-handling params are env-
/// driven with local-safe defaults.
///
/// V2_FACTORY (optional) deploys a `CurveGraduator` and wires it, so CURVE launches migrate
/// into that factory's Uniswap-v2 / PancakeSwap pair instead of a v3 pool. Set it on a chain
/// whose depth lives on a v2 fork (BNB Chain); leave it unset and nothing changes. Unlike
/// every other address here there is NO self-deployed stand-in for it: a v2 factory we
/// deployed ourselves would be a venue with no traders, which is the exact failure the v2
/// graduation venue exists to avoid.
contract DeployChain is Script {
    /// `Launchpad.GRAD_LP_SUPPLY`, internal there, so it is carried rather than read. A wrong
    /// value is caught inside this broadcast: `pad.setGraduator` refuses a graduator whose
    /// mint lattice does not reduce to the pad's own (GRAD_BASE_TARGET : GRAD_LP_SUPPLY).
    uint256 internal constant GRAD_LP_SUPPLY = 200_000_000 ether;

    Launchpad pad;
    LaunchRouter router;
    PresaleVault presaleVault;
    CurveGraduator graduator; // 0 unless V2_FACTORY was supplied
    address factory;
    address baseAsset;
    address usdc; // mock USDC quote (6-dp) - swap for real USDC on mainnet
    address usdt; // mock USDT quote (6-dp)
    address deployer;
    uint256 deployBlock;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        deployer = vm.addr(pk);
        string memory chainKey = vm.envString("CHAIN_KEY");
        string memory rpcUrl = vm.envString("RPC_URL");
        // the RPC baked into the shipped app JSON; defaults to the broadcast RPC so
        // a real deploy never ships a localhost URL unless you literally used one.
        string memory publicRpc = vm.envOr("PUBLIC_RPC_URL", rpcUrl);
        string memory baseSymbol = vm.envOr("BASE_SYMBOL", string("WETH"));
        address envFactory = vm.envOr("V3_FACTORY", address(0));
        address envBase = vm.envOr("BASE_ASSET", address(0));
        bool seed = vm.envOr("SEED_DEMO", false);

        // value-handling config - env-driven, local-safe defaults
        address feeRecipient = vm.envOr("FEE_RECIPIENT", deployer);
        // 10 bps = 0.1%, the rate the product ships at, and the default is the shipping rate
        // because this value is IMMUTABLE from the moment the router below is built:
        // `LaunchRouter.platformFeeBps` snapshots `pad.tradeFeeBps()` into an `immutable` with
        // no setter, in this same broadcast. `setTradeFeeBps` afterwards moves the CURVE only
        // and leaves every v3 POOL trade on the wrong rate for ever. Asserted post-deploy.
        uint256 tradeFeeBps = vm.envOr("TRADE_FEE_BPS", uint256(10));
        uint256 creationFee = vm.envOr("CREATION_FEE", uint256(0));
        uint256 creatorLpFeeBps = vm.envOr("CREATOR_LP_FEE_BPS", uint256(5000));
        // `Launchpad.MAX_TRADE_FEE_BPS` is 100 and the constructor reverts `BadFee()` above it.
        require(tradeFeeBps <= 100, "TRADE_FEE_BPS above the Launchpad cap of 100 bps (1%)");
        // The custom-curve floor (`Launchpad.MIN_CURVE_VIRTUAL_BASE`): REQUIRED, no default. It is
        // ~$1,000 of THIS chain's base and is immutable on the pad - see DeployMainnet step 3.
        uint256 minCurveVirtualBase = vm.envUint("MIN_CURVE_VIRTUAL_BASE");
        require(minCurveVirtualBase >= 1 gwei, "MIN_CURVE_VIRTUAL_BASE below the Launchpad's 1 gwei floor");

        vm.startBroadcast(pk);

        // --- infra: use the chain's real Uniswap v3 + base asset if given, else bring our own ---
        factory = envFactory != address(0) ? envFactory : deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        baseAsset = envBase != address(0) ? envBase : address(new WETH9());

        // fail fast on a misconfigured external factory (our 0.3% tier must exist)
        require(IUniswapV3Factory(factory).feeAmountTickSpacing(3000) != 0, "V3 factory: 0.3% (3000) fee tier not enabled");
        // the base MUST be 18-decimal (curve/grad math + web assume 1e18)
        require(IERC20Metadata(baseAsset).decimals() == 18, "base must be 18dp");

        deployBlock = block.number; // tight lower bound for the indexer (never 0)
        pad = new Launchpad(
            factory, baseAsset, feeRecipient, uint16(tradeFeeBps), creationFee, uint16(creatorLpFeeBps),
            address(new VaultFactory()), minCurveVirtualBase
        );
        require(pad.MIN_CURVE_VIRTUAL_BASE() == minCurveVirtualBase, "pad did not take MIN_CURVE_VIRTUAL_BASE");
        router = new LaunchRouter(factory, baseAsset, pad.FEE_TIER(), address(pad));
        // Read the rate back OFF THE DEPLOYED BYTECODE, not off the argument. The router has
        // just frozen it with no setter, so a mismatch discovered later is a router redeploy
        // and a re-point of a live pad; discovered here it is a failed simulation and a rerun.
        require(pad.tradeFeeBps() == uint16(tradeFeeBps), "pad did not take TRADE_FEE_BPS");
        require(
            router.platformFeeBps() == uint16(tradeFeeBps),
            "router snapshotted a DIFFERENT platform fee than the pad was deployed with - refusing to broadcast"
        );
        require(router.platformRecipient() == feeRecipient, "router snapshotted the wrong fee recipient");
        pad.setRouter(address(router));
        // Fair-launch presale layer (escrow + atomic bootstrap-buy on the curve).
        presaleVault = new PresaleVault(address(pad));

        // Alternative LP pairing assets. Point at the chain's REAL USDC/USDT via env
        // (USDC=0x… USDT=0x…). Only when none is given AND we're seeding a demo do we
        // spin up valueless mock stables (with a public faucet) - so a production
        // deploy NEVER ships a fake ERC20 under the "USDC"/"USDT" symbol.
        address envUsdc = vm.envOr("USDC", address(0));
        address envUsdt = vm.envOr("USDT", address(0));
        usdc = envUsdc != address(0) ? envUsdc : (seed ? address(new MockERC20("USD Coin", "USDC", 6, 0)) : address(0));
        usdt = envUsdt != address(0) ? envUsdt : (seed ? address(new MockERC20("Tether USD", "USDT", 6, 0)) : address(0));
        if (usdc != address(0)) pad.setQuote(usdc, true);
        if (usdt != address(0)) pad.setQuote(usdt, true);

        // The v2 graduation venue, when the chain has one worth graduating into. Wired in the
        // same broadcast as the pad so a launch never opens under one venue and finds another.
        address v2Factory = vm.envOr("V2_FACTORY", address(0));
        if (v2Factory != address(0)) {
            require(v2Factory.code.length > 0, "V2_FACTORY holds no code on this chain");
            graduator =
                new CurveGraduator(address(pad), v2Factory, GRAD_LP_SUPPLY, vm.envOr("PLATFORM_OWNER", deployer));
            pad.setGraduator(address(graduator));
            require(pad.graduator() == address(graduator), "graduator not wired");
        }

        // Seed a per-chain, THEMED demo lineup from seeds/<chainKey>.json (each chain
        // gets a distinct set - see MULTICHAIN.md). Tokens launch on gas alone (V3LP is
        // single-sided; curve starts at 0%), so no working capital is wrapped. SEED_MAX
        // caps how many launch (each creates a real v3 pool ~10M gas) to fit the budget.
        address[] memory demo = new address[](0);
        if (seed) demo = _seedDemo(chainKey);

        vm.stopBroadcast();

        _writeJson(chainKey, publicRpc, baseSymbol, demo);
    }

    /// @dev Data-driven seed: launch the chain's themed lineup from seeds/<chainKey>.json.
    /// Each entry maps 1:1 to a LaunchParams. SEED_MAX caps the count (each launch mints a
    /// real v3 pool, ~10M gas) so a modest testnet budget still deploys the top tokens.
    function _seedDemo(string memory chainKey) internal returns (address[] memory demo) {
        string memory json = vm.readFile(string.concat("seeds/", chainKey, ".json"));
        uint256 count = vm.parseJsonUint(json, ".count");
        uint256 max = vm.envOr("SEED_MAX", count);
        if (max > count) max = count;
        demo = new address[](max);
        for (uint256 i = 0; i < max; i++) {
            string memory p = string.concat(".tokens[", vm.toString(i), "].");
            bool usdcQuote = vm.parseJsonBool(json, string.concat(p, "quoteUsdc"));
            demo[i] = pad.launch(
                Launchpad.LaunchParams({
                    name: vm.parseJsonString(json, string.concat(p, "name")),
                    symbol: vm.parseJsonString(json, string.concat(p, "symbol")),
                    metadataURI: _meta(
                        vm.parseJsonString(json, string.concat(p, "description")),
                        vm.parseJsonString(json, string.concat(p, "sector")),
                        vm.parseJsonString(json, string.concat(p, "utilityUrl"))
                    ),
                    mode: Launchpad.Mode(vm.parseJsonUint(json, string.concat(p, "mode"))),
                    category: Launchpad.Category(vm.parseJsonUint(json, string.concat(p, "category"))),
                    taxBps: uint16(vm.parseJsonUint(json, string.concat(p, "taxBps"))),
                    lpMode: Launchpad.LpMode(vm.parseJsonUint(json, string.concat(p, "lpMode"))),
                    launchTaxBps: uint16(vm.parseJsonUint(json, string.concat(p, "launchTaxBps"))),
                    launchTaxDuration: uint32(vm.parseJsonUint(json, string.concat(p, "launchTaxDurationSec"))),
                    quote: (usdcQuote && usdc != address(0)) ? usdc : address(0),
                    lockDuration: 0,
                    holdersBps: uint16(vm.parseJsonUint(json, string.concat(p, "holdersBps"))),
                    marketingBps: uint16(vm.parseJsonUint(json, string.concat(p, "marketingBps"))),
                    marketing: address(0)
                })
            );
        }
    }

    function _meta(string memory description, string memory sector, string memory url) internal pure returns (string memory) {
        return string.concat(
            'data:application/json;utf8,{"description":"', description, '","sector":"', sector, '","utilityUrl":"', url, '"}'
        );
    }

    function _writeJson(string memory chainKey, string memory rpcUrl, string memory baseSymbol, address[] memory demo) internal {
        string memory j = "{\n";
        j = string.concat(j, '  "chainId": ', vm.toString(block.chainid), ',\n');
        j = string.concat(j, '  "key": "', chainKey, '",\n');
        j = string.concat(j, '  "rpcUrl": "', rpcUrl, '",\n');
        j = string.concat(j, '  "baseSymbol": "', baseSymbol, '",\n');
        j = string.concat(j, '  "baseDecimals": ', vm.toString(uint256(IERC20Metadata(baseAsset).decimals())), ',\n');
        j = string.concat(j, '  "fromBlock": ', vm.toString(deployBlock), ',\n');
        j = string.concat(j, '  "feeTier": ', vm.toString(uint256(pad.FEE_TIER())), ',\n');
        // A string: wei of an 18-dp base routinely passes 2^53, which a JSON number cannot carry.
        j = string.concat(j, '  "minCurveVirtualBase": "', vm.toString(pad.MIN_CURVE_VIRTUAL_BASE()), '",\n');
        j = string.concat(j, '  "contracts": {\n');
        j = string.concat(j, '    "factory": "', vm.toString(factory), '",\n');
        j = string.concat(j, '    "weth": "', vm.toString(baseAsset), '",\n');
        j = string.concat(j, '    "launchpad": "', vm.toString(address(pad)), '",\n');
        j = string.concat(j, '    "locker": "', vm.toString(address(pad.locker())), '",\n');
        j = string.concat(j, '    "presaleVault": "', vm.toString(address(presaleVault)), '",\n');
        if (address(graduator) != address(0)) {
            // Omitted rather than zeroed on a v3-only chain, so a reader cannot mistake "no
            // v2 venue" for "a v2 venue at the zero address".
            j = string.concat(j, '    "curveGraduator": "', vm.toString(address(graduator)), '",\n');
            j = string.concat(j, '    "curveV2Locker": "', vm.toString(address(graduator.locker())), '",\n');
        }
        j = string.concat(j, '    "router": "', vm.toString(address(router)), '"\n');
        j = string.concat(j, "  },\n");
        // pairing (quote) assets the UI offers: canonical base, plus USDC/USDT only
        // when they actually exist for this deploy (real via env, or mock under seed).
        j = string.concat(j, '  "quotes": [\n');
        j = string.concat(j, '    { "address": "', vm.toString(baseAsset), '", "symbol": "', baseSymbol, '", "decimals": 18 }');
        if (usdc != address(0)) {
            j = string.concat(j, ',\n    { "address": "', vm.toString(usdc), '", "symbol": "USDC", "decimals": ', vm.toString(uint256(IERC20Metadata(usdc).decimals())), ' }');
        }
        if (usdt != address(0)) {
            j = string.concat(j, ',\n    { "address": "', vm.toString(usdt), '", "symbol": "USDT", "decimals": ', vm.toString(uint256(IERC20Metadata(usdt).decimals())), ' }');
        }
        j = string.concat(j, "\n  ],\n");
        j = string.concat(j, '  "demoTokens": [\n');
        for (uint256 i = 0; i < demo.length; i++) {
            j = string.concat(j, '    "', vm.toString(demo[i]), i + 1 < demo.length ? '",\n' : '"\n');
        }
        j = string.concat(j, "  ]\n}\n");

        vm.writeFile(string.concat("deployments/", chainKey, ".json"), j);
    }
}
