import "server-only";
// READ-TIME FIX of stored Starknet trades whose trader is a relayer / router / pool (lib/starknet/realTrader.ts): rows
// stored before 2026-12-12 by the launch read took the tx sender as the trader (pump.fun's relayer 0x02ca20c4…e446 held
// two STARKPerps buys whose 32.1M tokens sit in the buyer's own account). The store is never rewritten: each such tx's
// receipt is read once (receipts never change; kept in an LRU) and its row re-attributed to the end wallet, `via` the
// intermediary. Sync callers (the tape guard) get what is resolved and kick the rest; the holder book awaits it.
import { LruMap } from "@/lib/lruMap";
import { needsRealTrader, realTrader, type RealTrader } from "@/lib/starknet/realTrader";
import { batch } from "./market";

type Ev = { from_address: string; keys: string[]; data: string[] };
type Row = { txHash: string; side: string; trader: string; via?: string };

const felt = (h: string) => { try { return "0x" + BigInt(h).toString(16); } catch { return String(h).toLowerCase(); } };
/** tx -> its receipt's events plus sender (null: read, not found) */
const receipts = new LruMap<string, { events: Ev[]; sender: string | null } | null>(20_000);
const inFlight = new Set<string>();
// RPC budget (2026-12-12 live incident, see pumpAccounts.ts): 40 receipts + 40 bodies per call; cached, it catches up over builds
const MAX_PER_READ = 40;

/** The rows with every resolvable intermediary trader replaced by the end wallet (same objects when nothing changes).
 *  `token`: the token the rows trade. Unresolved rows come back as they were. */
export function applyRealTraders<T extends Row>(token: string, rows: readonly T[]): T[] {
  let changed = false;
  const out = rows.map((t): T => {
    if (!(t.side === "buy" || t.side === "sell") || !needsRealTrader(t)) return t;
    const rc = receipts.get(felt(t.txHash));
    if (!rc) return t;
    const r: RealTrader = realTrader(rc.events, token, t.side as "buy" | "sell", rc.sender);
    if (!r.trader || felt(r.trader) === felt(t.trader)) return r.via && !t.via ? ((changed = true), { ...t, via: r.via } as T) : t;
    changed = true;
    return { ...t, trader: r.trader, ...(r.via ? { via: r.via } : {}) } as T;
  });
  return changed ? out : (rows as T[]);
}

/** Hashes of rows still waiting on a receipt. */
function pending(rows: readonly Row[]): string[] {
  const hs = new Set<string>();
  for (const t of rows) if (needsRealTrader(t) && t.txHash && !receipts.has(felt(t.txHash)) && !inFlight.has(felt(t.txHash))) hs.add(felt(t.txHash));
  return [...hs].slice(0, MAX_PER_READ);
}

async function readReceipts(hs: string[]): Promise<void> {
  if (!hs.length) return;
  for (const h of hs) inFlight.add(h);
  try {
    const [rcs, bodies] = await Promise.all([
      batch<{ events?: Ev[]; execution_status?: string }>(hs.map((h) => ({ method: "starknet_getTransactionReceipt", params: { transaction_hash: h } }))),
      batch<{ sender_address?: string }>(hs.map((h) => ({ method: "starknet_getTransactionByHash", params: { transaction_hash: h } }))),
    ]);
    hs.forEach((h, i) => {
      const rc = rcs[i];
      if (rc?.events) receipts.set(h, { events: rc.events, sender: bodies[i]?.sender_address ?? null });
    });
  } catch {
    /* next read retries */
  } finally {
    for (const h of hs) inFlight.delete(h);
  }
}

/** Sync: the resolved rows now, the unresolved ones' receipts read in the background (next read has them). */
export function realTradersNow<T extends Row>(token: string, rows: readonly T[]): T[] {
  const hs = pending(rows);
  if (hs.length) void readReceipts(hs);
  return applyRealTraders(token, rows);
}

/** Async: reads the missing receipts first (at most MAX_PER_READ per call, `waitMs` at most). */
export async function realTradersResolved<T extends Row>(token: string, rows: readonly T[], waitMs = 8_000): Promise<T[]> {
  const hs = pending(rows);
  if (hs.length) await Promise.race([readReceipts(hs), new Promise((r) => setTimeout(r, waitMs))]);
  return applyRealTraders(token, rows);
}
