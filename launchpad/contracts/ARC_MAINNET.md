# Arc mainnet release work

Reviewed September 15, 2026. Argus publishes `https://rpc.arc-scan.org` and
`https://arc-scan.org` in its [integration bundle](https://arguspad.io/argus-v4.json).
The RPC returned chain `5042` and fresh blocks; canonical Uniswap and USDC code is readable.
It intermittently returns upstream errors; earlier batch requests failed in our checks. The old
`arcexplorer.org/rpc` proxy was stale; that observation does not apply to every Arc RPC.

## Which ARGUS implementation?

The [original ARGUS creation](https://arc-scan.org/tx/0x0a1bf7818c3003f4d8975b764626fb8e732857e3679c86a186d5e85f2464581c)
used legacy V3 Portal `0x0F1C7Cb26D6cD36BD4189E41947658b39437587A`:

- 1B tokens, 3,000 USDC opening value, 40 native USDC opening buy;
- 69,000 USDC was a **milestone**, not the liquidity range endpoint;
- NPM position `6978` uses ticks `[-887200, 403400]`, with milestone tick `372200`;
- 1% pool fee and 1% buy/sell tax.

Current Argus uses V4 Portal #7, `0xB021Be536808f551b31789422Fd28a6c9c6e97Da`.
Its official bundle and on-chain reads agree on the Uniswap V4 managers, 1% pool fee,
spacing 200, and separate per-launch hook/splitter/locker contracts. It funds opening
buys through ERC-20 approval. The original token and current platform are different release
targets. See [the comparison and outstanding work](../ARC_ARGUS_RELEASE.md).

## Existing V3 prototype

`ArcV3Launcher` is an independent **bounded-range prototype** with these properties:

- 1,000,000,000 fixed-supply, 18-decimal token;
- Arc USDC at `0x3600000000000000000000000000000000000000` (6-decimal ERC-20 view);
- canonical Uniswap v3 factory at `0xf0dB7B58379503491D857dB50ac9ece64c653918`;
- 1% pool (`fee=10000`);
- token-only concentrated position from a start to an end market cap;
- optional atomic opening USDC buy (the prototype defaults to 3,000–69,000 and 40 USDC);
- LP minted directly to the non-custodial 90-day locker or `0xdead`;
- a pre-created pool is refused instead of adopting an attacker-selected price.

It does not reproduce original ARGUS liquidity economics: its range ends at 69,000 USDC.
Its direct V3 positions, LP custody and fee rules also differ. It does not implement current
Argus V4. Resolve the chosen design and audit it before a real deployment.

## Simulation

The local mode-600 `.env.operator.arc-mainnet.local` contains the public RPC and proposed fee
defaults. On September 15 the user supplied public sender
`0xa6274c9b22C127143B201294EDdc51C344444444`; only `SIMULATE_SENDER` was updated, without
reading or sourcing the profile or adding a key. Final owner, treasury and economics remain
unconfirmed. Repeated bounded RPC checks exhausted HTTP 503 retries, so this sender's current
balance, code/type and nonce are **unverified**, not zero or ready. The primary keyless lifecycle command is:

```bash
./operator arc-sim
```

It compiles the simulation harness and calls the real Arc node with `eth_call`. No key is
loaded, transaction signed, or deployment persisted. Only a synthetic account's funding and
our linked library's code are overridden; canonical USDC, its native precompiles and the V3
factory are untouched. At block `20,989,386` on September 15, the current-source rerun passed an atomic 40 USDC
opening buy and full sell: `13,193,817.051648214397196725` tokens bought, `39.208107 USDC`
returned, no stranded assets, exact allowances cleared, and native/ERC-20 balances equal.
The pool retained `0.791893 USDC`. See [current policy-v2 evidence](simulation-results/arc-v3-mainnet-2026-09-15-policy-v2.json).
Both locker principal-routing and router sell-tax-policy version 2 were read back. The
simulation rejects stale source artifacts, rechecks execution freshness and uses bounded
transport/JSON-RPC retries. Five HTTP 503 retries were needed for this successful run.
This covers the bounded V3 prototype with zero creator/platform taxes and burned LP, not
Argus parity, V4, nonzero tax settings, real broadcast or the other locker configuration.
Earlier runs exhausted their retries on HTTP 503. Treat RPC availability as an outstanding
operational issue despite the recorded pass. A version marker is not a timed LP-exit proof.

The latest bounded public-wallet check reached chain 5042 and then failed at the head read
with HTTP 503. Use the new public-only command without sourcing any profile:

```bash
./operator arc-wallet --address 0xa6274c9b22C127143B201294EDdc51C344444444
```

The checker returns balance/code/nonce observations only after same-block continuity and
shared-USDC agreement. A failed check leaves them null, not zero. Even a successful observation
does not establish account control, gas sufficiency, pending nonce or multisig policy approval.
The CLI's 19 tests and the existing 34 read-only/preparation tests pass (53 total).

That baseline is historical. The newer **current-source taxed LOCK/BURN × both-orderings
matrix passed 4/4**, ending at block 21,009,326 on September 15 at 15:25:21 UTC, with the
self-beneficiary guard included. [Exact evidence](simulation-results/arc-v3-mainnet-2026-09-15-152521-self-beneficiary-guard-matrix.json).
It includes fee collection, early-lock rejection, a separate seller's full exit and rollback,
but uses synthetic funding and transient `eth_call` state. Matured withdrawal and timed tax
decay were tested only in the separate local/mock suite. None is a real wallet canary.

A deployment-only disposable-fork rehearsal is also available:

```bash
./operator arc-plan
```

This command forks Arc into a disposable local node and uses a synthetic account only there.
It does not broadcast, write deployed addresses into the app, or validate Arc USDC transfers.
The latest `arc-plan` attempt failed on an HTTP 503 upstream state read; this command has
not passed its deployment-plan gate. The successful `arc-sim` proof is separate.

## Unsigned public deployment review

After confirming public owner/fee settings and obtaining the fresh sender nonce, use:

```bash
./operator arc-review --config release.public.json
```

This command does **not** source the operator profile. The explicit JSON must contain exactly
`schemaVersion` (number 1), `chainId` (number 5042), public `deployer`, `owner`, `feeRecipient`,
and canonical unsigned decimal strings for `nonce`, `tradeFeeBps`, `tokenFeeBps`,
`creatorLpFeeBps`, `creationFeeUsdcRaw` (six-decimal USDC units). No defaults or secret fields
are accepted. The declared direct EOA deployer differs from the multisig owner required by our
current script policy; a fee recipient can be the deployer if the user explicitly chooses it.
The owner is still unverified, even when a config passes syntax checks.

The tool checks local source/metadata freshness and compiler configuration, links the library,
predicts the three deployer CREATE addresses and internal locker, and prints six ordered unsigned
calls plus two separate ownership acceptance calls. The owner calls are not invented Safe outer
transactions. No gas price, funding amount or wallet capability is fabricated. Output is review
data only: no RPC, profile/key read, wallet operation, broadcast, approval or file save occurs.
Rebuild the review after any source, settings or nonce change. Metadata consistency is not an
independent compiler reproduction or deployed-runtime verification.

No actual user plan has been prepared with guessed ownership, fee policy or nonce. A review
fingerprint is not a signature, and this command does not bypass the closed release gate.

Once a funded public sender and reviewed owner/treasury addresses are configured, the direct
deployment script can also be simulated:

```bash
set -a
source .env.operator.arc-mainnet.local
set +a
forge script script/DeployArcMainnet.s.sol:DeployArcMainnet --rpc-url "$RPC_URL" -vvv
```

No `--broadcast` means no transaction is sent. The script still refuses the wrong chain,
stale heads, missing canonical contracts, the wrong USDC decimals/symbol, an unavailable 1%
tier, and an underfunded sender.

## Real deployment gate

Our `DeployArcMainnet.s.sol` script's **source-level audit/release gate is closed**. This is
the project's deployment policy, not an Arc network or Uniswap requirement; `ArcV3Launcher`
itself accepts chain 5042. An acknowledgement string,
environment variable, signer or passing test cannot approve that release. The script refuses
broadcasts; keyless rehearsals remain available and do not read `PRIVATE_KEY`.

Before a reviewed release can replace that gate, complete independent audit and remediation,
verify the intended multisig implementation and signer control, and prepare a funded production
signer through a secure wallet flow. Do not copy the throwaway testnet key or send a key in chat.
Then a separately approved deployment must verify receipts, source and wiring, complete both
ownership acceptances, and pass a capped public canary before any frontend activation.
Multisig getter checks are structural checks, not proof of user control or audit clearance.

## Frontend activation

After the canary succeeds, configure the public app with the current RPC and verified
deployment addresses:

```bash
NEXT_PUBLIC_RPC_ARC_MAINNET=https://rpc.arc-scan.org
NEXT_PUBLIC_ARC_V3_LAUNCHER_MAINNET=0x...
NEXT_PUBLIC_ARC_V3_ROUTER_MAINNET=0x...
```

Those variables alone do not make Arc selectable. Promote the reviewed `arc-mainnet` target
into `MAINNET_TARGETS` only after the RPC, explorer, chain identity, source verification,
ownership acceptance, and canary checks pass. The browser client then rechecks the latest
block time, bytecode, canonical USDC/factory/fee tier, and the complete launcher/router
wiring before it asks for an exact USDC approval. Never put a deployer private key in Vercel.

## Still unfinished

- reliable node access for the final plan/broadcast (read-only lifecycle simulation has passed);
- the selected ARGUS generation and a contract implementation with matching economics;
- final chosen release's live wallet proof (synthetic taxed V3 matrix and local/mock lock tests passed);
- verify and fund the supplied sender as needed (native Arc USDC, 18-decimal gas accounting);
- final treasury, multisig platform owner and explicitly approved fee policy;
- independent audit of `ArcV3Launcher`, `LaunchToken`, `LaunchRouter`, and `TimelockLocker`;
- source verification, both ownership acceptances, and the first capped canary deployment;
- approved source/runtime manifest-bound wallet execution, receipt ingestion and persistent indexing.

The read-only backend HTTP adapter is implemented and offline-tested but remains inactive
without our reviewed deployed manifest. The hosted markets endpoint still returns `not-deployed`.
The source script's five-native-USDC funding guard is not a gas estimate or instruction to transfer funds.

Five optional fork tests live in `test/ArcV3LauncherFork.t.sol`. At block `20,975,723`, real
USDC balance accounting, launcher/router deployment and token-only V3 minting passed. The USDC
transfer and buy/sell tests failed in stock Foundry at Arc system precompiles
`0x1800000000000000000000000000000000000000` and
`0x1800000000000000000000000000000000000001` (`OpcodeNotFound`). These tests preserve the real
bytecode and expose the limitation; replacing it with a mock would not prove mainnet readiness.

## CappedSwapRouter (deployed 2026-09-20)

`0x927AD86dAEb89738101cb955d5744Adf78FED076` - block 21864202, tx
`0xd75306e9e14a6976e2dbabf383c4746b31b62959410ffd1b1b0d3f180d9818e9`, 814,478 gas, $0.017 USDC.
Sourcify `exact_match` on BOTH creation and runtime.

Same router as `ArcSwapRouter` plus one rule: it reverts `ImpactTooHigh` on any trade that
moves the pool more than **5%**. `MAX_IMPACT_BPS = 500` is a `constant` with no setter, so the
deployed cap is readable from source and cannot be changed by anyone, us included.

**It measures impact, not slippage, and that distinction is the whole contract.** A slippage
floor is the caller's own `minOut`; a caller who sets 40% tolerance is free to walk the book
and no floor fires. This reads the pool's own pre-trade `sqrtPriceX96`, computes what the
input *should* have returned at that price, and compares it against what actually landed.
The platform's 0.5% is excluded from the numerator (our fee is not the pool moving, and
charging it against the budget would silently shrink the real cap to 4.5%); a token's
fee-on-transfer tax IS included, because the trader felt it.

### It is deliberately NOT the default venue

`chains.ts` keeps it in `cappedSwapRouter`, separate from `swapRouter`, and nothing routes
there unless a caller asks. On a fresh Pad launch the pool is single-sided and thin by
construction - the first buy moves it far more than 5% - so making this the default would
revert nearly every opening buy, and it would read as "the swap is broken" rather than as a
policy. It exists for pools that must track an off-chain reference, i.e. the tokenized-stock
mirrors, where a 5% band is the product.

### Measured, not asserted

Fork test `test/CappedRouter.t.sol` (4 tests), pool opened at $1,000,000 FDV:

| input | filled | impact |
| --- | --- | --- |
| $100 | yes | 0.85% |
| $1,000 | yes | 0.94% |
| $5,000 | yes | 1.33% |
| $10,000 | yes | 1.81% |
| $25,000 | yes | 3.23% |
| $50,000 | **refused** | - |

Sizing rule for a mirror pool: a full-range constant-product pool hits 5% at `0.0526 * X`, so
the reserve must be **19x** the largest trade you want to allow. A concentrated v3 range does
far better - the real NVDAB/USDT pool on BSC ($1,210,953 reserve) absorbed 1.30x its reserve
inside 5%, hitting the cap at about **$1.57M**. Watch the cliff, not the slope: that pool runs
4.43% at $1.5M and 20.03% at $2M as it exhausts.
