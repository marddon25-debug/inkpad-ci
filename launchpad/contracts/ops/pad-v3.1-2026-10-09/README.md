# Pad v3.1 on eighteen EVM mainnets, 2026-10-09 / 2026-10-15 (rehearsed, not live)

Pad v3.1 is `src/Launchpad.sol` as of 2026-10-09: the CRITICAL A-1 fix (a pre-initialized V3LP pool
is snapped to the intended price), the review fixes of the same day (PoolSnapper 1-wei snap, curve
sell clamp), and per-launch **custom curves** (`launchCurve`, `launchCurveAndBuy`, `curveOf`, event
`CurveConfigured`; graduation at 4 x the virtual base; floor = the immutable `MIN_CURVE_VIRTUAL_BASE`).

The same stack goes to all ten chains:

- **New pad on the four live chains** (pad v3 since 2026-09-26): `robinhood`, `bsc-mainnet`,
  `monad-mainnet`, `base-mainnet`. Their current pad moves to `legacyLaunchpads` in the web config.
- **First pad on the six new chains** (never deployed): `arbitrum-one`, `op-mainnet`,
  `polygon-mainnet`, `avalanche-mainnet`, `plasma-mainnet`, `hyperevm-mainnet`.

Arc is out of scope (6-decimal base: no curves; separate launcher). Built on
`../pad-v3-2026-09-27-six-chains` (copied, not edited) with the four live chains' facts, venues,
pairing assets and cap units from `../pad-v3-2026-09-26`. Nothing here has been run live.

## 2026-10-16: 200-wallet bundles - floored follow-up chunks in the LaunchBundler

A creator can bundle-buy into up to 200 wallets, at launch and as a post-launch bulk buy. Up to 50
legs go into the launch tx (`launchAndBuy`, the pad's own `n <= 50`; Launchpad unchanged), the rest
in follow-up chunks, each re-quoted on live state right before signing. Chunks needed per-leg slippage
floors the bundler did not have, so `src/LaunchBundler.sol` gained (old entry points unchanged):

- `bundleBuyCurveMin(token, recipients, amounts, minTokensOut, feeBps, deadline)` payable: every leg
  `pad.buy(token, amounts[i], minTokensOut[i], ...)`, forwards its balance delta, `got >= min`, floor
  required ("floor0"), NO leg skipped (a graduated curve reverts the chunk), refund/fee as
  `bundleBuyCurve`. MAX-BUY: the chunk is ONE buy for the pad's per-tx cap - the pad does not expose
  the window, so while one can be open (`token.launchTime() + 1 day`) the chunk's total is tried as a
  single pad buy in a reverted self-call (`probeBuy`, self-only, always reverts `ProbeOk`); `MaxBuy`
  -> "maxbuy-tx". Clamped 1 ppm + 2 wei under graduation so the probe never pays for one.
- `bundleBuyV3LPMin(...)` payable: `bundleBuyV3LP` with required per-leg floors (router-checked).

Tests `test/LaunchBundlerChunks.t.sol` (17): exact quotes as floors, floor+1 / front-run / floor0
reverts, no skipping, last-leg graduation refund, maxbuy-tx spread over 40 legs, gross vs net under a
30% launch tax, window expiry at launchTime + 1 day, no false block near graduation, probe self-only,
other errors bubble, a 200-leg chunk (17.3M gas: over 2^24, hence chunking), V3LP floors.

Rehearsed on forks of ALL 18 chains (`rehearsal-only/record-2026-10-15-bundle200/`, 18/18 SMOKE
PASS): `bundle()` now also sends launchAndBuy x1/xN legs, bundleBuyCurveMin x1/x21, bundleBuyV3LPMin
x1/x11, worst case (2% tax, 30% launch premium, holders vault, fresh recipients);
`rehearsal-only/bundle-gas.py` turns them into per-leg gas (`bundle-gas.txt`) for
`web/lib/bundle/evmCapacity.ts`. Smoke sizing: Sei 2 and Flare 2 opening legs (deploy.sh
`BUNDLELEGS`): forge's 1.3x (Flare 3x) limits otherwise pass their 12.5M / 28M blocks. Per-tx gas
ceilings measured read-only on the real chains (`txcap-probe.py`, `txcap-2026-10-15.txt`): 2^24 on
Base, BNB Chain, OP, Unichain, World Chain, Ink, Berachain, Arc; Sei 12.5M block; Flare 28M block;
HyperEVM 30M big blocks (3M small); Polygon 2^25; the rest 31M+. A bundler chunk needs ~1.28x its
gasUsed as a LIMIT (it resets its balances to zero: EIP-3529 refund after execution); chunk sizes are
planned on limits. The bundler's address changes at publish, as before.

## 2026-10-15 (later): platform receiver powers - creator rewards, tax, community

The user's request: "the platform owner can change LP ownership and can change creator rewards and
taxes receivers... could be even community of that token, the holders at that time". Added before any
pad v3.1 goes live, so it applies to every launch on the 18 chains. Contracts:

| Power (all on the pad's `TimelockLocker`, `onlyOwner` = the platform owner) | What it moves |
|---|---|
| `setCreatorReceiver(token, r)` | the creator's share of the locked LP's fees (`r == 0`: back to the creator) |
| `setTaxReceiver(token, r)` | the creator tax: `LaunchToken.treasury` (no vault), or the vault's creator payout `RewardsVault.payee` (the creator keeps the vault's config role; holders' and marketing slices unchanged). The curve's tax follows: `Launchpad._taxSink` now reads `token.treasury()` |
| `setCommunity(token, root, total, snapshotRef)` | both of the above into the launch's **CommunityPool** (an EIP-1167 clone of the impl the deploy wires with `setCommunityImpl`): holders in the snapshot claim pro rata via `claim(epoch, holder, weight, proof)`; a re-snapshot opens a new epoch, earlier epochs stay claimable; leaving community mode closes the open epoch |
| `receiverOf(token)` (view) | creator-rewards receiver + mode, tax receiver + mode, the pool |

Chosen: a dedicated merkle **CommunityPool** (epochs, per-holder claimed amounts, per-epoch payout cap so
an oversized snapshot can never drain another epoch), not the RewardsVault - the vault pays CURRENT
holders continuously and only exists on launches with a holders split. Every change emits an event
(`CreatorReceiverChanged`, `TaxReceiverChanged`, `CommunitySet`, `TaxReceiverSet`, `PayeeSet`,
`EpochStarted`, `EpochClosed`, `Claimed`).

**The hard line holds.** No new function touches liquidity: `Position.creator` (whom `unlock`
releases the principal to after its timelock) is never changed by them, fee collection still only
pokes and collects fees, nothing calls a pool, and v2-graduated LP in `V2LpLocker` is untouched (its
LP fees live inside the locked LP, so on those launches only the creator tax is reassignable).
`PlatformLocker` (the public lock product) is not in the launch path and is unchanged.
`test/PlatformReceiverPowers.t.sol` (10 tests): owner-only on every entry point (and the token/vault
hooks answer only the locker), each power, claims summing exactly to the accrued amount, double claim /
bad proof / foreign proof / unknown epoch refused, re-snapshot epochs, an oversized snapshot capped,
vault launches, and the invariant: after every power the locked position's liquidity, the pool's
liquidity, price and both reserves, the principal beneficiary and the unlock time are unchanged. The
rehearsal smoke `powers()` repeats that on every fork with the deployed contracts (reassign, community,
claim, then the same LP checks).

Rehearsed on forks of ALL 18 chains (`rehearsal-only/record-2026-10-15-powers/`): every chain passes
the full smoke set plus `powers()`; the admin tool ran end to end on the Base fork (snapshot of 3
holders, `setCommunity`, three claims with the tool's proofs, 2 wei of rounding left). Deploy gas rose
by ~2.4M per chain (CommunityPool impl ~0.9M, the bigger locker inside the Launchpad CREATE ~1.2M,
`setCommunityImpl`): the funding report at 22:37 UTC says the eight new chains need about $2.4 in all
(was ~$1.95), all eighteen ~$9.6.

Sizes: Launchpad runtime 24,131 B (EIP-170 margin 445 B); its initcode 45,778 B (EIP-3860 limit
49,152) because it creates the bigger locker. The Launchpad CREATE now uses ~9.72M gas (was 8.44M),
so **Sei** (12.5M block gas = per-tx ceiling) gets `--gas-estimate-multiplier 120` (deploy.sh
`GASMULT`); every other chain keeps forge's 1.3x (biggest limit ~12.6M, under every 2^24 cap).

Web: the create page shows "The platform can reassign this token's creator rewards and tax receiver
(e.g. to the community)" before signing on v3.1 pads; the token page shows the current receivers and
a claim button for snapshot holders (`components/CommunityRewards.tsx`, proofs from the static
`/community/<chain>/<token>/epoch-<n>.json`); `lib/communityRewards.ts` builds the tree
(`scripts/community-rewards.test.mjs`). Admin tool: `node --experimental-strip-types
community-snapshot.mjs --chain <key> --token <0x..>` rebuilds holder balances from Transfer logs
(excluding pool/pair, pad, router, locker, presale vault, bundler, graduator + V2 locker, vault,
community pool, the token, zero and dead), writes the proof file into `web/public/community/...`, and
prints the owner's one `setCommunity` transaction (it holds no key; `--send-anvil` only on a local
fork). Tron mirror: `receiver-powers-2026-10-15.diff`.

## 2026-10-15: eight more chains, and the LaunchBundler fixes (all 18 rehearsed, not live)

**Ink, Unichain, World Chain, X Layer, Mantle, Berachain, Flare, Sei EVM** get the same stack as
the ten below (pad, router, locker, presale vault, curve graduator + V2 locker, pairing assets with
cap units, bundler, swap layer). Research, venues and every trap: `chains-research-8.md` and
`chains-research-8/<key>.json`; env files by `gen-env.py`; floors by `floors.py` at the 2026-10-15
price. The ten keep their 2026-10-09 envs and floors.

**LaunchBundler fixed** (`src/LaunchBundler.sol`, regression tests `test/LaunchBundlerFixes.t.sol`;
found by the Tron port): (1) `pad.buy` returns the GROSS curve output, so forwarding it overdrew the
bundler and every bundle on a curve launch with a creator tax reverted - each leg now forwards its
balanceOf delta; (2) a leg that fills the curve is clamped and graduates it - later legs reverted
`NotCurve` and the clamp refund stayed in the bundler - now later legs are skipped (`LegSkipped`),
all unspent base is unwrapped and refunded to the caller in native, and the fee is charged on what
was spent only. The Launchpad's bytecode is unchanged (24,073 B); only the bundler's changed, so all
18 chains were re-rehearsed with a new smoke, `bundle()`: a 1%-taxed curve bought by a 3-leg bundle
that over-fills it. The LIVE pad v3 bundlers on Robinhood, BNB Chain, Monad and Base carry both
bugs (read-only fork probe, `rehearsal-only/LiveBundlerProbe.t.sol`, record below; none holds
stranded funds today: base and native balance 0, read 2026-10-15); Arc's pad is V3LP-only, so
`bundleBuyCurve` cannot run there. The new pads' bundlers replace them at the v3.1 publish.

| Chain | v3 venue | Curves graduate into | Floor (`MIN_CURVE_VIRTUAL_BASE`) | Deploy gas (fork) | V3LP launch (open+buy) | Default / custom / bundle smoke | Fund (1.5x at today's gas) |
|---|---|---|---|---|---|---|---|
| ink-mainnet | Uniswap v3 | Uniswap v2 | 0.41 WETH ($1,006) | 26.53M | 7.61M (7.80M) | 5.22M / 5.70M / pass | 0.000042 ETH ($0.10) |
| unichain-mainnet | Uniswap v3 | Uniswap v2 | 0.41 WETH ($1,006) | 26.54M | 7.61M (7.80M) | 5.22M / 5.70M / pass | 0.000061 ETH ($0.15) |
| worldchain-mainnet | Uniswap v3 | Uniswap v2 | 0.41 WETH ($1,006) | 26.34M | 7.61M (7.80M) | 5.22M / 5.72M / pass | 0.000062 ETH ($0.15) |
| xlayer-mainnet | Uniswap v3 | Uniswap v2 | 8.5 WOKB ($1,002) | 26.51M | 7.61M (7.80M) | 5.22M / 5.72M / pass | 0.000795 OKB ($0.09) |
| mantle-mainnet | Uniswap v3 (Oku) | Merchant Moe v2 | 1,900 WMNT ($1,006) | 26.53M | 7.61M (7.80M) | 2.89M / 3.39M / pass | 1.99 MNT ($1.05) |
| berachain-mainnet | Kodiak v3 | Kodiak v2 | 4,400 WBERA ($1,022) | 26.44M | 7.61M (7.83M) | 4.71M / 5.22M / pass | 0.42 BERA ($0.10) |
| flare-mainnet | SparkDEX v3.1 | SparkDEX v2 | 150,000 WFLR ($1,007) | 26.37M | 7.65M (8.35M) | 4.78M / 5.71M / pass | 25.7 FLR ($0.17) |
| sei-mainnet | Uniswap v3 (Oku) | DragonSwap v1 | 16,000 WSEI ($1,007) | 26.33M | 7.61M (7.80M) | 5.24M / 5.74M / pass | 2.17 SEI ($0.14) |

The ten re-rehearsed the same day with the fixed bundler all pass too (gas within 0.3M of the
2026-10-09 tables below; funding.py now carries the 2026-10-15 numbers for all 18:
`rehearsal-only/record-2026-10-15/`). Funding report at 20:16 UTC: the eight need about **$1.95 in
all**; send ~2x for gas moves (0.0001 ETH each on Ink/Unichain/World Chain, 0.002 OKB, 4 MNT, 1 BERA,
50 FLR, 5 SEI). BNB Chain (0.0222 BNB) and Monad (65 MON) are already funded.

What changed in the tooling for them (the ten behave exactly as before):

- `deploy.sh`: the eight's RPCs (REAL / ALT / history-keeping FORKSRC), ports 8641-8648 (Mantle 8659:
  a local http.server holds 8645), labels, explorers; `EXEC_NEW` (Berachain) runs forge on
  foundry.toml `[profile.execnew]` - WBERA uses PUSH0 and forge's berlin simulation died
  `NotActivated` before sending; that profile executes on cancun and compiles every deployed
  contract byte-identically to the default build. The rehearsal rsync skips the non-EVM trees
  (near/stellar/tron/sui/aptos/solana: rsync exit 23 while other builders rebuild them), clears the
  EIP-7702 code anvil's public account 0 carries on real chains, gives Flare's smoke txs 3x gas
  (WNat deposit), runs the new `bundle()` smoke, and `KEEP_FORKS=1` leaves forks up to trace a failure.
- `gen-env.py` (`CHAINS8`, 0.25%-tier detection, optional USDT, EIP-55, WFLR cap-unit clamp to the
  pad's 100-token ceiling), `floors.py` (`PRICE_DATE`), `funding.py` (ids, natives, OP-stack L1 fee
  oracle on Ink/Unichain/World/X Layer/Mantle), `rewire.py` (`NEW8`, capUnits rows from
  chains-research-8), `verify.sh` (chain ids; Sourcify supports all eight), `live-run.sh` /
  `live-bridge.sh` (the 18-chain list), `rehearsal-only/fork-gas.py` (`--write` merges the chains a
  run measured, keeps the rest). `watch-step.zsh` and `publish.sh` are chain-generic: nothing to add.
- `real-gas-probe.sh <chain>`: read-only `eth_estimateGas` of the Launchpad CREATE on the real chain
  (Mantle 8.51M vs 8.44M on the fork: its node prices plain EVM gas since Arsia).
- Web (`web/`): MAINNET_TARGETS + META for the eight (`launchpad: ""`, hidden), GeckoTerminal slugs,
  `NEXT_PUBLIC_RPC_<KEY>` overrides, v2 venues in `lib/externalVenues.ts` (Uniswap v2 on four; the
  forks as their own protocols: Merchant Moe v2, Kodiak v2, SparkDEX v2, DragonSwap v1, named as
  such in the UI), v3 labels (Kodiak v3, SparkDEX v3.1), Multicall3 declared for X Layer, Mantle,
  Berachain and Flare (`lib/wagmi.ts`). `scripts/curve-custom.test.mjs` no longer asserts "no chain
  has curveCustom" (publish.sh's own `npm test` would have failed on the first v3.1 rewire).
  Rewire proven on a scratch copy of web/ against the fork manifest: 104 changes, all eight appear
  live (pad, bundler, graduator, swap layer, custom curves at their floors), rerun = 0 changes,
  `tsc` clean, `npm test` 1,592 pass / 0 fail (`rehearsal-only/record-2026-10-15/rewire-8-dry-run.diff`).

### To go live on the eight (owner)

```zsh
cd /Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts/ops/pad-v3.1-2026-10-09
python3 floors.py && python3 funding.py --report ink-mainnet unichain-mainnet worldchain-mainnet xlayer-mainnet mantle-mainnet berachain-mainnet flare-mainnet sei-mainnet
# 1. fund 0xa6274c9b22C127143B201294EDdc51C344444444 on each (amounts above)
# 2. one key holder for just the eight (without ONLY it takes all 18, and BNB Chain + Monad are funded already):
mkdir -p run-live && ONLY="ink-mainnet unichain-mainnet worldchain-mainnet xlayer-mainnet mantle-mainnet berachain-mainnet flare-mainnet sei-mainnet" python3 -c 'import subprocess; subprocess.Popen(["/bin/zsh","live-run.sh"], start_new_session=True, stdout=open("run-live/watch.log","ab"), stderr=-2)'
#    or per chain from the browser wallet, no key on this machine:
zsh live-bridge.sh <chain>
```

Each chain deploys within a minute of its gas landing, then `publish.sh` rewires the app, tests,
adds it to production `NEXT_PUBLIC_CHAINS`, deploys, and verifies on Sourcify.

## Files

| File | What it does |
|---|---|
| `deploy.sh` | `MODE=rehearse` (anvil forks, anvil's public key, scratch copy of the tree, smoke launches) or `MODE=live`. `SIGNER=key` (default), `bridge` (browser wallet through `wallet-bridge.mjs`), or `unlocked` (rehearses the wallet path). `ONLY=`, `RESUME=1 SKIP="padv3:<chain> ..."`, `WITH_SWAP=1`. Steps per chain: `padv3` (DeployMainnet: pad, router, locker, presale vault, and the CurveGraduator + V2LpLocker where the chain has a v2 venue), `quotes`, `bundler`, `swap` (six new chains only). |
| `padv3-<chain>.env` | Per-chain facts, incl. `MIN_CURVE_VIRTUAL_BASE`, `V2_FACTORY_FOR_CURVE`, and for the four live chains `REPLACES_*` = today's pad. The six are generated by `gen-env.py`; the four are the 09-26 files plus the venue and floor lines. |
| `floors.py` | The floor table below; checks every env file against it (`--md` prints the table). |
| `live-run.sh` | **The one live command with the key.** Hidden macOS dialog (shows each chain's current shortfall), derived-address check against `0xa627...4444`, then holds the key in memory only (never argv, disk or history) for up to 72 h and deploys each chain within a minute of its gas landing, then publishes it. One holder at a time (`run-live/holder.pid`). |
| `live-bridge.sh <chain>` | **The one live command without a key**: SIGNER=bridge for one chain, then publish. Writes `run-live/manual-<chain>` first so a key holder never races it. Live, the bridge page only accepts `0xa627...4444` (`BRIDGE_ANY_ACCOUNT=1` to lift). |
| `watch-step.zsh` | Sourced by `live-run.sh` each minute (never run directly): funding check, deploy, publish; HyperEVM big blocks on/off around its deploy; `run-live/done-<chain>` after a deploy. |
| `funding.py` | `--report`: per chain, the deployer's balance, what the deploy needs at this minute's gas price, and the shortfall (+ USD). Without `--report`: the `ready/wait` lines `watch-step.zsh` reads. Read-only. |
| `publish.sh <chain>...` | No key. Rewires the app (`rewire.py --only`), runs tsc + `npm test` (restores `chains.ts`, `robinhood.json`, `capUnits.json` on failure), appends to production `NEXT_PUBLIC_CHAINS` only the chains not listed yet, refuses if a `NEXT_PUBLIC_CURVE_GRADUATOR_<CHAIN>` override would shadow the new graduator, deploys to Vercel, waits for 0xvault.dev to list them, runs `verify.sh`. |
| `rewire.py <manifest> [--dry] [--only] [--web DIR] [--keep-from-block]` | Points `web/lib/chains.ts` and `web/lib/generated/robinhood.json` (+ `capUnits.json` for the six) at a run's manifest. See "Rewire" below. |
| `verify.sh`, `verify-plan.py` | Sourcify verification of every contract a live run created (112 contracts for all ten; inlines the 09-26 `verify.sh` functions). |
| `hyperevm-big-blocks.mjs`, `wallet-bridge.mjs` | Unchanged from the six-chain folder. |
| `rehearsal-only/` | `SmokePad.s.sol` (`curve()`, `custom()`), `smoke-v3.mjs`, `fork-gas.py --write` (fills funding.py's gas tables), `watch-step-test.zsh` (18 checks), `fake-wallet.mjs` (plays the bridge page on a fork), `record-2026-10-09/` (logs, fork manifest, costs, rewire diff, funding report). These LAUNCH TOKENS: never live. |

## Custom-curve floor per chain (`MIN_CURVE_VIRTUAL_BASE`)

About $1,000 of the base at the 2026-10-09 prices, rounded UP to two significant figures (three where
two would overshoot by more than 5%: Polygon). All whole gwei. Immutable on the pad.

| Chain | Base | Price 2026-10-09 | Floor | = USD | `MIN_CURVE_VIRTUAL_BASE` (wei) | Graduates at (4x) |
|---|---|---|---|---|---|---|
| robinhood | WETH | $2,488.64 | 0.41 WETH | $1,020.34 | 410000000000000000 | 1.64 WETH |
| bsc-mainnet | WBNB | $739.37 | 1.4 WBNB | $1,035.12 | 1400000000000000000 | 5.6 WBNB |
| monad-mainnet | WMON | $0.0247755 | 41,000 WMON | $1,015.80 | 41000000000000000000000 | 164,000 WMON |
| base-mainnet | WETH | $2,488.64 | 0.41 WETH | $1,020.34 | 410000000000000000 | 1.64 WETH |
| arbitrum-one | WETH | $2,488.64 | 0.41 WETH | $1,020.34 | 410000000000000000 | 1.64 WETH |
| op-mainnet | WETH | $2,488.64 | 0.41 WETH | $1,020.34 | 410000000000000000 | 1.64 WETH |
| polygon-mainnet | WPOL | $0.098945 | 10,200 WPOL | $1,009.24 | 10200000000000000000000 | 40,800 WPOL |
| avalanche-mainnet | WAVAX | $10.18 | 99 WAVAX | $1,007.82 | 99000000000000000000 | 396 WAVAX |
| plasma-mainnet | WXPL | $0.084 | 12,000 WXPL | $1,008.00 | 12000000000000000000000 | 48,000 WXPL |
| hyperevm-mainnet | WHYPE | $85.32 | 12 WHYPE | $1,023.84 | 12000000000000000000 | 48 WHYPE |

## Rehearsal, 2026-10-09 (all ten pass)

`MODE=rehearse zsh deploy.sh` from a fresh rsync of the tree (Launchpad 24,072 bytes), each chain
forked just before its own steps. Per chain: deploy, read-backs (admin, fee recipient,
`MIN_CURVE_VIRTUAL_BASE`, graduator factory), all pairing assets configured and read back, bundler,
swap layer (six new chains), then the smoke: a V3LP launch on the base without and with an opening
buy, a V3LP launch on a stable, a default curve bought to graduation (`curveOf` = (2, 8) ether,
realBase = 8 ether), and a **custom curve at exactly the floor via `launchCurveAndBuy`** in one
transaction: one gwei under the floor and one wei off the gwei grid are refused, `CurveConfigured`
and `curveOf` read (floor, 4 x floor), and it graduated with realBase exactly 4 x floor (into a v2
pair holding exactly 4 x floor of base on the v2 chains).

| Chain | Fork source | Curves graduate into | V3LP launch gas (open+buy) | Default curve gas | Custom curve (`launchCurveAndBuy`) gas |
|---|---|---|---|---|---|
| robinhood | dRPC | v3 | 7.61M (7.80M) | 7.30M | 8.00M |
| bsc-mainnet | blastapi | PancakeSwap v2 | 7.80M (8.00M) | 5.96M | 6.47M |
| monad-mainnet | rpc.monad.xyz | Uniswap v2 | 7.61M (7.78M) | 5.22M | 5.70M |
| base-mainnet | mainnet.base.org | Uniswap v2 | 7.61M (7.79M) | 5.22M | 5.72M |
| arbitrum-one | arb1.arbitrum.io | Uniswap v2 | 7.61M (7.82M) | 5.22M | 5.74M |
| op-mainnet | mainnet.optimism.io (throttled) | Uniswap v2 | 7.61M (7.79M) | 5.22M | 5.72M |
| polygon-mainnet | dRPC | Uniswap v2 | 7.61M (7.80M) | 5.22M | 5.73M |
| avalanche-mainnet | api.avax.network | Uniswap v2 | 7.61M (7.80M) | 5.22M | 5.70M |
| plasma-mainnet | rpc.plasma.to | v3 | 7.61M (7.80M) | 7.30M | 7.99M |
| hyperevm-mainnet | rpc.hyperliquid.xyz (30M blocks) | v3 | 7.51M (7.72M) | 7.19M | 7.89M |

Also rehearsed: `SIGNER=bridge` end to end on Robinhood (bridge + `fake-wallet.mjs` signing all 8
transactions, the 96-asset setQuotes through `cast send`), `SIGNER=unlocked` on Monad, and
`watch-step-test.zsh` (all 18 checks).

### Deploy gas measured on the forks (funding.py's tables)

| Chain | Gas used | Sum of gas limits | Biggest limit | Calldata bytes |
|---|---|---|---|---|
| robinhood | 25,607,965 | 32,373,630 | 10,975,370 | 103,195 |
| bsc-mainnet | 24,632,337 | 32,389,039 | 10,968,955 | 113,571 |
| monad-mainnet | 24,433,213 | 31,544,975 | 10,969,569 | 113,183 |
| base-mainnet | 24,432,897 | 32,184,215 | 10,964,682 | 113,251 |
| arbitrum-one | 26,386,026 | 34,051,120 | 10,979,989 | 122,201 |
| op-mainnet | 26,310,347 | 34,643,010 | 10,964,697 | 122,201 |
| polygon-mainnet | 26,296,263 | 34,630,533 | 10,962,464 | 122,137 |
| avalanche-mainnet | 26,329,317 | 34,669,824 | 10,965,136 | 122,201 |
| plasma-mainnet | 23,022,952 | 30,418,368 | 10,965,215 | 106,713 |
| hyperevm-mainnet | 23,074,689 | 30,470,030 | 10,964,933 | 106,649 |

Robinhood's pairing-assets transaction alone is 4.90M gas (96 assets). The biggest single
transaction everywhere is the Launchpad CREATE (8.44M used, ~10.97M limit), under OP's 2^24 cap.

### Funding at 2026-10-09 ~16:13 UTC (`python3 funding.py --report`)

| Chain | Gas price | Deployer balance | Needs (1.5x margin) | Still to send |
|---|---|---|---|---|
| robinhood | 0.0215 gwei | 0.000539 ETH | 0.000896 ETH | 0.000357 ETH |
| bsc-mainnet | 0.05 gwei | 0.000026 BNB | 0.001847 BNB | 0.001821 BNB |
| monad-mainnet | 102 gwei | 64.98 MON | 4.83 MON | 0 (ready) |
| base-mainnet | 0.006 gwei | 0 | 0.000239 ETH | 0.000239 ETH |
| arbitrum-one | 0.02 gwei | 0 | 0.000846 ETH | 0.000846 ETH |
| op-mainnet | 0.001 gwei | 0 | 0.000069 ETH | 0.000069 ETH |
| polygon-mainnet | 278.5 gwei | 0 | 12.17 POL | 12.17 POL |
| avalanche-mainnet | 5 gwei | 0 | 0.1975 AVAX | 0.1975 AVAX |
| plasma-mainnet | 0.0014 gwei | 0 | 0.000048 XPL | 0.000048 XPL |
| hyperevm-mainnet | 0.1 gwei | 0 | 0.00346 HYPE | 0.00346 HYPE |

About $8.62 in all. Gas prices move: send ~2x, and rerun the report before the live run. HyperEVM
also needs the deployer to become a HyperCore user (a small credit on HyperCore) for big blocks.

## Rewire

For the four live chains the CURRENT pad moves to the front of `legacyLaunchpads` (existing entries
kept), and the new launchpad, locker, router, presale vault, bundler, curve graduator + V2 locker
and fromBlock replace the old ones; their swap layer stays. The six new chains get every address,
fromBlock and their cap units. Every chain gets `curveCustom: { minVirtualBase: "<wei>" }`, top-level
next to `quotes` (Robinhood's in `robinhood.json`). Every replacement must find exactly one target, and
a rerun is a no-op. Proven only against copies: `--dry --web <scratch copy>` against the rehearsal
manifest gives 112 changes (`rehearsal-only/record-2026-10-09/rewire-dry-run.diff`); applied to a full
scratch copy of the web tree, `tsc --noEmit` passes.

**fromBlock caveat.** The web's per-token log sweeps start at max(token deploy block, `fromBlock`), so
moving `fromBlock` forward on a chain that keeps a legacy pad hides that pad's earlier trade history
on token pages. It moves because the plan asks for it; `--keep-from-block` keeps the old value.

## Chain facts the tooling acts on (measured 2026-10-09)

- **BNB Chain** public nodes keep about 2 minutes of state ("missing trie node" 400 blocks back), so
  its fork reads blastapi (keeps history, 429s: anvil throttled). Live sends use bsc-dataseed.
- **Robinhood's** RPC keeps ~4,000 blocks (~7 min) and rate-limits read bursts: forks read dRPC, and
  every read-back here retries.
- **Polygon and OP** publicnode refuse any historical read (403): forks read dRPC / the official RPC.
  Polygon's gas price was ~280 gwei; live sends add the 30 gwei tip it requires.
- **OP's official RPC** rate-limits, and an anvil fork that exhausts its retries PANICS (first
  attempt died in the OP smoke): every fork is throttled (`--compute-units-per-second`, more retries).
- **Avalanche** publicnode prunes within minutes; forks read api.avax.network.
- **Monad** charges the gas LIMIT; funding.py budgets the sum of limits there.
- **Arbitrum**: fromBlock comes from the Launchpad's creation receipt (in-EVM block.number is L1's).
- **HyperEVM**: five deploy transactions exceed the 3M small block; the live run refuses to start until
  `eth_usingBigBlocks(deployer)` is true. Launches there need big blocks too (7.5M to 7.9M gas).
- Each chain is forked just before its own steps and stopped after them.
- solc 0.7.6 now runs natively: no `--skip` flags anywhere.

## To go live

```zsh
cd /Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts/ops/pad-v3.1-2026-10-09
python3 floors.py && python3 funding.py --report          # read-only: floors match, what to send
# with the key (holds it up to 72 h, deploys each chain as its gas lands, then publishes it):
mkdir -p run-live && python3 -c 'import subprocess; subprocess.Popen(["/bin/zsh","live-run.sh"], start_new_session=True, stdout=open("run-live/watch.log","ab"), stderr=-2)'
# or one chain from the browser wallet (no key on this machine):
zsh live-bridge.sh <chain>
```

Its log is `run-live/watch.log`. By hand after a stop: `KEY` from a new dialog with
`RESUME=1 SKIP="<finished steps>"`, then `zsh publish.sh <chains>`; `DRY=1 zsh publish.sh <chains>`
shows the rewire diff and the planned chain list without changing anything (it still pulls the
production env to read the chain list, and deletes it right after).
