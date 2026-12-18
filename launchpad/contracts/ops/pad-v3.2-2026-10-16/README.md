# Pad v3.2: the on-chain platform fee on every route (rehearsed, not live)

User, 2026-10-16: "fees needs to be even after app, not only within app .. for all blockchains" and "it needs to be
up to 6%". Every NEW launch pays the platform its own per-launch rate (0..6%, default 1%, lower-only, pad admin) on
every trade, on any app, router or aggregator, for the token's whole life. The LP is locked forever.

| Stage / chains | Where the fee is charged |
|---|---|
| Curve, all 18 | In-contract: `Launchpad.buy/sell` charge `LaunchToken.platformFeeBps()` (the launch's own rate) |
| Pool, Uniswap-v4 chains (Base, BSC, Arbitrum, OP, Polygon, Unichain, World Chain, X Layer, Ink, Avalanche, Monad, Robinhood, HyperEVM) | `PadFeeHook` on the launch's v4 pool (static `platformFeeBps + baseTaxBps` of every swap). Curves graduate, and direct (V3LP-mode) launches open, through `PadV4Venue`. The token is a plain ERC-20 there. |
| Pool, no v4 (Mantle, Berachain, Flare, Sei, Plasma) | The token's levy on its registered Uniswap-v2-shape pair, both legs. Plasma: canonical Uniswap v2 deployed first (`DeployCanonicalV2`, feeToSetter 0xdead). V3LP refused. |

Source: contracts 60a48c9 (v2-levy path) + 75dbd09 (v4 venue). Port diff for Tron / zkSync: `pad-v3.2-src.diff`.
Aggregator note for KyberSwap: `KYBER_INTEGRATION.md`.

## 2026-10-29: 0.5% of supply to the platform IN THE LAUNCH TX (owner rule), rehearsed on a Robinhood fork

- `PlatformSupply` default 50 bps (setter 0..100 unchanged). `PadLaunchArm.arm` pays the cut to `supplyRecipient` for
  EVERY launch (nothing is held any more; `heldOf`/`release` stay 0 / no-op). On a curve launch it also burns the
  spare (1% - cut) so the pad holds exactly 99% and the pool's token side stays GRAD_LP_SUPPLY (190M): no spare
  tokens at graduation for a venue to pair a donation against.
- `Launchpad`: the cut counts as already sold. The curve ends where `virtualToken` reaches 200M (`CURVE_END_VTOKEN`),
  so buyers take CURVE_SUPPLY plus any of the cut sold back; every sell is capped at the launch's `realBase` (k only
  grows, so the last curve price stays >= 5vb:200M and the pool at gradTarget:190M never opens above it);
  `tokensSold` now only grows (tokens ever bought), so `armMaxBuy` / `armLimits` stay "before any buy" even when
  the cut is sold back (review finding, reproduced and fixed). Launchpad runtime 24,408 B (EIP-170 margin 168).
- Tests: `test/PadV32PlatformSupply.t.sol` 23/23 (sell-everything fuzz never pays more than the reserve, pool price at
  graduation after the cut was sold back, cut into an empty curve pays 0, 2 review regressions); every non-fork
  Launchpad suite 535/535.
- Fork rehearsal (Robinhood, official RPC as fork source: dRPC answers "Unknown state" now; the official node keeps
  ~5-10k blocks, so prebuild both profiles before forking): SMOKE PASS, `platform 0.5% paid at launch ok: 5e24`.
- funding.py robinhood row rewritten from that run (`rehearsal-only/fork-gas.py <run> --write`).
- `deploy.sh` checks `platformSupplyBps == 50`; the smokes expect 0.5% paid at launch + 0.5% burned on curves.
- When rehearsing from a copy, also `--exclude out-execnew` in the rsync (the real tree's out-execnew would replace
  the copy's fresh artifacts).

## Deploy order (per chain, `deploy.sh`, `MODE=live` only with the coordinator)

1. `canonv2` (Plasma only) -> 2. `padv3` (DeployMainnet, `PAD_V32` default, `PAD_V4_VENUE` on v4 chains: rate 1%,
   router unwired, `setV3lpOff()`) -> 3. `v4venue` (v4 chains: PadV4Venue + CREATE2-mined PadFeeHook, wired as router
   and graduator) -> 4. quotes -> 5. bundler -> 6. swap layer. The pad refuses every leaky launch between 2 and 3.

## Rehearsal (forks of all 18 chains, final source, 2026-10-16): 18/18 SMOKE PASS

- v2-levy chains: `v3off`, curve, custom curve at the floor, bundle (app bundle fee 0), powers (curve launch:
  reassign + community + claim, pair and burned LP untouched), `fee` at 0 / 100 / 600 bps on the chain's REAL v2
  router (curve buy+sell exact, router buy exact, wallet transfer unlevied, 100% sell from a plain seller exact,
  lower-only, lowering moves nothing).
- v4 chains: `v4venue` wiring, curve + custom graduate onto the hooked pool, bundle, `direct4` (direct v4 launch +
  atomic opening buy + 3-leg bundle through the venue), `powers4` (fee rights move, position never), `fee4` at
  0 / 100 / 600 bps (curve, venue buy, 100% venue sell: platform and creator cuts exact, lower-only).
- Smoke sizing traps (rehearsal only): Flare bundle at 2.5x and 15-leg chunks (28M block), Sei bundle at 1.25x
  (12.5M block; the worst-case 1-leg launchAndBuy with a holders vault uses ~9.88M), fee/powers smokes at 2x
  (a 100% sell zeroes the seller: EIP-3529 refund). Never edit `deploy.sh` while a run is using it (zsh reads it
  incrementally): run from a copy.

## Funding (funding.py --report, read-only, 2026-10-16): about $13.75 still needed in total

Per chain the deploy grew ~3-17% over v3.1 (Launchpad + the v4 venue/hook on v4 chains, +4.7M gas for the
canonical v2 on Plasma, which is still under $0.01). Same deployer 0xa6274c9b22C127143B201294EDdc51C344444444.
