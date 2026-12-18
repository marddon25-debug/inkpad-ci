# Frozen V4 quote-payout evidence — 2026-09-15

Status: **open release blocker reproduced, not fixed or audit-approved**. This supplements
`../../V4_HOOK_FROZEN.md`; it does not alter the freeze, authorize mainnet V4, or close any
external-audit finding. No production hook, locker, launcher, factory, or vendor code was edited.

## Reproduction

From `contracts/`:

```sh
FOUNDRY_PROFILE=v4 forge test --match-contract QuotePayoutAdversarialTest -vv
```

Result: **10 passed, 0 failed, 0 skipped**. These tests pass by asserting the broken behavior
as well as accounting/positive-control checks, not by assuming every operation should succeed.
The harness constructs its own PoolManager, hook, token, pool, and router fixtures; it does not
import implementation-authored test helpers or the existing `Adversarial.t.sol` harness.

Full V4 regression command `FOUNDRY_PROFILE=v4 forge test --summary` also exited 0:
**87 passed, 0 failed, 0 skipped across five suites** (18 existing adversarial, 5 deployment
guards, 10 new quote-payout evidence, 35 hook, and 19 launch tests). Compiler output retained
the existing `selfdestruct` deprecation warning in `Adversarial.t.sol:805`.

Reviewed frozen source SHA-256 (`src/v4/TaxHook.sol`):
`46b81183e2f8c175583f1940ddd804f7399017c22d687f82eaf7a5188321d0bf`

## Confirmed observations

| Case | Observed result | Test reference |
| --- | --- | --- |
| Warm manager, blacklisted creator | Exact-output buy and exact-input sell both revert; no escrow fallback | `QuotePayoutAdversarial.t.sol:252`, `:260` |
| Warm manager, blacklisted platform | Same two trade routes revert, even though the creator's earlier transfer was valid | `QuotePayoutAdversarial.t.sol:256`, `:264` |
| Cold manager, already-blacklisted creator | Opening exact-output buy succeeds and books claims; redemption fails while block persists | `QuotePayoutAdversarial.t.sol:268` |
| Same cold pool after that first buy | Subsequent quote-paying exact-output buy reverts; token-paying exact-input buy remains live | `QuotePayoutAdversarial.t.sol:299` |
| Fresh pool, unrelated manager quote balance | First exact-output buy uses the hot path and reverts | `QuotePayoutAdversarial.t.sol:313` |
| Malicious quote callback reenters same escrow | Nested call gets `NothingEscrowed`; recipient paid exactly once | `QuotePayoutAdversarial.t.sol:327` |
| Malicious quote callback creates recipient debt | Escrow redemption and warm sell revert with `CurrencyNotSettled`; attempted extra take rolls back | `QuotePayoutAdversarial.t.sol:345`, `:370` |

The cold creator escrow measured **25,226,627,770,235,949,803 raw fixture units**. It survived
three failed redemption attempts by three different callers, separated by one year each, with
the ledger and ERC-6909 claim balance preserved. The independently owed platform escrow still
redeemed. Removing the modeled issuer block then paid the original creator escrow in full.
This is not a deficit or demonstrated theft; it is a recipient-specific payout failure and,
on the hot path, a trader-facing liveness failure.

All hot-path blacklist tests assert rollback of price/tick, policy/volume, trader and manager
balances, both recipients' balances, claims, and escrow. They then remove only the blacklist
and execute the identical trade successfully. These positive controls rule out insufficient
liquidity or an invalid trade as the cause of failure. The platform tests also pin rollback of
the creator cut that was sent earlier in the same failing swap.

## Root causes in frozen source

- `TaxHook.sol:382` selects `inKind` using the **manager-global** balance. Pool-specific
  emptiness is insufficient to select escrow.
- `TaxHook.sol:432`–`:440` assumes ERC-20 transfers cannot be refused and calls `take` directly
  on the hot path. A quote token may revert on a blocked sender/recipient. The failure propagates
  through the hook and unwinds the swap instead of booking an escrow entry.
- `TaxHook.sol:495`–`:507` zeroes escrow before unlock, correctly preventing the tested
  same-entry double redemption. A later failure reverts that write and restores the claim.
- `TaxHook.sol:511`–`:522` burns the claim and calls ERC-20 `take` during the unlocked callback,
  with no alternate delivery path for a transfer rejected by the asset.
- `PoolManager.sol:104`–`:114` requires every delta to settle when unlock finishes. A malicious
  quote's transfer callback can allow its recipient to execute `take` (`:291`) and leave that
  recipient's debt unsettled. The transfer itself succeeds; final settlement then reverts.

The last case extends the existing native-recipient settlement finding to a deliberately
malicious quote asset. **It does not show that an ordinary ERC-20 recipient gets a callback,
nor that USDC/USDT execute this callback pattern.** The quote fixture explicitly implements it.

## Limits and work still required

- Local deterministic behavioral models, not forks of deployed USDC/USDT contracts. Both
  fixture assets use 18 decimals; the number above is not a real-USDC amount. Live issuer
  restrictions, proxy/admin variations, and six-decimal integration remain unverified here.
- No real assets, signatures, broadcasts, deployment, or external state changes occurred.
- The pool helper handles address sorting, but this is not exhaustive ordering, delta-direction,
  all-fee-tier, or all-router verification. Other frozen findings remain open.
- Blocking the quote asset itself or its manager is outside the recipient-only tests. No claim
  is made that hook changes can bypass an issuer's asset restrictions.
- Auditors must choose and review the intended payout/liveness policy, including whether new
  fees can remain claim-backed when delivery fails, who may resolve a permanently blocked
  recipient, and whether quote assets with arbitrary callbacks should be supported. Do not
  silently redirect another recipient's fees or weaken settlement accounting as a workaround.
- Keep frozen mainnet V4 disabled until external review closes every release blocker and a
  separate mainnet approval is recorded. Passing this evidence suite is not that approval.

Per the freeze instructions, finish deployment/proof preparation with default-profile
`forge build --force`; the V4 test profile writes to `out-v4/`.
