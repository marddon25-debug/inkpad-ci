import "server-only";
// LIVE server-watched conditional orders (stop / TP-SL / trailing / DCA), non-custodial. This module
// is the whole server side: a kv-backed store of ARMED conditions, and a tick() the watcher loop runs
// to re-price them against the observed market (lib/server/marketdata.ts) and flag the ones whose
// trigger has crossed. It NEVER executes and NEVER signs: when a price trigger crosses it only moves
// the order to 'triggered'; the browser then surfaces a one-tap "Execute now" that opens the trade
// ticket prefilled with a fresh quote the user reviews and signs. DCA is purely time-based (the client
// computes when a round is due from `dca.nextAt`); consume() advances it after the user signs a round.
import { kvLoad, kvLoadMany, kvMutate } from "@/lib/server/kv";
import { requireChain } from "@/lib/chains";
import { freshQuote, quickQuote, type LiveQuote } from "@/lib/server/account/livePrice";
import { validateCondition, newCondition, type ConditionInput, type ConditionOrder } from "@/lib/live/conditionTypes";
import { PRICE_MAX_AGE_MS } from "@/lib/live/conditionWatch";
import { announceFired, walletKey, watcherTick, watcherTouch, watcherUpsert } from "@/lib/server/live/watcher";
import { tickWallet } from "@/lib/live/conditionWatch";

/** Run a watcher tick now (set by conditionsBoot on this process; absent before boot / with the flag off). */
const kickWatcher = () => (globalThis as { __unipadConditionKick?: () => void }).__unipadConditionKick?.();

// Prices come from lib/server/account/livePrice.ts (the token page's own summary: the Arc v4
// launcher first, then the pad reader). marketData() only knew the pad venues, so armed orders on
// Arc launcher tokens saw 0 and never fired.
const MAX_OPEN = 20;
const HISTORY_KEEP = 30;
const isActive = (o: ConditionOrder) => o.status === "armed" || o.status === "triggered";

function refuse(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, expose: true });
}

/** A wallet's orders changed: bump its rev in the sharded index (lib/server/live/condIndex.ts; the old
 *  single index kept only 2,000 wallets) and put the new list in this machine's watcher mirror. */
async function touch(chain: string, maker: string, orders: ConditionOrder[]) {
  // The mirror first: this machine watches the order from now on, whatever the index write does.
  watcherUpsert(chain, maker, orders, 0);
  // The order itself is already stored: an index write that loses its CAS retries in the background
  // instead of answering an error for a placed order (the other machine also rescans every minute).
  const attempt = (n: number): Promise<void> => watcherTouch(chain, maker).then(
    (rev) => watcherUpsert(chain, maker, orders, rev),
    () => (n < 5 ? new Promise<void>((r) => setTimeout(r, 200 * 2 ** n)).then(() => attempt(n + 1)) : undefined),
  );
  // Fully in the background (it used to hold the place response for up to 1.5 s). Exactly-once is unaffected: firing is
  // the compare-and-set on the wallet's own blob, and this machine already watches the order through its mirror.
  void attempt(0);
}

export interface PlaceConditionRequest extends ConditionInput {}
/** Place an armed conditional order (validated; the trailing peak is seeded from the live price). */
export async function placeCondition(input: PlaceConditionRequest): Promise<ConditionOrder> {
  const cfg = requireChain(input.chain);
  if (!cfg.mainnet) refuse("Conditional orders are only placed on live networks.");
  const err = validateCondition(input);
  if (err) refuse(err);
  // Seed the trailing peak / the move's reference from the current market so they start from a real
  // number, and remember which page can trade the token (our launches: /token, others: /terminal).
  // Limit / stop / bracket orders take the shared cached price when it is under 2 s old (the watcher's polls and swap
  // pushes keep it warm); trailing and % move need an exact seed, so they always read fresh.
  const q = await freshQuote(cfg.key, input.token, input.kind === "trailing" || input.kind === "move" ? 1_000 : 2_000);
  const seed = q?.priceUsd ?? 0, seedMcap = q?.mcapUsd ?? 0;
  if (input.kind === "move" && !((input.basis === "mcap" ? seedMcap : seed) > 0)) refuse("Couldn't read the current price to measure the move from. Try again in a moment.", 503);
  // Every price order needs a live price to be watched at all: with none (e.g. a Uni-stock pair token while the stock's
  // oracle is stale) it was accepted and could never fire, even a stop-loss (audit R5T-4). DCA is time-based.
  if (input.kind !== "dca" && input.kind !== "move" && !(seed > 0)) refuse("There's no live price for this token right now, so this order couldn't be watched. Try again later.", 503);
  const order = newCondition(input, Date.now(), input.kind === "trailing" || input.kind === "move" || (input.kind === "dca" && input.dca?.twap) ? seed : 0, input.kind === "move" ? seedMcap : 0);
  if (q?.source === "kyber") order.page = "terminal";
  if (seed > 0) order.lastPriceUsd = seed;
  const key = walletKey(cfg.key, input.maker);
  const seenAt = Date.now();
  const placed = await kvMutate<ConditionOrder[], { all: ConditionOrder[]; mine: ConditionOrder; fired: ConditionOrder[] }>(
    key,
    () => [],
    (cur) => {
      if (cur.filter(isActive).length >= MAX_OPEN) refuse("Cancel an order before placing more than " + MAX_OPEN + " open conditional orders.");
      const active = cur.filter(isActive);
      const closed = cur.filter((o) => !isActive(o)).slice(-HISTORY_KEEP);
      // Already past its trigger at the price it was placed at: fire it in this same write (one store round trip instead
      // of a place + a watcher fire). Same rule and same price freshness the watcher uses; a copy so a CAS retry re-runs clean.
      const mine: ConditionOrder = { ...order };
      const fired = seed > 0 && input.kind !== "dca" ? tickWallet([mine], (t) => (t === input.token.toLowerCase() ? { price: seed, mcap: seedMcap } : undefined), Date.now()).fired : [];
      const next = [...active, ...closed, mine];
      return { next, result: { all: next, mine, fired } };
    },
  );
  await touch(cfg.key, input.maker, placed.all);
  if (placed.fired.length) announceFired(placed.fired, seenAt);
  kickWatcher();
  return placed.mine;
}

export async function listConditions(maker: string, chain?: string): Promise<{ open: ConditionOrder[]; history: ConditionOrder[] }> {
  const { CHAINS } = require("@/lib/chains") as typeof import("@/lib/chains");
  const chains = (chain ? [requireChain(chain)] : CHAINS).filter((c) => c.mainnet);
  const all: ConditionOrder[] = [];
  // ONE store command for every chain (MGET), not one GET per chain: the order poll of every signed-in tab runs this
  // every 15 s (KV budget, 2026-12-05).
  for (const list of await kvLoadMany<ConditionOrder[]>(chains.map((c) => walletKey(c.key, maker)), [])) if (Array.isArray(list)) all.push(...list);
  const open = all.filter(isActive).sort((a, b) => b.createdAt - a.createdAt);
  const history = all.filter((o) => !isActive(o)).sort((a, b) => b.updatedAt - a.updatedAt);
  return { open, history };
}

export async function cancelCondition(maker: string, chain: string, id: string): Promise<ConditionOrder> {
  const cfg = requireChain(chain);
  const result = await kvMutate<ConditionOrder[], { o: ConditionOrder; all: ConditionOrder[] } | null>(
    walletKey(cfg.key, maker),
    () => [],
    (cur) => {
      const o = cur.find((x) => x.id === id);
      if (!o) return { result: null };
      if (isActive(o)) {
        o.status = "cancelled";
        o.updatedAt = Date.now();
        delete o.reason;
      }
      return { next: cur, result: { o, all: cur } };
    },
  );
  if (!result) refuse("Order not found.", 404);
  await touch(cfg.key, maker, result!.all);
  return result!.o;
}

/** Called by the client AFTER the user signs the one-tap execute. For a price kind → 'done'. For a
 *  DCA round → advance (done++, next round armed; 'done' when all rounds are spent). The server does
 *  not verify the fill (it is a separate signed tx) — this just closes / advances the reminder. */
export async function consumeCondition(maker: string, chain: string, id: string): Promise<ConditionOrder> {
  const cfg = requireChain(chain);
  const now = Date.now();
  const result = await kvMutate<ConditionOrder[], { o: ConditionOrder; all: ConditionOrder[] } | null>(
    walletKey(cfg.key, maker),
    () => [],
    (cur) => {
      const o = cur.find((x) => x.id === id);
      if (!o) return { result: null };
      if (!isActive(o)) return { result: { o, all: cur } };
      if (o.kind === "dca" && o.dca) {
        o.dca.done += 1;
        o.dca.nextAt = now + o.dca.everyMs;
        o.updatedAt = now;
        delete o.reason;
        if (o.dca.done >= o.dca.rounds) {
          o.status = "done";
        }
      } else {
        o.status = "done";
        o.updatedAt = now;
      }
      return { next: cur, result: { o, all: cur } };
    },
  );
  if (!result) refuse("Order not found.", 404);
  await touch(cfg.key, maker, result!.all);
  return result!.o;
}

/** The price the watcher compares against, for the ticket (so the "now" it shows is the same number). */
export async function conditionQuote(chain: string, token: string, staleOkMs = 0): Promise<Pick<LiveQuote, "priceUsd" | "mcapUsd" | "source"> | null> {
  const cfg = requireChain(chain);
  // staleOkMs: a display that re-polls (the tickets' "now" price) takes a recent price at once, refreshed behind it.
  const q = await (staleOkMs > 0 ? quickQuote(cfg.key, token, PRICE_MAX_AGE_MS, staleOkMs) : freshQuote(cfg.key, token, PRICE_MAX_AGE_MS));
  return q ? { priceUsd: q.priceUsd, mcapUsd: q.mcapUsd, source: q.source } : null;
}

/** One watcher pass. The event-driven watcher (lib/server/live/watcher.ts) prices Arc launcher
 *  tokens from the PoolManager Swap feed as swaps land; this pass syncs its mirror from the sharded
 *  index, polls the tokens the feed can't price, and expires the stale. */
export async function tickConditions(): Promise<{ wallets: number; evaluated: number; triggered: number; expired: number }> {
  return watcherTick();
}

// ---- TWAP slices (lib/live/twap.ts holds the rules; every change is one CAS on the wallet's blob) ----
async function mutateOne<R>(maker: string, chain: string, id: string, fn: (o: ConditionOrder) => R): Promise<{ o: ConditionOrder; r: R }> {
  const cfg = requireChain(chain);
  const result = await kvMutate<ConditionOrder[], { o: ConditionOrder; r: R; all: ConditionOrder[] } | null>(walletKey(cfg.key, maker), () => [], (cur) => {
    const o = cur.find((x) => x.id === id);
    if (!o) return { result: null };
    const r = fn(o);
    return { next: cur, result: { o, r, all: cur } };
  });
  if (!result) refuse("Order not found.", 404);
  await touch(cfg.key, maker, result!.all);
  return { o: result!.o, r: result!.r };
}

/** A landed slice: the server reads the receipt itself (success, sent by the maker, the token moved), then records it. */
export async function fillSlice(maker: string, chain: string, id: string, hash: string): Promise<ConditionOrder> {
  const cfg = requireChain(chain);
  const cur = (await kvLoad<ConditionOrder[]>(walletKey(cfg.key, maker), [])).find((x) => x.id === id);
  if (!cur || cur.kind !== "dca") refuse("Order not found.", 404);
  const { checkSliceReceipt } = await import("@/lib/server/live/sliceReceipt");
  const chk = await checkSliceReceipt(cfg.key, hash, maker, cur!.token, cur!.side);
  if (!chk.ok) refuse(chk.error, chk.retry ? 409 : 400);
  const q = await freshQuote(cfg.key, cur!.token, PRICE_MAX_AGE_MS).catch(() => null);
  const { applyFill } = await import("@/lib/live/twap");
  const { o, r } = await mutateOne(maker, chain, id, (o) => applyFill(o, { hash, tokens: (chk as { tokens: string }).tokens, priceUsd: q?.priceUsd ?? 0 }));
  if (!r.ok) refuse(r.error, 409);
  return o;
}

/** A due slice that ran with no fill (price past the limit, missed while the tab was closed, failed twice). */
export async function skipSlice(maker: string, chain: string, id: string, round: number, reason: string): Promise<ConditionOrder> {
  const { applySkip } = await import("@/lib/live/twap");
  const { o, r } = await mutateOne(maker, chain, id, (o) => (Date.now() >= (o.dca?.nextAt ?? Infinity) ? applySkip(o, round, reason) : false));
  if (!r && o.dca?.done === round) refuse("That slice isn't due yet.", 409);
  return o;
}

export async function pauseTwap(maker: string, chain: string, id: string, paused: boolean): Promise<ConditionOrder> {
  const { applyPause } = await import("@/lib/live/twap");
  return (await mutateOne(maker, chain, id, (o) => applyPause(o, paused))).o;
}
