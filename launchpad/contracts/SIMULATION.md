# Launch simulation

`script/Simulate.s.sol` runs a **full launch lifecycle against a chain's real V2 factory,
router, and settlement asset** on a disposable fork. The default is PancakeSwap/WBNB on BSC;
the guided operator also runs Uniswap V2 on Base, Ethereum, and Monad, PancakeSwap on Robinhood,
and Stable's USDT0-settled V2. It reports every levy, where it went, the live rate, price impact,
reserves around each trade, dividends, claims, LP security, and gas.

It prints two things from the same run: a table for a human at a console, and one JSON line for
the dashboard.

---

## Why this is a forge script and not a TypeScript quoter

Because every number a creator is shown has to come from the contract that will actually charge
them.

A TypeScript model of the tax would be a **second implementation** of `V2LaunchToken._levy`, and
this repository has been bitten by exactly that shape four separate times: a mirrored DAO
signature check, a mirrored logo limit on the create page, a hardcoded PancakeSwap swap fee that
was 5 bps wrong on every dividend conversion, and a testnet pair init-code hash that pointed at
an address no pool lived at. A mirror agrees with itself and disagrees with the chain, and it
disagrees hardest in precisely the cases a creator most needs it right: while the anti-snipe
premium is live, at the edge of the max-buy window, and on the leg where the burn carve-out
rounds.

So nothing in the script computes what a tax "should" be. It deploys the launcher, launches a
token, trades against PancakeSwap, and **measures balance deltas afterwards**. The venue's own
swap fee is not written down anywhere in the file either: it is solved from the router's own
`getAmountOut`, which is why the run reports 25 bps on PancakeSwap and would report 30 on a
Uniswap v2 fork without a line changing.

There are exactly **two** places where the script writes an arithmetic expectation, and both are
deliberate. They are called out under [The assertions](#the-assertions) below.

---

## Running it

The simplest complete run is the guided operator. It never reads a key and never broadcasts:

```sh
cd contracts
./operator lifecycle-all
```

That runs all six prepared mainnet venue profiles one after another. Use
`./operator lifecycle <chain>` for one profile and `./operator plan-all` for deployment-only
simulations. Supported names are printed by `./operator help`.

`forge` and `anvil` are at `~/.foundry/bin/` and are not on `PATH`.

```sh
# 1. fork BSC locally (about 8 seconds)
~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8555 --silent &

# 2. run the simulation (about 2 seconds against a warm fork)
cd contracts
~/.foundry/bin/forge script script/Simulate.s.sol --rpc-url http://127.0.0.1:8555 -vv
```

You can also point `forge` straight at a public RPC with `--fork-url`, which forks at the head
block for the duration of the run:

```sh
~/.foundry/bin/forge script script/Simulate.s.sol --fork-url https://bsc-rpc.publicnode.com -vv
```

**Nothing is ever broadcast.** There is no `vm.startBroadcast` in the file and there must never
be one: the script executes entirely inside the local EVM, and the fork is state to read, not a
chain to write to. A `forge script` without `--broadcast` sends no transaction in any case.

**Public RPCs expire the fork block.** If a run fails with
`Archive requests require a personal token`, the anvil instance forked at a block the public node
no longer serves without an archive key. Restart anvil and rerun; the whole cycle is about
20 seconds.

### Exit status

The script prints the full report and then reverts if any assertion failed, so `forge` exits
non-zero and the JSON still reaches stdout with `"ok": false`. To confirm that path works
without waiting for a real failure:

```sh
SIM_FORCE_FAIL=1 ~/.foundry/bin/forge script script/Simulate.s.sol --rpc-url http://127.0.0.1:8555 -vv
# exit 1, "*** 45/46 assertions passed", "ok":false in the JSON, report intact
```

---

## Configuration

Everything is an environment variable with a default, so a bare run is a complete scenario.

### Venue

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIM_V2_FACTORY` | `0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73` | PancakeSwap v2 factory |
| `SIM_V2_ROUTER` | `0x10ED43C718714eb63d5aA57B78B54704E256024E` | PancakeSwap v2 router |
| `SIM_WNATIVE` | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` | WBNB, used to fund traders |
| `SIM_QUOTE` | `SIM_WNATIVE` | Pairing asset. Anything else is BOUGHT on PancakeSwap with WBNB rather than written into storage. |
| `SIM_DEAL_QUOTE` | `false` | Local-fork-only quote funding for a chain such as Stable that has no wrapped-native launch asset. The report labels this explicitly; all launch/trade/dividend/LP calls still use the real venue bytecode. |

The router is asked which factory it belongs to and the pair of them is rejected if they
disagree, which is the same test `V2DividendRouter`'s own constructor makes.

### Launch

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIM_SEED_QUOTE` | `10e18` | Opening quote leg. A v2 pair needs BOTH legs funded, and the opening price is the ratio of the two. |
| `SIM_CATEGORY` | `1` | 0 = MEME (creator tax capped at 2%), 1 = UTILITY (6%) |
| `SIM_TAX_BPS` | `600` | Steady-state creator tax |
| `SIM_LAUNCH_TAX_BPS` | `3000` | Elevated anti-snipe tax, decays to `SIM_TAX_BPS` |
| `SIM_LAUNCH_TAX_DURATION` | `3600` | TIME axis of the decay, seconds |
| `SIM_MAXBUY_WINDOW` | `3600` | Per-transaction buy cap window, seconds (0 = off) |
| `SIM_MAXBUY_BPS` | `100` | Buy cap as bps of supply |
| `SIM_PLATFORM_FEE_BPS` | `100` | Flat platform fee per taxed leg |
| `SIM_BURN_BPS` | `2000` | Share of the creator levy sent to `0x...dEaD` |
| `SIM_HOLDERS_BPS` | `3000` | Fee split toward holder dividends |
| `SIM_MARKETING_BPS` | `2000` | Fee split toward the marketing wallet |
| `SIM_QUOTE_SKIM_BPS` | `100` | `V2DividendRouter`'s buy-side dividend cut, taken in quote |
| `SIM_LP_MODE` | `0` | 0 = LOCK in `V2LpLocker`, 1 = BURN to `0x...dEaD` |
| `SIM_LOCK_DURATION` | `90 days` | Requested lock, floored to `MIN_LOCK` by the launcher |
| `SIM_TRADERS` | `3` | Number of trader accounts |

Setting `SIM_HOLDERS_BPS=0` and `SIM_MARKETING_BPS=0` launches with no `RewardsVault` at all;
the dividend section of the report becomes `null` and the run stays green.

### The trade script

Three comma-separated parallel arrays, all the same length.

| Variable | Meaning |
| --- | --- |
| `SIM_KINDS` | `0` buy via PancakeSwap router, `1` sell via PancakeSwap router, `2` buy via `V2DividendRouter`, `3` sell via `V2DividendRouter`, `4` warp forward in time |
| `SIM_AMOUNTS` | buys: quote wei in. **sells: bps of the seller's current balance.** warps: seconds. |
| `SIM_ACTORS` | index into the trader set |

Sells are sized in bps of the seller's balance on purpose, so one scenario stays meaningful
across configurations that hand the seller a different bag.

```sh
SIM_KINDS=0,2,4,1,4,0,3 \
SIM_AMOUNTS=100000000000000000000,100000000000000000000,700,10000,1200,500000000000000000000,10000 \
SIM_ACTORS=0,1,0,0,0,2,1 \
~/.foundry/bin/forge script script/Simulate.s.sol --rpc-url http://127.0.0.1:8555 -vv
```

The default scenario is chosen so every configured lever shows up at least once: a compliant
opening buy at the premium ceiling, a buy that **breaches the max-buy cap** (recorded as a
rejection, not a crash), a skimmed buy through our own router, a partial decay, a sell through
PancakeSwap's own router while the premium is still live, then both windows expiring and a trade
at the steady-state rate.

---

## Reading the output

### The console table

```
#0  BUY  pancake   trader0
     rate applied     3000 bps creator + 100 bps platform   (configured base 600 bps)
     anti-snipe       binding axis: both   time axis 3000 bps, volume axis 3000 bps   max-buy cap LIVE (buys only)
     token quoted     taxSplitBps() says treasury 2304 / platform 220 / burn 576 bps of the leg
     quote in         0.050000 WBNB   -> skim to holders 0.000000 (0.0000%)   -> pair received 0.050000
     gross out (pool) 4962748.292889 SIM
       trader         3424296.322093          69.0000%
       creator        0.000000                0.0000%
       holders vault  1143417.206681          23.0400%
       marketing      0.000000                0.0000%
       platform       109180.462443           2.1999%
       burn (dEaD)    285854.301670           5.7599%
     reserves         1000000000.000000 / 10.000000   ->   995037251.707110 / 10.050000
     price            spot 10000000000 -> 10100124374   exec 10075062656   impact 75 bps   mid move 100 bps
     gas              226786
```

### What each number means

**`rate applied` vs `configured base`.** `appliedTaxBps` is `token.currentTaxBps()` read
immediately **before** the trade, which is when the token's own transfer hook reads it, so a
buyer's own order can never discount their own tax. `configuredBaseTaxBps` is the steady-state
rate the creator set. While the anti-snipe schedule is live these differ, and the applied rate is
the one the trader pays.

**`binding axis`.** `currentTaxBps()` returns the **maximum** of two decay schedules, so the rate
alone does not say which one is holding it up, and "the timer has 20 minutes left" is a very
different thing to tell a creator than "another 1% of supply has to trade". Both axes are
recovered by asking the token twice under cheatcode-isolated conditions that neutralise one axis
at a time:

* **volume axis**: warp past `launchTaxDuration`, which pins the time schedule at base, then read
  `currentTaxBps()`.
* **time axis**: write `boughtVolume` past `launchTaxVolume`, which pins the sales schedule at
  base, then read `currentTaxBps()`.

Both probes run inside a state snapshot that is reverted immediately, so nothing they do is
visible to any trade, and neither reimplements the decay: the number comes out of the same
function the hook calls. The `boughtVolume` slot is located by writing a magic value into each
candidate slot and asking the token's own getter whether it now reads that value, so a future
storage change makes the probe report `axesKnown: false` rather than report a wrong number
confidently.

`bindingAxis` is `both` when the two schedules agree, and `none (at base)` once the premium has
fully decayed.

**`token quoted`.** `V2LaunchToken.taxSplitBps()` is not a display copy of the levy: it calls
`_levy`, the same function the transfer hook calls, with a transfer of 10000 so the wei read as
bps. Printing it next to the measured split means the run cross-checks the number a UI would
quote against the number the chain then charged. They may differ by at most 1 bps, which is the
two independent floors (the levy floors in wei, the comparison floors in bps).

**`quote in` / `skim to holders` / `pair received`.** On a buy through `V2DividendRouter` the
skim is taken off the incoming quote **before** the swap and handed to `RewardsVault.fundHolders`,
so `pair received` is strictly less than `quote in`. On a buy sent straight to PancakeSwap the
skim is zero, which is inherent and not a bug: only something in the path can take a cut of the
quote, and on a raw pair swap there is nothing in the path but the pair.

**`gross out (pool)`** on a buy is the pool's own token output, measured as the pair's balance
drop. **`gross in`** on a sell is what the trader gave up before the levy, and **`pair received`**
is the net that reached the pool, which is what the constant-product check priced.

**The destination block** is a set of measured balance deltas, not a model. `creator` is zero
whenever a fee split is configured, because the levy accrues to the `RewardsVault` (shown as
`holders vault`) and is only split into creator/marketing/holders later, at `distribute()`.
`platform` exceeds `platformFeeBps` while the anti-snipe premium is live: the platform takes 5%
**of the premium** (`currentTax - baseTax`), and nothing else, so once the premium decays that
line is exactly `platformFeeBps` for the rest of the token's life.

**Prices.** All prices are quote wei per `1e18` token.

| Field | Meaning |
| --- | --- |
| `spotBeforeWad` / `spotAfterWad` | mid price from the reserves either side of the trade |
| `execPriceWad` | realised price **at the pool**: what the pair received divided by what it paid out. Includes the venue's own swap fee. |
| `traderAllInPriceWad` | realised price **for the trader**: total quote spent divided by tokens actually received, so it also carries the skim and the levy. This is the number a creator should be shown. |
| `priceImpactBps` | `execPrice` against `spotBefore`. Includes the venue fee, so a tiny trade still shows roughly the fee. |
| `midPriceMoveBps` | signed move of the mid price, which is the pure reserve effect |

**`gas`** is the gas consumed by the call frame, measured with `gasleft()` around the call. It
excludes the 21000 intrinsic cost and the calldata cost of a real transaction, so a wallet will
quote slightly more. Deploy gas is measured the same way around each `new`.

### Lifecycle numbers

* **Deploy gas per contract** for the three the script deploys directly. `V2Launcher`'s number
  includes `V2LpLocker`, which its constructor deploys; the locker's own code size is reported
  separately rather than guessed at.
* **Launch gas** is one number covering the whole `launch()` call: the `V2LaunchToken` CREATE2
  deploy, `createPair` on the real factory, seeding both legs, the LP mint, arming the tax, LP
  disposition and the `RewardsVault` deploy.
* **Where the LP ended up** is measured, not assumed: either `V2LpLocker` holds it and
  `lockInfo(...).secured` is true, or `0x...dEaD` does. `lpTotalSupplyWei` is `lpMintedWei` plus
  the pair's own 1000 wei `MINIMUM_LIQUIDITY`, which is permanently unrecoverable by construction.
* **What a holder can actually claim** is executed, not quoted: `withdrawableOf` is read, then
  `claim()` is called as that holder and the quote they received is measured. An assertion
  requires the two to be equal.

---

## The assertions

The script is not a printer. Every check is recorded, printed, and re-checked at the end; any
failure reverts the run.

| Assertion | What it proves |
| --- | --- |
| `leg_destinations_sum_to_gross_N` | **Money is conserved.** The gross equals the sum of everywhere it went. No model of the tax is involved, which is why this is the check that would catch a simulator lying about itself. |
| `supply_conserved_after_trade_N` | The whole supply is still inside the tracked address set. A wei that reached an address the script does not know about would vanish from the destination table and appear nowhere. |
| `quote_conserved_in_trade_N` | The quote side nets to zero across the trade. Funding happens before the snapshot, so any imbalance is real value entering or leaving unaccounted. |
| `pancake_sell_taxed_at_reported_rate_N` | **A sell routed through PancakeSwap's OWN router is taxed at the rate reported.** |
| `pancake_sell_pair_received_net_N` | The pair priced the net, so the levy is a property of the token rather than a courtesy the router extended. |
| `measured_split_matches_taxSplitBps_N` | The split a UI would quote is the split the chain charged, within 1 bps. |
| `no_launch_token_sold_to_fund_dividends` | **The launch token is never sold to fund a dividend.** The pair's reserves and raw balances are captured before `distribute()` and re-read after every `claim()`; a dividend funded by a sale would raise the token reserve and lower the quote reserve right there. |
| `burn_reached_dead_on_sell_N`, `burn_total_reached_dead` | **Burn actually reached the dead address.** The running sum of every measured burn cut equals `balanceOf(0x...dEaD)`. |
| `no_skimmable_surplus_after_trade_N` | The pair's balance equals its reserve after every trade, so the levy left nothing behind for `skim()` or `sync()` to capture. |
| `holder_claim_paid_what_was_quoted_N` | `claim()` paid exactly what `withdrawableOf` promised. |
| `lp_locked_and_secured` / `lp_burned_to_dead` | LP went where the configuration said, and a lock is backed by a real balance. |
| `rejected_trade_moved_nothing_N` | A trade that reverted moved nothing: reserves are unchanged. |
| `launch_seeded_the_whole_supply`, `launcher_stranded_nothing` | The launcher walks away holding no token, no quote and no LP. |

### The only two arithmetic expectations in the file

Everything above is measurement, with two exceptions that are worth naming so nobody has to go
looking for them.

1. **`_checkPancakeSellRate`** asserts the total levied equals
   `floor(v*appliedTaxBps/1e4) + floor(v*platformFeeBps/1e4)`, with both rates **read from the
   token**. This is not a copy of `_levy`'s internals: `_levy` splits the levy three ways, but
   neither the anti-snipe carve-out (which moves wei from the creator bucket to the platform
   bucket) nor the burn (which moves wei out of what is left) changes the total. This expression
   is the definition of the claim being tested, and the internal split is asserted by where the
   money landed instead of by recomputing it. A change to how the levy is divided cannot make it
   pass wrongly; a change to how much it takes cannot make it pass at all.
2. **`_checkQuotedSplit`** compares measured bps against `taxSplitBps()`. Both sides come from the
   contract; the only arithmetic is the bps conversion, and the tolerance is 1.

---

## The JSON

One line on stdout, prefixed with a marker:

```
LAUNCHSIM_JSON:{"version":1,"chainId":56,...}
```

Extract it with a start-of-line anchor. With `-vvvv` the trace also contains an escaped copy of
the same log inside a `console::log("...")` frame, and the anchor is what tells them apart:

```sh
forge script script/Simulate.s.sol --rpc-url http://127.0.0.1:8555 -vv \
  | grep -E '^[[:space:]]*LAUNCHSIM_JSON:' \
  | sed 's/^[[:space:]]*LAUNCHSIM_JSON://'
```

### Number encoding, which matters

**Every wei-denominated value is a decimal STRING, never a JSON number.** `JSON.parse` puts
numbers through a float and `1e27` wei does not survive the trip. Feed the `*Wei` and `*Wad`
fields straight to `BigInt`. Bps, gas, counts, seconds and decimals are plain numbers because
they are all comfortably under `2^53`. Signed values (`priceImpactBps`, `midPriceMoveBps`) are
strings so a negative move round-trips exactly.

### Shape

```
version, chainId, blockNumber, timestamp, ok
venue      { v2Factory, v2Router, wnative, quote, quoteSymbol, quoteDecimals, swapFeeBps }
config     { seedQuoteWei, totalSupplyWei, category, lpMode, lockDurationSec, baseTaxBps,
             launchTaxBps, launchTaxDurationSec, maxBuyWindowSec, maxBuyBps, maxBuyTokensWei,
             platformFeeBps, antiSnipePlatformBps, burnBps, quoteSkimBps, holdersBps,
             marketingBps, launchTaxVolumeWei }
deploy     [ { name, address, gas, codeSize } ]
launch     { gas, token, pair, vault, locker, lpMintedWei, lpHeldBy, lpUnlockTime,
             lpTotalSupplyWei, openReserveTokenWei, openReserveQuoteWei,
             openingPriceQuotePerTokenWad, finalReserveTokenWei, finalReserveQuoteWei }
trades     [ { index, kind, venue, isBuy, actor, trader, ok, failure, gas,
               configuredBaseTaxBps, appliedTaxBps, platformFeeBps, totalLevyBps,
               timeAxisBps, volumeAxisBps, axesKnown, bindingAxis,
               quotedTreasuryBps, quotedPlatformBps, quotedBurnBps, maxBuyCapLive,
               quote { inWei, skimToHoldersWei, skimBpsOfIn, receivedByPairWei, outToTraderWei },
               grossTokenWei,
               destinations { trader, creator, holdersVault, marketing, platform, burn, pair,
                              sumWei }   // each destination is { wei, bpsOfGross }
               pool { reserveTokenBeforeWei, reserveQuoteBeforeWei, reserveTokenAfterWei,
                      reserveQuoteAfterWei, spotBeforeWad, spotAfterWad, execPriceWad,
                      traderAllInPriceWad, priceImpactBps, midPriceMoveBps } } ]
dividends  { distributeGas, tokenToCreatorWei, tokenToMarketingWei, tokenToHoldersWei,
             quoteToCreatorWei, quoteToMarketingWei, quoteToHoldersWei,
             quoteSkimmedToHoldersWei, reservedQuoteWei, rewardToken, taxTokenToHolders,
             holders [ { holder, sharesWei, claimableQuoteWei, claimedQuoteWei } ] }   // null if no split
assertions [ { name, passed, detail } ]
notes      [ string ]
```

`ok` is false whenever any assertion failed, and the process exits non-zero in the same run.

The `notes` array carries things the report found that a creator would otherwise have to
discover in production. Two show up routinely:

* **There is no max-sell.** `V2LaunchToken` caps per-transaction **buys** only, on the
  `from == pair` branch of `_update`, metered on the gross pool output. Sells are uncapped at any
  size. If a launch form offers a max-sell field, the field is fiction.
* **`holdersBps` does not apply to the token-denominated levy** unless the creator sets a reward
  token and turns on `taxTokenToHolders`. On the v2 venue the levy arrives as the token, and
  `RewardsVault.distribute()` splits the token side between creator and marketing only. Holders
  are paid from the **quote skim**. A creator who sets `holdersBps: 30%` and no reward token has
  configured a dividend that the token side will never fund.

---

## What this does NOT cover

**This is one fork, at one block, with one set of trades. It is not a proof of behaviour under
every market condition and it must not be presented as one.**

Specifically:

* **One price path.** The trades run in the order given, against reserves that only these trades
  moved. It says nothing about what happens under a different sequence, a different size ladder,
  or real order flow arriving between the legs.
* **No adversaries.** There are no sandwichers, no MEV bots, no competing snipers in the block,
  no reorgs. The unit suite covers some of that shape (`V2Launch.t.sol` has a sandwich test);
  this script does not.
* **No other traffic.** Nothing else is trading the pair, so price impact and the sales axis of
  the anti-snipe decay both advance only because of this scenario.
* **One block's state.** Fork-block-dependent facts are frozen: PancakeSwap's `feeTo` is
  currently switched on, so the pair mints protocol-fee LP on the next mint or burn after a swap
  and dilutes LP holders pro rata. That is real and it is not modelled beyond what the measured
  LP numbers show.
* **Gas is indicative.** `gasleft()` deltas exclude the 21000 intrinsic and calldata costs, and
  gas schedules differ between chains and across hard forks.
* **Nothing about token price in fiat.** Every price here is quote per token at the pool. There is
  no oracle and no valuation.
* **No long-horizon dividend behaviour.** One `distribute()` and one round of claims. It does not
  exercise the reward-asset path (`setRewardToken` / `UniV2RewardSwapper`), bucket R's accumulator
  ceiling, or many rounds of accrual and dust.
* **No LP unlock.** The lock is asserted to exist and to be backed; the script does not warp 90
  days and withdraw.
* **It is a simulation of the code as it stands on disk**, compiled from `src/`. It proves nothing
  about a contract already deployed at some address unless that address holds the same bytecode.

What it does prove is narrow and worth having: **on this venue, with this configuration, the
money is conserved, the sell tax survives PancakeSwap's own router, the burn reaches the dead
address, and no launch token was sold to pay a dividend.**
