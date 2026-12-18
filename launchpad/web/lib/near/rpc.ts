// NEAR JSON-RPC for the UniPad NEAR pad, in the browser and on the server (plain fetch, no SDK).
// Every call has a timeout and walks the chain's RPC list in order: a transport failure (timeout,
// HTTP error, rate limit, a node that cannot serve the request) moves to the next endpoint; a
// contract error (the view panicked, the account has no contract) is the answer and is thrown at
// once, because every node would say the same. Pure apart from fetch.

export const DEFAULT_TIMEOUT_MS = 8_000;

/** A contract-level refusal (panic, missing account or code): every RPC would answer the same. */
export class NearContractError extends Error {
  readonly kind = "contract" as const;
  constructor(message: string) {
    super(message);
    this.name = "NearContractError";
  }
}

/** Every RPC failed at the transport level. */
export class NearRpcUnavailable extends Error {
  readonly kind = "rpc" as const;
  constructor(message: string) {
    super(message);
    this.name = "NearRpcUnavailable";
  }
}

// ── base64 / bytes (browser and Node, no Buffer) ──────────────────────────────────────────────

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const jsonToBase64 = (v: unknown) => bytesToBase64(new TextEncoder().encode(JSON.stringify(v ?? {})));

/** A view's result bytes (number[]) as JSON; `null` for an empty result. */
export function decodeResultBytes<T>(bytes: number[] | Uint8Array): T {
  const text = new TextDecoder().decode(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
  return (text === "" ? null : JSON.parse(text)) as T;
}

// ── transport ─────────────────────────────────────────────────────────────────────────────────

/** RPC error causes that are the chain's answer, not a node problem. */
const CONTRACT_CAUSES = new Set([
  "UNKNOWN_ACCOUNT", "NO_CONTRACT_CODE", "CONTRACT_EXECUTION_ERROR", "INVALID_ACCOUNT", "UNKNOWN_ACCESS_KEY",
  "INVALID_TRANSACTION", "TIMEOUT_ERROR",
]);

interface RpcEnvelope<T> {
  result?: T;
  error?: { name?: string; cause?: { name?: string; info?: unknown }; message?: string; data?: unknown };
}

function errorText(e: RpcEnvelope<unknown>["error"]): string {
  if (!e) return "unknown RPC error";
  const data = typeof e.data === "string" ? e.data : e.data ? JSON.stringify(e.data) : "";
  return [e.cause?.name, e.message, data].filter(Boolean).join(": ").slice(0, 600);
}

async function postJson(url: string, body: unknown, timeoutMs: number): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl.signal,
      cache: "no-store",
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/** One JSON-RPC call, falling back through `rpcUrls` on transport failures. */
export async function nearRpc<T>(rpcUrls: readonly string[], method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const problems: string[] = [];
  for (const url of rpcUrls) {
    let env: RpcEnvelope<T>;
    try {
      env = (await postJson(url, { jsonrpc: "2.0", id: "pad", method, params }, timeoutMs)) as RpcEnvelope<T>;
    } catch (e) {
      problems.push(`${new URL(url).host}: ${e instanceof Error ? (e.name === "AbortError" ? "timeout" : e.message) : String(e)}`);
      continue;
    }
    if (env.error) {
      const cause = env.error.cause?.name ?? "";
      if (CONTRACT_CAUSES.has(cause)) throw new NearContractError(errorText(env.error));
      problems.push(`${new URL(url).host}: ${errorText(env.error)}`);
      continue;
    }
    // A view whose contract panicked answers 200 with `result.error` (older nodes).
    const res = env.result as { error?: unknown } | undefined;
    if (res && typeof res === "object" && typeof res.error === "string") throw new NearContractError(res.error);
    return env.result as T;
  }
  throw new NearRpcUnavailable(`NEAR RPC unavailable (${problems.join("; ") || "no endpoints"})`);
}

/** A contract view call with JSON args and a JSON result. */
export async function nearView<T>(
  rpcUrls: readonly string[], contract: string, method: string, args: Record<string, unknown> = {},
  opts: { timeoutMs?: number; finality?: "optimistic" | "final"; blockId?: number } = {},
): Promise<T> {
  const r = await nearRpc<{ result: number[] }>(rpcUrls, "query", {
    request_type: "call_function",
    ...(opts.blockId !== undefined ? { block_id: opts.blockId } : { finality: opts.finality ?? "optimistic" }),
    account_id: contract,
    method_name: method,
    args_base64: jsonToBase64(args),
  }, opts.timeoutMs);
  return decodeResultBytes<T>(r.result);
}

export interface NearAccountView {
  amount: string;
  locked: string;
  storage_usage: number;
  code_hash: string;
}

export function viewAccount(rpcUrls: readonly string[], accountId: string, timeoutMs?: number): Promise<NearAccountView> {
  return nearRpc<NearAccountView>(rpcUrls, "query", { request_type: "view_account", finality: "optimistic", account_id: accountId }, timeoutMs);
}

/** 10^19 yoctoNEAR per byte (the protocol's storage price). */
export const STORAGE_BYTE_COST = 10_000_000_000_000_000_000n;

/** NEAR an account can spend: its balance minus the part its storage pins (beyond `locked`). */
export function availableBalance(a: NearAccountView): bigint {
  const amount = BigInt(a.amount);
  const pinned = BigInt(a.storage_usage) * STORAGE_BYTE_COST;
  const locked = BigInt(a.locked);
  const reserve = pinned > locked ? pinned - locked : 0n;
  return amount > reserve ? amount - reserve : 0n;
}
