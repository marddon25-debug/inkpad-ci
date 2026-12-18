# Pad v3.1 on eight more EVM mainnets: chain research (2026-10-12 .. 2026-10-15)

Ink (57073), Unichain (130), World Chain (480), X Layer (196), Mantle (5000), Berachain (80094),
Flare (14), Sei EVM (1329). One JSON per chain in `chains-research-8/<key>.json` (same shape as
`../pad-v3-2026-09-26/chains-research/*.json`, plus `forkSource`, `liveRpc`, `altRpc`, `sourcify`,
`multicall3`, `perTxGasCap`, `usdtChoice`, `gasModel`, `color`). Every address there was read on chain
(`cast call` / `eth_getCode`, read-only; the commands are in each file's `evidence`). `gen-env.py`
turns them into `padv3-<key>.env`.

What the pad needs from a venue, and how it was checked:

- **v3**: `feeAmountTickSpacing(3000) == 60` (or a Pancake 2500/50); pools that call
  `uniswapV3MintCallback` / `uniswapV3SwapCallback` (or the Pancake names) - checked by scanning a
  live pool's runtime for the PUSH4 selectors; `slot0()` with 7 fields; `pool.factory() == factory`.
  The pad only ever asks `factory.getPool`, so a non-canonical pool init hash is fine (recorded).
- **v2 (curve graduation)**: `getPair`/`createPair`, pairs with `getReserves`/`mint`, a router whose
  `factory()` matches, `getAmountsOut` and **`swapExactTokensForTokensSupportingFeeOnTransferTokens`**
  (graduated tokens are fee-on-transfer on their pair; the app sells through that function).

## Venues chosen

| Chain | v3 venue (factory) | Pool init hash | v2 graduation venue (factory / router) | Wrapped native |
|---|---|---|---|---|
| Ink | Uniswap v3 (Protofire deploy adopted by Labs) `0x640887A9…3424` | canonical | Uniswap v2 `0xfe57A6BA…0C04` / `0xB3FB126A…18b4` | WETH `0x4200…0006` |
| Unichain | Uniswap v3 (Labs) `0x1F984000…0003` | canonical | Uniswap v2 `0x1F984000…0002` / `0x284F1110…63FF` | WETH `0x4200…0006` |
| World Chain | Uniswap v3 (Labs) `0x7a5028BD…ea25a` | canonical | Uniswap v2 `0x5C69bEe7…aA6f` / `0x541aB7c3…60bd` | WETH `0x4200…0006` |
| X Layer | Uniswap v3 (Labs, deployments/json/196) `0x4B2ab38D…6804` | canonical | Uniswap v2 `0xDf38F24f…7E95` / `0x182a9271…0f59` | WOKB `0xe538905c…9b2b` |
| Mantle | Uniswap v3 deployed by **Oku** `0x0d922Fb1…4Df9` | canonical | **Merchant Moe v2** `0x5bEf015C…EdEc` / `0xeaEE7EE6…232a` | WMNT `0x78c1b0C9…4cb8` |
| Berachain | **Kodiak v3** `0xD84CBf0B…0990` | own (Kodiak) | **Kodiak v2** `0x5e705e18…028F` / `0xd91dd583…6022` | WBERA `0x6969…6969` |
| Flare | **SparkDEX v3.1** `0x8A2578d2…E652` | own | **SparkDEX v2** `0x16b619B0…0A89` / `0x4a1E5A90…2a1e` | WFLR `0x1D80c49B…783d` |
| Sei EVM | Uniswap v3 deployed by **Oku** `0x75FC6747…c9b3` | canonical | **DragonSwap v1** `0x71f6b49a…A03d` / `0xa4cF2F53…12f2` | WSEI `0xE30feDd1…e8C7` |

Every chain has a usable v3 venue AND a v2 venue, so on all eight: V3LP launches open on the v3
factory, and curves (default and custom) graduate into the v2 pair.

### Venues checked and refused (renamed callbacks or wrong shape)

| Chain | Venue | Why not |
|---|---|---|
| Mantle | Agni Finance (deepest v3, USDT0/WMNT ~$3.3M) | pools call `agniMintCallback` (0xb6d9b37f); factory has no 0.3% tier |
| Mantle | FusionX v3 | `fusionXV3MintCallback` (0x3ad7cae0) |
| Mantle | Butter | `butterMintCallback` (0xf32c4d3d) |
| Mantle | Cleopatra | none of the pad's callback selectors |
| Mantle | FusionX v2 | faithful but 0.20% fee and ~$700 deep; Merchant Moe is the chain's v2 venue |
| Sei | DragonSwap v2 (deepest CL, USDC/WSEI ~$8.1M) | `dragonswapV2MintCallback` (0xb27ef48e) |
| Sei | Yaka v3 | Algebra pools |
| Flare | Enosys v3 (deepest v3, ~$1M) | none of the pad's callback selectors |
| Flare | BlazeSwap (deepest v2) | its router has **no** fee-on-transfer swap (0x5c11d795 absent): graduated tokens could not be sold through it |
| X Layer | PotatoSwap v3 | renamed callbacks; QuickSwap v3 = Algebra; OkieSwap v3 = Pancake shape but ~$12k |
| Berachain | BEX | Balancer-style vault, not Uniswap ABI |
| Ink / Unichain | Velodrome Slipstream, Uniswap v4 | tick-spacing-keyed / v4: not what the pad speaks (most depth lives there) |

Thin venues do not hurt the pad: a V3LP launch seeds its own single-sided pool and a graduating curve
creates its own fresh pair. They matter for the swap layer (`ArcSwapRouter` routes other tokens) and
for pairing-asset depth, which is why the pairing assets were picked by total reserve.

## Chain facts the tooling acts on

| Chain | Gas token / price (2026-10-15) | Block gas | Per-tx cap | Fork source (keeps history) | Live RPC (alt) | getLogs window | Sourcify | Multicall3 |
|---|---|---|---|---|---|---|---|---|
| Ink | ETH, 0.001 gwei + L1 fee | 30M | **2^24** | rpc-qnd.inkonchain.com (20 req/s) | rpc-gel.inkonchain.com (rpc-qnd) | 1k on gel, 10k on qnd | yes | yes |
| Unichain | ETH, 0.0015 gwei + L1 fee | 60M | **2^24** | unichain.gateway.tenderly.co | mainnet.unichain.org (Tenderly) | 10k | yes | yes |
| World Chain | ETH, 0.0015 gwei + L1 fee | 280M | **2^24** | worldchain-mainnet.gateway.tenderly.co | Alchemy public (Tenderly) | 100 on Alchemy, 10k on Tenderly | yes | yes |
| X Layer | OKB, 0.02 gwei, L1 fee 0 | 210M | none | rpc.xlayer.tech | rpc.xlayer.tech (xlayerrpc.okx.com) | **100** | yes | yes |
| Mantle | MNT, 50 gwei + L1 fee in MNT | 60M | none | rpc.mantle.xyz | rpc.mantle.xyz (mantle.drpc.org) | 10k | yes | yes |
| Berachain | BERA, 1 gwei base + 5 tip | 36M | **2^24** | rpc.berachain.com | rpc.berachain.com (publicnode) | 10k | yes | yes |
| Flare | FLR, 500 gwei base (650 eth_gasPrice) | 28M | none | **rpc.ankr.com/flare** (official prunes) | flare-api.flare.network (Ankr) | 10k on Ankr | yes | yes |
| Sei EVM | SEI, 50 gwei base | **12.5M** | 12.5M | evm-rpc.sei-apis.com | evm-rpc.sei-apis.com (stingray) | **2,000** | yes | yes |

Traps found and handled:

- **X Layer is OP Stack now** (GasPriceOracle v1.6.0 `isIsthmus()`, reth "xlayer" client): no zkEVM
  counters; the Launchpad CREATE estimates like anywhere else. L1 data fee answers 0.
- **Mantle (Arsia)** no longer inflates `eth_estimateGas`: the 24 KB Launchpad CREATE estimates
  8,507,257 on the real chain vs 8.44M on anvil (`real-gas-probe.sh`). L1 fee comes from the same
  oracle in MNT and is negligible.
- **Berachain's WBERA uses PUSH0**, and `forge script` simulates at the repo's berlin EVM, so
  DeployMainnet died `NotActivated` on `WBERA.decimals()` before sending anything. Fixed with
  foundry.toml `[profile.execnew]`: executes on cancun, compiles every deployed contract
  byte-identically to the default build (all 14 deployed runtimes compared). deploy.sh uses it for
  `EXEC_NEW` chains (Berachain).
- **Sei's 12.5M block gas limit** is the per-tx ceiling: the biggest deploy tx (Launchpad CREATE,
  ~8.44M used, ~10.97M limit with forge's 1.3x) fits with ~1.5M to spare. Do not raise the gas
  multiplier there, and never send the live run through publicnode (its node gas cap is 10M).
- **2^24 per-tx cap** on Ink, Unichain, World Chain and Berachain: every pad tx is below 11M.
- **Flare's official RPC keeps no state history** (missing trie node 1,000 blocks back): forks read
  Ankr's keyless endpoint. Its base fee is 500 gwei, but FLR is $0.0067.
- **Flare WFLR is below the pad's cap-unit ceiling**: $1 of WFLR (~149) exceeds `TOTAL_SUPPLY /
  MAX_OPEN_MCAP` = 100 whole tokens, so WFLR's opening-cap unit is clamped to 100 WFLR (~$0.67; the
  cap's floor/default/ceiling read ~$67 / $3.4k / $6.7M there). gen-env.py `clampUnit`.
- **Non-standard wrapped-native names**: MoeRouter `wNative()`, DragonSwap `WSEI()`, BlazeSwap
  `wNat()` (WETH() reverts on all three). Nothing in the pad or the app's v2 sell path calls WETH().
- **World Chain has no real USDT** (the "USDT"/"USDT0" tokens are spam): USDC only, the pad's USDT
  slot is left empty (DeployMainnet treats it as optional).
- **USD₮0's on-chain symbol** uses U+20AE on Ink/Unichain/X Layer/Berachain/Flare/Sei: everything
  matches pairing assets by address; the app shows "USDT0".
- **HONEY on Berachain** now reads name "Bera USD", symbol "BUSD" (rebrand behind its proxy).
- **anvil's public account 0 has EIP-7702 delegations on real chains** (code `0xef0100…`; its
  fallback sweeps or rejects native): the LaunchBundler refund to it reverted on the Unichain fork.
  The real deployer `0xa627…4444` has no code anywhere, so forks clear account 0's code.
- **Default curve too cheap** on Flare (2 WFLR ≈ $0.01), Sei (≈ $0.13), Berachain (≈ $0.46),
  Mantle (≈ $1): exactly the Monad/Polygon situation - custom curves (floors below) are the curve
  product there; the app's `curveTooCheap` already handles it.

## Pairing assets (wrapped native first; units by gen-env.py = cap-units.mjs's rule)

| Chain | Assets |
|---|---|
| Ink | WETH, USDT0, kBTC, USDC (native Circle), USDG, GHO, kHYPE, oUSDT, USDC.e |
| Unichain | WETH, USDC, USDT0, WBTC, HYPE, UNI, SOL, weETH |
| World Chain | WETH, USDC, WLD, EURC, WBTC |
| X Layer | WOKB, USDT0, USDC, USDG, xETH, xBTC, xSOL, USDT |
| Mantle | WMNT, USDC, USDT0, USDT, WETH, mETH, FBTC, USDe, AUSD |
| Berachain | WBERA, BUSD (ex-HONEY), USDC.e, USDT0, WETH, WBTC, NECT |
| Flare | WFLR, USDT0, USDC.e, FXRP, WETH |
| Sei EVM | WSEI, USDC, USDT0, WBTC |

Excluded (in each JSON's `quotesExcluded`): xStocks (corporate-action multiplier), Ondo USDY
(transfer-restricted), staking wrappers, protocol/small-cap tokens, anything under ~$50k of depth.
