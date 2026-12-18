import { NextResponse } from "next/server";
import { ekuboPairPools } from "@/lib/server/starknet/swap";
import { getLaunch } from "@/lib/server/starknet/launches";
import { snCall, StarknetRpcError } from "@/lib/server/starknet/rpc";
import { feeOf, swapFeeFor } from "@/lib/server/starknet/fees";
import { snipeBuyTax } from "@/lib/server/starknet/snipe";
import { hiddenLaunches } from "@/lib/server/starknet/launchStage";
import { stageKey } from "@/lib/starknet/launchStage";
import { CORE_TOKENS, EKUBO } from "@/lib/starknet/constants";
import { hexFelt, i129, sameAddress, u256 } from "@/lib/starknet/encode";
import { poolKeyFelts, type PoolKey } from "@/lib/starknet/ekubo";
import { readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const ADDR = /^0x[0-9a-fA-F]{1,64}$/, RAW = /^[0-9]{1,78}$/;
/** Amounts per request (a 100-wallet bundle asks 1 + 100 + 1 at most; 200 wallets fit). */
const MAX = 256;
/** On-chain quotes at once. */
const LANES = 16;

/** Ekubo router quote_swap of `amountIn` of `tokenIn` on `key`: what the pool pays out and how much of the input it takes
 *  (less than `amountIn` when the pool's liquidity runs out before the price limit). 0 / 0 on a refused read. */
async function quoteSwap(key: PoolKey, tokenIn: string, amountIn: bigint): Promise<{ out: bigint; used: bigint }> {
  const s0 = sameAddress(tokenIn, key.token0);
  const limit = s0 ? 18447191164202170524n : 6276949602062853172742588666607187473671941430179807625216n;
  try {
    const r = await snCall(EKUBO.router, "quote_swap", [...poolKeyFelts(key), ...u256(limit), "0x0", hexFelt(BigInt(tokenIn)), ...i129(amountIn)]);
    // Delta { amount0: i129, amount1: i129 }: paid in positive, paid out negative
    const a0 = BigInt(r[0]) * (BigInt(r[1]) ? -1n : 1n), a1 = BigInt(r[2]) * (BigInt(r[3]) ? -1n : 1n);
    const out = s0 ? -a1 : -a0, used = s0 ? a0 : a1;
    return { out: out > 0n ? out : 0n, used: used > 0n ? used : 0n };
  } catch (e) {
    if (e instanceof StarknetRpcError) return { out: 0n, used: 0n };
    throw e;
  }
}

/** The pair's direct Ekubo pool with the best fill for `amountIn`: a STARKPad launch's own pool, a graduated curve
 *  token's locked pool, its market pool, or one of Ekubo's indexed pools (the same direct pools the swap planner looks at;
 *  a launch pool is not in Ekubo's index: 2026-12-12 fork, "no pool" for the live thin token). */
async function pairPool(sell: string, buy: string, amountIn: bigint): Promise<{ key: PoolKey; out: bigint } | null> {
  const keys: PoolKey[] = [];
  for (const [tok, other] of [[sell, buy], [buy, sell]]) {
    const l = await getLaunch(tok).catch(() => null);
    if (l && sameAddress(l.quote, other)) keys.push({ ...l.pool, fee: BigInt(l.pool.fee) });
    const m = await import("@/lib/server/starknet/market").then((x) => x.tokenPool(tok)).catch(() => null);
    if (m && sameAddress(m.quote, other)) keys.push(m.pool);
  }
  const cp = await import("@/lib/server/starknet/curve").then((x) => x.curvePoolFor(sell, buy)).catch(() => null);
  if (cp) keys.push(cp);
  keys.push(...(await ekuboPairPools(sell, buy).catch(() => [] as PoolKey[])));
  const fills = await Promise.all(keys.map(async (k) => ({ key: k, out: (await quoteSwap(k, sell, amountIn).catch(() => ({ out: 0n }))).out })));
  const best = fills.sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0];
  return best && best.out > 0n ? best : null;
}

/** Whether the bundle desk may build this pair's swaps itself (`template`) instead of planning each wallet through the
 *  swap planner: never inside a STARKPad launch's protection window, nor for a v7 token whose anti-snipe tax applies or
 *  can't be read (the planner handles those: refund rules, taxed minimums). */
async function templateOk(sell: string, buy: string): Promise<{ ok: boolean; why?: string }> {
  for (const t of [sell, buy]) {
    if (CORE_TOKENS.some((c) => sameAddress(c.address, t))) continue;
    const l = await getLaunch(t).catch(() => null);
    if (l?.protection && l.protection.until * 1000 > Date.now() - 60_000) return { ok: false, why: "launch window" };
  }
  // staged launch access: buys of a launch not yet open to everyone go through the planner, which checks each wallet
  if ((await hiddenLaunches()).has(stageKey(buy))) return { ok: false, why: "staged launch" };
  if (!CORE_TOKENS.some((c) => sameAddress(c.address, buy))) {
    const tax = await snipeBuyTax(buy, "0x1").catch(() => ({ unknown: true as const }));
    if (tax) return { ok: false, why: "anti-snipe tax" };
  }
  return { ok: true };
}

// POST { sell, buy, amounts: [raw integer strings], afterFee?: true }
//   -> { pool: true, key, outs: [raw | null], used: [raw | null], fee?: { bps, to }, template?: boolean } | { pool: false }
// Every amount is quoted ON CHAIN against the SAME Ekubo pool (the one with the best fill for the largest amount), so
// differences of these quotes are exact for that pool's state: the bundle desk sets each wallet's minimum from
// Q(total) - Q(total - its amount), its worst landing position in a same-time run (lib/client/bundle/starknetAdapter.ts).
// `used`: how much of each amount the pool takes (below it: the pool can't fill it). `afterFee`: each amount is first cut
// by the app swap fee (the planner's rule: the pool gets the rest), and the fee is returned, with `template`: the desk may
// build the calls itself (lib/starknet/bundleTemplate.ts). Venue quotes (AVNU, Ekubo's HTTP quoter) pick a route per
// amount, which made those differences wrong (2026-12-12 fork: same-time sells reverted CLEAR_AT_LEAST_MINIMUM). Reads only.
export async function POST(req: Request) {
  if (!rateLimit(`sn:poolquotes:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "5" } });
  let sell: string, buy: string, amounts: bigint[], afterFee: boolean;
  try {
    const j = (await readJsonCapped(req, 32_000)) as { sell?: unknown; buy?: unknown; amounts?: unknown; afterFee?: unknown };
    if (typeof j.sell !== "string" || !ADDR.test(j.sell) || typeof j.buy !== "string" || !ADDR.test(j.buy)) throw new Error("sell and buy must be addresses");
    if (!Array.isArray(j.amounts) || !j.amounts.length || j.amounts.length > MAX || !j.amounts.every((a) => typeof a === "string" && RAW.test(a))) throw new Error(`amounts: 1..${MAX} raw integer strings`);
    sell = j.sell; buy = j.buy; amounts = (j.amounts as string[]).map((a) => BigInt(a)); afterFee = j.afterFee === true;
    if (amounts.some((a) => a <= 0n || a >= 1n << 128n)) throw new Error("amounts must be above 0 and below 2^128");
  } catch (e) {
    return NextResponse.json({ error: String((e as Error)?.message ?? "bad request").slice(0, 200) }, { status: 400 });
  }
  try {
    const [fee, tpl] = afterFee ? await Promise.all([swapFeeFor([sell, buy]), templateOk(sell, buy)]) : [null, null];
    const into = amounts.map((a) => (fee ? a - feeOf(a, fee.bps) : a));
    const largest = into.reduce((a, b) => (b > a ? b : a), 0n);
    const best = await pairPool(sell, buy, largest);
    if (!best) return NextResponse.json({ pool: false }, { headers: { "cache-control": "no-store" } });
    const outs: (string | null)[] = new Array(amounts.length).fill(null), used: (string | null)[] = new Array(amounts.length).fill(null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(LANES, amounts.length) }, async () => {
      for (let i = next++; i < amounts.length; i = next++) {
        const q = await quoteSwap(best.key, sell, into[i]).catch(() => ({ out: 0n, used: 0n }));
        outs[i] = q.out > 0n ? String(q.out) : null;
        used[i] = q.out > 0n ? String(q.used) : null;
      }
    }));
    const k = best.key;
    return NextResponse.json({
      pool: true, key: { token0: k.token0, token1: k.token1, fee: String(k.fee), tickSpacing: k.tickSpacing, extension: k.extension }, outs, used,
      ...(fee ? { fee: { bps: fee.bps, to: fee.bps ? fee.starknet : "" }, template: !!tpl?.ok } : {}),
    }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Starknet is slow to answer right now" }, { status: 503, headers: { "retry-after": "3" } });
  }
}
