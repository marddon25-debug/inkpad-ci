// The browser's Elysium (99901) JSON-RPC door. The one public node, boxa's https://rpc-live.boxa.club, answers 403 to
// other sites' origins (no CORS), so a page cannot read Elysium directly: it asks /api/elysium/rpc and this forwards.
// Measured 2026-11-03: that node takes JSON batches of 1..20 and getLogs of <= 10,000 blocks. Elysium has no public
// sequencer, so a signed tx is delivered by posting it to HyperEVM's Inbox: sends (one at a time, never in a batch) go
// to ElysPad's own relayer (elyspad-api, pushapp/elysium/lib/relay.mjs: our HyperEVM key posts it), and to boxa's node
// (which relays the same way) only if ours does not answer. Pure (no Next imports) so scripts/*.test.mjs can load it.

export const ELYSIUM_CHAIN_ID = 99901;
// Our own read-only Nitro node (pushapp/elysium-node, Fly app elysium-node) since 2026-11-04: boxa's node answers our
// servers' egress with 403 "This RPC is not available to this site". It refuses sends, which go to ELYSIUM_SEND_RPC.
// At head since 2026-11-05 (block 1,077,448, same answers as boxa block-for-block). Lesson of 2026-11-04: switching
// while it was still syncing (~22.7k of ~337k) made every read "header not found" — check eth_blockNumber first.
// 2026-11-09: Conduit's own RPC (the chain operator's node, at head) by default. elysium-node's host died 2026-11-08 and
// its replacement is re-syncing from block 0 (about a day and a half): as the default it would answer from far behind.
// ELYSIUM_RPC_URL (app/api/elysium/rpc/route.ts) still overrides.
export const ELYSIUM_PUBLIC_RPC = "https://rpc-elysium-mainnet.t.conduit.xyz";
export const ELYSIUM_SEND_RPC = "https://elyspad-api.fly.dev/rpc";
/** upstream batch cap (measured) and the most items one browser request may carry */
export const UPSTREAM_BATCH = 20;
export const MAX_ITEMS = 100;
export const MAX_LOG_BLOCKS = 10_000;

const READS = new Set([
  "eth_chainId", "net_version", "web3_clientVersion", "eth_blockNumber", "eth_getBalance", "eth_call", "eth_estimateGas",
  "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getCode",
  "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getStorageAt", "eth_getLogs",
  "eth_syncing",
]);
export const SEND = "eth_sendRawTransaction";

export type RpcItem = { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown };
export type RpcAnswer = { jsonrpc: "2.0"; id: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };

const idOf = (x: RpcItem | null | undefined) => (typeof x?.id === "string" || Number.isSafeInteger(x?.id) ? x!.id : null);
export const rpcError = (id: unknown, code: number, message: string): RpcAnswer => ({ jsonrpc: "2.0", id, error: { code, message } });

const blockNum = (v: unknown): number | null => (typeof v === "string" && /^0x[0-9a-f]{1,16}$/i.test(v) ? Number(BigInt(v)) : null);

/** null when the item may go upstream, else the error to answer it with. `inBatch`: sends are single requests only. */
export function refuse(item: RpcItem | null | undefined, inBatch: boolean): RpcAnswer | null {
  const id = idOf(item);
  if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.method !== "string") return rpcError(id, -32600, "Invalid request.");
  if (item.params !== undefined && !Array.isArray(item.params)) return rpcError(id, -32602, "params must be an array.");
  if (item.method === SEND) {
    if (inBatch) return rpcError(id, -32600, "Send transactions one at a time, not in a batch.");
    const raw = (item.params as unknown[] | undefined)?.[0];
    if (typeof raw !== "string" || !/^0x[0-9a-f]+$/i.test(raw) || raw.length > 262_144) return rpcError(id, -32602, "Expected one signed transaction.");
    return null;
  }
  if (!READS.has(item.method)) return rpcError(id, -32601, `${item.method} is not served here.`);
  if (item.method === "eth_getLogs") {
    // a range the node would refuse anyway, refused here without spending an upstream call; tags ("latest") pass
    const f = ((item.params as unknown[] | undefined)?.[0] ?? {}) as { fromBlock?: unknown; toBlock?: unknown; blockHash?: unknown };
    const a = blockNum(f.fromBlock), b = blockNum(f.toBlock);
    if (a != null && b != null && b - a + 1 > MAX_LOG_BLOCKS) return rpcError(id, -32005, `Query at most ${MAX_LOG_BLOCKS} blocks per eth_getLogs.`);
  }
  return null;
}

type Post = (url: string, body: unknown) => Promise<unknown>;
/** The relayer's own record of a hash it answered (ElysPad's GET /api/relay/:hash): "needs-post" / "failed" mean it
 *  did NOT deliver it (an unfunded or just-restarted relayer still answers with the hash). null = cannot tell. */
type RelayStatus = (url: string, hash: string) => Promise<string | null>;

/** A transport error that happened BEFORE the request could have reached the upstream (refused connection, DNS, a
 *  proxy's 502/503): only these let a send move on to the next relayer. A timeout may have been accepted already,
 *  and a second relayer would post the same tx twice. */
export class NotDelivered extends Error {}

/** chunks of a batch in flight at once: parallel, but gentle on the one public node */
const CHUNKS_AT_ONCE = 3;

async function send(item: RpcItem, req: object, post: Post, sendUrls: string[], relayStatus?: RelayStatus): Promise<RpcAnswer> {
  const id = idOf(item);
  for (let k = 0; k < sendUrls.length; k++) {
    const u = sendUrls[k];
    let out: RpcAnswer;
    try { out = (await post(u, req)) as RpcAnswer; }
    catch (e) {
      if (e instanceof NotDelivered) continue; // never reached it: the next relayer
      return rpcError(id, -32603, "The Elysium relayer did not confirm this transaction in time. Check its hash before sending it again.");
    }
    if (!out || typeof out !== "object" || Array.isArray(out)) return rpcError(id, -32603, "Elysium RPC answered nothing.");
    // a hash from a relayer that only QUEUED it (no funded key) is not a delivery: hand the same signed tx to the next
    // one, which posts it itself (the same raw tx cannot execute twice on Elysium: its nonce is spent)
    if (typeof out.result === "string" && relayStatus && k < sendUrls.length - 1) {
      const st = await relayStatus(u, out.result).catch(() => null);
      if (st === "needs-post" || st === "failed") continue;
    }
    // any other answer, a refusal included, is final: a second relayer would only refuse it again or post it twice
    return { ...out, id };
  }
  return rpcError(id, -32603, "No Elysium relayer answered.");
}

/** Forward one request (an item or a batch) and answer in the caller's order. Batches go upstream in chunks of 20. */
export async function forward(
  body: unknown, post: Post, url = ELYSIUM_PUBLIC_RPC, sendUrls: string[] = [ELYSIUM_SEND_RPC, url], relayStatus?: RelayStatus,
): Promise<RpcAnswer | RpcAnswer[]> {
  if (!Array.isArray(body)) {
    const bad = refuse(body as RpcItem, false);
    if (bad) return bad;
    const item = body as RpcItem;
    const req = { jsonrpc: "2.0", id: idOf(item), method: item.method, params: item.params ?? [] };
    if (item.method === SEND) return send(item, req, post, sendUrls, relayStatus);
    const out = (await post(url, req)) as RpcAnswer;
    return out && typeof out === "object" && !Array.isArray(out) ? { ...out, id: idOf(item) } : rpcError(idOf(item), -32603, "Elysium RPC answered nothing.");
  }
  if (!body.length || body.length > MAX_ITEMS) return rpcError(null, -32600, `Send 1-${MAX_ITEMS} requests in a batch.`);
  const answers: (RpcAnswer | undefined)[] = body.map((it) => refuse(it as RpcItem, true) ?? undefined);
  const todo = body.map((it, i) => ({ it: it as RpcItem, i })).filter(({ i }) => !answers[i]);
  const chunks: (typeof todo)[] = [];
  for (let s = 0; s < todo.length; s += UPSTREAM_BATCH) chunks.push(todo.slice(s, s + UPSTREAM_BATCH));
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      // upstream ids are the positions, so a node that reorders (or drops) answers cannot cross them over
      let got: unknown;
      try { got = await post(url, chunk.map(({ it, i }) => ({ jsonrpc: "2.0", id: i, method: it.method, params: it.params ?? [] }))); }
      catch { got = null; }
      const byId = new Map<number, RpcAnswer>();
      if (Array.isArray(got)) for (const a of got as RpcAnswer[]) if (a && Number.isSafeInteger(a.id)) byId.set(a.id as number, a);
      for (const { it, i } of chunk) {
        const a = byId.get(i);
        answers[i] = a ? { ...a, id: idOf(it) } : rpcError(idOf(it), -32603, "Elysium RPC did not answer this item.");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHUNKS_AT_ONCE, chunks.length) }, worker));
  return answers as RpcAnswer[];
}

// ── a lagging backend (measured 2026-11-03) ───────────────────────────────────────────────────────────────────────
// boxa's endpoint balances across nodes and one of them answers from far behind (block 136,666 and 217,762 while the
// head was ~305,000). There, a contract deployed minutes ago has no code, a wallet's nonce is old and recent receipts are
// missing: the owner's /owner/elyspad run redeployed steps it had already done. So every STATE read is pinned to the
// highest head this server has seen (a lagging node then errors: "unknown block") and a stale answer is asked again.
export type HeadState = { head: number; at: number };
/** where each state method carries its block tag */
const TAG_AT: Record<string, number> = {
  eth_getBalance: 1, eth_getCode: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2, eth_call: 1, eth_estimateGas: 1, eth_getBlockByNumber: 0,
};
const STALE = /header not found|unknown block|block not found|missing trie|not available|after last|future block|beyond/i;
/** blocks a fresh answer may trail the known head by */
export const HEAD_SLACK = 64;

/** The item with "latest" / "pending" / no tag replaced by the known head (only for the methods above). */
export function pinItem<T extends { method?: unknown; params?: unknown }>(it: T, head: number): T {
  const at = typeof it.method === "string" ? TAG_AT[it.method] : undefined;
  if (at === undefined || !head) return it;
  const p = Array.isArray(it.params) ? [...it.params] : [];
  const tag = p[at];
  if (tag === undefined || tag === "latest" || tag === "pending") {
    while (p.length < at) p.push(at === 1 && it.method === "eth_estimateGas" ? {} : null);
    p[at] = "0x" + head.toString(16);
    if (it.method === "eth_getBlockByNumber" && p.length < 2) p[1] = false;
    return { ...it, params: p };
  }
  return it;
}

function isStale(req: { method?: unknown }, ans: RpcAnswer | undefined, head: number, pinned: boolean): boolean {
  if (!ans) return false;
  if (req.method === "eth_blockNumber" && typeof ans.result === "string") return Number(BigInt(ans.result)) < head - HEAD_SLACK;
  // a read the lagging node cannot serve: our pinned head, or a caller's own past block / log range it has not reached
  // (the server's launch-block search asks for explicit blocks: never retried, the holder sweep never started)
  const asksBlock = pinned || (typeof req.method === "string" && (req.method in TAG_AT || req.method === "eth_getLogs"));
  return asksBlock && !!ans.error && STALE.test(String(ans.error.message ?? ""));
}

/**
 * `post` that never returns a lagging node's answer when a fresh one can be had: learns the head (eth_blockNumber,
 * the max of two answers, refreshed every `ttlMs`), pins state reads to it, and retries a stale answer up to `tries`.
 * After the last try it returns what it got (the caller's own error handling applies).
 */
export function withFreshHead(post: Post, st: HeadState, ttlMs = 2_000, tries = 5, now = () => Date.now()): Post {
  const learn = async (url: string) => {
    const one = async () => {
      const r = (await post(url, { jsonrpc: "2.0", id: 0, method: "eth_blockNumber", params: [] }).catch(() => null)) as RpcAnswer | null;
      return r && typeof r.result === "string" ? Number(BigInt(r.result)) : 0;
    };
    const [x, y] = await Promise.all([one(), one()]);
    st.head = Math.max(st.head, x, y);
    st.at = now();
  };
  return async (url, body) => {
    const items = (Array.isArray(body) ? body : [body]) as RpcItem[];
    // a signed send goes out exactly once, untouched (forward() decides where)
    if (items.some((it) => it?.method === SEND)) return post(url, body);
    if (now() - st.at > ttlMs) await learn(url);
    let last: unknown;
    for (let t = 0; t < tries; t++) {
      const pinned = items.map((it) => pinItem(it, st.head));
      const send = Array.isArray(body) ? pinned : pinned[0];
      last = await post(url, send);
      const answers = (Array.isArray(last) ? last : [last]) as RpcAnswer[];
      const byId = new Map(answers.map((a) => [a?.id, a]));
      // learn from fresh block numbers; a lagging one never lowers the head
      for (const a of answers) if (a && typeof a.result === "string") {
        const it = items.find((x) => x.id === a.id);
        if (it?.method === "eth_blockNumber") st.head = Math.max(st.head, Number(BigInt(a.result)));
      }
      const stale = items.some((it, i) => isStale(it, byId.get(it.id) ?? answers[i], st.head, pinned[i] !== it));
      if (!stale) return last;
    }
    return last;
  };
}
