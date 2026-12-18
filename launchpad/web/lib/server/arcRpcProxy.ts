import { keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, type Hex } from "viem";

/** Server-selected Arc transports. This service never holds a signing key. */
export const ARC_READ_DEFAULT_RPC = "https://rpc.blockdaemon.mainnet.arc.io";
const MAX_BYTES = 1_048_576;
type RpcRequest = { jsonrpc: "2.0"; id: string | number; method: string; params: unknown[] };
type Options = { url: string; fallbackUrls?: string[]; fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number };
type ProxyOptions = Options & {
  broadcastUrl?: string;
  /** Coalesce + micro-cache identical reads for this long (0 = off). Every viewer of a token page asks the
   *  same eth_call / eth_blockNumber each block; at 10k viewers that was 10k upstream calls per poll. */
  readCacheMs?: number;
};
/** Reads whose answer depends on the caller's own pending state, never shared between callers. */
const UNCACHED_READS = new Set(["eth_estimateGas", "eth_getTransactionCount"]);
export class ArcRpcError extends Error {
  readonly code: number;
  readonly status: number;
  readonly data?: Record<string, unknown> | string; // a string: a node's revert data, passed through as-is
  constructor(message: string, code = -32602, status = 400, data?: Record<string, unknown> | string) {
    super(message); this.code = code; this.status = status; this.data = data;
  }
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const address = (v: unknown) => typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v);
const quantity = (v: unknown) => typeof v === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(v) && v.length <= 66;
const data = (v: unknown) => typeof v === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(v);
const hash = (v: unknown) => data(v) && (v as string).length === 66;
const block = (v: unknown) => quantity(v) || ["latest", "pending", "safe", "finalized", "earliest"].includes(v as string);
/** A node's error text with nothing that could identify or unlock the provider: the configured endpoints' hosts, path
 *  segments and query values, any URL, any hostname, any long opaque token (an API key). Hex (addresses, hashes, revert
 *  data) and plain words survive. Empty when nothing useful is left. */
export function scrubUpstreamMessage(message: unknown, endpoints: readonly URL[] = []): string {
  if (typeof message !== "string") return "";
  let m = message.slice(0, 300);
  const secrets = new Set<string>();
  for (const u of endpoints) {
    secrets.add(u.host);
    for (const seg of u.pathname.split("/")) if (seg.length >= 4) secrets.add(seg);
    for (const [, v] of u.searchParams) if (v.length >= 4) secrets.add(v);
  }
  for (const x of [...secrets].sort((a, b) => b.length - a.length)) m = m.split(x).join("[redacted]");
  m = m.replace(/\b(?:https?|wss?):\/\/\S+/gi, "[url]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|xyz|co|cloud|network|tech|ai|club|fun|gg|sh|me|info|biz)\b(?::\d+)?/gi, "[host]")
    .replace(/\b(?!0x)[A-Za-z0-9_-]{24,}\b/g, "[redacted]")
    .replace(/\s+/g, " ").trim();
  return /[a-z]{3}/i.test(m.replace(/\[(?:redacted|url|host)\]/g, "")) ? m.slice(0, 200) : "";
}
function requireValue(ok: unknown, message = "Invalid RPC parameters."): asserts ok {
  if (!ok) throw new ArcRpcError(message);
}
function call(v: unknown) {
  if (!object(v)) return false;
  const fields: Record<string, (v: unknown) => boolean> = {
    from: address, to: address, data, input: data, value: quantity, gas: quantity,
    gasPrice: quantity, maxFeePerGas: quantity, maxPriorityFeePerGas: quantity, nonce: quantity,
  };
  return Object.keys(v).length > 0 && !("data" in v && "input" in v)
    && Object.entries(v).every(([key, value]) => Object.hasOwn(fields, key) && fields[key](value));
}
function envelope(value: unknown): RpcRequest {
  // JSON-RPC 2.0 lets a call with no arguments omit "params", and viem does exactly that for eth_gasPrice /
  // eth_chainId / eth_blockNumber: refusing it made the proxy useless for those reads, so /tools' Arc gas-price read
  // failed whenever the public doors throttled the visitor (2026-11-03). Absent params = [].
  if (object(value) && !Object.hasOwn(value, "params")) value = { ...value, params: [] };
  requireValue(object(value) && Object.keys(value).every(k => ["jsonrpc", "id", "method", "params"].includes(k))
    && value.jsonrpc === "2.0" && typeof value.method === "string"
    && ((typeof value.id === "string" && value.id.length <= 64) || Number.isSafeInteger(value.id))
    && Array.isArray(value.params), "Send one JSON-RPC request with an id and params array.");
  return value as RpcRequest;
}
export function parseArcReadRequest(value: unknown): RpcRequest {
  const r = envelope(value); const p = r.params;
  switch (r.method) {
    case "eth_chainId": case "eth_blockNumber": case "eth_gasPrice": case "eth_maxPriorityFeePerGas":
      requireValue(p.length === 0); break;
    case "eth_getBlockByNumber": requireValue(p.length === 2 && block(p[0]) && p[1] === false); break;
    case "eth_getBalance": case "eth_getCode": case "eth_getTransactionCount":
      requireValue(p.length === 2 && address(p[0]) && block(p[1])); break;
    case "eth_getTransactionByHash": case "eth_getTransactionReceipt":
      requireValue(p.length === 1 && hash(p[0])); break;
    case "eth_call": requireValue(p.length === 2 && call(p[0]) && block(p[1])); break;
    case "eth_estimateGas": requireValue((p.length === 1 || (p.length === 2 && block(p[1]))) && call(p[0])); break;
    default: throw new ArcRpcError("This Arc endpoint supports reads and gas estimates only. Broadcast and signing methods are unavailable.", -32601, 403);
  }
  return r;
}
export async function validateArcSignedTransaction(raw: unknown): Promise<{ raw: Hex; transactionHash: Hex }> {
  requireValue(typeof raw === "string" && data(raw) && raw.length > 2 && raw.length <= 65_000, "Supply a signed Arc transaction.");
  try {
    const serialized = raw as Hex; const tx = parseTransaction(serialized);
    requireValue(tx.chainId === 5042, "Signed transaction must target Arc mainnet 5042.");
    requireValue(tx.type === "legacy" || tx.type === "eip1559" || tx.type === "eip2930", "This relay supports legacy, EIP-2930 and EIP-1559 transactions.");
    const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    requireValue(tx.r && tx.s && BigInt(tx.r) > 0n && BigInt(tx.r) < order && BigInt(tx.s) > 0n && BigInt(tx.s) <= order / 2n, "Transaction has no valid canonical signature.");
    // viem's legacy serializer takes the signature separately; typed envelopes
    // preserve the signature fields from the parsed transaction directly.
    if (tx.type === "legacy") requireValue(typeof tx.v === "bigint", "Legacy signature is missing v.");
    const canonical = tx.type === "legacy" ? serializeTransaction(tx, { r: tx.r, s: tx.s, v: tx.v! }) : serializeTransaction(tx);
    requireValue(canonical.toLowerCase() === serialized.toLowerCase(), "Transaction encoding is not canonical.");
    await recoverTransactionAddress({ serializedTransaction: canonical });
    return { raw: serialized, transactionHash: keccak256(serialized) };
  } catch (error) {
    if (error instanceof ArcRpcError) throw error;
    throw new ArcRpcError("Invalid signed transaction.");
  }
}
async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel(); throw new ArcRpcError("Upstream returned an invalid response.", -32603, 502);
  }
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new ArcRpcError("RPC response exceeds the size limit.", -32603, 502);
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export function createArcRpcProxy(options: ProxyOptions) {
  function endpoint(value: string, name: string) {
    let result: URL;
    try { result = new URL(value); } catch { throw new ArcRpcError(`Configure a valid ${name}.`, -32603, 503); }
    if (result.protocol !== "https:" || result.username || result.password || result.hash) throw new ArcRpcError(`${name} must be HTTPS without userinfo or a fragment.`, -32603, 503);
    return result;
  }
  const url = endpoint(options.url, "ARC_READ_RPC_URL");
  // Backup upstreams: tried in order when the primary is down, throttled or times out (never on an RPC
  // answer such as a revert - that is the chain's verdict, the same on every node).
  const backups = [...new Set((options.fallbackUrls ?? []).filter((u) => u && u !== options.url))].map((u) => endpoint(u, "ARC_READ_RPC_URL"));
  const broadcastUrl = options.broadcastUrl ? endpoint(options.broadcastUrl, "ARC_BROADCAST_RPC_URL") : null;
  const timeout = options.timeoutMs ?? 8000;
  requireValue(Number.isInteger(timeout) && timeout > 0 && timeout <= 20000, "Invalid RPC timeout.");
  const fetchImpl = options.fetchImpl ?? fetch; const now = options.now ?? Date.now;
  const readCacheMs = Math.max(0, options.readCacheMs ?? 0);
  const reads = new Map<string, { at: number; ttl: number; pending: boolean; p: Promise<{ result: unknown }> }>();
  let id = 0;
  async function upstream(method: string, params: unknown[], signal: AbortSignal, target?: URL): Promise<unknown> {
    if (target) return upstreamAt(method, params, signal, target);
    let last: unknown;
    for (const t of [url, ...backups]) {
      try { return await upstreamAt(method, params, signal, t); }
      catch (e) { last = e; if (!transient(e) || signal.aborted) throw e; }
    }
    throw last;
  }
  /** Down / throttled / bad gateway: worth trying the next provider. A node's ANSWER (a revert, bad params) is not. */
  function transient(e: unknown) {
    return !(e instanceof ArcRpcError) || e.status === 429 || e.status === 502 || (e.status === 503 && e.code === -32603 && e.message !== "Arc RPC timed out.");
  }
  async function upstreamAt(method: string, params: unknown[], signal: AbortSignal, target: URL) {
    if (signal.aborted) throw new ArcRpcError("Arc RPC timed out.", -32603, 503);
    const requestId = ++id;
    const response = await fetchImpl(target.href, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }), signal,
      redirect: "error", credentials: "omit", cache: "no-store" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ArcRpcError(response.status === 429 ? "Arc RPC is rate limited. Retry later." : "Arc upstream is unavailable.", -32603, response.status === 429 ? 429 : 503);
    }
    const body = await readJson(response, MAX_BYTES);
    if (!object(body) || body.jsonrpc !== "2.0" || body.id !== requestId || Object.hasOwn(body, "result") === Object.hasOwn(body, "error")) {
      throw new ArcRpcError("Upstream returned an invalid RPC envelope.", -32603, 502);
    }
    if (Object.hasOwn(body, "error")) {
      const code = object(body.error) && Number.isSafeInteger(body.error.code) ? body.error.code as number : -32603;
      // The node's own reason, scrubbed of anything that could name the provider (its URL, host, key): viem maps known
      // reasons ("nonce too low", "insufficient funds", "max fee per gas less than block base fee", ...) to their error
      // classes, and the bundle's retry logic reads them. A fixed "upstream rejected" text left viem only "Missing or
      // invalid parameters." (-32000) for all of them (2026-11-05). -32603 stays a 503: an internal error is worth the
      // next provider. A node's ANSWER is a 200, so viem reads the JSON-RPC error instead of an HTTP failure.
      const reason = scrubUpstreamMessage(object(body.error) ? body.error.message : undefined, [target, url, ...backups, ...(broadcastUrl ? [broadcastUrl] : [])]);
      const fallbackText = code === 3 ? "Arc contract simulation reverted." : "Arc upstream rejected this request.";
      const revert = object(body.error) && typeof body.error.data === "string" && data(body.error.data) && body.error.data.length <= 20_000 ? body.error.data : undefined;
      throw new ArcRpcError(reason || fallbackText, code, code === -32603 ? 503 : 200, code === 3 ? revert : undefined);
    }
    return body.result;
  }
  async function guarded<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation(controller.signal), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new ArcRpcError("Arc RPC timed out.", -32603, 503)); }, timeout);
      })]);
    } catch (error) {
      if (error instanceof ArcRpcError) throw error;
      throw new ArcRpcError("Arc upstream could not complete the request.", -32603, 503);
    } finally { clearTimeout(timer); controller.abort(); }
  }
  // The head check per provider, cached ~1 s: a read costs one upstream call, not three.
  const heads = new Map<string, { at: number; v: Awaited<ReturnType<typeof headUncached>> }>();
  async function head(signal: AbortSignal, target = url) {
    const c = heads.get(target.href);
    if (c && now() - c.at < 1_000) return c.v;
    const v = await headUncached(signal, target);
    heads.set(target.href, { at: now(), v });
    return v;
  }
  async function headUncached(signal: AbortSignal, target: URL) {
    if (await upstream("eth_chainId", [], signal, target) !== "0x13b2") throw new ArcRpcError("Configured RPC is not Arc mainnet 5042.", -32603, 503);
    const h = await upstream("eth_getBlockByNumber", ["latest", false], signal, target);
    if (!object(h) || !quantity(h.number) || !quantity(h.timestamp) || !hash(h.hash)) throw new ArcRpcError("Arc head is invalid.", -32603, 503);
    const age = BigInt(Math.floor(now() / 1000)) - BigInt(h.timestamp as string);
    if (age < -30n || age > 180n) throw new ArcRpcError("Arc RPC head is stale.", -32603, 503);
    return { number: h.number as string, hash: h.hash as string, timestamp: h.timestamp as string };
  }
  return {
    health: () => guarded(async signal => {
      const block = await head(signal);
      let status = "not-configured";
      if (broadcastUrl) {
        let probingMethod = false;
        try {
          if (broadcastUrl.href !== url.href) await head(signal, broadcastUrl);
          // Empty bytes cannot be a transaction. This checks method validation only.
          probingMethod = true;
          await upstream("eth_sendRawTransaction", ["0x"], signal, broadcastUrl);
          status = "unexpected-response";
        } catch (error) {
          status = probingMethod && error instanceof ArcRpcError && error.code === -32602 ? "validation-observed"
            : error instanceof ArcRpcError && error.code === -32601 ? "method-unsupported" : "unavailable";
        }
      }
      return { chainId: 5042, status: "read-access-available", broadcastEnabled: !!broadcastUrl,
        broadcast: { status, inclusionVerified: false, automaticRetries: false }, block };
    }),
    request: (input: unknown) => {
      const candidate = envelope(input);
      if (candidate.method === "eth_sendRawTransaction" && broadcastUrl) {
        requireValue(candidate.params.length === 1, "Supply one signed transaction.");
        // Validate BEFORE network access. No wallet signing API is exposed here.
        return (async () => {
          const signed = await validateArcSignedTransaction(candidate.params[0]);
          let dispatched = false;
          try {
            return await guarded(async signal => {
              await head(signal, broadcastUrl);
              if (signal.aborted) throw new ArcRpcError("Arc broadcast preflight timed out.", -32603, 503);
              dispatched = true;
              // Exactly one submission attempt. Never switch providers after dispatch.
              const result = await upstream("eth_sendRawTransaction", [signed.raw], signal, broadcastUrl);
              if (typeof result !== "string" || result.toLowerCase() !== signed.transactionHash) throw new ArcRpcError("Broadcast response did not match the signed transaction hash.", -32603, 502);
              return { jsonrpc: "2.0", id: candidate.id, result: signed.transactionHash };
            });
          } catch (error) {
            if (!dispatched) throw error;
            // A transport error or node error does not prove the transaction was not sent.
            throw new ArcRpcError("Broadcast was attempted but acceptance is unconfirmed. Check this transaction hash before any resubmission.", -32070, 503,
              { transactionHash: signed.transactionHash, submissionStatus: "unknown", automaticRetry: false,
                upstreamCode: error instanceof ArcRpcError ? error.code : null });
          }
        })();
      }
      const r = parseArcReadRequest(input);
      if (readCacheMs > 0 && !UNCACHED_READS.has(r.method) && !JSON.stringify(r.params).includes('"pending"')) {
        const key = r.method + ":" + JSON.stringify(r.params);
        const hit = reads.get(key);
        if (hit && (hit.pending || now() - hit.at < hit.ttl)) return hit.p.then((v) => ({ jsonrpc: "2.0" as const, id: r.id, result: v.result }));
        const entry = { at: now(), ttl: readCacheMs, pending: true, p: undefined as unknown as Promise<{ result: unknown }> };
        entry.p = readOnce(r).then(
          (v) => {
            entry.pending = false; entry.at = now();
            // A null receipt / tx is "not yet": share it only while in flight. A fixed block's answer never changes.
            if (v.result == null) entry.ttl = 0;
            else if (r.method === "eth_getTransactionReceipt" || r.method === "eth_getTransactionByHash" || r.method === "eth_chainId") entry.ttl = 60_000;
            else if (Array.isArray(r.params) && typeof r.params[r.params.length - 1] === "string" && quantity(r.params[r.params.length - 1])) entry.ttl = 30_000;
            return { result: v.result };
          },
          (e) => { reads.delete(key); throw e; },
        );
        reads.set(key, entry);
        if (reads.size > 20_000) { const t = now(); for (const [k, v] of reads) if (!v.pending && t - v.at >= v.ttl) reads.delete(k); while (reads.size > 20_000) reads.delete(reads.keys().next().value!); }
        return entry.p.then((v) => ({ jsonrpc: "2.0" as const, id: r.id, result: v.result }));
      }
      return readOnce(r);
    },
  };
  function readOnce(r: RpcRequest) {
      // Failover covers the head check too: the provider that passes it answers the read; a throttled or
      // down provider hands the whole read to the next one (it used to fail every read on the primary).
      return guarded(async signal => {
        let last: unknown;
        for (const t of [url, ...backups]) {
          try {
            await head(signal, t);
            const result = r.method === "eth_chainId" ? "0x13b2" : await upstream(r.method, r.params, signal, t);
            return { jsonrpc: "2.0", id: r.id, result };
          } catch (e) { last = e; if (!transient(e) || signal.aborted) throw e; }
        }
        throw last;
      });
  }
}

/** Preserve an explicitly read-only client for existing consumers and tests. */
export function createArcReadProxy(options: Options) { return createArcRpcProxy({ ...options, broadcastUrl: undefined }); }
