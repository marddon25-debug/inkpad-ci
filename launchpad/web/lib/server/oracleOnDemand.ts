import "server-only";
// The Uni stock price, checked ON DEMAND (owner 2026-11-03: "Mirror price keeper needs to be in demand, to check the
// price"): whenever a quote, a sell or a pair launch needs a stock's price, the live market is read right then, and
// if Arc's MirrorOracle is stale or has drifted, the confirmed live price is pushed on chain in the same breath. No
// always-on keeper is needed for a trade to have a current price; the oracle stays the one on-chain reference the
// pair launcher reads.
//
// The price decision is the keeper's own (contracts/script/mirror-keeper.mjs, audits K1/K2/F5/F6), ported as is:
//   - two independent real sources must agree: CNBC and Yahoo within CHECK_BPS (100); with one source only, the
//     Robinhood Chain market must confirm within VENUE_BPS (50) and may then move the price at most VENUE_ONLY_MOVE_BPS
//     (200) from the last two-source price. The venue only ever confirms, it is never the price.
//   - per RAW token: the share price x the real token's live uiMultiplier (dividends / splits); unknown = not priced.
//   - a move past 90% of the oracle's own bound is never pushed (it would be skipped on chain anyway): that is a real
//     gap for the guardian (confirmPrice on /owner), reported as such.
// The reporter key (MIRROR_REPORTER_KEY, the oracle's existing reporter role key 0xB55c…8cD2) only pushes prices and pays
// gas; the oracle's bounds limit what it can move. Without it, nothing is pushed and the live price still answers.
import { createPublicClient, createWalletClient, fallback, getAddress, http, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mirrorDeploymentFor, type MirrorStock } from "@/lib/mirrors";
import { kvClaim, kvLoad, kvSave, kvUnclaim } from "./kv";

const ARC = 5042;
const ARC_HOSTS = [process.env.ARC_RPC_URL || "https://rpc.mainnet.arc.io", "https://rpc.mainnet.arc.io", "https://arc.drpc.org"].filter((h, i, a) => a.indexOf(h) === i);
const RH_HOSTS = ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org"];
const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const CHECK_BPS = 100;
export const VENUE_BPS = 50;
export const VENUE_ONLY_MOVE_BPS = 200;
/** Push when the on-chain price is this far off the live one, or older than REFRESH_S (heartbeat 3600 s). */
export const PUSH_BPS = 30;
export const REFRESH_S = 3_000;

const oracleAbi = parseAbi([
  "function push(address[] tokens, uint128[] prices, uint64[] times)",
  "function priceOf(address token) view returns (uint256 price, uint256 updatedAt, bool fresh)",
  "function maxMoveBps() view returns (uint16)",
  "function reporter(address) view returns (bool)",
  "event PushSkipped(address indexed token, uint256 price, uint8 reason)",
]);
const multAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);
const SKIP: Record<number, string> = { 1: "unknown feed", 2: "frozen", 3: "bad price", 4: "no first price (guardian)", 5: "window bound (guardian)", 6: "daily bound (guardian)" };

const arc = () => createPublicClient({ batch: { multicall: { wait: 16 } }, transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
const rh = () => createPublicClient({ batch: { multicall: { wait: 16 } }, transport: fallback(RH_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
const reporter = () => {
  const k = (process.env.MIRROR_REPORTER_KEY ?? "").trim().match(/0x[0-9a-fA-F]{64}/)?.[0];
  return k ? privateKeyToAccount(k as Hex) : null;
};
const off = (a: number, b: number) => (Math.abs(a - b) / b) * 10_000;

// ---------------------------------------------------------------- the live market (per share)
type Market = { cnbc?: number; yahoo?: number };
let marketHit: { at: number; m: Map<string, Market> } | null = null;
async function realMarket(symbols: string[]): Promise<Map<string, Market>> {
  if (marketHit && Date.now() - marketHit.at < 15_000 && symbols.every((s) => marketHit!.m.has(s))) return marketHit.m;
  const out = new Map<string, Market>();
  await Promise.all(Array.from({ length: Math.ceil(symbols.length / 9) }, (_, i) => symbols.slice(i * 9, i * 9 + 9)).map(async (ch) => {
    const j = await fetch(`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${ch.join("|")}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`, { headers: { "user-agent": "Mozilla/5.0" }, cache: "no-store", signal: AbortSignal.timeout(8_000) }).then((r) => r.json()).catch(() => null);
    for (const q of (j?.FormattedQuoteResult?.FormattedQuote ?? []) as { symbol?: string; last?: string }[]) {
      const v = Number(String(q.last ?? "").replace(/,/g, ""));
      if (q.symbol && v > 0) out.set(q.symbol.toUpperCase(), { cnbc: v });
    }
  }));
  await Promise.all(symbols.map(async (sym) => {
    for (const host of ["query1", "query2"]) {
      const j = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym}?range=1d&interval=1d`, { headers: { "user-agent": "Mozilla/5.0" }, cache: "no-store", signal: AbortSignal.timeout(6_000) }).then((r) => r.json()).catch(() => null);
      const v = Number(j?.chart?.result?.[0]?.meta?.regularMarketPrice);
      if (v > 0) { out.set(sym, { ...(out.get(sym) ?? {}), yahoo: v }); break; }
    }
  }));
  marketHit = { at: Date.now(), m: out };
  return out;
}

/** USD per raw token on Robinhood Chain's own market (1e18 raw sold for USDG on KyberSwap): a confirmation only. */
async function venueUsd(underlying: Address): Promise<number> {
  const j = await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${underlying}&tokenOut=${USDG}&amountIn=1000000000000000000&excludeRFQSources=true`, { headers: { "x-client-id": "unipad" }, cache: "no-store", signal: AbortSignal.timeout(6_000) }).then((r) => r.json()).catch(() => null);
  const v = Number(j?.data?.routeSummary?.amountOut ?? 0);
  return v > 0 ? v / 1e6 : 0;
}

const multHit = new Map<string, number>(); // last known multiplier: a failed read keeps it, none = not priced (never 1)
const LAST_TWO_KEY = "oracle:last-two:v1";

export interface LivePrice { token: Address; symbol: string; price: number | null; source: "two sources" | "Robinhood market" | null; note?: string }

/** The confirmed live price per RAW token of each stock (the keeper's rule; see the header). */
export async function confirmedPrices(stocks: MirrorStock[]): Promise<LivePrice[]> {
  const syms = [...new Set(stocks.map((s) => s.symbol.toUpperCase()))];
  const [market, mults, lastTwo] = await Promise.all([
    realMarket(syms),
    Promise.all(stocks.map((s) => rh().readContract({ address: getAddress(s.vaultToken), abi: multAbi, functionName: "uiMultiplier" }).catch(() => 0n))),
    kvLoad<Record<string, number>>(LAST_TWO_KEY, {}).catch(() => ({} as Record<string, number>)),
  ]);
  let touched = false;
  const out = await Promise.all(stocks.map(async (s, i): Promise<LivePrice> => {
    const sym = s.symbol.toUpperCase();
    const base = { token: getAddress(s.token), symbol: s.symbol };
    if (mults[i] > 0n) multHit.set(sym, Number(mults[i]) / 1e18);
    const mult = multHit.get(sym);
    if (!mult) return { ...base, price: null, source: null, note: "multiplier unknown" };
    const m = market.get(sym) ?? {};
    const ref = m.cnbc ?? m.yahoo;
    if (!ref) return { ...base, price: null, source: null, note: "no market read" };
    const p = ref * mult;
    if (m.cnbc && m.yahoo) {
      if (off(m.yahoo, ref) > CHECK_BPS) return { ...base, price: null, source: null, note: `CNBC ${m.cnbc} vs Yahoo ${m.yahoo} disagree` };
      if (lastTwo[sym] !== p) { lastTwo[sym] = p; touched = true; }
      return { ...base, price: p, source: "two sources" };
    }
    const v = await venueUsd(getAddress(s.vaultToken));
    if (!(v > 0 && off(v / mult, ref) <= VENUE_BPS)) return { ...base, price: null, source: null, note: "one source, not confirmed by the Robinhood market" };
    const anchor = lastTwo[sym];
    if (!anchor) return { ...base, price: null, source: null, note: "no two-source price yet" };
    if (off(p, anchor) > VENUE_ONLY_MOVE_BPS) return { ...base, price: null, source: null, note: "venue-only move too far from the last two-source price" };
    return { ...base, price: p, source: "Robinhood market" };
  }));
  if (touched) void kvSave(LAST_TWO_KEY, lastTwo).catch(() => {});
  return out;
}

// ---------------------------------------------------------------- on demand
export interface OnDemand extends LivePrice {
  onchain: number | null;
  onchainAge: number | null;
  /** fresh: the on-chain price is current; pushed: we just pushed (tx); guardian: a real gap past the bound; held: nothing pushed (why in `note`) */
  state: "fresh" | "pushed" | "guardian" | "held";
  tx?: Hex;
}

let maxMoveHit: { v: number; at: number } | null = null;
const maxMove = async () => {
  if (maxMoveHit && Date.now() - maxMoveHit.at < 600_000) return maxMoveHit.v;
  const dep = mirrorDeploymentFor(ARC);
  const v = Number(await arc().readContract({ address: getAddress(dep!.oracle!), abi: oracleAbi, functionName: "maxMoveBps" }));
  maxMoveHit = { v, at: Date.now() };
  return v;
};

/** Make the on-chain price of `tokens` current: read the oracle and the live market, push what is stale or drifted
 *  (one transaction, one pusher at a time across machines). `wait`: wait for the push to land (a pair launch does;
 *  a quote doesn't). Every listed stock when `tokens` is empty. */
export async function ensureFresh(tokens: string[] = [], opts: { wait?: boolean } = {}): Promise<OnDemand[]> {
  const dep = mirrorDeploymentFor(ARC);
  if (!dep?.oracle) return [];
  const want = new Set(tokens.map((t) => t.toLowerCase()));
  const stocks = dep.stocks.filter((s) => s.source === "robinhood" && (!want.size || want.has(s.token.toLowerCase())));
  if (!stocks.length) return [];
  const oracle = getAddress(dep.oracle);
  const c = arc();
  const now = Math.floor(Date.now() / 1000);
  const [live, onchain, bound] = await Promise.all([
    confirmedPrices(stocks),
    Promise.all(stocks.map((s) => c.readContract({ address: oracle, abi: oracleAbi, functionName: "priceOf", args: [getAddress(s.token)] }).catch(() => null))),
    maxMove().catch(() => 0),
  ]);
  const rows: OnDemand[] = live.map((l, i) => {
    const o = onchain[i];
    const op = o && o[0] > 0n ? Number(o[0]) / 1e8 : null;
    const age = o && o[1] > 0n ? now - Number(o[1]) : null;
    const base = { ...l, onchain: op, onchainAge: age };
    if (!l.price) return { ...base, state: (o?.[2] ? "fresh" : "held") as OnDemand["state"] };
    if (!op) return { ...base, state: "guardian", note: "no on-chain price yet: its first price needs confirmPrice on /owner" };
    const moved = off(l.price, op);
    if (o?.[2] && age !== null && age < REFRESH_S && moved < PUSH_BPS) return { ...base, state: "fresh" };
    if (bound && moved > bound * 0.9) return { ...base, state: "guardian", note: `moved ${(moved / 100).toFixed(2)}% (${op} -> ${l.price.toFixed(4)}): past the oracle's bound, needs confirmPrice on /owner` };
    return { ...base, state: "held" as const, note: "to push" };
  });
  const todo = rows.filter((r) => r.state === "held" && r.note === "to push");
  if (!todo.length) return rows;
  const acct = reporter();
  if (!acct) { todo.forEach((r) => (r.note = "no reporter key on this server: the live price answers, nothing pushed")); return rows; }
  const send = async () => {
    const lock = `oracle-push:${Date.now()}`;
    if (!(await kvClaim("oracle-push", lock, 30).catch(() => false))) { todo.forEach((r) => (r.note = "another push is in flight")); return; }
    try {
      const w = createWalletClient({ account: acct, transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 1, timeout: 6_000 }))) });
      const t = BigInt(now - 2);
      const h = await w.writeContract({ chain: null, address: oracle, abi: oracleAbi, functionName: "push", args: [todo.map((r) => r.token), todo.map((r) => BigInt(Math.round(r.price! * 1e8))), todo.map(() => t)] });
      todo.forEach((r) => { r.state = "pushed"; r.tx = h; r.note = undefined; });
      const rc = await c.waitForTransactionReceipt({ hash: h, timeout: 30_000 });
      for (const e of parseEventLogs({ abi: oracleAbi, logs: rc.logs, eventName: "PushSkipped" })) {
        const r = todo.find((x) => x.token.toLowerCase() === e.args.token.toLowerCase());
        if (r) { r.state = "guardian"; r.note = `skipped on chain: ${SKIP[e.args.reason] ?? e.args.reason}`; }
      }
      if (rc.status !== "success") todo.forEach((r) => { r.state = "held"; r.note = `push reverted: ${h}`; });
    } catch (e) {
      todo.forEach((r) => { if (r.state !== "guardian") { r.state = "held"; r.note = `push failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`; } });
    } finally {
      await kvUnclaim("oracle-push", lock).catch(() => {});
    }
  };
  if (opts.wait) await send();
  else void send().catch(() => {});
  return rows;
}

/** One stock's price for a quote: the on-chain price when current, else the confirmed live price (and the oracle is
 *  refreshed in the background, so the next on-chain read is current too). null = neither is available. */
export async function priceOnDemand(token: string): Promise<number | null> {
  const [r] = await ensureFresh([token]);
  if (!r) return null;
  if (r.state === "fresh" && r.onchain) return r.onchain;
  return r.price ?? (r.state === "fresh" ? r.onchain : null);
}
