// STARKPad bulk planning (pure, no SDK): how many calls fit in ONE Starknet transaction, how a list splits into the
// fewest transactions, duplicate merging, and a chunk runner that stops on the first failure and never re-sends a
// chunk that may have landed. The user's own wallet signs every chunk; the server holds no keys.
//
// MEASURED 2026-12-07 on Starknet mainnet (starknet_simulateTransactions, SKIP_VALIDATE + SKIP_FEE_CHARGE, publicnode,
// N STRK transfers in one multicall, nothing sent):
//  - Argent accounts (classes below) emit TransactionExecuted carrying every call's return data: 2N+1 felts for N
//    transfers, and an event may hold at most 300 data felts. 149 transfers ran, 150 reverted ("Exceeded the maximum
//    data length, data length: 301, max data length: 300").
//  - OpenZeppelin and other accounts emit no such event: 999 transfers ran; 1,000 events per transaction is the cap
//    the node enforces ("max number events: 1000").
//  - Calldata: a transfer is 6 felts of __execute__ calldata (+1 for the array length), and the gateway accepts at
//    most 5,000 calldata felts (Starknet docs, chain info), so 833 transfers at most. Simulation does not check this
//    one, so it is the binding cap for non-Argent accounts.
//  - L2 gas: 1.03M per transfer (153.2M for 149, 1-wei transfers to fresh addresses); the 1.11e9 per-tx cap allows ~1,077.
// Safe limits below keep a margin under each.
export const SN_TX_LIMITS = { calldataFelts: 5_000, events: 1_000, eventDataFelts: 300, l2Gas: 1_110_000_000 } as const;
export const SN_MEASURED = { argentTransfers: 149, eventCapTransfers: 999, calldataCapTransfers: 833, transferL2Gas: 1_030_000 } as const;

/** Argent account classes seen on mainnet (both emit TransactionExecuted with the calls' return data). */
export const ARGENT_CLASSES = new Set([
  "0x36078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f",
  "0x1a736d6ed154502257f02b1ccdf4d9d1089f80811cd6acad48e6b6a9d1f2003",
]);
/** Classes measured without that event (OpenZeppelin, the app's generated wallets, and two other wallet classes). */
export const PLAIN_CLASSES = new Set([
  "0x540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688",
  "0x5b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564",
  "0x1d1777db36cdd06dd62cfde77b1b6ae06412af95d57a13dc40ac77b8a702381",
]);
export type AccountFamily = "argent" | "plain" | "unknown";
/** Single-felt-return calls (transfers) per transaction, with margin: 149 → 135, 833 → 700. Unknown: Argent's. */
export const TRANSFERS_PER_TX: Record<AccountFamily, number> = { argent: 135, plain: 700, unknown: 135 };

const canon = (h: string | null | undefined): string => { try { return h ? "0x" + BigInt(h).toString(16) : ""; } catch { return ""; } };
export function accountFamily(classHash: string | null | undefined): AccountFamily {
  const c = canon(classHash);
  return ARGENT_CLASSES.has(c) ? "argent" : PLAIN_CLASSES.has(c) ? "plain" : "unknown";
}
/** Transfers per transaction for this account, leaving room for `extraCalls` fixed calls (a fee transfer, say). */
export function perTxFor(family: AccountFamily, extraCalls = 0): number {
  return Math.max(1, TRANSFERS_PER_TX[family] - Math.max(0, extraCalls));
}
/** A node's refusal that means "too many calls in one transaction" (shrink the chunk, nothing else is wrong). */
export const isSizeRefusal = (msg: string) => /maximum (data length|number of events|number events)|calldata.*(length|too long)|max(imum)? n_steps|out of gas|exceed.*l2.?gas/i.test(msg);

/** Fewest transactions for n items at most perTx each, sized evenly (250 at 135 → 125 + 125, not 135 + 115). */
export function chunkSizes(n: number, perTx: number): number[] {
  if (!(n > 0)) return [];
  const per = Math.max(1, Math.floor(perTx));
  const k = Math.ceil(n / per);
  const base = Math.floor(n / k), extra = n % k;
  return Array.from({ length: k }, (_, i) => base + (i < extra ? 1 : 0));
}
export function chunkRows<T>(rows: readonly T[], perTx: number): T[][] {
  const out: T[][] = [];
  let at = 0;
  for (const s of chunkSizes(rows.length, perTx)) { out.push(rows.slice(at, at + s)); at += s; }
  return out;
}

export interface PlanRow { line: number; to: string; raw: bigint }
export interface KeyedRow extends PlanRow { key: string }

/** One row per address, amounts added exactly (first line number kept); `merged` = lines folded in. */
export function mergeDuplicates<T extends PlanRow>(rows: readonly T[]): { rows: T[]; merged: number } {
  const at = new Map<string, number>();
  const out: T[] = [];
  for (const r of rows) {
    const k = canon(r.to);
    const i = at.get(k);
    if (i === undefined) { at.set(k, out.length); out.push({ ...r }); }
    else out[i] = { ...out[i], raw: out[i].raw + r.raw };
  }
  return { rows: out, merged: rows.length - out.length };
}

/** A stable key per row: address + amount + occurrence, so a resumed list maps onto what already landed even if
 *  lines moved, and a row deliberately listed twice is two rows. */
export function keyRows<T extends PlanRow>(rows: readonly T[]): (T & { key: string })[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base = `${canon(r.to)}:${r.raw}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { ...r, key: `${base}#${n}` };
  });
}

/** Journal id for one sender of one token (FNV-1a). Deliberately NOT the list: an edited, reordered or re-merged list
 *  must still see the rows (address:amount#n) that already landed, or it would pay them again (audit 2026-12-07 F1).
 *  `_keys` is kept for callers; it no longer changes the id. */
export function runId(token: string, sender: string, _keys?: readonly string[]): string {
  let h = 0x811c9dc5;
  for (const ch of `${canon(token)}|${canon(sender)}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0") + "-v2";
}
/** A chunk the wallet errored on but on-chain balances showed landed: journaled with this marker, counted paid. */
export const LANDED_NO_HASH = "landed";

/** What a run remembers (saved right after each signature, before the receipt): enough to resume without re-paying. */
export interface JournalChunk { keys: string[]; hash: string; /** sender nonce the chunk was signed at */ nonce?: string; at?: number }
export interface BulkJournal { id: string; chunks: JournalChunk[] }
export type ReceiptState = "succeeded" | "reverted" | "pending";

/**
 * From the journal and each chunk's on-chain receipt: the keys already paid, and the chunks still unknown (sent, no
 * receipt yet). A run must not continue while any chunk is unknown: its rows may yet land.
 */
export async function reconcile(j: BulkJournal | null, receipt: (hash: string) => Promise<ReceiptState>, dropped?: (c: JournalChunk) => Promise<boolean>): Promise<{ paid: Set<string>; unknown: JournalChunk[] }> {
  const paid = new Set<string>();
  const unknown: JournalChunk[] = [];
  for (const c of j?.chunks ?? []) {
    if (c.hash === LANDED_NO_HASH) { c.keys.forEach((k) => paid.add(k)); continue; }
    const s = await receipt(c.hash).catch(() => "pending" as const);
    if (s === "succeeded") c.keys.forEach((k) => paid.add(k));
    // `dropped` must prove it can never land (its nonce is spent AND the network doesn't know the hash); any doubt blocks
    else if (s === "pending" && !(dropped && await dropped(c).catch(() => false))) unknown.push(c);
  }
  return { paid, unknown };
}

export interface ChunkProgress { chunk: number; state: "checking" | "sign" | "landing" | "done" | "failed"; paid: number; total: number; size?: number; hash?: string }
export interface BulkReport<R> {
  paid: R[];
  unpaid: R[];
  /** rows in a chunk that was sent but has no receipt yet: maybe paid, never re-sent until its receipt says */
  unknown: R[];
  /** recipients whose transfer the network refuses on its own (isolated by simulation), skipped so the rest go through */
  rejected: { row: R; reason: string }[];
  txs: { hash: string; count: number }[];
  failure?: { chunk: number; reason: string; hash?: string; cancelled: boolean };
}
export type SimResult = { ok: true } | { ok: false; reason: string; transient?: boolean };

const CANCELLED = /reject|denied|cancel|abort|user refused/i;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends `rows` not already in `paid`, in the fewest chunks of at most `perTx`, strictly one after another, each
 * counted paid only when its receipt says succeeded. Before each signature:
 *  - `precheck` (balance incl. fees) may stop the run;
 *  - `simulate` dry-runs the chunk: a size refusal halves the chunk size for the rest of the run; any other refusal
 *    is isolated by splitting the chunk in halves until the single recipients the network refuses are found; those
 *    are skipped and reported (`rejected`) and the rest is simulated again; a transient RPC failure retries with backoff.
 * A send that fails without a hash (not a cancel) is retried only after `landed` says, from on-chain balances, that
 * it didn't land; when that can't be told the run stops (never paid twice). A hash is recorded BEFORE its receipt is
 * awaited, so a resume checks it instead of sending again. Cancelled, reverted or receipt-less chunks stop the run.
 */
export async function runChunks<R extends { key: string }, S = unknown>(o: {
  rows: readonly R[];
  perTx: number;
  paid?: ReadonlySet<string>;
  send: (rows: R[], chunk: number) => Promise<string>;
  wait: (hash: string) => Promise<{ state: "succeeded" | "reverted" | "timeout"; reason?: string }>;
  simulate?: (rows: R[]) => Promise<SimResult>;
  precheck?: (rows: R[]) => Promise<string | null>;
  snapshot?: (rows: R[]) => Promise<S>;
  landed?: (rows: R[], before: S) => Promise<boolean | null>;
  record?: (c: JournalChunk) => void;
  onProgress?: (p: ChunkProgress) => void;
  retries?: number;
  backoffMs?: number;
}): Promise<BulkReport<R>> {
  const before = o.paid ?? new Set<string>();
  const paid: R[] = o.rows.filter((r) => before.has(r.key));
  const queue: R[] = o.rows.filter((r) => !before.has(r.key));
  const rejected: BulkReport<R>["rejected"] = [];
  const txs: BulkReport<R>["txs"] = [];
  const total = o.rows.length;
  const retries = o.retries ?? 3;
  const backoff = o.backoffMs ?? 1_000;
  let size = Math.max(1, Math.floor(o.perTx));
  let chunk = 0;
  const tick = (state: ChunkProgress["state"], extra: Partial<ChunkProgress> = {}) => o.onProgress?.({ chunk, state, paid: paid.length, total, ...extra });
  const stop = (reason: string, c: R[], x: Partial<NonNullable<BulkReport<R>["failure"]>> = {}, unknown: R[] = []): BulkReport<R> => {
    tick("failed", { hash: x.hash });
    return { paid, unpaid: [...c, ...queue], unknown, rejected, txs, failure: { chunk, reason, cancelled: false, ...x } };
  };

  /** Simulation with backoff on transient failures; null = still transient after the retries. */
  const sim = async (c: R[]): Promise<SimResult | null> => {
    if (!o.simulate) return { ok: true };
    for (let t = 0; ; t++) {
      const r = await o.simulate(c).catch((e): SimResult => ({ ok: false, reason: String((e as Error)?.message ?? e), transient: true }));
      if (r.ok || !r.transient) return r;
      if (t >= retries) return null;
      await pause(backoff * 2 ** t);
    }
  };
  /** The single recipients in `c` the network refuses on their own (binary split; halves that pass are clean). */
  const isolate = async (c: R[]): Promise<{ row: R; reason: string }[] | null> => {
    const r = await sim(c);
    if (r === null) return null;
    if (r.ok) return [];
    if (c.length === 1) return [{ row: c[0], reason: r.reason }];
    const mid = Math.ceil(c.length / 2);
    const a = await isolate(c.slice(0, mid));
    if (a === null) return null;
    const b = await isolate(c.slice(mid));
    return b === null ? null : [...a, ...b];
  };

  while (queue.length) {
    tick("checking");
    let c = queue.slice(0, size);
    // simulate; shrink or isolate until it passes
    for (;;) {
      const r = await sim(c);
      if (r === null) return stop("the network didn't answer the dry run; nothing more was sent", []);
      if (r.ok) break;
      if (isSizeRefusal(r.reason) && c.length > 1) { size = Math.max(1, Math.ceil(c.length / 2)); c = queue.slice(0, size); continue; }
      const bad = await isolate(c);
      if (bad === null) return stop("the network didn't answer the dry run; nothing more was sent", []);
      if (!bad.length) { // refused together, fine apart: a size effect the node didn't name
        if (c.length === 1) return stop(`dry run refused: ${r.reason.slice(0, 160)}`, []);
        size = Math.max(1, Math.ceil(c.length / 2)); c = queue.slice(0, size); continue;
      }
      for (const b of bad) { rejected.push(b); queue.splice(queue.indexOf(b.row), 1); }
      c = queue.slice(0, size);
      if (!c.length) break;
    }
    if (!c.length) break;
    if (o.precheck) {
      const why = await o.precheck(c).catch((e) => `couldn't read the balance (${String((e as Error)?.message ?? e).slice(0, 80)})`);
      if (why) return stop(why, []);
    }
    queue.splice(0, c.length);
    // send: retried only when the chain shows the earlier attempt did not land
    let hash = "";
    const snap = o.snapshot ? await o.snapshot(c).catch(() => undefined) : undefined;
    for (let t = 0; ; t++) {
      tick("sign", { size: c.length });
      try { hash = await o.send(c, chunk); break; } catch (e) {
        const reason = String((e as Error)?.message ?? e).slice(0, 200);
        if (CANCELLED.test(reason)) return stop(reason, c, { cancelled: true });
        const l = o.landed && snap !== undefined ? await o.landed(c, snap as S).catch(() => null) : null;
        if (l === true) { hash = ""; o.record?.({ keys: c.map((r) => r.key), hash: LANDED_NO_HASH }); break; } // it landed after all: paid (journaled, so a reload never re-pays), no hash to show
        if (l === null || t >= retries) return l === null ? stop(`send failed and its result can't be confirmed: ${reason}`, [], {}, c) : stop(`send failed: ${reason}`, c);
        await pause(backoff * 2 ** t);
      }
    }
    if (hash) {
      o.record?.({ keys: c.map((r) => r.key), hash });
      tick("landing", { hash, size: c.length });
      let r: { state: "succeeded" | "reverted" | "timeout"; reason?: string } = { state: "timeout" };
      for (let t = 0; t <= retries && r.state === "timeout"; t++) {
        if (t) await pause(backoff * 2 ** (t - 1));
        r = await o.wait(hash).catch((e) => ({ state: "timeout" as const, reason: String((e as Error)?.message ?? e) }));
      }
      // reverted: a multicall is all-or-nothing, none of this chunk moved; timeout: unknown until its receipt
      if (r.state === "reverted") return stop(`reverted${r.reason ? `: ${r.reason}` : ""}`, c, { hash });
      if (r.state !== "succeeded") return stop("no receipt yet", [], { hash }, c);
      txs.push({ hash, count: c.length });
    }
    paid.push(...c);
    tick("done", { hash: hash || undefined, size: c.length });
    chunk++;
  }
  return { paid, unpaid: [], unknown: [], rejected, txs };
}
