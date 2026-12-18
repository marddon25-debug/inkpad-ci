import "server-only";
import { CORE_TOKENS, ETH, EKUBO, STRK, USDC } from "../../starknet/constants";
import { swapCalls, type PoolKey, poolKeyFelts } from "../../starknet/ekubo";
import { fromU256, hexFelt, i129, sameAddress, snAddress, u256, type SnCall } from "../../starknet/encode";
import { decimalToRaw } from "./launch";
import { getLaunch } from "./launches";
import { AVNU_API, quoteUsd } from "./prices";
import { avnuFetch } from "./avnuGate";
import { snCall, snNonce, StarknetRpcError } from "./rpc";
import { SIM_SENTENCES, simulateCalls, tokenDeltas } from "./sim";
import { tokenMeta } from "./tokens";
import { appSwapFee, feeConfig, feeOf, swapFeeFor } from "./fees";
import { verifyAvnu } from "../../starknet/avnu";
import { ekuboRouterCalls, routerCalls, starkpadRouter } from "../../starknet/aggregator";
import { ekuboRouted, planRoute, type RouterPlan } from "./aggregator";
import { V7 } from "../../starknet/v7";
import { MAX_SNIPE_BPS, taxedBuy } from "../../starknet/snipeTax";
import { snipeBuyTax, snipeTaxedIn, type SnipeBuy } from "./snipe";
export { verifyAvnu };

/**
 * Starknet swaps the user signs in their own wallet. Two routes are quoted and the better fill
 * wins: AVNU (aggregates every Starknet DEX) and, for tokens launched on UniPad, their Ekubo pool
 * directly (aggregators index new pools late). AVNU's calls are CHECKED before use (sell token
 * and amount, the exchange, the beneficiary = the user, an integrator fee that is exactly the app's or none) and its minimum is
 * replaced with ours. Every swap is then dry-run on mainnet state and its minimum is taken from
 * that real fill minus the user's slippage, which the chain enforces.
 */
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status });

export interface SwapPlan {
  /** "router": the StarkPad Router (cairo/router), a split across venues; "ekubo-split": Ekubo's own
   *  best split through Ekubo's own router. `routeLabel` says how. */
  route: "avnu" | "ekubo" | "router" | "ekubo-split";
  routeLabel?: string;
  calls: SnCall[];
  sell: { address: string; symbol: string; decimals: number; amount: string };
  /** `expected` / `minimum`: what the buyer keeps, NET of a v7 anti-snipe tax when one applies (`snipeTax`); then
   *  `grossExpected` / `grossMinimum` are what the pool path pays and the minimum the router / AVNU check (on the gross). */
  buy: { address: string; symbol: string; decimals: number; expected: string; minimum: string; grossExpected?: string; grossMinimum?: string };
  /** STARKPad v7 anti-snipe buy tax on this buy (burned; lib/starknet/snipeTax.ts): `bps` the rate assumed - the
   *  highest any block this can land in charges, never a later lower one (null = couldn't be read: the figures are then
   *  the gross, and the fee line reads Unread) -, `startBps` / `secs` / `opensAt` / `endsAt` the token's fixed window
   *  (unix s), `now` the server's clock, `tax` raw tokens at the expected fill, `taxFree` the buyer is on the tax-free
   *  list. Absent / null: no tax can apply (any token but a v7 one in or right before its window). */
  snipeTax?: { bps: number | null; startBps: number; secs: number; opensAt: number; endsAt: number; now: number; tax: string; taxFree: boolean } | null;
  /** The slippage the minimum allows (bps): the user's, or chosen per trade (`slippageAuto`). */
  slippageBps: number;
  slippageAuto: boolean;
  feeStrk: number;
  /** false for an account that is not deployed yet (its first transaction deploys it): such an
   *  account cannot be dry-run, so the fill is the venue's quote instead. */
  simulated: boolean;
  /** USD values when known: a core token's price, the other side at the route's spot rate. */
  sellUsd?: number;
  buyUsd?: number;
  /** % of the value lost to price impact (fill vs the route's own spot rate, after STARKPad's fee:
   *  that fee has its own row, so it is not counted twice); null = unmeasured. */
  priceImpactPct: number | null;
  alternatives: { route: string; out: string }[];
  /** The app's fee on this swap (bps of the trade; null when fees are off): the app swap fee
   *  (0.3%, `kind: "app"`), or on a bridge's arrival swap the bridge's one fee (`kind: "bridge"`).
   *  `amount` is the raw fee this swap pays, in the sell token ("input": the Ekubo / router routes,
   *  and AVNU when the sell token is the pair's fee token) or the buy token ("output": AVNU
   *  otherwise); 0 when it rounds down (dust: then no fee call is made). */
  platformFee: { bps: number; on: "output" | "input"; amount: string; kind: "app" | "bridge"; holder?: boolean } | null;
  /** A STARKPad launch's pool fee (its tier plus any creator tax, plus STARKPad's on-chain platform
   *  fee on fee-locker launches), already in the price: a 7% pool costs 7% on top of price impact.
   *  null = not a STARKPad launch. */
  poolFee?: { pct: number; taxPct: number; platformPct?: number } | null;
  /** STARKPad's platform fee charged ON CHAIN on this trade (bps, inside the pool fee): shown as its
   *  own "On-chain token fee" line. The app fee (platformFee) is charged on top of it. */
  onchainPlatformBps?: number | null;
  /** Every pool fee along the pair's Ekubo path, % (in its fill and spot rate, not in the impact;
   *  the USD values are at the mid price on that path, so these fees show in them, whichever venue
   *  fills: AVNU's own path is not known). null = no Ekubo path. */
  poolFeesPct: number | null;
}

/**
 * Auto slippage, per trade, from what the planner measured: 0.5% for a pair of majors, 1.5% when
 * a meme pool is on the path (other traders move it between the quote and inclusion), plus 1.5x
 * the drift between the venue's quote and the dry-run fill and a quarter of the price impact
 * (a thin pool moves more per trade). A pool fee or creator tax is already in the quote, so it is
 * no slippage. 0.5% to 12%; a pair of majors at low impact stays at 0.5% to 1%.
 */
export function autoSlippageBps(x: { core: boolean; impactPct: number | null; driftBps: number }): number {
  const impactBps = Math.max(0, (x.impactPct ?? (x.core ? 0 : 5)) * 100);
  const raw = (x.core ? 50 : 150) + 1.5 * Math.max(0, x.driftBps) + 0.25 * impactBps;
  const cap = x.core && impactBps < 100 ? 100 : 1_200;
  return Math.round(Math.min(cap, Math.max(50, raw)));
}
/** The minimum the chain enforces: never 0 for a fill above 0 (a dust fill keeps a real floor). */
export const minOut = (out: bigint, slippageBps: number) => {
  const m = (out * BigInt(10_000 - slippageBps)) / 10_000n;
  return m > 0n || out <= 0n ? m : 1n;
};

/**
 * A buy's figures under a v7 anti-snipe tax, from the GROSS fill (what the pool path pays out). `sn`: the schedule read
 * (null = none, `unknown` = unread); `seen`: what a dry run showed the token take (exact at its block). The rate used is
 * the higher of the two (rates only fall, so the earlier reading is the conservative one); the router / AVNU get the
 * gross minimum whose net reaches the buyer's net minimum at that rate (snipeTax.ts taxedBuy). null = untaxed.
 */
export function snipeFigures(gross: bigint, sn: SnipeBuy | null, slippageBps: number, seen: { tax: bigint; bps: number } = { tax: 0n, bps: 0 }) {
  const seenBps = seen.bps > 0 ? seen.bps : seen.tax > 0n && gross > 0n ? Number((seen.tax * 10_000n + gross - 1n) / gross) : 0;
  const known = sn && !("unknown" in sn) ? sn : null;
  if (!sn && seenBps === 0) return null;
  if (!known && seenBps === 0) return { unknown: true as const };
  const rate = Math.min(MAX_SNIPE_BPS, Math.max(known?.rate ?? 0, seenBps));
  const t = taxedBuy(gross, rate, slippageBps);
  const info = { bps: rate, startBps: known?.bps ?? rate, secs: known?.secs ?? 0, opensAt: known?.opensAt ?? 0, endsAt: known?.endsAt ?? 0, now: known?.now ?? Math.floor(Date.now() / 1000), tax: String(t.tax), taxFree: known?.taxFree ?? false };
  return { ...t, rate, info };
}
/** A v7 token whose tax couldn't be read: shown as "-" (the fee total then reads Unread), never as 0. */
const unreadSnipe = () => ({ bps: null, startBps: 0, secs: 0, opensAt: 0, endsAt: 0, now: Math.floor(Date.now() / 1000), tax: "0", taxFree: false });

/** The pool fee of a STARKPad launch on either side of a trade. */
async function launchPoolFee(a: string, b: string): Promise<{ pct: number; taxPct: number } | null> {
  for (const t of [a, b]) {
    if (CORE_TOKENS.some((c) => sameAddress(c.address, t))) continue;
    const l = await getLaunch(t).catch(() => null);
    if (l) return { pct: Math.round((Number(BigInt(l.pool.fee)) / 2 ** 128) * 10_000) / 100, taxPct: (l.taxBps ?? 0) / 100, ...(l.feeLocker ? { platformPct: (l.platformFeeBps ?? 0) / 100 } : {}) };
  }
  return null;
}

/** A large, deployed Starknet account: the stand-in sender for price quotes before a wallet is
 *  connected (quote-only: nothing built for it is ever offered for signing). */
export const QUOTE_TAKER = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";

/** Server-side options: `only` one venue alone (the fee checks of each route); `noFee` for the
 *  bridge-out planner, which takes the bridge fee itself; `bridgeFee` for a bridge-in's arrival
 *  swap, which carries that bridge's ONE fee at the bridge rate (feeConfig(), STARKPAD_FEE_BPS)
 *  instead of the app swap fee, so the bridge total is what the bridge quoted. */
export async function planSwap(r: { taker: unknown; sell: unknown; buy: unknown; amount: unknown; slippageBps?: unknown; quoteOnly?: unknown }, opts: { only?: "avnu" | "ekubo"; noFee?: boolean; bridgeFee?: boolean } = {}): Promise<SwapPlan> {
  const taker = snAddress(r.taker);
  if (!taker) throw bad("connect a Starknet wallet first");
  const sellA = snAddress(r.sell);
  const buyA = snAddress(r.buy);
  if (!sellA || !buyA) throw bad("pick two Starknet tokens");
  if (sameAddress(sellA, buyA)) throw bad("pick two different tokens");
  // "auto" (the default): chosen per trade below; a number is the user's own, 0.1% to 20%.
  const auto = r.slippageBps === undefined || r.slippageBps === null || r.slippageBps === "" || r.slippageBps === "auto";
  const userSlippage = auto ? 0 : Math.round(Number(r.slippageBps));
  if (!auto && !(userSlippage >= 10 && userSlippage <= 2_000)) throw bad("slippage: 0.1% to 20%, or auto");
  // Every leg below has a hard deadline: a quote answers with the venues ready by then, never waits on a hung one
  // (2026-12-06: a live quote took 25 s; the page gives up at 8 s). The fee read only labels the on-chain fee, so
  // a slow one is dropped, not waited for.
  const LEG_MS = r.quoteOnly === true ? 2_500 : 4_000;
  const sfP = opts.noFee ? Promise.resolve({ bps: 0, starknet: "", evm: "", onchainBps: null }) : boxed(swapFeeFor([sellA, buyA], taker), 1_500, { ...appSwapFee(), onchainBps: null });
  const [sell, buy] = await Promise.all([tokenMeta(sellA), tokenMeta(buyA)]);
  const amountStr = String(r.amount ?? "").trim();
  if (!/^\d{1,40}(\.\d{1,18})?$/.test(amountStr)) throw bad("amount: a plain number");
  const amountIn = decimalToRaw(amountStr, sell.decimals);
  if (amountIn <= 0n) throw bad("amount must be above zero");

  // The app swap fee (0.3%), ON TOP of any on-chain platform fee the token pays (a fee-locker
  // launch, a graduated curve-v2 token: the owner's rule; only the pad's own curve contract is
  // exempt, and its trades never come through here). A bridge's arrival swap: the bridge rate.
  const sf = await sfP;
  const bridgeCfg = opts.bridgeFee && !opts.noFee ? feeConfig() : null;
  const fee = bridgeCfg ? { bps: bridgeCfg.bps, starknet: bridgeCfg.bps ? bridgeCfg.starknet : "", evm: bridgeCfg.evm } : { bps: sf.bps, starknet: sf.starknet, evm: sf.evm };
  const feeKind: "app" | "bridge" = bridgeCfg ? "bridge" : "app";
  // Direct pool / router routes: the fee is a share of the input, sent in the same transaction;
  // the venue prices the REST (ekIn), so the minimum is always built from the post-fee amount.
  const ekuboFee = feeOf(amountIn, fee.bps);
  const ekIn = amountIn - ekuboFee;
  // Every venue at once: AVNU, the token's own pools (a STARKPad launch's, else every Ekubo pool
  // for the pair, incl. Launchy's that Ekubo's index misses), the account's state, its STRK.
  const sellsStrk = sameAddress(sellA, STRK.address);
  // The StarkPad Router (only when deployed and configured: STARKPAD_ROUTER): a split across Ekubo's
  // own routing, AVNU, Nostra, JediSwap and 10KSwap, on the input after STARKPad's fee.
  const router = opts.only ? null : starkpadRouter();
  // Venue legs that ran out of time (not ones that answered "nothing"): with no route at all, a timed-out
  // leg means the answer is unknown, so the caller is told to try again instead of "no route".
  let legTimeouts = 0;
  const legLate = () => { legTimeouts++; };
  const poolP = boxed((async (): Promise<{ path: PoolKey[]; out: bigint } | null> => {
      const lp = await launchPoolFor(sellA, buyA);
      if (lp) return { path: [lp], out: await quoteEkubo(lp, sellA, ekIn) };
      // The pair's pools (Ekubo's index + known shapes), and the token's own market (the pool its
      // trades actually use, found on chain): directly, or through its quote token (STRK -> ZEC
      // -> a ZEC-paired token) in one multihop swap. The better fill wins.
      const [direct, market] = await Promise.all([bestEkuboPool(sellA, buyA, ekIn).catch(() => null), marketRoute(sellA, buyA, ekIn).catch(() => null)]);
      const opts = [direct ? { path: [direct.key], out: direct.out } : null, market].filter((x): x is { path: PoolKey[]; out: bigint } => !!x && x.out > 0n);
      return opts.sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0] ?? null;
    })(), LEG_MS, null, legLate);
  // Everything that needs only the pool starts the moment it is known, not after the slowest venue
  // (the router plan, ~0.6 s warm): the impact probes and USD prices, the refund check, the launch
  // window and the pool fee shown (measured 2026-12-06: these ran after the venues, +0.3-0.4 s a quote).
  const ekProbeOf = (pl: { path: PoolKey[] }) => (amt: bigint) => (pl.path.length === 1 ? quoteEkubo(pl.path[0], sellA, amt) : quoteMultihop(pl.path, sellA, amt));
  const preP = poolP.then((pl) => boxed(pricePre({ amountIn, ekIn, sellA, buyA, sell, buy, exactProbe: !!pl, probe: pl ? ekProbeOf(pl) : (amt) => avnuQuoteOut(sellA, buyA, amt) }), 1_500, { probeFull: 0n, pxS: 0, pxB: 0 }));
  preP.catch(() => {});
  const consumedP = poolP.then((pl) => (pl && pl.out > 0n && pl.path.length === 1 ? boxed(consumedEkubo(pl.path[0], sellA, ekIn), 1_500, 0n) : 0n));
  const inWindowP = CORE_TOKENS.some((t) => sameAddress(t.address, sellA)) ? Promise.resolve(false) : boxed(getLaunch(sellA).then((l) => !!l?.protection && l.protection.until * 1000 > Date.now() - 60_000), 1_500, true);
  const poolFeeP = boxed(launchPoolFee(sellA, buyA), 1_500, null);
  // A STARKPad v7 token's anti-snipe tax on a BUY of it (lib/server/starknet/snipe.ts): never read while v7 is off,
  // nor for a core token. Its own timeouts; a v7 token whose tax couldn't be read answers `unknown`, never 0.
  const snipeP: Promise<SnipeBuy | null> = !V7 || CORE_TOKENS.some((t) => sameAddress(t.address, buyA)) ? Promise.resolve(null) : snipeBuyTax(buyA, taker).catch(() => ({ unknown: true as const }));
  snipeP.catch(() => {});
  const [avnu, pool, nonce, strkBal, routed, ekSplit] = await Promise.all([
    boxed(avnuCalls(taker, sellA, buyA, amountIn, fee), LEG_MS, null, legLate),
    poolP,
    r.quoteOnly === true ? Promise.resolve(null) : boxed(snNonce(taker), LEG_MS, null),
    sellsStrk && r.quoteOnly !== true ? boxed(snCall(STRK.address, "balance_of", [taker]).then((x) => fromU256(x[0], x[1] ?? "0x0")), LEG_MS, null) : Promise.resolve(null),
    // Time-boxed (warm plans take 0.4-1.8 s, measured): a quote never waits on it longer than the
    // other venues usually take; a late plan is simply not offered.
    router ? boxed(planRoute(sellA, buyA, ekIn, router), LEG_MS, null as RouterPlan | null, legLate) : Promise.resolve(null),
    // Ekubo's own best split (its quoter), run through Ekubo's own router: what the Ekubo app does.
    opts.only === "avnu" ? Promise.resolve(null) : boxed(ekuboRouted(sellA, buyA, ekIn), LEG_MS, null, legLate),
  ]);
  const candidates: { route: "avnu" | "ekubo" | "router" | "ekubo-split"; calls: SnCall[]; usd?: [number, number]; quoted: bigint; feeRaw: bigint; feeOn: "input" | "output" }[] = [];
  if (avnu && opts.only !== "ekubo") candidates.push({ route: "avnu", calls: avnu.calls, usd: avnu.usd, quoted: avnu.quoted, feeRaw: avnu.feeRaw, feeOn: avnu.feeOn });
  // The refund clear(sellA) only when the single pool might not take the whole input: it sends the
  // router's whole balance of the token, so anything parked there by others comes along and a
  // STARKPad token in its launch window counts that as a buy ("max buy at launch" reverted sells).
  // Outside a launch window the refund is ALWAYS sent: "the pool takes it all" is a plan-time read,
  // and a sell landing first can leave part of the input parked in Ekubo's router, where anyone's
  // clear() takes it (measured on a fork: 1.4% of a sale). clear() pays the caller only, so at worst
  // a stranger's dust comes along. Inside a STARKPad launch window it is skipped when the pool takes
  // the whole input (there it would count as a capped buy and revert the sell).
  const [consumed, inWindow] = await Promise.all([consumedP, inWindowP]);
  const refundIn = !pool || pool.path.length !== 1 || consumed < ekIn || !inWindow;
  const ekuboCalls = (minOut: bigint) => [
    ...(ekuboFee > 0n ? [{ contract_address: sellA, entry_point: "transfer", calldata: [hexFelt(BigInt(fee.starknet)), ...u256(ekuboFee)] }] : []),
    ...(pool!.path.length === 1 ? swapCalls({ key: pool!.path[0], tokenIn: sellA, tokenOut: buyA, amountIn: ekIn, minOut, recipient: taker, refundIn }) : multihopCalls(pool!.path, sellA, buyA, ekIn, minOut, taker)),
  ];
  if (pool && pool.out > 0n && opts.only !== "avnu") candidates.push({ route: "ekubo", calls: ekuboCalls(0n), quoted: pool.out, feeRaw: ekuboFee, feeOn: "input" });
  // The router: the fee as on the Ekubo route (a share of the input, same transaction), then
  // approve EXACTLY the rest to the router and swap; its floor covers the total of every path.
  const routerSwap = (minOut: bigint) => [
    ...(ekuboFee > 0n ? [{ contract_address: sellA, entry_point: "transfer", calldata: [hexFelt(BigInt(fee.starknet)), ...u256(ekuboFee)] }] : []),
    ...routerCalls(router!, { tokenIn: sellA, amountIn: ekIn, tokenOut: buyA, minOut, recipient: taker, deadline: Math.floor(Date.now() / 1000) + 1_800, paths: routed!.paths }),
  ];
  if (routed && routed.expected > 0n) candidates.push({ route: "router", calls: routerSwap(0n), quoted: routed.expected, feeRaw: ekuboFee, feeOn: "input" });
  // Ekubo's split through Ekubo's router: STARKPad's fee the same way, then Ekubo's own calls.
  const ekuboSplitSwap = (minOut: bigint) => [
    ...(ekuboFee > 0n ? [{ contract_address: sellA, entry_point: "transfer", calldata: [hexFelt(BigInt(fee.starknet)), ...u256(ekuboFee)] }] : []),
    ...ekuboRouterCalls(EKUBO.router, { tokenIn: sellA, tokenOut: buyA, amountIn: ekIn, minOut, recipient: taker, paths: ekSplit!.paths }),
  ];
  if (ekSplit && ekSplit.expected > 0n) candidates.push({ route: "ekubo-split", calls: ekuboSplitSwap(0n), quoted: ekSplit.expected, feeRaw: ekuboFee, feeOn: "input" });
  if (!candidates.length) {
    // A STARKPad launch nobody has bought yet: its pool holds only the token, so there is nothing
    // to sell into (measured: STONKS quoted 0 at every size), whatever the target.
    const l = CORE_TOKENS.some((t) => sameAddress(t.address, sellA)) ? null : await getLaunch(sellA).catch(() => null);
    if (l && (await quoteEkubo({ ...l.pool, fee: BigInt(l.pool.fee) }, sellA, ekIn > 0n ? ekIn : amountIn).catch(() => 1n)) === 0n) throw bad(`nobody has bought ${sell.symbol} yet: its pool holds no ${l.quoteSymbol} to sell into`);
    if (legTimeouts > 0) throw Object.assign(new Error("the network is slow to answer - try again in a moment"), { status: 503, expose: true });
    throw bad("no route for that pair right now");
  }

  // Each route's spot rate and USD prices, measured once; the numbers are then made from the fill.
  // The spot rate is read on the pair's Ekubo path whenever there is one (pool math: exact), for an
  // AVNU fill too: AVNU's own quotes at probe sizes (cents to a dollar) route through whatever stale
  // pool is best for dust (measured 0.00005 ETH -> STRK quoting 10% above 0.05 ETH), not a price.
  // The path's pool fees (in every quote): USD values are at the mid price, so they show there.
  const keep = pool ? pool.path.reduce((k, p) => k * (1 - Number(BigInt(p.fee)) / 2 ** 128), 1) : null;
  const poolFeesPct = keep === null ? null : Math.round((1 - keep) * 10_000) / 100;
  // (the router takes STARKPad's fee from the input, as the Ekubo route does)
  const value = (c: (typeof candidates)[number]) => priceCheck({ route: c.route === "avnu" ? "avnu" : "ekubo", amountIn, ekIn, feeBps: fee.bps, sellA, buyA, sell, buy, exactProbe: !!pool, keep: keep ?? 1, avnuUsd: c.usd, quoted: c.quoted, pre: preP });
  const corePair = [sellA, buyA].every((a) => CORE_TOKENS.some((t) => sameAddress(t.address, a)));
  // A split fill (Ekubo's routing, the router) can beat the single path the spot is read on, which
  // then reads as 0% impact (measured: USDC → SHIELDEDCAT said 0% where the quote said 1.78%).
  // Ekubo's quoter states its split's impact against its paths' mid price, pool fees INCLUDED (5.2
  // bps for 1,000 STRK on a 0.05% pool, measured); STARKPad shows pool fees on their own row, so
  // they are taken out again (the split's fee-weighted share kept), then the fill is measured
  // against that mid and the larger of the two readings is shown.
  const withSplitImpact = <V extends { priceImpactPct: number | null }>(route: string, out: bigint, v: V): V => {
    // Two majors are measured against their market prices already (accurate at any size; Ekubo's
    // figure overstated a 500k USDC sale: 6.74% vs 4.9% by USD value, measured).
    if (corePair || (route !== "ekubo-split" && route !== "router") || !ekSplit || ekSplit.priceImpact === null || ekSplit.expected <= 0n || out <= 0n) return v;
    const total = ekSplit.paths.reduce((s, p) => s + p.amountIn, 0n);
    const keepSplit = ekSplit.paths.reduce((k, p) => k + (Number(p.amountIn) / Number(total)) * p.hops.reduce((h, hop) => h * (1 - Number(BigInt(hop.params[2])) / 2 ** 128), 1), 0);
    const mid = Number(ekSplit.expected) / (1 - ekSplit.priceImpact);
    const pct = Math.max(0, 1 - Number(out) / (mid * keepSplit)) * 100;
    return { ...v, priceImpactPct: Math.round(Math.max(v.priceImpactPct ?? 0, pct) * 100) / 100 };
  };

  // Quote-only (no wallet yet), or an account that can't be dry-run (not deployed; its wallet
  // deploys it with this very transaction): the venues' own quotes. The chain enforces the minimum.
  if (r.quoteOnly === true || nonce === null) {
    const best = candidates.filter((c) => c.quoted > 0n).sort((a, b) => (b.quoted > a.quoted ? 1 : -1))[0];
    if (!best) throw bad("no route for that pair right now");
    const v = withSplitImpact(best.route, best.quoted, (await value(best))(best.quoted));
    const slippageBps = auto ? autoSlippageBps({ core: corePair, impactPct: v.priceImpactPct, driftBps: 0 }) : userSlippage;
    // (a v7 anti-snipe tax: the buyer's net and net minimum shown; the router / AVNU check the gross minimum)
    const sn = await snipeP;
    const fig = snipeFigures(best.quoted, sn, slippageBps);
    const taxed = fig && !("unknown" in fig) ? fig : null;
    // (an account not deployed yet signs THIS plan: never on an unread tax, as for a dry-run plan below)
    if (fig && !taxed && r.quoteOnly !== true) throw Object.assign(new Error(`couldn't read ${buy.symbol}'s anti-snipe tax right now - try again in a moment`), { status: 503, expose: true });
    const minimum = taxed ? taxed.grossMin : minOut(best.quoted, slippageBps);
    const calls = best.route === "avnu" ? withAvnuMinimum(best.calls, minimum) : best.route === "router" ? routerSwap(minimum) : best.route === "ekubo-split" ? ekuboSplitSwap(minimum) : ekuboCalls(minimum);
    return {
      route: best.route,
      ...(best.route === "router" ? { routeLabel: routed!.label } : best.route === "ekubo-split" ? { routeLabel: ekSplit!.label } : {}),
      calls,
      sell: { address: sellA, symbol: sell.symbol, decimals: sell.decimals, amount: String(amountIn) },
      buy: { address: buyA, symbol: buy.symbol, decimals: buy.decimals, ...(taxed ? { expected: String(taxed.net), minimum: String(taxed.netMin), grossExpected: String(best.quoted), grossMinimum: String(minimum) } : { expected: String(best.quoted), minimum: String(minimum) }) },
      slippageBps,
      slippageAuto: auto,
      feeStrk: 0,
      simulated: false,
      ...v,
      ...(taxed && v.buyUsd !== undefined && best.quoted > 0n ? { buyUsd: (v.buyUsd * Number(taxed.net)) / Number(best.quoted) } : {}),
      ...(taxed ? { snipeTax: taxed.info } : fig ? { snipeTax: unreadSnipe() } : {}),
      alternatives: candidates.map((c) => ({ route: c.route, out: String(c.quoted) })),
      platformFee: fee.bps ? { bps: fee.bps, on: best.feeOn, amount: String(best.feeRaw), kind: feeKind, ...((sf as { holder?: boolean }).holder === true ? { holder: true } : {}) } : null,
      onchainPlatformBps: sf.onchainBps,
      poolFee: await poolFeeP,
      poolFeesPct,
    };
  }

  // Dry-run each with no minimum to see the real fill; keep the best. The price check of each
  // venue's quote runs meanwhile (the dry-run fill matches the quote).
  const checks = candidates.map((c) => value(c).catch(() => (): { sellUsd?: number; buyUsd?: number; priceImpactPct: number | null } => ({ priceImpactPct: null })));
  const runs = await Promise.all(
    candidates.map(async (c) => {
      // (boxed: a dry run that hangs is reported, not waited on)
      const s = await boxed(simulateCalls(taker, c.calls), LEG_MS, { ok: false, events: [], feeFri: 0n, revertReason: "dry run timed out" });
      return { c, s, out: s.ok ? tokenDeltas(s.events, taker).get(buyA) ?? 0n : -1n };
    }),
  );
  // Best = the fill net of the network fee when STRK is on either side (the fee is paid in STRK):
  // measured 2026-10-16, 100 STRK -> JOB took Ekubo's split for +0.014% tokens at 1.31 STRK gas
  // vs 0.15 STRK for the single pool (~1.2% of the trade lost to gas).
  const buysStrk = sameAddress(buyA, STRK.address);
  const net = (x: (typeof runs)[number]) => {
    const f = BigInt(x.s.feeFri ?? 0);
    return x.out - (buysStrk ? f : sellsStrk ? (f * x.out) / amountIn : 0n);
  };
  const ok = runs.filter((x) => x.out > 0n).sort((a, b) => (net(b) > net(a) ? 1 : net(b) < net(a) ? -1 : 0));
  if (!ok.length) {
    // Every route's reason (the first one isn't always the telling one).
    const reasons = runs.map((x) => x.s.revertReason).filter((x): x is string => !!x);
    if (reasons.length && reasons.every((x) => x === "dry run timed out")) throw Object.assign(new Error("the network is slow to answer - try again in a moment"), { status: 503, expose: true });
    const why = reasons[0] ?? "no fill";
    const all = reasons.join(" | ");
    // A STARKPad v2 token's launch protection (the first minutes after launch).
    // (named by the launched token: the cap is that token's, whichever side of the trade it is)
    const launched = CORE_TOKENS.some((t) => sameAddress(t.address, buyA)) ? sell.symbol : buy.symbol;
    if (/max buy at launch/i.test(all)) throw bad(`launch protection: ${launched} limits how much one wallet can buy per block for its first minutes - try a smaller amount`);
    if (/max wallet at launch/i.test(all)) throw bad(`launch protection: ${launched} limits how much one wallet can hold for its first minutes - try a smaller amount`);
    throw bad(/balance|u256_sub Overflow|insufficient/i.test(all) ? `not enough ${sell.symbol} in this wallet` : (SIM_SENTENCES.has(why) ? why : `the swap would fail: ${why}`));
  }
  // The dry run skips the fee; on chain the account pays it in STRK too. Spending (nearly) all of
  // it passes the dry run and then reverts for gas, which still costs the fee: keep 2x the fee.
  // A split route costs more gas than one pool: when the best fill's gas does not fit what the
  // sale leaves, the best route whose gas does fit is taken instead (a whale's "Max, keep 0.5 STRK"
  // was refused outright).
  const gasFits = (x: (typeof ok)[number]) => strkBal === null || strkBal - amountIn >= 2n * BigInt(x.s.feeFri ?? 0);
  const best = ok.find(gasFits) ?? ok[0];
  const feeFri = BigInt(best.s.feeFri ?? 0);
  if (strkBal !== null && strkBal - amountIn < 2n * feeFri) {
    const room = strkBal - 2n * feeFri;
    throw bad(room > 0n ? `leave STRK for gas: at most ${(Number(room / 10n ** 12n) / 1e6).toFixed(4)} STRK` : "not enough STRK left for gas");
  }
  // A v7 anti-snipe tax: the dry run's delta is the buyer's NET (the token burns the tax from the buyer); the gross the
  // pool path paid is delta + tax. Impact, drift and the router's minimum are about the gross (the tax has its own line).
  const sn = await snipeP;
  const seen = sn || V7 ? snipeTaxedIn(best.s.events, buyA, taker) : { tax: 0n, bps: 0 };
  const grossOut = best.out + seen.tax;
  // USD out and price impact from the dry-run fill (what the user gets), not the venue's quote.
  const v = withSplitImpact(best.c.route, grossOut, (await checks[candidates.indexOf(best.c)])(grossOut));
  const q = best.c.quoted;
  const driftBps = q > 0n ? Number(((q > grossOut ? q - grossOut : grossOut - q) * 10_000n) / q) : 0;
  const slippageBps = auto ? autoSlippageBps({ core: corePair, impactPct: v.priceImpactPct, driftBps }) : userSlippage;
  const fig = snipeFigures(grossOut, sn, slippageBps, seen);
  // a v7 token whose tax couldn't be read and whose dry run took none: its window may be about to open (0 -> up to 90%
  // in one second), so no signable plan is built on a guess
  if (fig && "unknown" in fig) throw Object.assign(new Error(`couldn't read ${buy.symbol}'s anti-snipe tax right now - try again in a moment`), { status: 503, expose: true });
  const minimum = fig ? fig.grossMin : minOut(best.out, slippageBps);
  const calls = best.c.route === "avnu" ? withAvnuMinimum(best.c.calls, minimum) : best.c.route === "router" ? routerSwap(minimum) : best.c.route === "ekubo-split" ? ekuboSplitSwap(minimum) : ekuboCalls(minimum);
  // The fee this fill pays: the Ekubo route's input cut is exact; AVNU's as the dry run took it, from
  // whichever side its exchange charged (the pair's higher-weight token).
  let feePaid: { on: "input" | "output"; amount: bigint } = { on: best.c.feeOn, amount: best.c.feeRaw };
  if (best.c.route === "avnu" && !sameAddress(taker, fee.starknet)) {
    const got = tokenDeltas(best.s.events, fee.starknet);
    const [inFee, outFee] = [got.get(sellA) ?? 0n, got.get(buyA) ?? 0n];
    feePaid = inFee > 0n ? { on: "input", amount: inFee } : outFee > 0n ? { on: "output", amount: outFee } : { on: best.c.feeOn, amount: 0n };
  }
  return {
    route: best.c.route,
    ...(best.c.route === "router" ? { routeLabel: routed!.label } : best.c.route === "ekubo-split" ? { routeLabel: ekSplit!.label } : {}),
    calls,
    sell: { address: sellA, symbol: sell.symbol, decimals: sell.decimals, amount: String(amountIn) },
    buy: { address: buyA, symbol: buy.symbol, decimals: buy.decimals, ...(fig ? { expected: String(fig.net), minimum: String(fig.netMin), grossExpected: String(grossOut), grossMinimum: String(minimum) } : { expected: String(best.out), minimum: String(minimum) }) },
    slippageBps,
    slippageAuto: auto,
    feeStrk: Number(feeFri) / 1e18,
    simulated: true,
    ...v,
    ...(fig && v.buyUsd !== undefined && grossOut > 0n ? { buyUsd: (v.buyUsd * Number(fig.net)) / Number(grossOut) } : {}),
    ...(fig ? { snipeTax: fig.info } : {}),
    alternatives: runs.map((x) => ({ route: x.c.route, out: String(x.out < 0n ? 0n : x.out) })),
    platformFee: fee.bps ? { bps: fee.bps, on: feePaid.on, amount: String(feePaid.amount), kind: feeKind, ...((sf as { holder?: boolean }).holder === true ? { holder: true } : {}) } : null,
    onchainPlatformBps: sf.onchainBps,
    poolFee: await poolFeeP,
    poolFeesPct,
  };
}

/**
 * How much of the trade's value survives: the fill against the pair's spot rate (its Ekubo path,
 * else AVNU, quoted for 1/1000th and 1/100th of the amount: on pool math the better rate, as a tiny
 * probe through a low-decimals hop, e.g. 8-decimal ZEC, loses whole units to rounding and read as a
 * WORSE spot than the fill), so a thin pool shows as a big impact even when no USD price exists. USD values only from a core token's price (a meme coin's "price" from the very
 * pool being judged would prove nothing), the other side at spot. STARKPad's own fee is shown on
 * its own row, so impact is measured against spot AFTER it (the Ekubo route's input cut, AVNU's
 * output cut); pool fees are in the spot rate too. The spot rate and prices are read once; the
 * returned function makes the numbers for a fill.
 */
type PriceNumbers = { sellUsd?: number; buyUsd?: number; priceImpactPct: number | null };
/** `p`, or `fallback` when it fails or takes longer than `ms` (the late answer is dropped, never awaited). */
function boxed<T>(p: Promise<T>, ms: number, fallback: T, onLate?: () => void): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((ok) => { t = setTimeout(() => { onLate?.(); ok(fallback); }, ms); })]).finally(() => clearTimeout(t));
}
type PricePre = { probeFull: bigint; pxS: number; pxB: number };
/** The reads behind priceCheck (spot probes, USD prices): they need only the pool, so planSwap starts them early. */
async function pricePre(x: { amountIn: bigint; ekIn: bigint; sellA: string; buyA: string; sell: { decimals: number }; buy: { decimals: number }; probe: (amount: bigint) => Promise<bigint>; exactProbe: boolean }): Promise<PricePre> {
  const routeIn = x.exactProbe ? x.ekIn : x.amountIn;
  // (a small trade in a low-decimals token, e.g. 0.001 WBTC = 100,000 units: a tenth of it, so
  // its impact is measured rather than left blank)
  let probes = [routeIn / 1000n, routeIn / 100n].filter((p) => p >= 1000n);
  if (!probes.length && routeIn / 10n >= 1000n) probes = [routeIn / 10n];
  const core = (a: string) => CORE_TOKENS.some((t) => sameAddress(t.address, a));
  // USDC is the unit every price is quoted in (one whole token sold for native USDC): exactly $1 here,
  // never a third party's momentary reading of it (one run priced it at $1.168: USD out > USD in).
  const usd = (a: string, d: number) => (sameAddress(a, USDC.address) ? 1 : core(a) ? quoteUsd(a, d).catch(() => 0) : 0);
  const [outs, pxS, pxB] = await Promise.all([Promise.all(probes.map((p) => x.probe(p).catch(() => 0n))), usd(x.sellA, x.sell.decimals), usd(x.buyA, x.buy.decimals)]);
  // What the whole input would buy at spot (its USD value): pool math loses only to rounding, so the
  // better probe; an AVNU quote can win only by a dust-sized venue, so the worse one.
  const fulls = probes.map((p, i) => (outs[i] * x.amountIn) / p).filter((f) => f > 0n);
  const probeFull = fulls.length ? fulls.reduce((m, f) => (x.exactProbe ? (f > m ? f : m) : f < m ? f : m)) : 0n;
  return { probeFull, pxS, pxB };
}
async function priceCheck(x: { route: "avnu" | "ekubo"; amountIn: bigint; ekIn: bigint; feeBps: number; sellA: string; buyA: string; sell: { decimals: number }; buy: { decimals: number }; exactProbe: boolean; keep: number; avnuUsd?: [number, number]; quoted: bigint; pre: Promise<PricePre> }): Promise<(out: bigint) => PriceNumbers> {
  const { probeFull, pxS, pxB } = await x.pre;
  const units = (raw: bigint, d: number) => Number(raw) / 10 ** d;
  return (out) => {
    // Never a worse spot than the fill itself (that is rounding, not a price), then what STARKPad's
    // fee leaves of it: the Ekubo route's input cut, AVNU's cut (input or output, the same share).
    const fillFull = x.route === "ekubo" ? (x.ekIn > 0n ? (out * x.amountIn) / x.ekIn : 0n) : (out * 10_000n) / BigInt(10_000 - x.feeBps);
    const spotFull = probeFull > 0n ? (probeFull > fillFull ? probeFull : fillFull) : 0n;
    const spotNet = spotFull > 0n ? (x.route === "ekubo" ? (spotFull * x.ekIn) / x.amountIn : spotFull - feeOf(spotFull, x.feeBps)) : 0n;
    let impact = spotNet > 0n && out > 0n ? Math.max(0, 1 - Number((out * 1_000_000n) / spotNet) / 1_000_000) * 100 : null;
    // Two majors: against their market prices instead. A pair's thin direct pool can sit a few %
    // off the market and quote better than it for a probe-sized amount (measured: 50 STRK -> USDT
    // on AVNU read 5% "impact" against a dust-priced side pool while it filled at the market).
    if (pxS > 0 && pxB > 0 && out > 0n) impact = Math.max(0, 1 - (units(out, x.buy.decimals) * pxB) / (units(x.amountIn, x.sell.decimals) * pxS * (1 - x.feeBps / 10_000))) * 100;
    let sellUsd: number | undefined, buyUsd: number | undefined;
    // The unpriced side at the MID price (the spot rate before the path's pool fees, as the token's
    // page prices it): a 3% launch pool's fee then shows as $3 less out of $100, not as nothing.
    const midFull = spotFull > 0n && x.keep > 0 ? Number(spotFull) / x.keep : 0;
    if (pxS > 0 && pxB > 0) [sellUsd, buyUsd] = [units(x.amountIn, x.sell.decimals) * pxS, units(out, x.buy.decimals) * pxB];
    else if (pxS > 0) {
      sellUsd = units(x.amountIn, x.sell.decimals) * pxS;
      if (midFull > 0) buyUsd = sellUsd * (Number(out) / midFull);
    } else if (pxB > 0) {
      buyUsd = units(out, x.buy.decimals) * pxB;
      if (midFull > 0) sellUsd = (midFull / 10 ** x.buy.decimals) * pxB;
    } else if (x.avnuUsd && x.avnuUsd[0] > 0 && x.avnuUsd[1] > 0 && x.quoted > 0n) [sellUsd, buyUsd] = [x.avnuUsd[0], (x.avnuUsd[1] * Number(out)) / Number(x.quoted)];
    return { sellUsd, buyUsd, priceImpactPct: impact === null ? null : Math.round(impact * 100) / 100 };
  };
}

async function avnuQuoteOut(sell: string, buy: string, amount: bigint): Promise<bigint> {
  const q = new URLSearchParams({ sellTokenAddress: sell, buyTokenAddress: buy, sellAmount: "0x" + amount.toString(16), size: "1" });
  const r = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
  const j = r.ok ? await r.json() : [];
  return BigInt((Array.isArray(j) ? j[0]?.buyAmount : 0) ?? 0);
}

const MIN_LIMIT = 18447191164202170524n;
const MAX_LIMIT = 6276949602062853172742588666607187473671941430179807625216n;
/** Route nodes for a path starting with `tokenIn`: each hop's price limit follows its direction. */
function routeNodes(path: PoolKey[], tokenIn: string): string[] {
  const out: string[] = [hexFelt(path.length)];
  let t = tokenIn;
  for (const k of path) {
    const selling0 = sameAddress(t, k.token0);
    out.push(...poolKeyFelts(k), ...u256(selling0 ? MIN_LIMIT : MAX_LIMIT), "0x0");
    t = selling0 ? k.token1 : k.token0;
  }
  return out;
}
/** Ekubo router quote for a multihop path: tokens out of the last pool. */
export async function quoteMultihop(path: PoolKey[], tokenIn: string, amountIn: bigint): Promise<bigint> {
  try {
    const r = await snCall(EKUBO.router, "quote_multihop_swap", [...routeNodes(path, tokenIn), hexFelt(BigInt(tokenIn)), ...i129(amountIn)]);
    // Array<Delta>: [len, (amount0 mag, sign, amount1 mag, sign) per hop]; the last hop pays out.
    const n = Number(BigInt(r[0]));
    const base = 1 + (n - 1) * 4;
    const a0 = BigInt(r[base]) * (BigInt(r[base + 1]) ? -1n : 1n);
    const a1 = BigInt(r[base + 2]) * (BigInt(r[base + 3]) ? -1n : 1n);
    const out = a0 < 0n ? -a0 : a1 < 0n ? -a1 : 0n;
    return out;
  } catch (e) {
    if (e instanceof StarknetRpcError) return 0n;
    throw e;
  }
}
/** A multihop swap through the router: pay in, swap along the path, take at least `minOut`. */
function multihopCalls(path: PoolKey[], tokenIn: string, tokenOut: string, amountIn: bigint, minOut: bigint, recipient: string): SnCall[] {
  return [
    { contract_address: tokenIn, entry_point: "transfer", calldata: [EKUBO.router, ...u256(amountIn)] },
    { contract_address: EKUBO.router, entry_point: "multihop_swap", calldata: [...routeNodes(path, tokenIn), hexFelt(BigInt(tokenIn)), ...i129(amountIn)] },
    { contract_address: EKUBO.router, entry_point: "clear_minimum_to_recipient", calldata: [hexFelt(BigInt(tokenOut)), ...u256(minOut), hexFelt(BigInt(recipient))] },
    { contract_address: EKUBO.router, entry_point: "clear", calldata: [hexFelt(BigInt(tokenIn))] },
  ];
}
/** The best Ekubo path from `a` to `b`: one pool, or two through a hub (USDC, STRK, ETH). */
async function pathTo(a: string, b: string, amountIn: bigint): Promise<{ path: PoolKey[]; out: bigint } | null> {
  const direct = await bestEkuboPool(a, b, amountIn).catch(() => null);
  const hubs = [USDC.address, STRK.address, ETH.address].filter((h) => !sameAddress(h, a) && !sameAddress(h, b));
  const viaHub = await Promise.all(hubs.map(async (h) => {
    const p1 = await bestEkuboPool(a, h, amountIn).catch(() => null);
    if (!p1) return null;
    const p2 = await bestEkuboPool(h, b, p1.out).catch(() => null);
    return p2 ? { path: [p1.key, p2.key], out: p2.out } : null;
  }));
  const opts = [direct ? { path: [direct.key], out: direct.out } : null, ...viaHub].filter((x): x is { path: PoolKey[]; out: bigint } => !!x && x.out > 0n);
  return opts.sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0] ?? null;
}

/**
 * Through the tokens' own markets (the pool each one's trades use: a STARKPad launch's pool, else
 * read on chain): meme -> its quote -> a hub if needed -> the other's quote -> the other meme, all
 * in one multihop swap (SHIELDEDCAT -> ZEC -> USDC -> STRK -> a STRK launch). Either side may be a
 * major (then that side's market is skipped).
 */
async function marketRoute(sellA: string, buyA: string, amountIn: bigint): Promise<{ path: PoolKey[]; out: bigint } | null> {
  const { tokenPool } = await import("./market");
  const core = (a: string) => CORE_TOKENS.some((t) => sameAddress(t.address, a));
  const mkt = async (T: string): Promise<{ pool: PoolKey; quote: string } | null> => {
    if (core(T)) return null;
    const l = await getLaunch(T).catch(() => null);
    if (l) return { pool: { ...l.pool, fee: BigInt(l.pool.fee) }, quote: l.quote };
    return tokenPool(T).catch(() => null);
  };
  const [ms, mb] = await Promise.all([mkt(sellA), mkt(buyA)]);
  if (!ms && !mb) return null;
  let path: PoolKey[] = [];
  let from = sellA, amt = amountIn;
  if (ms) {
    path.push(ms.pool);
    if (sameAddress(ms.quote, buyA)) return { path, out: await quoteEkubo(ms.pool, sellA, amountIn) };
    from = ms.quote;
    amt = await quoteEkubo(ms.pool, sellA, amountIn);
    if (amt <= 0n) return null;
  }
  const to = mb ? mb.quote : buyA;
  if (!sameAddress(from, to)) {
    const mid = await pathTo(from, to, amt);
    if (!mid) return null;
    path = [...path, ...mid.path];
  }
  if (mb) path.push(mb.pool);
  return { path, out: path.length === 1 ? await quoteEkubo(path[0], sellA, amountIn) : await quoteMultihop(path, sellA, amountIn) };
}

export { ekuboPairPools, LAUNCHY_POOL_SHAPES } from "./ekuboPools";
import { ekuboPairPools } from "./ekuboPools";

/** The Ekubo pool with the best fill for `amountIn`, and that fill (the router's own quote). */
export async function bestEkuboPool(a: string, b: string, amountIn: bigint): Promise<{ key: PoolKey; out: bigint } | null> {
  if (amountIn <= 0n) return null;
  const keys = await ekuboPairPools(a, b);
  const fills = await Promise.all(keys.map(async (k) => ({ key: k, out: await quoteEkubo(k, a, amountIn).catch(() => 0n) })));
  const best = fills.sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0];
  return best && best.out > 0n ? best : null;
}

/** The Ekubo launch pool when one side is an UniPad launch and the other its quote. */
async function launchPoolFor(a: string, b: string): Promise<PoolKey | null> {
  for (const [tok, other] of [[a, b], [b, a]]) {
    const l = await getLaunch(tok);
    if (l && sameAddress(l.quote, other)) return { ...l.pool, fee: BigInt(l.pool.fee) };
  }
  // A graduated STARKPad bonding-curve token: its locked pool (extension = the pad).
  return import("./curve").then((m) => m.curvePoolFor(a, b)).catch(() => null);
}

export async function avnuCalls(taker: string, sell: string, buy: string, amount: bigint, fee: { bps: number; starknet: string }): Promise<{ calls: SnCall[]; usd?: [number, number]; quoted: bigint; feeRaw: bigint; feeOn: "input" | "output" } | null> {
  const q = new URLSearchParams({ sellTokenAddress: sell, buyTokenAddress: buy, sellAmount: "0x" + amount.toString(16), takerAddress: taker, size: "1", ...(fee.bps ? { integratorFees: "0x" + fee.bps.toString(16), integratorFeeRecipient: fee.starknet, integratorName: "STARKPad" } : {}) });
  const qr = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
  const quotes = qr.ok ? await qr.json() : [];
  const quote = Array.isArray(quotes) ? quotes[0] : null;
  if (!quote?.quoteId) return null;
  const br = await avnuFetch(`${AVNU_API}/swap/v3/build`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    body: JSON.stringify({ quoteId: quote.quoteId, takerAddress: taker, slippage: 0.05, includeApprove: true }),
    signal: AbortSignal.timeout(8000),
  });
  const built = br.ok ? await br.json() : null;
  const raw = (built?.calls ?? []) as { contractAddress: string; entrypoint: string; calldata: string[] }[];
  const calls: SnCall[] = raw.map((c) => ({ contract_address: snAddress(c.contractAddress), entry_point: c.entrypoint, calldata: c.calldata.map((x) => hexFelt(BigInt(x))) }));
  if (!verifyAvnu(calls, { taker, sell, buy, amount, feeBps: fee.bps, feeRecipient: fee.starknet })) return null; // never pass on calls we can't vouch for
  const usd: [number, number] | undefined = quote.sellAmountInUsd ? [Number(quote.sellAmountInUsd), Number(quote.buyAmountInUsd)] : undefined;
  // buyAmount is net of AVNU's own fee and the integrator fee. AVNU's exchange takes both in the
  // pair's higher-weight token (USDC/USDT > WBTC > ETH > STRK > the rest), so from the input OR the
  // output; the quote's feeToken does not always say which (USDC -> STRK reads STRK and is charged
  // in USDC), its integratorFees amount does: exactly bps of the input is an input cut.
  const feeRaw = BigInt(quote.fee?.integratorFees ?? 0);
  const feeOn = fee.bps && feeRaw > 0n && feeRaw === feeOf(amount, fee.bps) ? "input" : "output";
  return { calls, usd, quoted: BigInt(quote.buyAmount ?? 0), feeRaw, feeOn };
}

/** Replace AVNU's minimum output (felts 6-7 of multi_route_swap) with ours. */
export function withAvnuMinimum(calls: SnCall[], minimum: bigint): SnCall[] {
  const [ap, sw] = calls;
  const d = [...sw.calldata];
  [d[6], d[7]] = u256(minimum);
  return [ap, { ...sw, calldata: d }];
}

/** The input a pool actually takes for `amountIn` of `tokenIn` (the router's quote_swap at the
 *  extreme price limit): less than `amountIn` when the pool runs out of the other side first. */
export async function consumedEkubo(key: PoolKey, tokenIn: string, amountIn: bigint): Promise<bigint> {
  const sellingToken0 = sameAddress(tokenIn, key.token0);
  const limit = sellingToken0 ? 18447191164202170524n : 6276949602062853172742588666607187473671941430179807625216n;
  try {
    const r = await snCall(EKUBO.router, "quote_swap", [...poolKeyFelts(key), ...u256(limit), "0x0", hexFelt(BigInt(tokenIn)), ...i129(amountIn)]);
    // Delta { amount0: i129, amount1: i129 }: the token going in is positive.
    const a0 = BigInt(r[0]) * (BigInt(r[1]) ? -1n : 1n);
    const a1 = BigInt(r[2]) * (BigInt(r[3]) ? -1n : 1n);
    const used = sellingToken0 ? a0 : a1;
    return used > 0n ? used : 0n;
  } catch (e) {
    if (e instanceof StarknetRpcError) return 0n;
    throw e;
  }
}

/** Ekubo router quote for a pool (no account needed): tokens out for `amountIn` of `tokenIn`. */
export async function quoteEkubo(key: PoolKey, tokenIn: string, amountIn: bigint): Promise<bigint> {
  const sellingToken0 = sameAddress(tokenIn, key.token0);
  const limit = sellingToken0 ? 18447191164202170524n : 6276949602062853172742588666607187473671941430179807625216n;
  try {
    const r = await snCall(EKUBO.router, "quote_swap", [...poolKeyFelts(key), ...u256(limit), "0x0", hexFelt(BigInt(tokenIn)), ...i129(amountIn)]);
    // Delta { amount0: i129, amount1: i129 }: the token going out is negative.
    const a0 = BigInt(r[0]) * (BigInt(r[1]) ? -1n : 1n);
    const a1 = BigInt(r[2]) * (BigInt(r[3]) ? -1n : 1n);
    const out = sellingToken0 ? -a1 : -a0;
    return out > 0n ? out : 0n;
  } catch (e) {
    if (e instanceof StarknetRpcError) return 0n;
    throw e;
  }
}
