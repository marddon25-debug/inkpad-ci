import "server-only";
// SUI ADVANCED ORDERS, server side (see lib/sui/conditions.ts): a KV store of each wallet's orders per Sui
// network, the price the watcher compares against, and one watcher pass. It NEVER signs or executes: a
// crossing only moves the order to "triggered" (and sends a push); the page then opens a fresh quote the
// user signs. The trigger rules are UniPad's own (lib/live/conditionTypes + conditionWatch, imported).
// The watcher is Arc's design (lib/live/shardWatch.ts): a sharded index `sui:cond2:ix:<n>` with per-wallet
// revs (no wallet cap, a conditional prune), a mirror synced in the background, one price read per market
// per tick, a KV write only on fire / expiry / new trailing peak, prices and order changes on the live bus.
import { isValidPersonalMessageSignature } from "@mysten/sui/verify";
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { busOrder, busPrice, busTokens } from "@/lib/server/live/bus";
import { ShardWatch } from "@/lib/live/shardWatch";
import { sendPush } from "@/lib/server/push/push";
import { getMove, moveNativeUsd } from "@/lib/server/moveRead";
import { CHAINS } from "@/lib/chains";
import { suiClient, suiLaunchpadConfig, suiTradeContext, type SuiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import { newCondition, type ConditionInput, type ConditionOrder } from "@/lib/live/conditionTypes";
import { PRICE_MAX_AGE_MS } from "@/lib/live/conditionWatch";
import { orderKindLabel } from "@/lib/live/orders";
import {
  checkSuiAuthHeader, isSuiOrderChain, SUI_WATCH_KEYS, suiIndexEntry, suiKey, suiOrderQuote, suiOrderUnit, suiSpot, validateSuiCondition,
  type SuiOrderChain,
} from "@/lib/sui/conditions";

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";
const MAX_OPEN = 20;
const HISTORY_KEEP = 30;
const walletKey = SUI_WATCH_KEYS.walletKey;
const isActive = (o: ConditionOrder) => o.status === "armed" || o.status === "triggered";
const kick = () => (globalThis as { __unipadSuiConditionKick?: () => void }).__unipadSuiConditionKick?.();

function refuse(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, expose: true });
}

function lpOf(chain: SuiOrderChain): SuiLaunchpadConfig | null {
  return suiLaunchpadConfig(CHAINS.find((c) => c.key === chain)?.move);
}
/** The Sui networks this server can serve orders on (mainnet only once its package is published). */
export const suiOrdersLive = (chain: string): chain is SuiOrderChain => isSuiOrderChain(chain) && !!lpOf(chain);

// ── wallet ownership: one personal-message signature per session ─────────────────────────────────────
const verified = new Map<string, number>(); // `${chain}|${maker}|${exp}|${sig}` -> exp
/** x-sui-cond-auth: base64 JSON {maker, chain, exp, signature}. Fails closed; a checked capability is
 *  remembered until it expires (one verification per session, not per request). */
export async function suiConditionAuthorized(req: Request, makerIn: string, chain: string): Promise<boolean> {
  const c = checkSuiAuthHeader(req.headers.get("x-sui-cond-auth"), makerIn, chain);
  if (!c.ok) return false;
  const { maker, exp, signature } = c.payload;
  const now = Date.now();
  const k = `${chain}|${maker}|${exp}|${signature}`;
  if ((verified.get(k) ?? 0) > now) return true;
  const lp = lpOf(c.payload.chain);
  if (!lp) return false;
  let ok: boolean;
  try {
    // Ed25519 / secp / passkey verify locally; zkLogin needs the chain (the client), which may be unreachable.
    ok = await isValidPersonalMessageSignature(new TextEncoder().encode(c.message), signature, { address: maker, client: suiClient(lp) });
  } catch {
    refuse("Couldn't reach Sui to check your signature. Try again.", 503);
  }
  if (!ok) return false;
  verified.set(k, exp);
  if (verified.size > 5_000) for (const [kk, e] of verified) if (e <= now) verified.delete(kk);
  return true;
}

// ── the price the watcher compares against ─────────────────────────────────────────────────────────────
// The market's spot from ONE GraphQL read of the market object (virtual reserves on the curve, the pool's
// reserves after graduation), x SUI/USD on mainnet. The coin type comes from the feed once per market.
// Fallback: the feed's priceBase (cached up to 6 s).
const coinTypes = new Map<string, string>();
const priceMemo = new Map<string, { at: number; p: Promise<{ priceUsd: number; mcapUsd: number } | null> }>();
let lastUsd = { at: 0, usd: 0 };
async function nativeUsd(chain: SuiOrderChain): Promise<number> {
  if (suiOrderUnit(chain) !== "USD") return 1;
  const r = await moveNativeUsd(chain).catch(() => ({ usd: 0, live: false }));
  if (r.live && r.usd > 0) { lastUsd = { at: Date.now(), usd: r.usd }; return r.usd; }
  // a fallback constant is not a price: a recent live figure (10 min), else nothing fires
  return Date.now() - lastUsd.at < 600_000 ? lastUsd.usd : 0;
}

async function spotOf(chain: SuiOrderChain, market: string): Promise<number> {
  const lp = lpOf(chain);
  if (!lp) return 0;
  let ct = coinTypes.get(`${chain}|${market}`);
  if (!ct) {
    const t = await getMove(chain, market).catch(() => null);
    if (!t?.coinType) return t?.priceBase ?? 0;
    ct = t.coinType;
    coinTypes.set(`${chain}|${market}`, ct);
    if (coinTypes.size > 5_000) coinTypes.delete(coinTypes.keys().next().value!);
  }
  try {
    const ctx = await Promise.race([
      suiTradeContext(lp, market, ct),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 4_000)),
    ]);
    return suiSpot(ctx.market.vN, ctx.market.vT, lp.nativeDecimals, lp.decimals);
  } catch {
    const t = await getMove(chain, market).catch(() => null);
    return t?.priceBase ?? 0;
  }
}

/** {priceUsd, mcapUsd, nativeUsd} for a Sui market; "Usd" is SUI on testnet (see suiOrderUnit). */
export function suiOrderPrice(chain: SuiOrderChain, marketIn: string, maxAgeMs = PRICE_MAX_AGE_MS): Promise<{ priceUsd: number; mcapUsd: number; nativeUsd: number } | null> {
  const market = suiKey(marketIn);
  if (!market || !isSuiOrderChain(chain)) return Promise.resolve(null);
  const key = `${chain}|${market}`;
  const hit = priceMemo.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.p as Promise<{ priceUsd: number; mcapUsd: number; nativeUsd: number } | null>;
  const p = (async () => {
    const [spot, usd] = await Promise.all([spotOf(chain, market), nativeUsd(chain)]);
    const q = suiOrderQuote(spot, chain, usd);
    return q ? { ...q, nativeUsd: usd } : null;
  })();
  priceMemo.set(key, { at: Date.now(), p });
  if (priceMemo.size > 2_000) priceMemo.delete(priceMemo.keys().next().value!);
  p.catch(() => priceMemo.delete(key));
  return p;
}

// ── the watcher (state on globalThis: the place / tick / stream routes are bundled separately) ──────────
function alert(o: ConditionOrder) {
  void sendPush(o.maker, {
    title: `${orderKindLabel(o)} hit · $${o.symbol}`,
    body: `${o.reason || "Trigger crossed."} Tap to sign.`,
    url: `${BASE}/token/${o.token}?chain=${encodeURIComponent(o.chain)}&execute=${encodeURIComponent(o.id)}`,
    tag: o.id,
  });
}
/** A TWAP slice / DCA round came due (once per round): the one-tap sign alert. */
function sliceDue(o: ConditionOrder) {
  const d = o.dca!;
  void sendPush(o.maker, {
    title: `${Array.isArray(d.fills) ? "TWAP" : "DCA"} slice ${d.done + 1}/${d.rounds} due · $${o.symbol}`,
    body: `${o.side === "buy" ? "Buy" : "Sell"} now. Tap to sign.`,
    url: `${BASE}/token/${o.token}?chain=${encodeURIComponent(o.chain)}&execute=${encodeURIComponent(o.id)}`,
    tag: `${o.id}#${d.done}`,
  });
}
const G = globalThis as { __unipadSuiWatch?: ShardWatch };
const watch = (): ShardWatch => (G.__unipadSuiWatch ??= new ShardWatch({ mutate: kvMutate, load: kvLoad }, {
  ...SUI_WATCH_KEYS, // sui:cond2 shards; the old `sui:cond-index` array is migrated
  price: async (chain, token) => {
    if (!suiOrdersLive(chain)) return null;
    const q = await suiOrderPrice(chain, token);
    return q ? { price: q.priceUsd, mcap: q.mcapUsd } : null;
  },
  alert,
  sliceDue,
  publishPrice: (chain, token, pm, seenAt) => busPrice({ chain, token, priceUsd: pm.price, mcapUsd: pm.mcap, seenAt }),
  publishOrder: busOrder,
  listened: () => busTokens().filter((k) => isSuiOrderChain(k.split("|")[0])),
}));

export async function placeSuiCondition(raw: ConditionInput): Promise<ConditionOrder> {
  const input: ConditionInput = { ...raw, maker: suiKey(raw.maker), token: suiKey(raw.token) };
  const err = validateSuiCondition(input);
  if (err) refuse(err);
  const chain = input.chain as SuiOrderChain;
  if (!lpOf(chain)) refuse("Sui mainnet orders open once the Sui mainnet launchpad is published.", 404);
  // a market of OUR launchpad (the feed answers null for anything else)
  const t = await getMove(chain, input.token).catch(() => undefined);
  if (t === null) refuse("That is not a market on UniPad's Sui launchpad.", 404);
  const q = await suiOrderPrice(chain, input.token).catch(() => null);
  const seed = q?.priceUsd ?? 0, seedMcap = q?.mcapUsd ?? 0;
  if ((input.kind === "move" || input.kind === "trailing") && !(seed > 0)) refuse("Couldn't read the current price to measure from. Try again in a moment.", 503);
  const order = newCondition(input, Date.now(), input.kind === "trailing" || input.kind === "move" || (input.kind === "dca" && input.dca?.twap) ? seed : 0, input.kind === "move" ? seedMcap : 0);
  order.page = "token";
  if (seed > 0) order.lastPriceUsd = seed;
  if (seedMcap > 0) order.lastMcapUsd = seedMcap;
  const entry = suiIndexEntry(chain, input.maker);
  const stored = await kvMutate<ConditionOrder[], ConditionOrder[]>(walletKey(entry), () => [], (cur) => {
    if (cur.filter(isActive).length >= MAX_OPEN) refuse(`Cancel an order before placing more than ${MAX_OPEN} open orders.`);
    const next = [...cur.filter(isActive), ...cur.filter((o) => !isActive(o)).slice(-HISTORY_KEEP), order];
    return { next, result: next };
  });
  // The wallet write first, then the index touch: a prune racing this place is refused (rev moved) or re-added.
  await watch().changed(entry, stored);
  kick();
  return order;
}

export async function listSuiConditions(chain: SuiOrderChain, maker: string): Promise<{ open: ConditionOrder[]; history: ConditionOrder[] }> {
  const all = await kvLoad<ConditionOrder[]>(walletKey(suiIndexEntry(chain, maker)), []);
  return { open: all.filter(isActive).sort((a, b) => b.createdAt - a.createdAt), history: all.filter((o) => !isActive(o)).sort((a, b) => b.updatedAt - a.updatedAt) };
}

/** cancel: armed/triggered -> cancelled. consume (after the user signed the trade): price kinds -> done,
 *  a DCA round -> the next round (done when all are spent). */
export async function updateSuiCondition(chain: SuiOrderChain, maker: string, id: string, action: "cancel" | "consume"): Promise<ConditionOrder> {
  const now = Date.now();
  const entry = suiIndexEntry(chain, maker);
  const after: { v: ConditionOrder[] | null } = { v: null };
  const r = await kvMutate<ConditionOrder[], ConditionOrder | null>(walletKey(entry), () => [], (cur) => {
    after.v = null;
    const o = cur.find((x) => x.id === id);
    if (!o || !isActive(o)) return { result: o ?? null };
    after.v = cur;
    if (action === "cancel") o.status = "cancelled";
    else if (o.kind === "dca" && o.dca) {
      o.dca.done += 1;
      o.dca.nextAt = now + o.dca.everyMs;
      if (o.dca.done >= o.dca.rounds) o.status = "done";
    } else o.status = "done";
    o.updatedAt = now;
    delete o.reason;
    return { next: cur, result: o };
  });
  if (!r) refuse("Order not found.", 404);
  if (after.v) await watch().changed(entry, after.v);
  return r;
}

/** One watcher pass (the boot's pinger calls it every 250 ms while armed, 1 s idle). */
export async function tickSuiConditions(): Promise<{ wallets: number; evaluated: number; triggered: number; expired: number }> {
  return watch().tick();
}

export const suiWatchStats = () => { const w = watch(); return { wallets: w.book.wallets.size, armed: w.book.armed, ...w.stats }; };

/** TWAP slices on Sui (lib/live/twap.ts rules): a landed slice by its digest (the server reads the transaction first),
 *  a skipped slice, pause / resume. One CAS on the wallet's blob, then the mirror is updated like any other change. */
export async function twapSuiAction(chain: SuiOrderChain, makerIn: string, id: string, action: "fill" | "skip" | "pause" | "resume", a: { digest?: string; round?: number; reason?: string } = {}): Promise<ConditionOrder> {
  const maker = suiKey(makerIn);
  const entry = suiIndexEntry(chain, maker);
  const T = await import("@/lib/live/twap");
  let fill: { tokens: string; priceUsd: number } | null = null;
  if (action === "fill") {
    const cur = (await kvLoad<ConditionOrder[]>(walletKey(entry), [])).find((x) => x.id === id);
    if (!cur || cur.kind !== "dca") refuse("Order not found.", 404);
    const lp = lpOf(chain);
    const t = await getMove(chain, cur!.token).catch(() => null);
    if (!lp || !t?.coinType) refuse("Couldn't read this market's coin to check the swap. Try again in a moment.", 503);
    const { checkSuiSliceReceipt } = await import("@/lib/server/sui/sliceReceipt");
    const chk = await checkSuiSliceReceipt(lp!, String(a.digest ?? ""), maker, t!.coinType!, lp!.decimals, cur!.side);
    if (!chk.ok) refuse(chk.error, chk.retry ? 409 : 400);
    const q = await suiOrderPrice(chain, cur!.token).catch(() => null);
    fill = { tokens: (chk as { tokens: string }).tokens, priceUsd: q?.priceUsd ?? 0 };
  }
  const after: { v: ConditionOrder[] | null } = { v: null };
  const r = await kvMutate<ConditionOrder[], { o: ConditionOrder; err?: string } | null>(walletKey(entry), () => [], (cur) => {
    after.v = null;
    const o = cur.find((x) => x.id === id);
    if (!o) return { result: null };
    let changed = false;
    let err: string | undefined;
    if (action === "fill") { const f = T.applyFill(o, { hash: String(a.digest), ...fill! }); if (f.ok) changed = true; else err = f.error; }
    else if (action === "skip") changed = Date.now() >= (o.dca?.nextAt ?? Infinity) && T.applySkip(o, Number(a.round), a.reason || "Skipped.");
    else changed = T.applyPause(o, action === "pause");
    if (!changed) return { result: { o, err } };
    after.v = cur;
    return { next: cur, result: { o } };
  });
  if (!r) refuse("Order not found.", 404);
  if (r!.err) refuse(r!.err, 409);
  if (after.v) await watch().changed(entry, after.v);
  return r!.o;
}
