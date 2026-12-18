import "server-only";
import { hexFelt } from "../../../starknet/encode";
import { isRateLimit, rpcSlot, selector, snNodeRefused, starknetNodes } from "../rpc";
import { budgets, BudgetSpent } from "./budget";

// STARKPad DEX reads: small JSON-RPC batches under the DEX's per-minute budget. One node per batch
// and at most one other node on refusal (never a cascade over every node: 2026-12-12 incident).

export type DexCall = { to: string; entry: string; calldata: (string | bigint | number)[] };
export type BlockId = "latest" | { block_number: number };

const BATCH = 5; // zan's keyless tier refuses more than ~5 per batch
const TIMEOUT_MS = 6_000;

async function post(node: string, body: unknown): Promise<unknown> {
  const r = await rpcSlot(() => fetch(node, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) }));
  if (r.status === 429) {
    snNodeRefused(node);
    throw new Error("rate limited");
  }
  return r.json();
}

/** STARKPAD_DEX_NODES (comma-separated https URLs) puts the DEX's reads on nodes of its own choosing,
 *  away from the ones live quotes lean on; otherwise the shared node list. */
function nodes(): string[] {
  const own = (process.env.STARKPAD_DEX_NODES ?? "").split(",").map((x) => x.trim()).filter((x) => /^https:\/\//.test(x));
  if (own.length) return own;
  return starknetNodes();
}

/** One JSON-RPC request (budgeted). */
const reserve = () => Math.min(40, Math.floor(budgets.rpc.perMinute / 4));

export async function dexRpc<T>(method: string, params: unknown, opts: { background?: boolean } = {}): Promise<T> {
  const ok = opts.background ? await budgets.rpc.takeWhenFree(1, reserve(), 120_000) : budgets.rpc.take(1);
  if (!ok) throw new BudgetSpent("dex-rpc");
  const ns = nodes();
  let last: unknown = null;
  for (const node of ns.slice(0, 2)) {
    try {
      const j = (await post(node, { jsonrpc: "2.0", id: 1, method, params })) as { result?: T; error?: { code?: number; message?: string } };
      if (j?.error) {
        if (isRateLimit(j.error)) {
          snNodeRefused(node);
          last = j.error;
          continue;
        }
        throw Object.assign(new Error(String(j.error.message ?? "rpc error")), { rpc: j.error });
      }
      if (j?.result !== undefined) return j.result;
    } catch (e) {
      if ((e as { rpc?: unknown }).rpc) throw e;
      last = e;
    }
  }
  throw new Error(`starknet unreachable (${String((last as Error)?.message ?? last)})`);
}

/**
 * Many starknet_call at one block. A call the CHAIN refuses is an answer (null); a call no node
 * answered is `undefined`. The whole set is charged to the budget up front (refused if it does not fit).
 */
export async function dexCalls(calls: DexCall[], block: BlockId = "latest", opts: { background?: boolean } = {}): Promise<(string[] | null | undefined)[]> {
  if (!calls.length) return [];
  // background reads queue behind the budget and leave a quarter of it (at most 40/min) for quotes and the event follower
  const ok = opts.background ? await budgets.rpc.takeWhenFree(calls.length, reserve(), 900_000) : budgets.rpc.take(calls.length);
  if (!ok) throw new BudgetSpent("dex-rpc");
  const out: (string[] | null | undefined)[] = calls.map(() => undefined);
  const req = (c: DexCall, id: number) => ({ jsonrpc: "2.0", id, method: "starknet_call", params: { request: { contract_address: hexFelt(BigInt(c.to)), entry_point_selector: selector(c.entry), calldata: c.calldata.map((x) => hexFelt(BigInt(x))) }, block_id: block } });
  const ns = nodes();
  const parts: number[][] = [];
  for (let i = 0; i < calls.length; i += BATCH) parts.push(calls.map((_, k) => k).slice(i, i + BATCH));
  await Promise.all(parts.map(async (part, n) => {
    for (const node of [ns[n % ns.length], ns[(n + 1) % ns.length]].filter((x, i, a) => x && a.indexOf(x) === i)) {
      const todo = part.filter((k) => out[k] === undefined);
      if (!todo.length) return;
      try {
        const j = (await post(node, todo.map((k) => req(calls[k], k)))) as { id: number; result?: string[]; error?: { code?: number; message?: string } }[];
        if (!Array.isArray(j)) continue;
        let limited = false;
        for (const x of j) {
          if (Array.isArray(x?.result)) out[x.id] = x.result;
          else if (x?.error && isRateLimit(x.error)) limited = true;
          else if (x?.error) out[x.id] = null;
        }
        if (limited) snNodeRefused(node);
      } catch {
        /* the other node */
      }
    }
  }));
  return out;
}

export const blockNumber = (opts: { background?: boolean } = {}) => dexRpc<number>("starknet_blockNumber", [], opts);
