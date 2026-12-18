# Pad v3.1 on Arc mainnet (5042), 2026-10-15 — rehearsed, NOT live

Why: Herd (pushapp/herd) launches memecoins on Arc through Pad. The live Arc pad v3 `0xc6f9a1B6…56C1`
(Sourcify exact match, 2026-09-16) still carries audit **A-1**: `PoolSnapper.openPool` adopts a pool someone
pre-created and initialized at the next token address. Pad v3.1 (`src/Launchpad.sol` since 2026-10-04/09)
snaps that pool to the intended price first. Arc's base is 6-dp USDC, so the pad is V3LP-only (no curve,
no bundler, no swap layer step — Arc keeps its own swap layer).

## Proof

| What | Where | Result |
|---|---|---|
| Live pad source vs disk | Sourcify `/v2/contract/5042/0xc6f9…` | `_createInitPool` calls `snapper.openPool` with no snap; v3.1's `pickVenue` + `seeded == target` check absent |
| Fork test (anvil fork of Arc, real factory/pools/live pad; 6-dp ERC-20 etched at 0x3600) | `test/PadV31PreInitFork.t.sol` | 5/5 pass. Live pad: 1 USDC back-run takes **99.89%** of supply. v3.1: **0.01%** at floor / 1000x cheap / 1000x expensive pre-inits; creator's opening buy identical with or without the pre-init |
| Deploy rehearsal (owner 0xa627…4444 impersonated on a fork, nonce 108) | `deploy-arc.sh` → `rehearsal-2026-10-15/` | 8 txs, 22,087,920 gas, biggest 9,727,636 (< 2^24 Arc cap); 0.4418 USDC at 20 gwei |
| Real Arc mainnet state (eth_simulateV1 on arc.drpc.org, REAL USDC precompiles) | `herd/scripts/arc-launch-sim.mts` | deploy + Herd's approve/`launchAt` OK (launchAt 7.96M gas); A-1 on the real node: v3.1 **0.0099%**, live v3 **99.90%** |
| Herd server end to end (fork) | `herd/scripts/arc-launch-e2e.mts` | build→sign→submit (approve, launchAt) → receipt-verified row + position → New pairs[0], venue "herd" |

Run the fork test:
```zsh
anvil --fork-url https://rpc.mainnet.arc.io --port 8556 --silent &
forge test --match-contract PadV31PreInitFork --fork-url http://127.0.0.1:8556 --skip 'lib/v3-core/**' --skip 'src/vendor/**' -vv
```

## Live addresses (deterministic while the owner's Arc nonce is 108)

Launchpad `0xc9F8054eFB6ca6cad3Cf7e7610D97b51d35820f5`, LaunchRouter `0x9FA12E69626a53e5126c46678385D36E34EF28B5`,
TimelockLocker `0xcDA60226625dFBEE729F72d4A59f7d6052e8d53D`, PresaleVault `0xEef9714DD61bA1C6091011E4116308B6ddC875A1`,
CommunityPool impl `0xB9Abf69Fe3aD145374509E9d8Fa022C313B5d0ab` (nonce 108 = LaunchTokenDeployer via the CREATE2 proxy,
109 VaultFactory, 110 Launchpad). Any other tx from the owner on Arc first shifts them; the script re-predicts.

## Blocker: funding (owner only)

0xa6274c9b22C127143B201294EDdc51C344444444 holds **0.2456 USDC** on Arc (2026-10-15). `MODE=live` refuses under
**1.2 USDC** (spend ≈0.44 + forge's in-flight 2x fee headroom on the 9.7M-gas pad CREATE). Fund it, then:

```zsh
cd /Users/shinshi/Desktop/Desktop/pushapp/launchpad/contracts/ops/pad-v3.1-2026-10-09/arc
MODE=live zsh deploy-arc.sh            # SIGNER=bridge default: browser wallet, only 0xa627…4444 accepted
# or: KEY=<in env, never argv> MODE=live SIGNER=key zsh deploy-arc.sh
```

The live run writes the pad/router/fromBlock into `herd/shared/pad.ts`; then `npm run sim:arc-launch` (now against
the live pad) + `npm test` in herd, rebuild web/dist and `fly deploy -a herd-trade-api --remote-only`. Not done here:
Sourcify verification of the new contracts (`../verify.sh` pattern), and moving 0xvault.dev's Arc `launchpad` in
`launchpad/web/lib/chains.ts` to v3.1 (old pad → `legacyLaunchpads`).
