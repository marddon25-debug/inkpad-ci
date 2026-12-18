// TronGrid HTTP client (browser and server): per-request timeout, retries with backoff, and a
// token-bucket throttle shared by every caller of the same host.
//
// Measured limits (keyless TronGrid): 3 requests/second per IP, and going over answers HTTP
// 429 "...the query server is suspended for 4s" - every request in that window is refused too.
// So a 429 SUSPENDS the whole bucket for the stated time (+ margin) instead of letting each
// caller retry into the suspension and extend it. No API key is ever sent.
//
// Only addresses ever go into a query string (path segment / event name / paging cursor);
// everything else is a POST body.

export class TronGridError extends Error {
  status?: number;
  code?: string;
  constructor(message: string, opts: { status?: number; code?: string } = {}) {
    super(message);
    this.name = "TronGridError";
    this.status = opts.status;
    this.code = opts.code;
  }
}

export interface GridOptions {
  fullHost: string;
  fetch?: typeof fetch;
  /** Per-attempt timeout (ms). Default 8000. */
  timeoutMs?: number;
  /** Extra attempts after the first on a retryable failure. Default 2. */
  retries?: number;
  /** Bucket refill rate, requests per second. Default 3 (keyless). */
  rps?: number;
  /** Bucket size. Default = rps. */
  burst?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Base backoff (ms), doubled per attempt. Default 400. */
  backoffMs?: number;
  /** Share this bucket (normally one per host; tests pass their own). */
  bucket?: Bucket;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Token bucket with a suspension window. `take()` resolves when a request may go out. */
export class Bucket {
  private tokens: number;
  private last: number;
  private suspendedUntil = 0;
  private chain: Promise<void> = Promise.resolve();
  readonly rate: number;
  readonly cap: number;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;

  constructor(rps = 3, burst = rps, now: () => number = Date.now, sleep: (ms: number) => Promise<void> = defaultSleep) {
    this.rate = rps;
    this.cap = burst;
    this.tokens = burst;
    this.now = now;
    this.sleep = sleep;
    this.last = now();
  }

  /** Stop handing out slots until `ms` from now (a 429's suspension). */
  suspend(ms: number) {
    this.suspendedUntil = Math.max(this.suspendedUntil, this.now() + ms);
    this.tokens = 0;
    this.last = this.now();
  }

  get suspendedFor(): number {
    return Math.max(0, this.suspendedUntil - this.now());
  }

  take(): Promise<void> {
    const next = this.chain.then(() => this.acquire());
    this.chain = next.catch(() => {});
    return next;
  }

  private async acquire(): Promise<void> {
    for (;;) {
      const wait = this.suspendedUntil - this.now();
      if (wait > 0) {
        await this.sleep(wait);
        continue;
      }
      const t = this.now();
      this.tokens = Math.min(this.cap, this.tokens + ((t - this.last) * this.rate) / 1000);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(Math.ceil(((1 - this.tokens) * 1000) / this.rate));
    }
  }
}

/** "…suspended for 4s" -> 4000 + margin; default 4500 ms. */
export function suspensionMs(body: string): number {
  const m = /suspended for (\d+)\s*s/i.exec(body);
  return (m ? Number(m[1]) * 1000 : 4000) + 500;
}

const isRateLimitText = (s: string) => /allowed_rps|rate exceeded|suspended for|too many requests/i.test(s);

export interface TronGrid {
  fullHost: string;
  bucket: Bucket;
  post<T = unknown>(path: string, body: unknown, opts?: { retry?: boolean }): Promise<T>;
  get<T = unknown>(path: string): Promise<T>;
}

export function createGrid(o: GridOptions): TronGrid {
  const fullHost = o.fullHost.replace(/\/+$/, "");
  const f = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const timeoutMs = o.timeoutMs ?? 8000;
  const retries = o.retries ?? 2;
  const sleep = o.sleep ?? defaultSleep;
  const backoff = o.backoffMs ?? 400;
  const bucket = o.bucket ?? new Bucket(o.rps ?? 3, o.burst ?? o.rps ?? 3, o.now ?? Date.now, sleep);

  async function request<T>(method: "GET" | "POST", path: string, body: unknown, retry: boolean): Promise<T> {
    let lastErr: unknown = null;
    const attempts = retry ? retries + 1 : 1;
    for (let i = 0; i < attempts; i++) {
      await bucket.take();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let res: Response;
      let text = "";
      try {
        res = await f(`${fullHost}${path}`, {
          method,
          headers: method === "POST" ? { "content-type": "application/json" } : undefined,
          body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
          signal: ctl.signal,
          cache: "no-store",
        });
        text = await res.text();
      } catch (e) {
        clearTimeout(timer);
        const aborted = ctl.signal.aborted || (e instanceof Error && e.name === "AbortError");
        lastErr = new TronGridError(aborted ? `TronGrid did not answer within ${Math.round(timeoutMs / 1000)}s.` : `TronGrid is unreachable (${e instanceof Error ? e.message : String(e)}).`, { code: aborted ? "TIMEOUT" : "NETWORK" });
        if (i + 1 < attempts) await sleep(backoff * 2 ** i);
        continue;
      }
      clearTimeout(timer);
      if (res.status === 429 || (res.status < 500 && isRateLimitText(text) && !res.ok) || (res.ok && text.length < 400 && isRateLimitText(text) && /"Error"/.test(text))) {
        bucket.suspend(suspensionMs(text));
        lastErr = new TronGridError("TronGrid is rate limiting this connection; retrying shortly.", { status: 429, code: "RATE_LIMIT" });
        continue; // the suspension itself is the wait
      }
      if (res.status >= 500) {
        lastErr = new TronGridError(`TronGrid answered HTTP ${res.status}.`, { status: res.status, code: "SERVER" });
        if (i + 1 < attempts) await sleep(backoff * 2 ** i);
        continue;
      }
      if (!res.ok) throw new TronGridError(`TronGrid refused the request (HTTP ${res.status}): ${text.slice(0, 200)}`, { status: res.status });
      try {
        return (text ? JSON.parse(text) : {}) as T;
      } catch {
        throw new TronGridError(`TronGrid sent an unreadable answer: ${text.slice(0, 120)}`, { status: res.status, code: "PARSE" });
      }
    }
    throw lastErr ?? new TronGridError("TronGrid request failed.");
  }

  return {
    fullHost,
    bucket,
    post: (path, body, opts) => request("POST", path, body, opts?.retry !== false),
    get: (path) => request("GET", path, undefined, true),
  };
}

const grids = new Map<string, TronGrid>();
/** One client (and so one throttle bucket) per host, for the whole page / server process. */
export function gridFor(fullHost: string): TronGrid {
  let g = grids.get(fullHost);
  if (!g) {
    g = createGrid({ fullHost });
    grids.set(fullHost, g);
  }
  return g;
}

/** TronGrid encodes many messages as hex ("524556455254…" = "REVERT…"); decode when it is. */
export function gridMessage(m: unknown): string {
  if (typeof m !== "string" || !m) return "";
  if (/^([0-9a-f]{2})+$/i.test(m)) {
    try {
      const bytes = new Uint8Array(m.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(m.slice(i * 2, i * 2 + 2), 16);
      const s = new TextDecoder().decode(bytes);
      if (/^[\x20-\x7e\n\r\t]+$/.test(s)) return s;
    } catch { /* not text */ }
  }
  return m;
}
