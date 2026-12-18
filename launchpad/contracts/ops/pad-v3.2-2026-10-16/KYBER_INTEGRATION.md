# Pad v3.2 Uniswap v4 pools: integration note for KyberSwap

The launches graduate (or open directly) into Uniswap v4 pools that carry one hook, `PadFeeHook`. The hook
charges a static fee on every swap, whatever the route. The launch token is a plain ERC-20 here, with no
fee-on-transfer on this venue.

Addresses are **per chain, after deploy**: `PadV4Venue` = TBD, `PadFeeHook` = TBD (low 14 bits `0x2044`),
PoolManager = the chain's canonical Uniswap v4 PoolManager.

## Contracts and roles

| Contract | Role |
|---|---|
| `PadV4Venue` | Registers each launch's pool, initializes it, and adds liquidity that is locked forever (no remove path, no owner). It is the pad's graduator and router (`buy`/`sell` exact-in). It is not needed for aggregator swaps. |
| `PadFeeHook` | Charges the fee in `afterSwap`. Only the venue can initialize a pool on it (`beforeInitialize`), so there are no look-alike pools on this hook. It holds no liquidity. |
| `LaunchToken` | Holds the two fee numbers (`platformFeeBps`, `baseTaxBps`) and the creator's `treasury()`. |

## Hook flags and fee

- Flags are `0x2044` = `BEFORE_INITIALIZE | AFTER_SWAP | AFTER_SWAP_RETURNS_DELTA`. There is no
  `beforeSwap`, no `beforeSwapReturnDelta` and no liquidity hooks.
- Fee = `p + c` bps of the swap's **unspecified** amount, returned as the afterSwap delta:
  - `p = token.platformFeeBps()`, which is set at launch and capped at 600 (6%). It can only ever be
    lowered (`lowerPlatformFee`).
  - `c = token.baseTaxBps()`, the creator's rate, which is immutable and capped at 600 by category.
  - `hook.feeBpsOf(token)` returns `(p, c)`.
  - The fee has no time, size, direction or anti-snipe term, so `(p, c)` is all a quoter needs.
- Which currency the fee comes out of:
  - **exact-in:** the output, so the swapper receives less;
  - **exact-out:** the input, so the swapper pays more.
- PoolKey: `{currency0, currency1}` sorted (the launch token and the quote asset, WETH on Base, never
  native ETH), `fee = 0`, `tickSpacing = 60`, `hooks = PadFeeHook`. The LP fee is 0; the hook's fee is
  the whole fee.

## Quoting (exact-in)

```
poolOut   = ordinary v4 concentrated-liquidity output for fee 0 (no beforeSwap, so the pool math is untouched)
amountOut = poolOut - floor(poolOut * p / 1e4) - floor(poolOut * c / 1e4)
```

The two parts are floored separately. That can leave the swapper 1 wei more than
`poolOut - floor(poolOut*(p+c)/1e4)`, so use the two-floor form for exactness.

For exact-out, the amount in = `poolIn + floor(poolIn*p/1e4) + floor(poolIn*c/1e4)`.

Measured on a Base fork, through Kyber's MetaAggregationRouterV2 `0x6131…37b5` and executor
`0x8F10…f996`, with platform fee 0, 100 and 600 bps (creator 200) and legs buy / sell 50% / sell 100%:

- All 9 fills succeeded and emitted the PoolManager `Swap` event for our pool id.
- Received matched the v4 Quoter to within 1 wei.
- The platform and creator cuts were exactly floor(gross·bps/1e4).
- Gas was 333–362k for a buy and 251–266k for a sell.

## Where the fee goes (affects gas, not the price)

- **Quote-currency cut** (sells): `poolManager.take` sends it straight to the platform recipient and to the
  token's `treasury()`.
- **Launch-token cut** (buys): it is minted to the hook as an ERC-6909 claim (`escrowedOf(recipient, id)`).
  Anyone can later redeem it with `redeemEscrow`.

A swap never reverts because of who the fee recipient is.

## Events

- `PadFeeHook.FeeTaken(PoolId indexed id, address indexed token, Currency currency, uint256 toPlatform, uint256 toCreator)`
  is emitted once per fee-paying swap. When a cut is escrowed, the hook also emits
  `FeeEscrowed(Currency currency, address indexed to, uint256 amount)`.
- `PadV4Venue.Opened(address indexed token, bytes32 indexed poolId, uint160 sqrtPriceX96, uint128 liquidity)`
  is emitted when a pool is born (direct launch).
- `PadV4Venue.Graduated(address indexed token, bytes32 indexed poolId, uint256 quoteUsed, uint256 tokenUsed, uint128 liquidity)`
  is emitted when a curve graduates. Index new pools from `Opened`/`Graduated`, or from the PoolManager
  `Initialize` event filtered on `hooks == PadFeeHook`.
- `PadV4Venue.Swapped(address indexed token, address indexed to, bool isBuy, uint256 amountIn, uint256 amountOut)`
  is emitted only for swaps routed through the venue itself, not for aggregator swaps.

## Read functions

| Call | Returns |
|---|---|
| `venue.keyOf(token)` | The PoolKey; reverts `NotOurs()` for other tokens. |
| `venue.quoteOf(token)` | The pool's quote asset. |
| `hook.feeBpsOf(token)` | `(platformBps, creatorBps)`. |
| `hook.tokenOf(poolId)` | The launch token of a hooked pool, or 0 if the pool is not ours. |
| `hook.flagsOk()` | Self-check that the hook address carries `0x2044`. |
| `hook.escrowedOf(recipient, uint256(uint160(currency)))` | The escrowed cut. |

## Ask

Route `hooks == PadFeeHook` pools with the fee model above (an after-swap output fee, static per token).
The hook behaves like the pools Kyber already serves as `uniswap-v4-fee` (TaxLaunchHook, StockifyFeeHook,
AdvancedFeeHook on Base), except that it never has a `beforeSwap` delta.
