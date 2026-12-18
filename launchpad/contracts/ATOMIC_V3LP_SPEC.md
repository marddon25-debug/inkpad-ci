# Atomic launch + opening buy for V3LP (Arc)

Status: **specification**. Nothing below is implemented.
Written 2026-09-16, after the Arc mainnet canary.

## 1. The problem, as measured on mainnet

On a V3LP chain the creator's opening buy is a **separate transaction** from the launch.
That gap is a public, profitable front-run window, and on Arc it is not theoretical.

Canary #1 (`0x6e260c7f…`, Arc mainnet, 2026-09-16) was sandwiched **three blocks** after its
pool existed, by `0x333d54566d…`:

| block | actor | action |
|---|---|---|
| 21159417 | bot | front-run buy, 5.0 USDC |
| 21159433 | our router | creator's opening buy fills at a ~12x worse price |
| 21159439 | bot | back-run sell, pulls out **9.78 USDC** |
| 21159439 | our router | creator's exit, same block, after the bot: **0.19 of 5.00 USDC** |

The pad is not at fault: the same live pad returns **9945 bps** on an unmolested round trip
(canary #3, `0xe9798F2d…`). The defect is the two-transaction shape.

Curve launches do not have this problem - `launchAndBuy` already closes the window - and the
exclusion is explicit at `Launchpad.sol:655`:

```solidity
if (p.mode != Mode.CURVE) revert NotCurve(); // opening-bundle buys are curve-only
```

Arc is V3LP-only by construction (6-decimal USDC base, `BASE_IS_18 == false`), so **every**
launch on Arc is exposed.

## 2. Why the cheap fix does not work

The obvious move is a peripheral contract that calls `pad.launch()` then `router.buy()` in one
transaction, leaving the deployed pad untouched. **This does not work**, and the reason is
worth stating precisely so nobody re-proposes it:

`Launchpad.sol:692` sets `L.creator = msg.sender` and **there is no setter anywhere in the
contract.** A peripheral that calls `launch()` becomes the permanent creator of record. That
is not cosmetic - `L.creator` is:

| use | line | recoverable? |
|---|---|---|
| `_taxSink` - where creator tax goes on every trade, forever | 596 | **no** |
| `armMaxBuy` authority | 789 | **no** |
| `setLimits` authority | 856 | **no** |
| maxBuy exemption | 960 | **no** |
| locker beneficiary at registration | 1129 | yes - `TimelockLocker.transferBeneficiary` |

Only the LP beneficiary can be handed back. The tax stream and the admin rights would belong
to the peripheral permanently. Forwarding them would mean the peripheral custodies every
creator's tax revenue - a trusted, upgradeable money-holding component in the middle of the
product. That is a worse system than the one it fixes.

**Therefore the entry point must live on the pad, and that means a new pad deployment.**

## 3. Design

Add to `Launchpad`:

```solidity
/// Launch a V3LP token and make its opening buy in the SAME transaction, so there is no
/// block in which the pool exists and the creator has not bought. Mirrors launchAndBuy()'s
/// guarantee for curves. `msg.sender` is the creator throughout, so nothing about ownership,
/// tax routing or the locker beneficiary changes relative to launch().
function launchAndBuyV3(
    LaunchParams calldata p,
    uint256 baseIn,          // 0 = launch only, identical to launch()
    uint256 minTokensOut,    // MUST be > 0 when baseIn > 0. See section 4.
    uint256 deadline
) external nonReentrant returns (address token, uint256 tokensOut);
```

Semantics:

1. `deadline` checked first.
2. `p.mode != Mode.V3LP` reverts `NotV3LP()` - the curve path keeps `launchAndBuy`.
3. `token = _doLaunch(p)` - unchanged, so `L.creator == msg.sender`.
4. If `baseIn == 0`, return. The entry point is then exactly `launch()`.
5. `minTokensOut == 0` reverts `NoFloor()` when `baseIn > 0`.
6. Pull `baseIn` from `msg.sender`, swap it through the freshly-created pool, deliver the
   tokens to `msg.sender`, enforce `minTokensOut`.

### 3a. The creator exemption, and why it is the real prize

`_buyTo`'s `openingBundle` flag (`Launchpad.sol:955`) exists so the curve's opening bundle
pays `L.baseTaxBps` instead of `_effectiveTax(L)` - the creator is not charged their own
anti-snipe premium. **V3LP needs the same exemption, and it is what makes the whole feature
worth building.**

With it, a creator can set `launchTaxBps` high (up to `MAX_LAUNCH_TAX`, 3000) to make sniping
the opening blocks unprofitable, *and* not pay that premium on their own opening buy. Without
it, the anti-snipe tax is self-punishing on Arc and creators will leave it at 0 - which is
exactly the configuration that lost canary #1.

The mechanism differs from the curve's. V3LP tax is fee-on-transfer on `LaunchToken`, which
already carries a `taxExempt` mapping (`LaunchToken.sol:93`, already used for `LaunchRouter`).
The implementation should exempt the creator for the duration of this one call and clear it
before returning - **not** leave a standing exemption, which would let the creator trade tax-free
forever and is not what the curve path grants.

### 3b. `_buyTo` cannot be reused

`_buyTo` is the **curve** core - it calls `_curveBuy`, which walks virtual reserves. The V3LP
swap has to go through the pool. Two candidate shapes, to settle during implementation:

- **A**: pad approves `router` for `baseIn` and calls `router.buy(token, baseIn, minTokensOut,
  msg.sender, deadline)`. Reuses audited routing; costs one hop and an approve/revoke pair.
- **B**: pad swaps against the pool directly. Fewer moving parts, but duplicates swap logic
  that already exists and is audited in `LaunchRouter`.

**Prefer A** unless the approve round-trip proves to break the `nonReentrant` guard or the
router's own `msg.sender` assumptions - both must be checked, since the router would see the
pad as the payer rather than an EOA.

## 4. `minTokensOut` is mandatory

Canary #1 was signed with `minTokensOut = 0` by the canary script, and that is what converted
a front-run into an 86% loss. Atomicity removes the front-run window; it does **not** make a
zero floor safe, because the same entry point will be used on chains and conditions we have
not measured. The floor is required at the contract level, not left to callers.

The app already derives a real floor (`exec.ts`, `DEFAULT_SLIPPAGE_BPS = 200`). This makes the
contract agree with the client instead of trusting it.

## 5. Ship the bundler fix in the same deployment

`LaunchBundler` is deployed on Arc (`0x38e4908A…`) and **cannot work there**. Both entry
points are `payable` and wrap what you send:

```solidity
IWrappedNative(address(base)).deposit{value: total + fee}();
```

Arc's base is Circle USDC at `0x3600…`, which is the gas token itself and exposes no
`deposit()`. Simulated on mainnet: reverts `"Blocked address"`. The frontend has been gated
(`bundlerFor` now requires `baseIsWrappedNative !== false`) so the option is no longer offered,
but the capability is simply missing on Arc.

Add an ERC-20 entry point alongside the native one:

```solidity
function bundleBuyV3LPFrom(
    address token, address[] calldata recipients, uint256[] calldata amounts,
    uint16 feeBps, uint256 minTokensOut, uint256 deadline
) external nonReentrant;   // NOT payable: pulls `total + fee` of base from msg.sender
```

Note it also takes `minTokensOut` - the current `bundleBuyV3LP` passes `0` on every leg
(`LaunchBundler.sol:131`), which is the same defect section 4 describes.

## 6. Migration

The deployed pad `0x7d8089cb…` is immutable. A new pad is a **new deployment**, not an
upgrade. Tokens already launched (the three canaries) stay on the old pad and keep working.

1. Deploy pad v2 with `launchAndBuyV3`, plus its router and locker, via `DeployMainnet.s.sol`.
2. Deploy the updated `LaunchBundler` against it.
3. Repoint `web/lib/chains.ts` to the new addresses; bump `fromBlock` to the new deploy block.
4. Leave `baseIsWrappedNative: false` until `bundleBuyV3LPFrom` is what the client calls.
5. Cost reference: the 2026-09-16 Arc deploy was **3.29 USDC** at ~190-340 gwei.

The old pad should NOT be pointed at by the app afterwards - two live pads on one chain means
two sets of launches and an indexer that has to know about both.

## 7. Test plan

Fork tests against a fork of real Arc, in the style of `ArcMainnetFork.t.sol`:

1. `launchAndBuyV3` with `baseIn > 0` leaves `L.creator == msg.sender` and the locker
   beneficiary as the creator - the regression the peripheral design would have caused.
2. The creator's opening buy pays `baseTaxBps`, not the elevated launch tax, with
   `launchTaxBps = 3000`.
3. The exemption does **not** persist: a second buy by the same creator pays full tax.
4. `minTokensOut = 0` with `baseIn > 0` reverts `NoFloor()`.
5. `p.mode == CURVE` reverts `NotV3LP()`.
6. First-buyer exit still holds: buy then immediate full sell recovers **> 8500 and < 10000
   bps** - both bounds, measured from balance deltas, never from a simulated return value.
7. **Adversarial**: a sandwich is impossible by construction. Simulate a bot buying in the same
   block *before* the launch transaction and assert it cannot, because the pool does not exist
   until the transaction that also buys.
8. `bundleBuyV3LPFrom` works on a 6-decimal ERC-20 base and never calls `deposit()`.

## 8. Open questions

- Does `router.buy` behave correctly when the payer is the pad rather than an EOA? Shape A
  depends on it.
- Should `launchAndBuyV3` accept multiple recipients like `launchAndBuy` does, folding the
  bundler's job into the pad? It would make the bundler redundant on V3LP chains - but it
  moves per-wallet splitting into the pad, which is a larger change than this spec covers.
- Is `taxExempt` the right lever for the creator exemption, or should the pad track the
  exemption itself? The former touches token state mid-launch; the latter duplicates it.
