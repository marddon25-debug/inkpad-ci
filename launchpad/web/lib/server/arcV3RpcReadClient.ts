import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, type Abi, type Hex } from "viem";
import { ARC_V3_MARKET_READ_ABI, type ArcV3ReadClient } from "./arcV3Markets";

/** Server-selected transport only. Never accept an endpoint from an HTTP request.
 * This adapter cannot sign/send transactions, use state overrides or choose a fallback chain.
 * A reviewed own-deployment manifest is still required by loadArcV3Markets. */
export const ARC_V3_PUBLIC_RPC = "https://rpc.blockdaemon.mainnet.arc.io";
const RETRY_HTTP = new Set([429, 502, 503, 504]);
const MAX_RESPONSE_BYTES = 1_048_576;
const ZERO = `0x${"0".repeat(40)}`;
// Runtime identity is checked below; use the general ABI type for dynamic getter names.
const READ_ABI: Abi = ARC_V3_MARKET_READ_ABI;
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export interface ArcV3RpcReadClient extends ArcV3ReadClient {
  getBalance(input: { address: Hex; blockNumber: bigint; signal: AbortSignal }): Promise<bigint>;
  getTransactionCount(input: { address: Hex; blockNumber: bigint; signal: AbortSignal }): Promise<bigint>;
}
class ReadError extends Error {
  readonly transient: boolean;
  constructor(transient = false) { super("Arc read-only RPC could not return a verified response."); this.transient = transient; }
}
function check(ok: unknown): asserts ok { if (!ok) throw new ReadError(); }
function quantity(value: unknown): bigint {
  check(typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value) && value.length <= 66);
  return BigInt(value);
}
function blockTag(value: bigint): Hex { check(typeof value === "bigint" && value >= 0n && value < 1n << 64n); return `0x${value.toString(16)}`; }
function address(value: string): Hex { check(/^0x[0-9a-f]{40}$/i.test(value)); return value.toLowerCase() as Hex; }
function hex(value: unknown): Hex { check(typeof value === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(value)); return value as Hex; }
function hash(value: unknown): Hex { const h = hex(value); check(h.length === 66 && BigInt(h) !== 0n); return h.toLowerCase() as Hex; }
function aborted(signal: AbortSignal): never { throw signal.reason instanceof Error ? new ReadError() : new ReadError(); }

async function limitedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !response.body) {
    await response.body?.cancel().catch(() => {}); throw new ReadError();
  }
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d{1,10}$/.test(length) || BigInt(length) > BigInt(MAX_RESPONSE_BYTES))) {
    await response.body.cancel().catch(() => {}); throw new ReadError();
  }
  const reader = response.body.getReader(); const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = []; let count = 0; let done = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      if (signal.aborted) aborted(signal);
      const item = await reader.read();
      if (item.done) { done = true; break; }
      count += item.value.byteLength; check(count <= MAX_RESPONSE_BYTES);
      chunks.push(decoder.decode(item.value, { stream: true }));
    }
    if (signal.aborted) aborted(signal);
    chunks.push(decoder.decode()); return JSON.parse(chunks.join(""));
  } catch { throw new ReadError(); }
  finally { signal.removeEventListener("abort", cancel); if (!done) await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createArcV3RpcReadClient(options: { url?: string; fetchImpl?: FetchLike; timeoutMs?: number; attempts?: number } = {}): ArcV3RpcReadClient {
  const configuredUrl = options.url ?? ARC_V3_PUBLIC_RPC;
  let endpoint: URL;
  try { endpoint = new URL(configuredUrl); } catch { throw new ReadError(); }
  check(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password && !endpoint.hash);
  const timeoutMs = options.timeoutMs ?? 8_000; const attempts = options.attempts ?? 2;
  check(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 20_000 && Number.isInteger(attempts) && attempts >= 1 && attempts <= 3);
  const fetchImpl = options.fetchImpl ?? fetch;
  let sequence = 0; let concurrent = 0;
  const queued: (() => void)[] = [];

  async function slot(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) aborted(signal);
    check(queued.length < 512);
    let released = false;
    const release = () => {
      if (released) return; released = true;
      const next = queued.shift();
      // Transfer the reservation before waking the waiter; never expose a spare slot.
      if (next) next(); else concurrent -= 1;
    };
    if (concurrent < 4) { concurrent += 1; return release; }
    await new Promise<void>((resolve, reject) => {
      const take = () => { signal.removeEventListener("abort", cancel); resolve(); };
      const cancel = () => { const index = queued.indexOf(take); if (index >= 0) queued.splice(index, 1); reject(new ReadError()); };
      signal.addEventListener("abort", cancel, { once: true }); queued.push(take);
    });
    if (signal.aborted) { release(); aborted(signal); }
    return release;
  }
  async function rpc(method: string, params: readonly unknown[], parent: AbortSignal): Promise<unknown> {
    const controller = new AbortController(); const signal = controller.signal;
    const relay = () => controller.abort(); parent.addEventListener("abort", relay, { once: true });
    if (parent.aborted) controller.abort();
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = () => reject(new ReadError()); signal.addEventListener("abort", rejectAbort, { once: true }); if (signal.aborted) rejectAbort(); });
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const work = async () => {
      const reservation = await slot(signal);
      if (signal.aborted) { reservation(); aborted(signal); }
      release = reservation;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (signal.aborted) aborted(signal);
        const id = ++sequence;
        try {
          let response: Response;
          try { response = await fetchImpl(endpoint.href, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal, credentials: "omit", redirect: "error", cache: "no-store" }); }
          catch { throw new ReadError(!signal.aborted); }
          if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new ReadError(RETRY_HTTP.has(response.status)); }
          const body = await limitedJson(response, signal);
          check(body !== null && typeof body === "object" && !Array.isArray(body));
          const b = body as Record<string, unknown>;
          check(b.jsonrpc === "2.0" && b.id === id && Object.hasOwn(b, "result") !== Object.hasOwn(b, "error"));
          if (Object.hasOwn(b, "error")) {
            const error = b.error as Record<string, unknown> | null;
            throw new ReadError(!!error && typeof error === "object" && error.code === -32005);
          }
          return b.result;
        } catch (error) {
          if (signal.aborted || !(error instanceof ReadError) || !error.transient || attempt + 1 === attempts) throw new ReadError();
          await new Promise<void>((resolve, reject) => {
            const abort = () => { clearTimeout(delay); reject(new ReadError()); };
            const delay = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 250 * (attempt + 1));
            signal.addEventListener("abort", abort, { once: true });
          });
        }
      }
      throw new ReadError();
    };
    try { return await Promise.race([work(), cancelled]); }
    catch { throw new ReadError(); }
    finally { if (timer) clearTimeout(timer); controller.abort(); parent.removeEventListener("abort", relay); if (rejectAbort) signal.removeEventListener("abort", rejectAbort); release?.(); }
  }
  return {
    async request(input) { check(input.method === "eth_chainId" && Array.isArray(input.params) && input.params.length === 0); const value = await rpc("eth_chainId", [], input.signal); check(quantity(value) === 5042n); return value; },
    async getBlock(input) {
      check(input.blockNumber !== undefined ? input.blockTag === undefined : input.blockTag === "latest");
      const tag = input.blockNumber !== undefined ? blockTag(input.blockNumber) : "latest";
      const result = await rpc("eth_getBlockByNumber", [tag, false], input.signal);
      check(result !== null && typeof result === "object" && !Array.isArray(result));
      const b = result as Record<string, unknown>; const number = quantity(b.number); check(number < 1n << 64n && (input.blockNumber === undefined || number === input.blockNumber));
      const timestamp = quantity(b.timestamp); check(timestamp < 1n << 64n);
      return { number, hash: hash(b.hash), timestamp };
    },
    async getBytecode(input) { return hex(await rpc("eth_getCode", [address(input.address), blockTag(input.blockNumber)], input.signal)); },
    async getBalance(input) { return quantity(await rpc("eth_getBalance", [address(input.address), blockTag(input.blockNumber)], input.signal)); },
    async getTransactionCount(input) { return quantity(await rpc("eth_getTransactionCount", [address(input.address), blockTag(input.blockNumber)], input.signal)); },
    async readContract(input) {
      check(input.abi === ARC_V3_MARKET_READ_ABI && address(input.address) !== ZERO);
      let data: Hex;
      try { data = encodeFunctionData({ abi: READ_ABI, functionName: input.functionName, args: input.args }); } catch { throw new ReadError(); }
      const result = hex(await rpc("eth_call", [{ to: address(input.address), data }, blockTag(input.blockNumber)], input.signal));
      try {
        const decoded = decodeFunctionResult({ abi: READ_ABI, functionName: input.functionName, data: result });
        // Decoders may ignore high padding/trailing bytes or replace invalid UTF-8.
        // Only source-compatible canonical return data can enter the verified loader.
        const canonical = encodeFunctionResult({ abi: READ_ABI, functionName: input.functionName, result: decoded });
        check(canonical.toLowerCase() === result.toLowerCase());
        return decoded;
      } catch { throw new ReadError(); }
    },
  };
}
