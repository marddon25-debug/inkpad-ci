/**
 * EVERY LEG `LaunchToken._update` CAN LEVY, MOVED AND WEIGHED IN WEI.
 *
 * ── WHY THIS FILE EXISTS ───────────────────────────────────────────────────────────────
 * Two proof harnesses used to measure ONE direction - tokens moved INTO the v2 pair, the way
 * a sell moves them - and then assert about BOTH. `prove-feed-shape.mjs` asserted
 * `tax.feeOnTransfer === false` on the v3 venue "because it is not", and `prove-scan-rows.mjs`
 * asserted the buy row equals the sell row "because the token charges one rate on both".
 * Neither had moved a token in the buy direction.
 *
 * `LaunchToken._update` is asymmetric and says so in its own comments:
 *
 *   BUY  (`from == pair`) - levied on EVERY VENUE.            LaunchToken.sol:221
 *   SELL (`to   == pair`) - levied ONLY when `v2Venue`.       LaunchToken.sol:237
 *
 * So the one measurement generalised to the one case where it is false, the feed published
 * `feeOnTransfer: false` for a token that withholds up to `MAX_LAUNCH_TAX` on every buy, and
 * the harness ENFORCED that, which is worse than not having caught it.
 *
 * The fix is not another assertion. It is that a harness must never make a claim about a
 * direction it did not move, so every direction on every venue is moved here, once, and both
 * harnesses read the same measurements.
 *
 * ── WHAT IS REAL ──────────────────────────────────────────────────────────────────────
 * Real: the chain (a local BNB Chain fork), the staged launches, PancakeSwap's own v2 router
 * and Uniswap's own v3 `SwapRouter02` - the actual contracts an aggregator would route
 * through, at their real BNB Chain addresses. Nothing here is a stand-in and nothing here is
 * a getter: every number is a balance difference across a real transaction.
 *
 * ── WHY THE BUYER IS THE STRANGER ─────────────────────────────────────────────────────
 * `Launchpad._deployToken` passes the CREATOR as the token's treasury, so on this staging a
 * levy on a leg the creator is on both ends of moves value from the creator to the creator
 * and nets to zero. Measured with anvil #0 as the buyer the v3 buy leg reads 0 bps while the
 * chain is charging the full rate. The buy legs are therefore bought by anvil #1, who is
 * neither the treasury nor tax-exempt, which is also what an actual third-party buyer is.
 *
 * LOCAL ONLY. Refuses any RPC that is not a local anvil, and signs nothing else.
 */

import { join } from "node:path";

/** The real BNB Chain deployments a router-level measurement has to go through. */
export const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
/** PancakeSwap v2 router. `swapExactETHForTokens` is the PLAIN entry point, on purpose. */
export const PANCAKE_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
/** Uniswap `SwapRouter02` on BNB Chain: `factory()` is the v3 factory, `WETH9()` is WBNB. */
export const UNIV3_SWAP_ROUTER = "0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2";

/// anvil #0 and #1 - publicly known throwaway keys that exist in every anvil, nowhere else.
export const ANVIL_0_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const ANVIL_1_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

const ZERO = "0x0000000000000000000000000000000000000000";

/** A leg that could not be moved is `ran: false` and carries the reason. It is never a pass:
 *  the harnesses assert `ran` before they assert anything measured on it. */
const skipped = (venue, direction, why) => ({ ran: false, venue, direction, why, bps: -1 });

const first = (e) => String(e?.shortMessage ?? e?.details ?? e?.message ?? e).split("\n")[0].trim();

/** bps rounded rather than truncated: a levy of exactly 200 bps on a non-round gross
 *  truncates to 199, and a harness that prints 199 invites somebody to "fix" the token. */
const bpsOf = (withheld, gross) => (gross === 0n ? -1 : Number((withheld * 20000n + gross) / (2n * gross)));

export async function measureTaxLegs({ web, rpc, fx, log = console.log }) {
  const viem = await import(`file://${join(web, "node_modules/viem/_esm/index.js")}`);
  const { createPublicClient, createWalletClient, http, parseAbi } = viem;
  const { privateKeyToAccount } = await import(`file://${join(web, "node_modules/viem/_esm/accounts/index.js")}`);

  const chain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const creator = privateKeyToAccount(ANVIL_0_KEY);
  const stranger = privateKeyToAccount(ANVIL_1_KEY);
  const wCreator = createWalletClient({ account: creator, chain, transport: http(rpc) });
  const wStranger = createWalletClient({ account: stranger, chain, transport: http(rpc) });

  for (const a of [creator, stranger]) {
    const bal = await pub.getBalance({ address: a.address });
    if (bal < 1000n * 10n ** 18n) throw new Error(`${rpc} is not a local anvil fork (${a.address} holds ${bal} wei) - refusing to sign`);
  }

  const tokenAbi = parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function transfer(address,uint256) returns (bool)",
    "function approve(address,uint256) returns (bool)",
    "function currentTaxBps() view returns (uint16)",
    "function taxExempt(address) view returns (bool)",
    "function treasury() view returns (address)",
    "function pair() view returns (address)",
    "function v2Venue() view returns (bool)",
  ]);
  const wbnbAbi = parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)"]);
  // The `Swap` event is the ONLY honest denominator for a v3 leg. `amountIn` is what the
  // caller ASKED for; a v3 swap that runs out of liquidity fills part of it and the pool then
  // receives less than was requested for a reason that has nothing to do with a tax. Weighing
  // the pool's balance against the request would score that unfilled remainder as a 10000 bps
  // levy - which is exactly what happened the first time this leg was written. `amount0` /
  // `amount1` are what the POOL priced the swap off, so they are what the pool must be
  // credited, and the difference is a levy or it is nothing.
  const v3PoolAbi = parseAbi([
    "function fee() view returns (uint24)",
    "function token0() view returns (address)",
    "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  ]);
  const v2RouterAbi = parseAbi([
    "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
    "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
    "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  ]);
  const v3RouterAbi = parseAbi([
    "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
    "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
  ]);

  const read = (address, functionName, args = []) => pub.readContract({ address, abi: tokenAbi, functionName, args });
  /** What the POOL says it moved in this receipt, signed: positive into the pool. */
  const poolSwap = (rc, pool, token, tokenIsToken0) => {
    const log = rc.logs.find((l) => String(l.address).toLowerCase() === String(pool).toLowerCase());
    if (!log) {
      const seen = rc.logs.map((l) => `${l.address}:${String(l.topics?.[0]).slice(0, 10)}`).join(" ") || "(none)";
      throw new Error(`no Swap event from ${pool} in receipt ${rc.transactionHash} (status ${rc.status}, logs: ${seen})`);
    }
    const { args } = viem.decodeEventLog({ abi: v3PoolAbi, eventName: "Swap", data: log.data, topics: log.topics });
    return tokenIsToken0 ? args.amount0 : args.amount1;
  };
  const balOf = (token, who) => read(token, "balanceOf", [who]);
  // A v3 swap walks ticks, and `eth_estimateGas` has been observed under-estimating one of
  // these legs by a few thousand gas: the send then dies OutOfGas INSIDE the pool, after the
  // callback has already paid it. Gas is not what any of this measures, so it is set high and
  // explicitly rather than negotiated. The block limit on this fork is 55,000,000.
  const LEG_GAS = 3_000_000n;
  const send = async (wallet, req) => {
    const hash = await wallet.writeContract({ ...req, gas: req.gas ?? LEG_GAS });
    const rc = await pub.waitForTransactionReceipt({ hash });
    // A REVERTED TRANSACTION IS NOT A MEASUREMENT. Without this a failed send has a balance
    // delta of zero, which reads as "the whole amount was withheld": the v3 sell leg scored a
    // 10000 bps levy that way once, out of gas rather than out of dishonesty. Every leg below
    // is therefore either a measurement or a `ran: false` that fails its own assertion.
    if (rc.status !== "success") throw new Error(`transaction ${hash} reverted (gasUsed ${rc.gasUsed} of ${req.gas ?? LEG_GAS})`);
    return rc;
  };
  const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 3600);

  // The state every leg below is judged against, read once and reported, so a reader can see
  // that the buyer is not the treasury and not exempt rather than take it on trust.
  const state = {
    lockV2: {
      tax: Number(await read(fx.lockV2, "currentTaxBps")),
      pair: await read(fx.lockV2, "pair"),
      v2Venue: await read(fx.lockV2, "v2Venue"),
      treasury: await read(fx.lockV2, "treasury"),
      exemptBuyer: await read(fx.lockV2, "taxExempt", [stranger.address]),
      exemptSeller: await read(fx.lockV2, "taxExempt", [creator.address]),
    },
    lockV3: {
      tax: Number(await read(fx.lockV3, "currentTaxBps")),
      pair: await read(fx.lockV3, "pair"),
      v2Venue: await read(fx.lockV3, "v2Venue"),
      treasury: await read(fx.lockV3, "treasury"),
      exemptBuyer: await read(fx.lockV3, "taxExempt", [stranger.address]),
    },
    youngV2: { pair: await read(fx.youngV2, "pair"), tax: Number(await read(fx.youngV2, "currentTaxBps")) },
  };

  log("\nthe state every leg below is weighed against:");
  log(`  lockV2  pair=${state.lockV2.pair} v2Venue=${state.lockV2.v2Venue} currentTaxBps=${state.lockV2.tax} treasury=${state.lockV2.treasury}`);
  log(`  lockV3  pair=${state.lockV3.pair} v2Venue=${state.lockV3.v2Venue} currentTaxBps=${state.lockV3.tax} treasury=${state.lockV3.treasury}`);
  log(`  youngV2 pair=${state.youngV2.pair}  <- still on the curve, so LaunchToken._update cannot fire at all`);
  log(`  buyer ${stranger.address} taxExempt: lockV2=${state.lockV2.exemptBuyer} lockV3=${state.lockV3.exemptBuyer}, and it is not the treasury`);

  const legs = {};

  // ── v2 BUY, through PancakeSwap's own PLAIN entry point ─────────────────────────────
  // `swapExactETHForTokens` quotes off `getAmountsOut`, which reads the pair's reserves and
  // therefore the GROSS the pair will send. `amountOutMin` is set to exactly that quote - a
  // zero-tolerance slippage guard - so if the transaction succeeds the guard cleared, and
  // anything missing from the recipient's balance was taken after the guard was satisfied.
  try {
    const IN = 10n ** 17n;
    const path = [WBNB, fx.lockV2];
    const quote = await pub.readContract({ address: PANCAKE_V2_ROUTER, abi: v2RouterAbi, functionName: "getAmountsOut", args: [IN, path] });
    const gross = quote[1];
    const before = await balOf(fx.lockV2, stranger.address);
    const sim = await pub.simulateContract({
      address: PANCAKE_V2_ROUTER, abi: v2RouterAbi, functionName: "swapExactETHForTokens",
      args: [gross, path, stranger.address, deadline()], value: IN, account: stranger,
    });
    const rc = await send(wStranger, sim.request);
    const arrived = (await balOf(fx.lockV2, stranger.address)) - before;
    const withheld = gross - arrived;
    legs.v2Buy = {
      ran: true, venue: "v2", direction: "buy", gross, arrived, withheld,
      bps: bpsOf(withheld, gross), expected: (gross * BigInt(state.lockV2.tax)) / 10000n,
      guard: gross, guardCleared: rc.status === "success", via: "PancakeRouter.swapExactETHForTokens",
    };
    legs.v2Buy.exact = legs.v2Buy.withheld === legs.v2Buy.expected;
  } catch (e) {
    legs.v2Buy = skipped("v2", "buy", first(e));
  }

  // ── v2 SELL, through the PLAIN entry point, which is the one that does NOT clear ────
  // Simulated rather than sent: an `eth_call` against live state IS the pair's own K check
  // running, and the revert is the measurement. Taken BEFORE the raw transfer below, because
  // that transfer donates tokens to the pair and would give the K check slack it does not
  // normally have.
  try {
    const held = await balOf(fx.lockV2, stranger.address);
    const amt = held / 2n;
    if (amt === 0n) throw new Error("the buyer holds nothing to sell back");
    await send(wStranger, { address: fx.lockV2, abi: tokenAbi, functionName: "approve", args: [PANCAKE_V2_ROUTER, amt], account: stranger, chain });
    let reverted = false;
    let reason = "";
    try {
      await pub.simulateContract({
        address: PANCAKE_V2_ROUTER, abi: v2RouterAbi, functionName: "swapExactTokensForTokens",
        args: [amt, 0n, [fx.lockV2, WBNB], stranger.address, deadline()], account: stranger,
      });
    } catch (e) {
      reverted = true;
      reason = String(e?.details ?? e?.shortMessage ?? e?.message ?? e).split("\n")[0].trim();
    }
    legs.v2PlainSell = { ran: true, venue: "v2", direction: "sell", reverted, reason, amount: amt, via: "PancakeRouter.swapExactTokensForTokens" };
  } catch (e) {
    legs.v2PlainSell = skipped("v2", "sell", first(e));
  }

  // ── v2 SELL leg, priced in wei ──────────────────────────────────────────────────────
  // The leg itself rather than a route: `LaunchToken._update` cannot tell this transfer apart
  // from a router's, because it IS the router's. PancakeSwap's fee-on-transfer sell entry
  // point does exactly this transfer and then reads its own balance.
  try {
    const SELL = 1_000_000n * 10n ** 18n;
    const held = await balOf(fx.lockV2, creator.address);
    if (held < SELL) throw new Error(`the seller holds ${held}, less than the ${SELL} this leg moves`);
    const before = await balOf(fx.lockV2, state.lockV2.pair);
    await send(wCreator, { address: fx.lockV2, abi: tokenAbi, functionName: "transfer", args: [state.lockV2.pair, SELL], account: creator, chain });
    const arrived = (await balOf(fx.lockV2, state.lockV2.pair)) - before;
    const withheld = SELL - arrived;
    legs.v2Sell = {
      ran: true, venue: "v2", direction: "sell", gross: SELL, arrived, withheld,
      bps: bpsOf(withheld, SELL), expected: (SELL * BigInt(state.lockV2.tax)) / 10000n, via: "ERC20.transfer into the pair",
    };
    legs.v2Sell.exact = legs.v2Sell.withheld === legs.v2Sell.expected;
  } catch (e) {
    legs.v2Sell = skipped("v2", "sell", first(e));
  }

  // ── v3 BUY, through Uniswap's own SwapRouter02 ──────────────────────────────────────
  // THE LEG THE OLD HARNESS ASSERTED ABOUT WITHOUT MOVING. `exactInputSingle` returns what
  // the POOL reported it sent and checks `amountOutMinimum` against that, so setting the
  // minimum to the router's own quoted output is the strictest guard the interface can
  // express. It clears. The recipient is still short by `currentTaxBps`, and nothing on the
  // route reverts, warns or logs: the pool was credited the input it priced the swap off, and
  // the shortfall was taken out of the leg LEAVING the pool, which the pool never checks.
  const v3Token0 = await pub.readContract({ address: fx.lockV3Pool, abi: v3PoolAbi, functionName: "token0" });
  const v3TokenIsToken0 = String(v3Token0).toLowerCase() === String(fx.lockV3).toLowerCase();
  try {
    const IN = 10n ** 17n;
    const fee = await pub.readContract({ address: fx.lockV3Pool, abi: v3PoolAbi, functionName: "fee" });
    await send(wStranger, { address: WBNB, abi: wbnbAbi, functionName: "deposit", value: IN, account: stranger, chain });
    await send(wStranger, { address: WBNB, abi: wbnbAbi, functionName: "approve", args: [UNIV3_SWAP_ROUTER, IN], account: stranger, chain });
    const params = {
      tokenIn: WBNB, tokenOut: fx.lockV3, fee, recipient: stranger.address,
      amountIn: IN, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    };
    // What the router WILL report, read from the router itself so the guard below is its own
    // number and not this file's opinion of what the pool owes.
    const quoted = (await pub.simulateContract({ address: UNIV3_SWAP_ROUTER, abi: v3RouterAbi, functionName: "exactInputSingle", args: [params], account: stranger })).result;
    const before = await balOf(fx.lockV3, stranger.address);
    const sim = await pub.simulateContract({
      address: UNIV3_SWAP_ROUTER, abi: v3RouterAbi, functionName: "exactInputSingle",
      args: [{ ...params, amountOutMinimum: quoted }], account: stranger,
    });
    const rc = await send(wStranger, sim.request);
    const arrived = (await balOf(fx.lockV3, stranger.address)) - before;
    // Negative out of the pool. This is the number `exactInputSingle` returns and checks
    // `amountOutMinimum` against, taken from the executed transaction rather than the
    // simulation, so the guard and the levy are read off the same block.
    const gross = -poolSwap(rc, fx.lockV3Pool, fx.lockV3, v3TokenIsToken0);
    const withheld = gross - arrived;
    legs.v3Buy = {
      ran: true, venue: "v3", direction: "buy", gross, arrived, withheld,
      bps: bpsOf(withheld, gross), expected: (gross * BigInt(state.lockV3.tax)) / 10000n,
      guard: quoted, guardCleared: rc.status === "success", shortOfGuard: quoted - arrived,
      via: "UniswapV3 SwapRouter02.exactInputSingle",
    };
    legs.v3Buy.exact = legs.v3Buy.withheld === legs.v3Buy.expected;
  } catch (e) {
    legs.v3Buy = skipped("v3", "buy", first(e));
  }

  // ── v3 SELL, the leg INTO the pool ──────────────────────────────────────────────────
  // The other half of the same question, and the reason the feed publishes "buy" rather than
  // "both": the pool must be credited every wei of the input it priced the swap off, so a
  // levy here would revert the swap outright (v3's own `IIA` balance check). Measured as the
  // POOL's balance delta against what was sent, exactly as the v2 sell leg is.
  try {
    const held = await balOf(fx.lockV3, stranger.address);
    // Sell back roughly what the buy above delivered rather than a share of the running
    // balance: the stranger accumulates across runs, and selling half a growing pile drains
    // the quote side until the swap can only fill part of the request.
    const amt = legs.v3Buy.ran ? legs.v3Buy.arrived / 2n : held / 8n;
    if (amt === 0n || amt > held) throw new Error(`the buyer holds ${held}, which does not cover the ${amt} this leg moves`);
    const fee = await pub.readContract({ address: fx.lockV3Pool, abi: v3PoolAbi, functionName: "fee" });
    await send(wStranger, { address: fx.lockV3, abi: tokenAbi, functionName: "approve", args: [UNIV3_SWAP_ROUTER, amt], account: stranger, chain });
    const before = await balOf(fx.lockV3, fx.lockV3Pool);
    const sim = await pub.simulateContract({
      address: UNIV3_SWAP_ROUTER, abi: v3RouterAbi, functionName: "exactInputSingle",
      args: [{ tokenIn: fx.lockV3, tokenOut: WBNB, fee, recipient: stranger.address, amountIn: amt, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
      account: stranger,
    });
    const rc = await send(wStranger, sim.request);
    const arrived = (await balOf(fx.lockV3, fx.lockV3Pool)) - before;
    // Positive into the pool, and the whole point: this is what the pool PRICED the swap off
    // and therefore what it must be credited. `amt` is only what was asked for.
    const priced = poolSwap(rc, fx.lockV3Pool, fx.lockV3, v3TokenIsToken0);
    const withheld = priced - arrived;
    legs.v3Sell = {
      ran: true, venue: "v3", direction: "sell", gross: priced, arrived, withheld,
      bps: bpsOf(withheld, priced), expected: 0n, exact: withheld === 0n, requested: amt,
      guardCleared: rc.status === "success", via: "UniswapV3 SwapRouter02.exactInputSingle",
    };
  } catch (e) {
    legs.v3Sell = skipped("v3", "sell", first(e));
  }

  // ── THE CURVE, which is claimed to levy NOTHING on an ordinary transfer ─────────────
  // `pair` is still address(0) on a launch that has not migrated, so `_update`'s condition
  // cannot fire. That is a claim about a transfer, so a transfer is what measures it: creator
  // to a stranger, neither of them exempt, neither of them the venue.
  try {
    const MOVE = 1_000_000n * 10n ** 18n;
    const held = await balOf(fx.youngV2, creator.address);
    if (held < MOVE) throw new Error(`the creator holds ${held} of the curve token, less than ${MOVE}`);
    const before = await balOf(fx.youngV2, stranger.address);
    await send(wCreator, { address: fx.youngV2, abi: tokenAbi, functionName: "transfer", args: [stranger.address, MOVE], account: creator, chain });
    const arrived = (await balOf(fx.youngV2, stranger.address)) - before;
    legs.curve = {
      ran: true, venue: "curve", direction: "transfer", gross: MOVE, arrived, withheld: MOVE - arrived,
      bps: bpsOf(MOVE - arrived, MOVE), expected: 0n, exact: arrived === MOVE, via: "ERC20.transfer between two EOAs",
      pairIsZero: String(state.youngV2.pair) === ZERO,
    };
  } catch (e) {
    legs.curve = skipped("curve", "transfer", first(e));
  }

  log("\nEVERY LEG, MOVED AND WEIGHED (nothing below is read off a getter):");
  for (const [name, l] of Object.entries(legs)) {
    if (!l.ran) {
      log(`  ${name.padEnd(11)} SKIPPED: ${l.why}`);
      continue;
    }
    if (name === "v2PlainSell") {
      log(`  ${name.padEnd(11)} ${l.via} -> ${l.reverted ? `REVERTED: ${l.reason}` : "did NOT revert"}`);
      continue;
    }
    log(`  ${name.padEnd(11)} ${l.venue}/${l.direction} via ${l.via}`);
    log(`              priced ${l.gross}  arrived ${l.arrived}  withheld ${l.withheld} = ${l.bps} bps  exact=${l.exact}`);
    if (l.requested !== undefined && l.requested !== l.gross) log(`              (asked to move ${l.requested}; the pool filled ${l.gross} of it, which is why the PRICED amount is the denominator)`);
    if (l.guardCleared !== undefined) log(`              slippage guard ${l.guard ?? "n/a"} cleared=${l.guardCleared}${l.shortOfGuard === undefined ? "" : `  recipient short of that guard by ${l.shortOfGuard}`}`);
  }

  return { state, legs, creator: creator.address, stranger: stranger.address };
}
