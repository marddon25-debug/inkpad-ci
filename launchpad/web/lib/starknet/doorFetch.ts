// The bundle desk's transport to the site's Starknet RPC door (/api/starknet/rpc), pass 2 (2026-12-11).
// Owner report: "sometimes the bundle is stuck, cannot read and fail". starknet.js's default fetch has NO timeout and NO
// retry: a door 429 ("slow down", per-visitor 600/min, 60 heavy/min, 240 sends/min) or 503 ("busy - try again" when the
// visitor's lane queue is full; "couldn't reach Starknet" when every upstream is throttled) threw at once and the wallet
// was marked failed, and a stalled connection hung the run forever. This transport:
//   - READS: every attempt bounded by a timeout; 429 / 502 / 503 / 504 / network errors / timeouts retried with
//     exponential backoff + jitter (Retry-After honoured), a bounded number of times, then the last answer is returned
//     (starknet.js turns it into a clear per-wallet error).
//   - SENDS (starknet_addInvokeTransaction / starknet_addDeployAccountTransaction): retried ONLY when the door refused it
//     BEFORE relaying (HTTP 429 from the rate limiter, or 503 with code -32005 "busy - try again"): that transaction
//     reached no node. A timeout, a dropped connection or any other 5xx MAY have reached a node: never re-sent from here;
//     it throws SendUnknownError and the caller checks the transaction by its hash (known before sending) and the nonce.
// Pure: fetch, sleep and randomness are injectable (scripts/starknet-bundle-door.test.mjs).

export const SEND_METHODS = new Set(["starknet_addInvokeTransaction", "starknet_addDeployAccountTransaction", "starknet_addDeclareTransaction"]);
export const DOOR_TIMEOUT_MS = { read: 15_000, estimate: 30_000, send: 30_000 } as const;
export const DOOR_READ_TRIES = 5;
export const DOOR_SEND_TRIES = 5;

export class SendUnknownError extends Error {
  readonly unknown = true;
  constructor(why: string) { super(`${SEND_UNKNOWN_TEXT} (${why}): checking it by its hash, never sending it twice`); }
}
export const SEND_UNKNOWN_TEXT = "the send's status is unknown";
/** starknet.js re-throws transport errors as a plain Error with the same message (the class is lost): match both. */
export const isSendUnknown = (e: unknown): boolean => !!(e as { unknown?: boolean } | null)?.unknown || String((e as Error)?.message ?? e).includes(SEND_UNKNOWN_TEXT);

/** Backoff for attempt `k` (0-based): 400 ms · 2^k, capped at 8 s, ±50% jitter; a Retry-After (seconds) is a floor. */
export function backoffMs(k: number, rand: () => number = Math.random, retryAfterS?: number): number {
  const base = Math.min(8_000, 400 * 2 ** k);
  const j = Math.round(base * (0.5 + rand()));
  const ra = retryAfterS && Number.isFinite(retryAfterS) && retryAfterS > 0 ? Math.min(retryAfterS, 30) * 1000 : 0;
  return Math.max(j, ra);
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** What one body asks for (the door relays no batches, so one method per body). */
export function methodOf(body: unknown): string {
  try { const j = JSON.parse(String(body ?? "")); return typeof j?.method === "string" ? j.method : ""; } catch { return ""; }
}

/** Was this response a refusal BEFORE the door relayed anything (safe to send the same signed transaction again)? */
export async function refusedBeforeRelay(r: Response): Promise<boolean> {
  if (r.status === 429) return true; // the per-visitor rate limiter answers before the relay
  if (r.status !== 503) return false;
  try { const j = await r.clone().json(); return j?.error?.code === -32005 || /busy - try again/.test(String(j?.error?.message ?? "")); } catch { return false; }
}

const retryableRead = (s: number) => s === 429 || s === 502 || s === 503 || s === 504;

export function makeDoorFetch(o: { fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void>; rand?: () => number; timeouts?: Partial<typeof DOOR_TIMEOUT_MS>; readTries?: number; sendTries?: number; onRetry?: (method: string, why: string) => void } = {}) {
  const f: FetchLike = o.fetchImpl ?? ((u, i) => fetch(u, i));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rand = o.rand ?? Math.random;
  const t = { ...DOOR_TIMEOUT_MS, ...(o.timeouts ?? {}) };
  const readTries = o.readTries ?? DOOR_READ_TRIES, sendTries = o.sendTries ?? DOOR_SEND_TRIES;
  return async function doorFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = String(input instanceof Request ? input.url : input);
    const method = methodOf(init.body);
    const send = SEND_METHODS.has(method);
    const tries = send ? sendTries : readTries;
    const ms = send ? t.send : method === "starknet_estimateFee" || method === "starknet_simulateTransactions" ? t.estimate : t.read;
    for (let k = 0; ; k++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), ms);
      let r: Response;
      try {
        r = await f(url, { ...init, signal: ctl.signal });
      } catch (e) {
        clearTimeout(timer);
        const why = ctl.signal.aborted ? `no answer in ${Math.round(ms / 1000)} s` : "connection dropped";
        // a send that may have reached a node is never sent again from here
        if (send) throw new SendUnknownError(why);
        if (k + 1 >= tries) throw new Error(`couldn't read Starknet: ${why} (tried ${tries} times)`);
        o.onRetry?.(method, why);
        await sleep(backoffMs(k, rand));
        continue;
      }
      clearTimeout(timer);
      if (send) {
        if (r.ok) return r;
        if (await refusedBeforeRelay(r)) {
          if (k + 1 >= tries) return r; // still refused at the door: nothing was relayed; the caller marks it failed
          o.onRetry?.(method, `door refused (${r.status})`);
          await sleep(backoffMs(k, rand, Number(r.headers.get("retry-after"))));
          continue;
        }
        if (r.status >= 500) throw new SendUnknownError(`the relay answered ${r.status}`);
        return r;
      }
      if (!retryableRead(r.status) || k + 1 >= tries) return r;
      o.onRetry?.(method, `HTTP ${r.status}`);
      await sleep(backoffMs(k, rand, Number(r.headers.get("retry-after"))));
    }
  };
}
