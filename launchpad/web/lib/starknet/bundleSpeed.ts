// STARKPad bundle desk speed + reliability, pass 3 (2026-12-12, owner: "improve bundles speed and execution").
// Pure helpers (no network, no wallet libs) used by lib/client/bundle/starknetAdapter.ts and lib/client/starknetTx.ts,
// tested in scripts/starknet-bundle-speed.test.mjs:
//   - rpcErrorText / failedTxIndex / isNonceError: read a starknet.js RpcError by its node answer only. Its .message also
//     carries the whole request (which has a "nonce" key), so /nonce/ on the message matched EVERY refused estimate.
//   - estimateIsolating: one bulk estimate; when the node names the transaction it refused (transaction_index), that one
//     is estimated alone and the rest go in bulk again, instead of the whole chunk falling back to one call per wallet.
//   - sendLeg: one wallet's send, never two transactions for one click: re-sent only when the door refused it before
//     relaying, or once with a fresh nonce when the node rejected it for a nonce another transaction already used.
//   - nextPollDelay: the receipt poll's schedule (fast while sends are fresh, timed from the tick's start, 429 backoff).
//   - roundTrips: the before/after timing model of a run, from the code paths.

/** The node's own answer inside a starknet.js error (code, message, data), without the echoed request. */
export function rpcErrorText(e: unknown): string {
  const b = (e as { baseError?: { code?: unknown; message?: unknown; data?: unknown } } | null)?.baseError;
  if (b && typeof b === "object") {
    let d = "";
    try { d = typeof b.data === "string" ? b.data : b.data === undefined ? "" : JSON.stringify(b.data); } catch { d = String(b.data); }
    return `${String(b.code ?? "")}: ${String(b.message ?? "")}${d ? `: ${d}` : ""}`;
  }
  const m = String((e as Error)?.message ?? e ?? "");
  // a re-thrown RpcError keeps only the text: drop the "RPC: <method> with params {...}" echo, keep the answer after it
  const cut = m.lastIndexOf("\n");
  return /^RPC: /.test(m) && cut > 0 ? m.slice(cut + 1).trim() : m;
}

/** The index of the transaction a bulk estimate / simulation refused (Starknet RPC error 41 data), or null. */
export function failedTxIndex(e: unknown): number | null {
  const d = (e as { baseError?: { data?: unknown } } | null)?.baseError?.data as { transaction_index?: unknown } | undefined;
  const v = d && typeof d === "object" ? d.transaction_index : undefined;
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v;
  const m = /"transaction_index"\s*:\s*(\d+)/.exec(rpcErrorText(e));
  return m ? Number(m[1]) : null;
}

/** The node rejected the transaction for its nonce (RPC 52, or a validation / estimate error that says so). */
export function isNonceError(e: unknown): boolean {
  const code = (e as { baseError?: { code?: unknown } } | null)?.baseError?.code;
  if (code === 52) return true;
  return /\b52: |invalid transaction nonce|nonce (?:is )?too (?:low|old)|account nonce|InvalidNonce|nonce mismatch/i.test(rpcErrorText(e));
}

/** Runs `f` over `xs` with at most `n` in flight, keeping order. */
export async function lanes<T, R>(xs: readonly T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(0, Math.min(n, xs.length)) }, async () => { while (next < xs.length) { const i = next++; out[i] = await f(xs[i], i); } }));
  return out;
}

/** One chunk's estimates: `bulk` of all items; when it throws naming the refused transaction, that item gets `single` (its
 *  own error, or its own nonce resync) and the others go in bulk again, at most `rounds` times; anything left (no index in
 *  the error, or rounds used up) gets `single`, `singleLanes` at a time. Estimates send nothing: every retry is safe. */
export async function estimateIsolating<I, E>(items: readonly I[], o: { bulk: (xs: I[]) => Promise<E[]>; single: (x: I) => Promise<E | Error>; rounds?: number; singleLanes?: number }): Promise<(E | Error)[]> {
  const out = new Array<E | Error>(items.length);
  let left = items.map((_, i) => i);
  const rounds = o.rounds ?? 3;
  for (let r = 0; r <= rounds && left.length >= 2; r++) {
    try {
      const est = await o.bulk(left.map((i) => items[i]));
      if (!Array.isArray(est) || est.length !== left.length) throw new Error("bulk estimate shape");
      est.forEach((e, k) => { out[left[k]] = e; });
      return out;
    } catch (e) {
      const k = failedTxIndex(e);
      if (k === null || k >= left.length || r === rounds) break;
      const bad = left[k];
      out[bad] = await o.single(items[bad]);
      left = left.filter((i) => i !== bad);
    }
  }
  await lanes(left, o.singleLanes ?? 6, async (i) => { out[i] = await o.single(items[i]); });
  return out;
}

export type SendOutcome = { ok: true; hash: string; lost: boolean; nonce: bigint; resynced: boolean } | { ok: false; error: unknown; nonceStale: boolean };

/** One wallet's send for one click. `send(nonce)` signs and sends at that nonce; `signedHash()` is the hash it signed
 *  (known before the answer). Never two transactions for one click:
 *    - the door refused it BEFORE relaying (429 / -32005): it reached no node, the same transaction is sent again;
 *    - the answer was lost after it may have reached a node: NOT sent again, its signed hash is checked instead;
 *    - the node rejected its nonce (RPC 52): it was not admitted, so it cannot land. The chain's nonce is read once; when
 *      it moved PAST this one (another transaction used it), the trade is signed once more at the fresh nonce (minimum and
 *      gas limits unchanged), never more than once per click. A chain nonce at or below this one: not re-sent;
 *    - anything else may have reached a node: not sent again. */
export async function sendLeg(o: {
  nonce: bigint;
  send: (nonce: bigint) => Promise<string>;
  signedHash: () => string;
  refusedAtDoor: (e: unknown) => boolean;
  isUnknown: (e: unknown) => boolean;
  chainNonce: () => Promise<bigint | null>;
  wait: (ms: number) => Promise<unknown>;
  doorRetries?: number;
}): Promise<SendOutcome> {
  let nonce = o.nonce, resynced = false;
  const doorRetries = o.doorRetries ?? 4;
  for (let attempt = 0; ; attempt++) {
    try {
      const hash = await o.send(nonce);
      return { ok: true, hash, lost: false, nonce, resynced };
    } catch (e) {
      const h = o.signedHash();
      if (o.isUnknown(e) && h) return { ok: true, hash: "0x" + BigInt(h).toString(16), lost: true, nonce, resynced };
      if (o.refusedAtDoor(e) && attempt < doorRetries) { await o.wait(1_500 * (attempt + 1)); continue; }
      if (isNonceError(e)) {
        if (!resynced) {
          resynced = true;
          const fresh = await o.chainNonce().catch(() => null);
          if (fresh !== null && fresh > nonce) { nonce = fresh; continue; }
        }
        return { ok: false, error: e, nonceStale: true };
      }
      return { ok: false, error: e, nonceStale: false };
    }
  }
}

/** The receipt poll's next wait (ms), timed from the START of the tick that just ran: `fastMs` while any transaction was
 *  added in the last `freshMs` (pre-confirmed receipts usually come within 1-3 s of the send), else `everyMs`; a 429's
 *  Retry-After is a floor. The tx route allows 120 polls a minute per visitor: this stays near 70 at most. */
export function nextPollDelay(o: { tickMs: number; sinceLastAddMs: number; everyMs: number; fastMs?: number; freshMs?: number; retryAfterMs?: number }): number {
  const fast = o.fastMs ?? 400, fresh = o.freshMs ?? 3_000;
  const gap = o.sinceLastAddMs < fresh ? Math.min(fast, o.everyMs) : o.everyMs;
  const d = Math.max(0, gap - Math.max(0, o.tickMs));
  return Math.max(d, o.retryAfterMs ?? 0);
}

// ── timing model (sequential round trips from click to last receipt, N wallets, accounts already deployed) ──────────
// door rounds: browser -> /api/starknet/rpc, which relays at most RPC_PROXY_PER_IP.read (6) reads and .broadcast (8)
// sends of one visitor at a time. c = browser<->server, u = server<->node, s = a send's node time, T = one receipt poll.
export const SPEED_ASSUME = { c: 0.15, u: 0.15, s: 0.3, quote: 1.0, plan: 2.5, estimate: 0.8, land: 2.0 } as const;
export type SpeedPhase = { name: string; rounds: number; seconds: number };
export function roundTrips(n: number, o: { pass: "before" | "after"; freshTab: boolean; template?: boolean; a?: typeof SPEED_ASSUME }): { phases: SpeedPhase[]; rounds: number; seconds: number } {
  const a = o.a ?? SPEED_ASSUME, before = o.pass === "before";
  const doorRead = (k: number) => ({ rounds: Math.ceil(k / 6), seconds: k ? a.c + Math.ceil(k / 6) * a.u : 0 });
  const ph: SpeedPhase[] = [];
  // 0b: before, the deploy check read every wallet's class hash on a fresh tab, and step 3 read every nonce again;
  // after, one nonce read per wallet (which is the deploy check) before the balances, and step 3 uses it
  if (o.freshTab) ph.push({ name: before ? "deploy check (class hash per wallet)" : "nonce per wallet (doubles as deploy check)", ...doorRead(n) });
  ph.push({ name: "balances (one aggregate per 50)", rounds: 1, seconds: a.c + a.u });
  ph.push(o.template !== false ? { name: "pool quotes (one request)", rounds: 1, seconds: a.c + a.quote } : { name: "plans (50 per request, 2 at once)", rounds: Math.ceil(n / 100), seconds: a.c + Math.ceil(n / 100) * a.plan });
  if (o.freshTab && before) ph.push({ name: "nonce per wallet", ...doorRead(n) });
  ph.push({ name: "bulk estimates (25 per call, 3 at once)", rounds: Math.ceil(n / 75), seconds: a.c + Math.ceil(n / 75) * a.estimate });
  // sends: before, 8 browser lanes = the door's 8, so every send pays c + s; after, 16 browser lanes keep the door's 8
  // relay places full while the next 8 travel, so each round pays s only
  const sendRounds = Math.ceil(n / 8);
  ph.push({ name: before ? "sends (8 lanes)" : "sends (16 lanes into the door's 8)", rounds: sendRounds, seconds: before ? sendRounds * (a.c + a.s) : a.c + sendRounds * a.s });
  // last receipt: it lands `land` s after its send; seen at the next poll. Before: polls 900 ms after the previous poll
  // ENDED (a 100-wallet poll takes ceil(n/16) node reads); after: from its start, 400 ms while sends are fresh
  const T = a.c + Math.ceil(n / 16) * a.u;
  const cycle = before ? 0.9 + T : Math.max(T, a.land < 3 ? 0.4 : 0.9);
  ph.push({ name: "last receipt seen", rounds: 1, seconds: a.land + cycle / 2 + T });
  const rounds = ph.reduce((x, p) => x + p.rounds, 0), seconds = ph.reduce((x, p) => x + p.seconds, 0);
  return { phases: ph, rounds, seconds: Math.round(seconds * 10) / 10 };
}
