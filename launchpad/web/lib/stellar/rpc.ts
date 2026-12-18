// Soroban JSON-RPC over fetch, for the browser and the server alike. Every attempt has its own
// AbortSignal timeout; transient failures (5xx, 429, "no available server", "latency too high",
// timeouts, non-JSON bodies) are retried across a fallback URL list, and the URL that last
// answered is tried first. Deterministic errors (bad params, an expired cursor) are not retried.
// No SDK import: callers decode XDR themselves (lib/stellar/codec.ts).
import type { StellarConfig } from "../chains";

/** Public endpoints that answered for each network (2026-10); the configured URL goes first. */
export const STELLAR_FALLBACK_RPCS: Record<"testnet" | "mainnet", string[]> = {
  testnet: ["https://soroban-rpc.testnet.stellar.gateway.fm", "https://soroban-testnet.stellar.org"],
  mainnet: ["https://mainnet.sorobanrpc.com", "https://soroban-rpc.mainnet.stellar.gateway.fm", "https://rpc.lightsail.network"],
};

export function rpcUrlsFor(cfg: Pick<StellarConfig, "rpcUrl" | "network">): string[] {
  return [...new Set([cfg.rpcUrl, ...STELLAR_FALLBACK_RPCS[cfg.network]].filter((u) => /^https:\/\//.test(u)))];
}

export class StellarRpcError extends Error {
  code: number | null;
  retryable: boolean;
  constructor(message: string, code: number | null, retryable: boolean) {
    super(message);
    this.name = "StellarRpcError";
    this.code = code;
    this.retryable = retryable;
  }
}

const TRANSIENT = /latency|no available server|unavailable|try again|timed? ?out|timeout|rate limit|too many|overload|busy|bad gateway|gateway/i;

/** True for a JSON-RPC error a different server (or a second try) may well not return. */
export function isTransientRpcMessage(message: string, code?: number | null): boolean {
  if (code === -32601 || code === -32602 || code === -32600 || code === -32700) return TRANSIENT.test(message) && !/must be|invalid|cursor/i.test(message);
  return TRANSIENT.test(message);
}

export interface StellarRpcOptions {
  timeoutMs?: number;
  /** Total attempts across all URLs. */
  attempts?: number;
  fetchImpl?: typeof fetch;
  backoffMs?: number;
}

export class StellarRpc {
  readonly urls: string[];
  private preferred = 0;
  private id = 0;
  private timeoutMs: number;
  private attempts: number;
  private fetchImpl: typeof fetch;
  private backoffMs: number;

  constructor(urls: string[], opts: StellarRpcOptions = {}) {
    if (!urls.length) throw new Error("no Stellar RPC URL");
    this.urls = urls;
    this.timeoutMs = opts.timeoutMs ?? 9_000;
    this.attempts = opts.attempts ?? Math.max(3, urls.length * 2);
    this.fetchImpl = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.backoffMs = opts.backoffMs ?? 400;
  }

  async call<T>(method: string, params: unknown = {}): Promise<T> {
    let last: StellarRpcError | null = null;
    for (let i = 0; i < this.attempts; i++) {
      const idx = (this.preferred + i) % this.urls.length;
      const url = this.urls[idx];
      try {
        const out = await this.once<T>(url, method, params);
        this.preferred = idx;
        return out;
      } catch (e) {
        const err = e instanceof StellarRpcError ? e : new StellarRpcError(String((e as Error)?.message ?? e), null, true);
        if (!err.retryable) throw err;
        last = err;
        // One full lap without an answer: back off before the next.
        if ((i + 1) % this.urls.length === 0 && i + 1 < this.attempts) await sleep(this.backoffMs * (i + 1));
      }
    }
    throw last ?? new StellarRpcError(`${method}: no RPC answered`, null, true);
  }

  private async once<T>(url: string, method: string, params: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
        cache: "no-store",
      });
    } catch (e) {
      const msg = (e as Error)?.name === "TimeoutError" ? `${method}: the Stellar RPC timed out` : `${method}: the Stellar RPC could not be reached`;
      throw new StellarRpcError(msg, null, true);
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new StellarRpcError(`${method}: the Stellar RPC answered HTTP ${res.status}`, res.status, res.status === 429 || res.status >= 500 || TRANSIENT.test(text));
    let body: { result?: T; error?: { code?: number; message?: string } };
    try {
      body = JSON.parse(text);
    } catch {
      throw new StellarRpcError(`${method}: the Stellar RPC answered without JSON`, null, true);
    }
    if (body.error) {
      const msg = String(body.error.message ?? "RPC error");
      throw new StellarRpcError(`${method}: ${msg}`, body.error.code ?? null, isTransientRpcMessage(msg, body.error.code));
    }
    if (body.result === undefined) throw new StellarRpcError(`${method}: empty RPC answer`, null, true);
    return body.result;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const clients = new Map<string, StellarRpc>();
/** One client per chain key (keeps the "last URL that answered" preference). */
export function rpcFor(cfg: Pick<StellarConfig, "key" | "rpcUrl" | "network">): StellarRpc {
  let c = clients.get(cfg.key);
  if (!c) {
    c = new StellarRpc(rpcUrlsFor(cfg));
    clients.set(cfg.key, c);
  }
  return c;
}

// ── raw RPC shapes (only the fields used) ─────────────────────────────────────────────────────
export interface RawEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  txHash: string;
  inSuccessfulContractCall?: boolean;
  topic: string[];
  value: string;
}
export interface RawEventsPage {
  events: RawEvent[];
  cursor?: string;
  latestLedger: number;
  oldestLedger?: number;
  oldestLedgerCloseTime?: string;
  latestLedgerCloseTime?: string;
}
export interface RawLedgerEntry { key: string; xdr: string; lastModifiedLedgerSeq?: number; liveUntilLedgerSeq?: number }
export interface RawGetTransaction {
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  ledger?: number;
  createdAt?: string;
  envelopeXdr?: string;
  resultXdr?: string;
  resultMetaXdr?: string;
  events?: { contractEventsXdr?: string[][] };
  latestLedger?: number;
}
export interface RawSendTransaction { status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR"; hash: string; errorResultXdr?: string; latestLedger?: number }
