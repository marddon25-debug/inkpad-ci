"use client";
// Bulk transfers from the user's own Starknet wallet, as few signatures as the account allows (lib/starknet/bulkPlan.ts):
// the account's class picks the per-transaction size, a read-only dry run of the largest chunk confirms it (shrinking
// only on a size refusal) and prices the network fee, then the chunks are signed back to back. Each signed chunk's
// hash is saved in this browser before its receipt, so a reload or a stop resumes from on-chain receipts and never
// pays anyone twice. Nothing here holds a key or sends anything by itself.
import { withBase } from "@/lib/basePath";
import { executeStarknet, type Connected } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { accountFamily, chunkSizes, isSizeRefusal, keyRows, LANDED_NO_HASH, perTxFor, reconcile, runChunks, runId, type AccountFamily, type BulkJournal, type BulkReport, type ChunkProgress, type JournalChunk, type KeyedRow, type ReceiptState } from "@/lib/starknet/bulkPlan";
import { transferCalls, type SnCall } from "@/lib/starknet/bulkSend";

export const STRK_TOKEN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const hex = (v: bigint | number | string) => "0x" + BigInt(v).toString(16);

/** JSON-RPC through the app's door (which fails over between nodes); timeouts, 429 and 5xx retry with backoff. */
async function rpc<T>(method: string, params: unknown, tries = 4): Promise<T> {
  for (let t = 0; ; t++) {
    let transient = true, msg = "";
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20_000);
      const r = await fetch(withBase("/api/starknet/rpc"), { method: "POST", signal: ctl.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).finally(() => clearTimeout(timer));
      const j = await r.json().catch(() => ({})) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
      if (j.result !== undefined) return j.result;
      msg = `${j.error?.message ?? `request failed (${r.status})`} ${typeof j.error?.data === "string" ? j.error.data : JSON.stringify(j.error?.data ?? "")}`;
      transient = r.status === 429 || r.status >= 500 || /rate|timeout|too many|unavailable|nonce/i.test(msg);
    } catch (e) { msg = String((e as Error)?.message ?? e); }
    if (!transient || t + 1 >= tries) throw Object.assign(new Error(msg), { transient });
    await new Promise((r) => setTimeout(r, 600 * 2 ** t));
  }
}

export async function accountFamilyOf(address: string): Promise<AccountFamily> {
  return accountFamily(await rpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: address }).catch(() => null));
}

/** An ERC-20 balance (raw), or null when unread. */
export async function erc20Balance(token: string, owner: string): Promise<bigint | null> {
  try {
    const { hash } = await import("starknet");
    const r = await rpc<string[]>("starknet_call", { request: { contract_address: token, entry_point_selector: hash.getSelectorFromName("balance_of"), calldata: [owner] }, block_id: "latest" });
    return BigInt(r[0]) + (BigInt(r[1] ?? 0) << 128n);
  } catch { return null; }
}

/** The nonce at the pre-confirmed block (what the next transaction must use), latest as a fallback. */
async function nonceOf(sender: string): Promise<string> {
  return rpc<string>("starknet_getNonce", { block_id: "pre_confirmed", contract_address: sender }).catch(() => rpc<string>("starknet_getNonce", { block_id: "latest", contract_address: sender }));
}

/**
 * A read-only simulation of one multicall from `sender` (starknet_simulateTransactions, no signature, nothing sent):
 * its fee in STRK (raw) or the network's refusal. `transient` = the node didn't answer (retry, don't shrink).
 */
export async function dryRun(sender: string, calls: SnCall[]): Promise<{ fee: bigint } | { error: string; transient?: boolean }> {
  try {
    const { transaction } = await import("starknet");
    const nonce = await nonceOf(sender);
    const zero = { max_amount: "0x0", max_price_per_unit: "0x0" };
    const calldata = transaction.getExecuteCalldata(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), "1").map((x) => hex(x as string));
    const tx = { type: "INVOKE", version: "0x3", sender_address: sender, calldata, signature: [], nonce, resource_bounds: { l1_gas: zero, l2_gas: { max_amount: hex(1_110_000_000), max_price_per_unit: "0x0" }, l1_data_gas: { max_amount: hex(1_000_000), max_price_per_unit: "0x0" } }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" };
    const [r] = await rpc<{ transaction_trace: { execute_invocation?: { revert_reason?: string } }; fee_estimation: { overall_fee: string; l2_gas_consumed?: string; l1_data_gas_consumed?: string } }[]>("starknet_simulateTransactions", { block_id: "latest", transactions: [tx], simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"] });
    const why = r.transaction_trace.execute_invocation?.revert_reason;
    if (why) return { error: why.replace(/\s+/g, " ").slice(-400) };
    // price 0 in the request: price the measured gas at the current block's prices
    return { fee: await feeAt(r.fee_estimation) };
  } catch (e) { return { error: String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 400), transient: !!(e as { transient?: boolean })?.transient }; }
}

async function feeAt(f: { overall_fee: string; l2_gas_consumed?: string; l1_data_gas_consumed?: string; l1_gas_consumed?: string }): Promise<bigint> {
  const b = await rpc<{ l2_gas_price?: { price_in_fri: string }; l1_data_gas_price?: { price_in_fri: string }; l1_gas_price?: { price_in_fri: string } }>("starknet_getBlockWithTxHashes", { block_id: "latest" });
  const g = (x?: string) => BigInt(x ?? 0);
  const priced = g(f.l2_gas_consumed) * g(b.l2_gas_price?.price_in_fri) + g(f.l1_data_gas_consumed) * g(b.l1_data_gas_price?.price_in_fri) + g(f.l1_gas_consumed) * g(b.l1_gas_price?.price_in_fri);
  return priced > 0n ? priced : g(f.overall_fee);
}

/** Fee margin over the simulated cost (v3 bounds the wallet sets are refunded where unused). */
export const FEE_MARGIN = (fee: bigint) => (fee * 2n);

export interface BulkQuote { perTx: number; txs: number; feePerTx: bigint | null; fee: bigint | null; family: AccountFamily; error?: string }

/**
 * The size and fee of a bulk send of `rows` of `token` from `sender`: the class-based size, confirmed by a dry run of
 * the largest chunk; on a size refusal it falls to the Argent-safe size, then halves. The fee is the simulated cost
 * at current gas prices ×2 per transaction (mainnet fees measured up to ~1.8x an estimate; the unused part stays).
 */
export async function quoteBulk(sender: string, token: string, rows: readonly { to: string; raw: bigint }[]): Promise<BulkQuote> {
  const family = await accountFamilyOf(sender);
  let perTx = perTxFor(family);
  for (let tries = 0; tries < 8; tries++) {
    const first = chunkSizes(rows.length, perTx)[0] ?? 0;
    if (!first) return { perTx, txs: 0, feePerTx: 0n, fee: 0n, family };
    const r = await dryRun(sender, transferCalls(token, rows.slice(0, first)));
    if ("fee" in r) {
      const txs = chunkSizes(rows.length, perTx).length;
      const per = FEE_MARGIN(r.fee);
      return { perTx, txs, feePerTx: per, fee: per * BigInt(txs), family };
    }
    if (!isSizeRefusal(r.error)) return { perTx, txs: chunkSizes(rows.length, perTx).length, feePerTx: null, fee: null, family, error: plainRefusal(r.error) };
    perTx = perTx > perTxFor("unknown") ? perTxFor("unknown") : Math.max(1, Math.floor(perTx / 2));
  }
  return { perTx, txs: chunkSizes(rows.length, perTx).length, feePerTx: null, fee: null, family, error: "the network refused every size tried" };
}

function plainRefusal(m: string): string {
  if (/insufficient|u256_sub Overflow|exceed.*balance/i.test(m)) return "not enough balance for these transfers";
  const why = m.match(/(?:Failure reason|revert(?:ed)? reason|execution_error)[^A-Za-z0-9]*([^"\\]{1,90})/i)?.[1];
  return `dry run refused${why ? `: ${why.trim()}` : ""}`;
}

/** One-shot receipt state (no polling). */
export async function receiptState(hash: string): Promise<ReceiptState> {
  const r = await fetch(withBase(`/api/starknet/tx?hash=${hash}`), { cache: "no-store" });
  const j = await r.json().catch(() => ({})) as { state?: string };
  return j.state === "succeeded" || j.state === "reverted" ? j.state : "pending";
}

// ── the journal: per run, in this browser ─────────────────────────────────────────────────────────────────────────
const JKEY = (id: string) => `starkpad:bulk:${id}`;
export function loadJournal(id: string): BulkJournal | null {
  try { const j = JSON.parse(localStorage.getItem(JKEY(id)) ?? "null"); return j && Array.isArray(j.chunks) ? j : null; } catch { return null; }
}
function saveChunk(id: string, c: JournalChunk) {
  try { const j = loadJournal(id) ?? { id, chunks: [] }; j.chunks.push(c); localStorage.setItem(JKEY(id), JSON.stringify(j)); } catch { /* storage full or off: the run still stops on failure */ }
}
export function clearJournal(id: string) { try { localStorage.removeItem(JKEY(id)); } catch { /* */ } }

export interface BulkSendRun { id: string; rows: KeyedRow[] }
export function prepareRun(token: string, sender: string, rows: readonly { line: number; to: string; raw: bigint }[]): BulkSendRun {
  const keyed = keyRows(rows);
  return { id: runId(token, sender, keyed.map((r) => r.key)), rows: keyed };
}

/** True only when a saved chunk can never land: the network doesn't know its hash AND the sender's nonce has moved
 *  past the nonce it was signed at (that nonce is spent). Any read failure answers false (keep blocking). */
async function droppedChunk(sender: string, c: JournalChunk): Promise<boolean> {
  if (c.nonce === undefined || c.hash === LANDED_NO_HASH) return false;
  const unknownHash = await rpc("starknet_getTransactionStatus", { transaction_hash: c.hash }, 2).then(() => false, (e) => /hash not found|TXN_HASH_NOT_FOUND/i.test(String((e as Error)?.message ?? "")));
  if (!unknownHash) return false;
  const n = await rpc<string>("starknet_getNonce", { block_id: "latest", contract_address: sender }, 2).catch(() => null);
  return n !== null && BigInt(n) > BigInt(c.nonce);
}

/** What already landed for this sender+token (receipts of the saved chunks) and what is still unknown. */
export async function resumeState(run: BulkSendRun, sender?: string) {
  return reconcile(loadJournal(run.id), receiptState, sender ? (c) => droppedChunk(sender, c) : undefined);
}

/** One bulk run per sender+token at a time, across double clicks (module flag) and tabs (Web Locks when present). */
const running = new Set<string>();
async function exclusive<T>(id: string, busy: () => T, fn: () => Promise<T>): Promise<T> {
  if (running.has(id)) return busy();
  running.add(id);
  try {
    const locks = (globalThis.navigator as { locks?: { request: (n: string, o: { ifAvailable: boolean }, cb: (l: unknown) => Promise<T>) => Promise<T> } } | undefined)?.locks;
    if (!locks) return await fn();
    return await locks.request(`starkpad:bulk:${id}`, { ifAvailable: true }, (l) => (l ? fn() : Promise.resolve(busy())));
  } finally { running.delete(id); }
}

/** Waits for SUCCEEDED and then ACCEPTED_ON_L2 (pre-confirmed alone isn't enough to send the next chunk). */
async function waitAccepted(hash: string): Promise<{ state: "succeeded" | "reverted" | "timeout"; reason?: string }> {
  const r = await waitStarknetTx(hash);
  if (r.state !== "succeeded" || !r.preconfirmed) return r;
  for (const end = Date.now() + 90_000; Date.now() < end;) {
    await new Promise((res) => setTimeout(res, 1_500));
    const st = await rpc<{ finality_status?: string; execution_status?: string; failure_reason?: string }>("starknet_getTransactionStatus", { transaction_hash: hash }).catch(() => null);
    if (st?.execution_status === "REVERTED") return { state: "reverted", reason: st.failure_reason };
    if (st && /ACCEPTED_ON_L[12]/.test(st.finality_status ?? "")) return { state: "succeeded" };
  }
  return { state: "timeout" };
}

/** Sends the run's unpaid rows, chunk by chunk, each simulated, balance-checked, then signed by the connected wallet. */
export async function sendBulk(conn: Connected, token: string, run: BulkSendRun, perTx: number, onProgress: (p: ChunkProgress) => void): Promise<BulkReport<KeyedRow>> {
  return exclusive<BulkReport<KeyedRow>>(run.id, () => ({ paid: [], unpaid: [...run.rows], unknown: [], rejected: [], txs: [], failure: { chunk: 0, reason: "a bulk send from this wallet is already running (another click or tab); nothing more was sent", cancelled: false } }), () => sendBulkNow(conn, token, run, perTx, onProgress));
}
async function sendBulkNow(conn: Connected, token: string, run: BulkSendRun, perTx: number, onProgress: (p: ChunkProgress) => void): Promise<BulkReport<KeyedRow>> {
  const sender = conn.address;
  const { paid, unknown } = await resumeState(run, sender);
  if (unknown.length) {
    const keys = new Set(unknown.flatMap((c) => c.keys));
    return { paid: run.rows.filter((r) => paid.has(r.key)), unpaid: run.rows.filter((r) => !paid.has(r.key) && !keys.has(r.key)), unknown: run.rows.filter((r) => keys.has(r.key)), rejected: [], txs: [], failure: { chunk: 0, reason: "an earlier transaction has no receipt yet; wait for it before sending more", hash: unknown[0].hash, cancelled: false } };
  }
  const isStrk = BigInt(token) === BigInt(STRK_TOKEN);
  let lastFee = 0n;
  let signedAt: string | undefined; // the sender nonce before the current chunk's signature (journaled with its hash)
  const report = await runChunks<KeyedRow, { bals: Map<string, bigint | null>; nonce: bigint | null }>({
    rows: run.rows, perTx, paid,
    simulate: async (rows) => {
      const r = await dryRun(sender, transferCalls(token, rows));
      if ("fee" in r) { lastFee = FEE_MARGIN(r.fee); return { ok: true }; }
      return { ok: false, reason: r.error, transient: r.transient };
    },
    precheck: async (rows) => {
      const need = rows.reduce((a, r) => a + r.raw, 0n);
      const [bal, strk] = await Promise.all([erc20Balance(token, sender), isStrk ? null : erc20Balance(STRK_TOKEN, sender)]);
      if (bal === null || (!isStrk && strk === null)) return "couldn't read your balance; nothing more was sent";
      if (isStrk ? bal < need + lastFee : bal < need) return "not enough balance for the next transaction (amounts plus network fee)";
      if (!isStrk && strk! < lastFee) return "not enough STRK for the next transaction's network fee";
      return null;
    },
    // each recipient's balance before the send, to tell from the chain whether a failed send landed anyway
    snapshot: async (rows) => {
      const [bals, n] = await Promise.all([Promise.all(rows.map(async (r) => [r.key, await erc20Balance(token, r.to)] as const)), nonceOf(sender).catch(() => null)]);
      signedAt = n ?? undefined;
      return { bals: new Map(bals), nonce: n === null ? null : BigInt(n) };
    },
    landed: async (rows, snap) => {
      await new Promise((res) => setTimeout(res, 4_000));
      // the nonce at pre_confirmed tells a still-pending send apart from one that never left: if it moved, something
      // was sent at that nonce, so the chunk is never re-signed unless every balance already shows it (F3)
      const n = await nonceOf(sender).then((x) => BigInt(x)).catch(() => null);
      if (snap.nonce === null || n === null) return null;
      const before = snap.bals;
      const moved = n > snap.nonce;
      const sums = new Map<string, bigint>();
      for (const r of rows) sums.set(r.to, (sums.get(r.to) ?? 0n) + r.raw);
      let all = true, none = true;
      for (const [to, want] of sums) {
        const b0 = before.get(rows.find((r) => r.to === to)!.key), b1 = await erc20Balance(token, to);
        if (b0 == null || b1 === null) return null;
        if (b1 - b0 >= want) none = false; else all = false;
      }
      return all ? true : none && !moved ? false : null;
    },
    send: (rows) => executeStarknet(conn, transferCalls(token, rows)),
    wait: waitAccepted,
    record: (c) => saveChunk(run.id, { ...c, ...(signedAt !== undefined && c.hash !== LANDED_NO_HASH ? { nonce: signedAt } : {}), at: Date.now() }),
    onProgress,
  });
  if (!report.unpaid.length && !report.unknown.length) clearJournal(run.id);
  return report;
}
