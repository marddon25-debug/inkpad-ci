import { NextResponse } from "next/server";
import { irisFetch } from "@/lib/server/iris";
import type { Hex } from "viem";
import { rateLimit } from "@/lib/server/comments";
import { rateLimitShared } from "@/lib/server/sharedRateLimit";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { ARC_DOMAIN, IRIS_API, burnBody, forwardFallbackOpen, forwardPhase, isForwardHook, isTxHash, messageHeader } from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { RelayError, headOf, isNonceUsedOn, laneByDomain, mintTxStateOn, relayMint, relayerAccount, relayerStatus } from "@/lib/server/cctpRelayer";
import { ensureSweeper, irisLookup, isDurable, pendingCompleteAt, reattest, registerPending, sweepOnce } from "@/lib/server/cctpQueue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Same directive as every other route here that talks to an upstream: without it Next files
// these fetches in the Data Cache for a year (see lib/server/client.ts).
export const fetchCache = "force-no-store";
export const maxDuration = 60;

// Server side of the Arc ⇄ EVM USDC bridge. Why a proxy for a keyless public API:
//  • Circle's fee/status endpoints are read here with a bounded timeout and a validated
//    query, so the browser never builds an upstream URL from user input;
//  • the mint status (`usedNonces` on the destination) is read through the KEYED server RPC
//    for Arc, so the provider key is never shipped to a client;
//  • the optional relayer (a server wallet that pays Arc gas for `receiveMessage`) and the
//    auto-finalize queue live behind the same origin checks and rate limits.
// We custody nothing: burns and (by default) mints are signed by the user's own wallet.

ensureSweeper();

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const DOMAINS = new Set([ARC_DOMAIN, ...CCTP_SOURCE_CHAINS.map((c) => c.domain)]);
const isDomain = (d: number) => Number.isInteger(d) && DOMAINS.has(d);
const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => NextResponse.json({ error, ...extra }, { status, headers });
/** Errors this route is allowed to show verbatim carry a status; anything else (an RPC
 *  transport error can embed the keyed provider URL) is replaced by a generic sentence. */
const failFrom = (e: any, generic: string) => (e instanceof RelayError || (typeof e?.status === "number" && e?.safe) ? fail(e.status, e.message) : fail(502, generic));
const tagged = (status: number, message: string) => Object.assign(new Error(message), { status, safe: true });

/** Same-origin check that survives proxies which drop the scheme: compare HOSTS, and accept
 *  the configured public site origin. A request with no Origin header (curl, same-origin GET)
 *  passes - the browser always sends Origin on cross-site POSTs, which is the case that matters. */
function originOk(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let o: URL; try { o = new URL(origin); } catch { return false; }
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  if (o.host === host) return true;
  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  try { if (site && new URL(site).host === o.host) return true; } catch { /* unset or malformed */ }
  return false;
}
function guard(req: Request, bucket: string, perMinute: number): NextResponse | null {
  if (!originOk(req)) return fail(403, "Cross-origin requests are not accepted.");
  if (!rateLimit(`cctp-${bucket}:${callerIp(req)}`, perMinute)) return fail(429, "Too many requests. Retry in a minute.");
  return null;
}
const lanePair = (src: number, dst: number) => {
  if (!isDomain(src) || !isDomain(dst)) return "unsupported chain";
  if (src === dst) return "source and destination must differ";
  if (src !== ARC_DOMAIN && dst !== ARC_DOMAIN) return "one side of the transfer must be Arc";
  return null;
};

// Fees change rarely; one lookup per lane per minute is plenty and keeps a page full of
// re-renders from hammering Circle. `fresh=1` bypasses it for the moment right before a burn.
// Every lookup asks for the Forwarding Service price too (`forward=true`): the rows are the same
// with a `forwardFee` added, so one call serves both kinds of transfer.
// Past the minute a display lookup still answers at once from the last good rows (up to 30 min) while one
// background refresh runs, so the bridge quote never waits on Circle; `fresh=1` always waits for a new answer.
const feeCache = new Map<string, { at: number; rows: unknown }>();
const feeRefreshing = new Set<string>();
async function feesFor(src: number, dst: number, fresh = false): Promise<unknown> {
  const key = `${src}>${dst}`;
  const hit = feeCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.rows;
  if (!fresh && hit && Date.now() - hit.at < 30 * 60_000) {
    if (!feeRefreshing.has(key)) { feeRefreshing.add(key); void feesFor(src, dst, true).catch(() => {}).finally(() => feeRefreshing.delete(key)); }
    return hit.rows;
  }
  const ask = async (forward: boolean) => {
    let r: Response;
    try { r = await irisFetch(`${IRIS_API}/v2/burn/USDC/fees/${src}/${dst}${forward ? "?forward=true" : ""}`, { signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" }, cache: "no-store" }); }
    catch { throw tagged(502, "Circle's fee service is unreachable."); }
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  // Circle refuses the WHOLE lookup when it cannot deliver to the destination - HTTP 400 with
  // {"error":"Destination domain not supported for forwarding"}, measured 2026-09-27 from Arc to
  // Injective, Morph, Pharos, Cronos and Plasma - and its delivery pricing can fail on its own. The
  // protocol fees are all a transfer WITHOUT delivery needs, so any answer but a clean one (a 5xx,
  // a timeout, an unreadable body, any 400) asks again without delivery; those rows carry no
  // `forwardFee`, which the page reads as "not offered". A 429 is not asked twice.
  let answer: { status: number; json: any } | null = null;
  try { answer = await ask(true); } catch { answer = null; }
  if (!answer || (answer.status !== 429 && (answer.status !== 200 || !Array.isArray(answer.json)))) answer = await ask(false);
  const { status, json } = answer;
  if (status !== 200 || !Array.isArray(json)) throw tagged(status === 429 ? 429 : 502, status === 429 ? "Circle is rate limiting fee lookups." : "Circle's fee lookup failed.");
  feeCache.set(key, { at: Date.now(), rows: json });
  return json;
}

/** Circle's view of a burn, plus the destination chain's: minted?, expired?, and (optionally)
 *  what became of a submitted mint tx. Cached briefly so several tabs polling one burn cost one
 *  upstream call. */
export interface StatusPayload {
  status: string; notFound?: boolean; error?: string;
  version: number | null; eventNonce: Hex | null; message: Hex | null; attestation: Hex | null; delayReason: string | null;
  decoded: unknown; sourceDomain: number | null; destinationDomain: number | null; destinationChainId: number | null;
  minted: boolean | null; mintedError?: string;
  /** `dstHead` is the head of the clock `expirationBlock` counts in: Ethereum's on ARB-stack chains. */
  expirationBlock: string | null; dstHead: string | null; expired: boolean | null;
  /** kept for older clients: same as dstHead when the destination is Arc */
  arcHead: string | null;
  arcTxStatus?: "pending" | "success" | "reverted" | "unknown";
  /** The burn asked Circle to deliver it (its hook data opens with `cctp-forward`), and what
   *  Circle says about that delivery. */
  forwarded: boolean; forwardState: string | null; forwardTxHash: Hex | null;
}
const statusCache = new Map<string, { at: number; ttl: number; value: StatusPayload }>();
/** When THIS process first saw each burn attested: where Circle's delivery grace starts for a
 *  finalize whose burn is not in the durable queue. A fresh process starts the clock again, which
 *  only ever makes the relayer wait longer, never race Circle. */
const firstAttested = new Map<string, number>();
function noteAttested(key: string): void {
  if (firstAttested.has(key)) return;
  firstAttested.set(key, Date.now());
  if (firstAttested.size > 4_000) { const oldest = [...firstAttested.entries()].sort((a, b) => a[1] - b[1]).slice(0, 1_000); for (const [k] of oldest) firstAttested.delete(k); }
}
const receiptCache = new Map<string, { at: number; value: "pending" | "success" | "reverted" | "unknown" }>();
// One upstream lookup per burn at a time, however many pollers ask. Without this, every tab and
// every row that misses the cache in the same instant becomes its own call to Circle - which is
// what forces a long TTL, which is what makes an attestation take seconds to show up. Sharing
// the in-flight call is what buys the short TTL below.
const statusInflight = new Map<string, Promise<StatusPayload>>();
/** Bumped whenever a write path invalidates a key. A loader that started BEFORE the bump must
 *  not write its now-stale answer back on top of the invalidation - a `relayMint` that just
 *  minted would otherwise be followed by two more seconds of "attested, not minted". */
const statusGeneration = new Map<string, number>();
function invalidateStatus(key: string): void {
  statusCache.delete(key);
  statusGeneration.set(key, (statusGeneration.get(key) ?? 0) + 1);
  if (statusGeneration.size > 4_000) statusGeneration.clear(); // only ever makes a loader MORE cautious
}
function loadStatusOnce(key: string, load: () => Promise<StatusPayload>): Promise<StatusPayload> {
  const running = statusInflight.get(key);
  if (running) return running;
  const p = load().finally(() => { statusInflight.delete(key); });
  statusInflight.set(key, p);
  return p;
}
/** `fresh` is for the WRITE paths (finalize, reattest). They spend gas on what they read, so
 *  they take neither the cache nor a poller's in-flight call: sharing the latter meant one
 *  background poll hitting Circle's rate limit failed the user's mint without it ever asking
 *  for itself. */
async function statusFor(src: number, tx: string, arcTx?: string, fresh = false): Promise<StatusPayload> {
  const key = `${src}:${tx.toLowerCase()}`;
  const hit = fresh ? undefined : statusCache.get(key);
  const load = async () => {
    const look = await irisLookup(src, tx);
    const empty = { version: null, eventNonce: null, message: null, attestation: null, delayReason: null, decoded: null, sourceDomain: null, destinationDomain: null, destinationChainId: null, minted: null, expirationBlock: null, dstHead: null, arcHead: null, expired: null, forwarded: false, forwardState: null, forwardTxHash: null } as const;
    if (look.error) throw tagged(look.status === 429 ? 429 : 502, look.error);
    let value: StatusPayload;
    if (look.notFound || !look.msg) value = { status: "unknown", notFound: true, ...empty };
    else {
      const m = look.msg;
      let sourceDomain: number | null = m.decoded?.sourceDomain ?? null;
      let destinationDomain: number | null = m.decoded?.destinationDomain ?? null;
      let expirationBlock: string | null = m.decoded?.expirationBlock ?? null;
      // The signed message is the authority on whether delivery was requested; Circle's decode is
      // the fallback while the message is still "0x" (not attested yet).
      let forwarded = isForwardHook(m.decoded?.hookData);
      if (m.message) { try { const h = messageHeader(m.message); const b = burnBody(m.message); sourceDomain = h.sourceDomain; destinationDomain = h.destinationDomain; expirationBlock = b.expirationBlock.toString(); forwarded = isForwardHook(b.hookData); } catch { /* keep Circle's decode */ } }
      const dstLane = destinationDomain != null ? laneByDomain(destinationDomain) : undefined;
      if (m.status === "complete") noteAttested(key);
      let minted: boolean | null = null, mintedError: string | undefined, head: string | null = null, expired: boolean | null = null;
      if (m.status === "complete" && m.eventNonce && dstLane) {
        // Read apart: whether it is minted does not depend on the head, and a head that could not
        // be read (an ARB-stack block without l1BlockNumber) must not hide a mint that happened.
        const [used, h] = await Promise.allSettled([isNonceUsedOn(dstLane.id, m.eventNonce), headOf(dstLane.id)]);
        if (used.status === "fulfilled") minted = used.value; else mintedError = `${dstLane.name} unreadable right now`;
        if (h.status === "fulfilled") { head = h.value.toString(); expired = expirationBlock && expirationBlock !== "0" ? h.value >= BigInt(expirationBlock) : false; }
        else expired = expirationBlock && expirationBlock !== "0" ? null : false; // a standard message never expires
      }
      value = { status: m.status, version: m.version, eventNonce: m.eventNonce, message: m.message, attestation: m.attestation, delayReason: m.delayReason, decoded: m.decoded, sourceDomain, destinationDomain, destinationChainId: dstLane?.id ?? null, minted, mintedError, expirationBlock, dstHead: head, arcHead: dstLane?.domain === ARC_DOMAIN ? head : null, expired, forwarded, forwardState: forwarded ? m.forwardState : null, forwardTxHash: forwarded ? m.forwardTxHash : null };
    }
    // A minted transfer is immutable. Everything else is held only as long as a poller would
    // wait anyway: a burn still gathering confirmations is the one state where a stale second
    // is a second the user watches a spinner for, so it gets the shortest TTL.
    // Only cache if nothing invalidated this key while the lookup was in the air.
    if ((statusGeneration.get(key) ?? 0) === gen) {
      // Minted is final, but Circle's delivery report lags the mint by seconds: until it names its
      // mint, a forwarded transfer is re-read soon, or its row would be labelled from a stale answer.
      const reportPending = value.forwarded && forwardPhase(value.forwardState) !== "delivered" && !value.forwardTxHash;
      statusCache.set(key, { at: Date.now(), ttl: value.minted ? (reportPending ? 3_000 : 10 * 60_000) : value.status === "complete" ? 2_000 : 1_500, value });
      if (statusCache.size > 2_000) { const oldest = [...statusCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 500); for (const [k] of oldest) statusCache.delete(k); }
    }
    return value;
  };
  const gen = statusGeneration.get(key) ?? 0;
  const value: StatusPayload = hit && Date.now() - hit.at < hit.ttl ? hit.value : fresh ? await load() : await loadStatusOnce(key, load);
  if (arcTx && isTxHash(arcTx) && value.minted === false && value.destinationChainId) {
    const rk = `${value.destinationChainId}:${arcTx.toLowerCase()}`;
    const rh = receiptCache.get(rk);
    if (rh && Date.now() - rh.at < 3_000) return { ...value, arcTxStatus: rh.value };
    // Only stamp on a MISS. Re-stamping on every hit renewed the TTL faster than it expired -
    // a row polling at 2 s against a 3 s window never let the entry age out - so the receipt
    // was read exactly once, ever, and a mint that later reverted kept reporting "pending"
    // while the UI told the user not to send another. `receiptStatusOn` reports any error as
    // "pending" too, so one RPC hiccup was enough to freeze it for good.
    const st = await mintTxStateOn(value.destinationChainId, arcTx as Hex);
    receiptCache.set(rk, { at: Date.now(), value: st });
    // `arcTx` is caller-supplied and only shape-checked, so this map takes whatever it is given:
    // bound it the same way statusCache is bounded rather than growing for the lifetime of the
    // process.
    if (receiptCache.size > 2_000) { const oldest = [...receiptCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 500); for (const [k] of oldest) receiptCache.delete(k); }
    return { ...value, arcTxStatus: st };
  }
  return value;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "";
  try {
    if (action === "fees") {
      const blocked = guard(req, "fees", 60); if (blocked) return blocked;
      const src = Number(url.searchParams.get("src"));
      const dst = Number(url.searchParams.get("dst") ?? ARC_DOMAIN);
      const bad = lanePair(src, dst); if (bad) return fail(400, bad);
      return NextResponse.json({ rows: await feesFor(src, dst, url.searchParams.get("fresh") === "1") }, { headers });
    }
    if (action === "status") {
      const blocked = guard(req, "status", 240); if (blocked) return blocked;
      const src = Number(url.searchParams.get("src"));
      const tx = String(url.searchParams.get("tx") || "");
      const arcTx = url.searchParams.get("arcTx") || undefined;
      if (!isDomain(src)) return fail(400, "unsupported source domain");
      if (!isTxHash(tx)) return fail(400, "bad transaction hash");
      return NextResponse.json(await statusFor(src, tx, arcTx), { headers });
    }
    if (action === "relayer") {
      const blocked = guard(req, "relayer", 60); if (blocked) return blocked;
      const s = await relayerStatus();
      return NextResponse.json({ enabled: s.enabled, funded: s.funded ?? null, guards: s.guards ?? null, sweeper: s.sweeper, queue: isDurable(), reason: s.reason ?? null }, { headers });
    }
    if (action === "sweep") {
      // Cron entry point (Vercel sends `Authorization: Bearer $CRON_SECRET`). Required everywhere
      // except a non-production dev server, where the in-process sweeper already runs and a
      // manual hit only helps debugging.
      const blocked = guard(req, "sweep", 4); if (blocked) return blocked;
      const secret = (process.env.CRON_SECRET ?? "").trim();
      const authed = !!secret && req.headers.get("authorization") === `Bearer ${secret}`;
      if (!authed && process.env.NODE_ENV === "production") return fail(403, "Not allowed.");
      return NextResponse.json(await sweepOnce(), { headers });
    }
    return fail(400, "unknown action");
  } catch (e: any) {
    return failFrom(e, "The bridge server could not complete that lookup. Retry in a moment.");
  }
}

export async function POST(req: Request) {
  const action = new URL(req.url).searchParams.get("action") || "";
  if (!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) return fail(415, "Use application/json.");
  const body = await readJsonCapped(req, 4096).catch(() => null);
  const src = Number(body?.src); const dst = Number(body?.dst ?? ARC_DOMAIN); const tx = String(body?.tx || "");
  try {
    if (action === "register") {
      const blocked = guard(req, "register", 30); if (blocked) return blocked;
      const bad = lanePair(src, dst); if (bad) return fail(400, bad);
      if (!isTxHash(tx)) return fail(400, "bad transaction hash");
      const r = await registerPending(src, dst, tx as Hex);
      return NextResponse.json({ ...r, relayer: dst === ARC_DOMAIN && !!relayerAccount() }, { headers });
    }
    if (action === "finalize") {
      // The relayer spends real gas: a tighter budget than the read endpoints, and the cheap
      // "is there even a relayer" check comes before any upstream work.
      const blocked = guard(req, "finalize", 10); if (blocked) return blocked;
      // ...and the same budget held across both machines (a per-process limit is really 2x on two machines).
      if (!(await rateLimitShared(`cctp-finalize-x:${callerIp(req)}`, 10))) return fail(429, "Too many requests. Retry in a minute.");
      if (!relayerAccount()) return fail(503, "No relayer is configured on this server. Finalize from your wallet.");
      if (!isDomain(src)) return fail(400, "unsupported source domain");
      if (!isTxHash(tx)) return fail(400, "bad transaction hash");
      const s = await statusFor(src, tx, undefined, true);
      if (s.status !== "complete" || !s.message || !s.attestation) return fail(409, "Circle has not attested this burn yet.", { status: s.status, delayReason: s.delayReason ?? null });
      if (s.destinationDomain !== ARC_DOMAIN) return fail(400, "The relayer only mints on Arc. Finalize this transfer from your wallet on the destination chain.");
      if (s.minted) return NextResponse.json({ alreadyMinted: true }, { headers });
      if (s.expired) return fail(409, "This fast transfer's attestation has expired on Arc. Re-attest it first.", { expired: true });
      // A burn that asked Circle to deliver it is Circle's to mint until Circle says it will not or
      // its grace is up - held here too, not only in the browser and the sweeper: racing Circle only
      // spends the relayer's gas (its mint reverts) or mints a delivery the user already paid for.
      if (s.forwarded) {
        const since = (await pendingCompleteAt(src, tx)) ?? firstAttested.get(`${src}:${tx.toLowerCase()}`);
        if (!forwardFallbackOpen(s.forwardState, since, Date.now())) return fail(409, "Circle is delivering this transfer. The relayer steps in only if Circle says it will not, or once its grace period is over.", { circleTurn: true });
      }
      const r = await relayMint(s.message, s.attestation);
      invalidateStatus(`${src}:${tx.toLowerCase()}`);
      return NextResponse.json(r, { headers });
    }
    if (action === "reattest") {
      const blocked = guard(req, "reattest", 6); if (blocked) return blocked;
      if (!isDomain(src)) return fail(400, "unsupported source domain");
      if (!isTxHash(tx)) return fail(400, "bad transaction hash");
      const s = await statusFor(src, tx, undefined, true);
      if (s.status !== "complete" || !s.eventNonce) return fail(409, "Circle has not attested this burn yet.");
      if (s.minted) return NextResponse.json({ alreadyMinted: true }, { headers });
      if (s.expired !== true) return fail(409, "This transfer has not expired; no re-attestation is needed.");
      const r = await reattest(s.eventNonce);
      invalidateStatus(`${src}:${tx.toLowerCase()}`);
      return r.ok ? NextResponse.json({ requested: true, message: r.message }, { headers }) : fail(502, `Re-attestation failed: ${r.message}`);
    }
    return fail(400, "unknown action");
  } catch (e: any) {
    return failFrom(e, "The bridge server hit an error. Retry in a moment.");
  }
}
