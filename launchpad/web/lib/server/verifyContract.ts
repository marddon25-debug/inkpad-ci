import "server-only";
import fs from "node:fs";
import path from "node:path";
import { getAddress, keccak256, toBytes, type Address } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { kvLoad, kvMutate } from "./kv";
import { launchpadAbi } from "../generated/launchpad.abi";
import { padAbiForClient } from "../padShape";

// Source verification for launched tokens via Sourcify - keyless, so it works on every
// chain we deploy to without an explorer API account. Sourcify RECOMPILES from the solc
// metadata + the exact sources, which is why we ship the Foundry build artifact rather
// than a flattened blob.
//
// API version matters here: Sourcify's v1 endpoints (including check-all-by-addresses)
// entered a scheduled brownout on 2026-07-07 and answer 503 until they are removed, so v2
// is the primary path and v1 is only a last-resort fallback for the read-only check.
const SOURCIFY = (process.env.SOURCIFY_SERVER?.trim() || "https://sourcify.dev/server").replace(/\/+$/, "");
const HTTP_TIMEOUT = 8000;
const MAX_DETAIL = 240; // Sourcify error payloads can carry whole bytecodes - never echo those

export type VerifyStatus = "verified" | "already" | "failed";

export interface VerifyResult {
  status: VerifyStatus;
  detail: string;
  match?: string | null; // "exact_match" | "match" | null
  url?: string;
  at?: number;
  /** Submitted successfully but Sourcify was still recompiling when our budget ran out. */
  pending?: boolean;
}

export interface VerifyCheck {
  verified: boolean;
  match: string | null;
  /** Sourcify does not index this chain, so verification can never succeed here. */
  unsupported: boolean;
  /** False when Sourcify itself is unreachable - distinct from "not verified". */
  available: boolean;
  detail: string;
}

const clamp = (s: unknown, n = MAX_DETAIL) => String(s ?? "").slice(0, n);
/** viem's InvalidAddressError carries no status, so an unchecked one surfaces as a 500. */
const parseAddr = (a: string): Address => {
  try {
    return getAddress(a) as Address;
  } catch {
    throw bad("a valid contract address is required");
  }
};
const uiUrl = (addr: string) => `https://sourcify.dev/#/lookup/${addr}`;
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

async function getJson(r: Response): Promise<any> {
  try {
    return await r.json();
  } catch {
    return null; // Sourcify answers HTML on some gateway errors
  }
}

// ---- build artifact (lazy + cached) ----

const ART_REL = path.join("out", "LaunchToken.sol", "LaunchToken.json");
const MAX_SOURCE_BYTES = 4 * 1024 * 1024; // a malformed artifact must not be able to eat the heap
const ART_RETRY = 300_000; // a redeploy can make a missing artifact appear, so don't fail forever

interface Artifact {
  metadata: Record<string, unknown>;
  sources: Record<string, string>;
  runtimeLen: number; // hex chars incl "0x", to compare against eth_getCode before submitting
}

let artCache: Artifact | null = null;
let artFail = { at: 0, msg: "" };

/** Foundry root holding out/ and the sources. Outside web/, so it can be absent on Vercel. */
function contractsRoot(): string {
  const cwd = process.cwd();
  const cands = [
    process.env.LAUNCHPAD_CONTRACTS_DIR?.trim(),
    path.join(cwd, "..", "contracts"),
    path.join(cwd, "contracts"),
    path.join(cwd, "..", "..", "contracts"),
  ].filter(Boolean) as string[];
  for (const c of cands) if (fs.existsSync(path.join(c, ART_REL))) return c;
  throw bad("The LaunchToken build artifact is not bundled with this deployment - set LAUNCHPAD_CONTRACTS_DIR.", 503);
}

/**
 * LAUNCHPAD_TOKEN_ARTIFACT pins a known-good LaunchToken.json for a deployment that does not
 * ship the contracts tree, or one whose `out/` may be stale.
 *
 * IT IS NO LONGER A DEFENCE AGAINST THE v4 PROFILE, and the comment that said it was is worth
 * correcting rather than deleting: `[profile.v4]` writes `out-v4/` now, so a v4 build cannot
 * touch `out/` at all. It was never a defence for THIS file either - `LaunchToken.sol` is
 * compiled under three compiler profiles at once under `v4`, so Foundry writes
 * `LaunchToken.0.8.26.json` and friends and leaves the plain `LaunchToken.json` alone.
 * Measured: a v4 build changed 71 of the 92 shared artifacts, and this was not one of them.
 */
function artifactPath(root: string): string {
  const pinned = process.env.LAUNCHPAD_TOKEN_ARTIFACT?.trim();
  return pinned && fs.existsSync(pinned) ? pinned : path.join(root, ART_REL);
}

/**
 * Read LaunchToken.json + every source it references, once. The artifact is ~86KB and the
 * sources ~31KB; re-reading and re-parsing them per request would be pure waste.
 */
function loadArtifact(): Artifact {
  if (artCache) return artCache;
  if (artFail.at && Date.now() - artFail.at < ART_RETRY) throw bad(artFail.msg, 503);
  try {
    const root = contractsRoot();
    const raw = JSON.parse(fs.readFileSync(artifactPath(root), "utf8"));
    // rawMetadata is the literal solc output; parsing it preserves key order, which is what
    // the metadata hash embedded in the bytecode was computed over (exact vs partial match).
    const metadata = raw.rawMetadata ? JSON.parse(raw.rawMetadata) : raw.metadata;
    const declared = metadata?.sources as Record<string, { keccak256?: string }> | undefined;
    if (!declared || !Object.keys(declared).length) throw bad("build artifact has no source list", 503);

    const sources: Record<string, string> = {};
    let total = 0;
    for (const [rel, meta] of Object.entries(declared)) {
      // The keys come from our own artifact, but a path that escapes the Foundry root would
      // turn a stale build into an arbitrary file read.
      // The verifier is an optional operator feature in hosted builds. Keep Turbopack from
      // tracing the entire app while following a runtime-selected Foundry source path.
      const abs = path.resolve(/* turbopackIgnore: true */ root, rel);
      if (!abs.startsWith(path.resolve(/* turbopackIgnore: true */ root) + path.sep)) throw bad(`source path escapes the contracts root: ${rel}`, 503);
      const content = fs.readFileSync(/* turbopackIgnore: true */ abs, "utf8");
      total += Buffer.byteLength(content);
      if (total > MAX_SOURCE_BYTES) throw bad("build artifact sources are implausibly large", 503);
      // A source edited after the last `forge build` recompiles to different bytecode, so
      // Sourcify would reject it. Catch it here where the message can actually say why.
      if (meta?.keccak256 && keccak256(toBytes(content)) !== meta.keccak256) {
        throw bad(`${rel} does not match the build artifact - re-run forge build`, 503);
      }
      sources[rel] = content;
    }
    artCache = { metadata, sources, runtimeLen: String(raw?.deployedBytecode?.object ?? "").length };
    return artCache;
  } catch (e: any) {
    artFail = { at: Date.now(), msg: clamp(e?.message ?? "could not load the build artifact") };
    throw Object.assign(new Error(artFail.msg), { status: 503 });
  }
}

// ---- outcome store (durable, bounded) ----

const STORE_KEY = "sourcify-verify";
const MAX_RECS = 400; // rule: bounded. Oldest outcomes are evicted, they only save a round trip.
const SOFT_COOLDOWN = 30_000; // Sourcify down / rate limited / job still running
const HARD_COOLDOWN = 600_000; // unsupported chain, no bytecode, bytecode mismatch

interface Rec {
  status: VerifyStatus;
  detail: string;
  match?: string | null;
  at: number;
  retryAt: number;
  pending?: boolean;
}

type Store = Record<string, Rec>;
const empty = (): Store => ({});

const recKey = (chainKey: string, addr: string) => `${chainKey}:${addr.toLowerCase()}`;

// Atomic: all chains share ONE outcome blob, and verifications of different tokens run
// concurrently by design (each token page submits its own). Under kvLoad/kvSave the slower
// writer restored a snapshot taken before the faster one, erasing a real "verified" record -
// which then costs a whole extra Sourcify recompile to rediscover.
async function saveRec(key: string, rec: Rec): Promise<void> {
  await kvMutate<Store, void>(STORE_KEY, empty, (store) => {
    store[key] = rec;
    const keys = Object.keys(store);
    if (keys.length > MAX_RECS) {
      keys
        .sort((a, b) => (store[b]?.at ?? 0) - (store[a]?.at ?? 0))
        .slice(MAX_RECS)
        .forEach((k) => delete store[k]);
    }
    return { next: store, result: undefined };
  });
}

function toResult(rec: Rec, addr: string): VerifyResult {
  return {
    status: rec.status,
    detail: rec.detail,
    match: rec.match ?? null,
    at: rec.at,
    pending: rec.pending,
    ...(rec.status === "failed" ? {} : { url: uiUrl(addr) }),
  };
}

// ---- launchpad-token gate ----

const ZERO = "0x0000000000000000000000000000000000000000";
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const v2LauncherGateAbi = [
  {
    type: "function",
    name: "pairOf",
    stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [{ type: "address" }],
  },
] as const;
const IS_TOKEN_TTL = 60_000; // only negatives expire; a launch never un-launches
const isTokenCache = new Map<string, { at: number; ok: boolean }>();
const IS_TOKEN_MAX = 500;

/**
 * Is `address` a token THIS chain's launchpad created?
 *
 * THREE ANSWERS, because the gate's failure is a SENTENCE. Without this gate `/api/scan` and
 * `/api/verify-contract` are free, unauthenticated proxies to Sourcify's queue and to a
 * full-history log scan for any contract on earth, so a token that cannot be confirmed must
 * not be let through - but "we could not confirm it" was previously stored, published and
 * cached as `false`, which the routes print as **"that address is not a token launched
 * here"**. One refused `eth_call` and the owner of a live launch is told, in our own words,
 * that their token does not exist here.
 *
 * The probe covers every configured launch venue: the current V3 pad, replaced legacy pads,
 * and the direct V2 launcher. A redeploy must not erase old tokens from verification.
 *
 *   "yes"     one pad returned a pool, or the V2 launcher returned a pair
 *   "no"      every configured venue answered and none owns it - the only justified 404
 *   "unread"  at least one venue did not answer and none confirmed it. Still closed, and
 *             NOT cached: the
 *             old code cached the failure as a negative for 60s, so one blip became a minute
 *             of a wrong sentence for everybody asking about that token.
 */
export type LaunchpadTokenState = "yes" | "no" | "unread";

async function probeV3Pad(c: ChainClients, pad: Address, token: Address): Promise<LaunchpadTokenState> {
  try {
    const st = (await c.publicClient.readContract({
      address: pad,
      abi: await padAbiForClient(c.publicClient, c.cfg.chainId, pad),
      functionName: "getLaunch",
      args: [token],
    })) as { pool: Address };
    return st?.pool && st.pool.toLowerCase() !== ZERO ? "yes" : "no";
  } catch {
    return "unread";
  }
}

async function probeV2Launcher(c: ChainClients, token: Address): Promise<LaunchpadTokenState> {
  if (!c.addr.v2Launcher) return "no";
  try {
    const pair = (await c.publicClient.readContract({
      address: c.addr.v2Launcher,
      abi: v2LauncherGateAbi,
      functionName: "pairOf",
      args: [token],
    })) as Address;
    return pair && pair.toLowerCase() !== ZERO ? "yes" : "no";
  } catch {
    return "unread";
  }
}

export async function launchpadTokenState(chainKey: string, address: string): Promise<LaunchpadTokenState> {
  const c = clientsFor(chainKey);
  let addr: Address;
  try {
    addr = parseAddr(address);
  } catch {
    return "no"; // not an address at all - nothing was asked of the chain, and nothing failed
  }
  const key = recKey(c.cfg.key, addr);
  const hit = isTokenCache.get(key);
  if (hit && (hit.ok || Date.now() - hit.at < IS_TOKEN_TTL)) return hit.ok ? "yes" : "no";
  const pads = [c.addr.launchpad, ...c.addr.legacyLaunchpads]
    .filter((pad): pad is Address => ADDR.test(pad))
    .filter((pad, i, all) => all.findIndex((x) => x.toLowerCase() === pad.toLowerCase()) === i);
  const states = await Promise.all([
    ...pads.map((pad) => probeV3Pad(c, pad, addr)),
    ...(c.addr.v2Launcher ? [probeV2Launcher(c, addr)] : []),
  ]);
  const ok = states.includes("yes");
  if (!ok && states.includes("unread")) {
    // A zero from one venue cannot prove absence from another venue that did not answer.
    // Do not cache this uncertainty.
    return "unread";
  }
  if (isTokenCache.size >= IS_TOKEN_MAX) {
    for (const [k, v] of isTokenCache) if (!v.ok) isTokenCache.delete(k); // negatives are the cheap ones to lose
    if (isTokenCache.size >= IS_TOKEN_MAX) isTokenCache.clear(); // hard bound: all of it is re-derivable
  }
  isTokenCache.set(key, { at: Date.now(), ok });
  return ok ? "yes" : "no";
}

/** The gate as a boolean: only a CONFIRMED launch passes. Callers that turn the refusal into
 *  a sentence must use `launchpadTokenState` instead - "unread" is not "no". */
export async function isLaunchpadToken(chainKey: string, address: string): Promise<boolean> {
  return (await launchpadTokenState(chainKey, address)) === "yes";
}

// ---- Sourcify: check ----

const checkCache = new Map<string, { at: number; res: VerifyCheck }>();
const CHECK_TTL = 30_000; // the token page polls; one Sourcify GET per address per 30s is plenty
const CHECK_MAX = 300;

/**
 * Ask Sourcify whether this address is already verified on this chain. Only a bad chain or
 * address throws (400); a Sourcify outage comes back as available:false, never as an error.
 */
export async function checkVerified(chainKey: string, address: string): Promise<VerifyCheck> {
  const c = clientsFor(chainKey);
  const addr = parseAddr(address);
  const key = recKey(c.cfg.key, addr);
  const hit = checkCache.get(key);
  if (hit && Date.now() - hit.at < CHECK_TTL) return hit.res;

  const res = await askSourcify(c.cfg.chainId, addr, c.cfg.label);
  if (checkCache.size >= CHECK_MAX) {
    const now = Date.now();
    for (const [k, v] of checkCache) if (now - v.at >= CHECK_TTL) checkCache.delete(k);
    if (checkCache.size >= CHECK_MAX) checkCache.clear(); // hard bound even if nothing expired
  }
  checkCache.set(key, { at: Date.now(), res });
  return res;
}

async function askSourcify(chainId: number, addr: string, label: string): Promise<VerifyCheck> {
  const no = (detail: string, over: Partial<VerifyCheck> = {}): VerifyCheck => ({
    verified: false,
    match: null,
    unsupported: false,
    available: true,
    detail,
    ...over,
  });
  try {
    const r = await fetch(`${SOURCIFY}/v2/contract/${chainId}/${addr}`, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(HTTP_TIMEOUT),
    });
    if (r.ok) {
      const j = await getJson(r);
      const match = (j?.match ?? j?.runtimeMatch ?? j?.creationMatch ?? null) as string | null;
      return match
        ? { verified: true, match, unsupported: false, available: true, detail: `Verified on Sourcify (${match}).` }
        : no("Not verified on Sourcify yet.");
    }
    if (r.status === 404) return no("Not verified on Sourcify yet.");
    if (r.status === 400) {
      const j = await getJson(r);
      if (j?.customCode === "unsupported_chain") {
        return no(`Sourcify does not index ${label} (chain ${chainId}).`, { unsupported: true });
      }
      return no(clamp(j?.message ?? "Sourcify rejected the lookup."));
    }
    if (r.status === 429) return no("Sourcify is rate limiting us - try again shortly.", { available: false });
    return await legacyCheck(chainId, addr, no);
  } catch {
    return await legacyCheck(chainId, addr, no);
  }
}

/**
 * v1 check-all-by-addresses, kept only as a fallback for when v2 is unreachable. It answers
 * 503 for the duration of the v1 brownout, which we report as "unavailable", not "unverified".
 */
async function legacyCheck(
  chainId: number,
  addr: string,
  no: (d: string, o?: Partial<VerifyCheck>) => VerifyCheck,
): Promise<VerifyCheck> {
  try {
    const r = await fetch(`${SOURCIFY}/check-all-by-addresses?addresses=${addr}&chainIds=${chainId}`, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(HTTP_TIMEOUT),
    });
    if (!r.ok) return no("Sourcify is unreachable right now.", { available: false });
    const j = await getJson(r);
    const entry = Array.isArray(j) ? j[0] : null;
    const st = entry?.chainIds?.find((x: any) => String(x?.chainId) === String(chainId))?.status;
    if (st && st !== "false") {
      const match = st === "perfect" ? "exact_match" : "match";
      return { verified: true, match, unsupported: false, available: true, detail: `Verified on Sourcify (${match}).` };
    }
    return no("Not verified on Sourcify yet.");
  } catch {
    return no("Sourcify is unreachable right now.", { available: false });
  }
}

// ---- Sourcify: verify ----

const POLL_BUDGET = 7000; // stay well inside a serverless request budget
const POLL_EVERY = 1200;

// Self-clearing (deleted in finally), so it is bounded by in-flight requests, not by time.
const inflight = new Map<string, Promise<VerifyResult>>();

/** Submit this launchpad token's sources to Sourcify. Returns a status, never throws opaquely. */
export async function verifyToken(chainKey: string, address: string): Promise<VerifyResult> {
  const c = clientsFor(chainKey); // STRICT: an unknown chain throws before any network work
  const addr = parseAddr(address);
  const key = recKey(c.cfg.key, addr);

  const store = await kvLoad<Store>(STORE_KEY, empty());
  const prev = store[key];
  if (prev && prev.status !== "failed") {
    return { status: "already", detail: "Already verified on Sourcify.", match: prev.match ?? null, at: prev.at, url: uiUrl(addr) };
  }
  if (prev && Date.now() < prev.retryAt) return toResult(prev, addr);

  const running = inflight.get(key);
  if (running) return running; // one submission per token, however many callers ask

  const job = submit(c, addr, key).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

async function submit(c: ChainClients, addr: Address, key: string): Promise<VerifyResult> {
  const now = () => Date.now();
  const record = async (
    status: VerifyStatus,
    detail: string,
    opts: { match?: string | null; cooldown?: number; pending?: boolean } = {},
  ): Promise<VerifyResult> => {
    const rec: Rec = {
      status,
      detail: clamp(detail),
      match: opts.match ?? null,
      at: now(),
      retryAt: now() + (opts.cooldown ?? HARD_COOLDOWN),
      ...(opts.pending ? { pending: true } : {}),
    };
    await saveRec(key, rec).catch(() => {}); // a KV hiccup must not lose a real verification
    if (status !== "failed") checkCache.delete(key); // else GET keeps reporting "not verified" for 30s
    return toResult(rec, addr);
  };

  const chainId = c.cfg.chainId;

  let code: string | undefined;
  try {
    code = await c.publicClient.getCode({ address: addr });
  } catch {
    return record("failed", `Could not reach the ${c.cfg.label} RPC to read the contract. Try again.`, { cooldown: SOFT_COOLDOWN });
  }
  if (!code || code === "0x") {
    return record("failed", `No bytecode at that address on ${c.cfg.label} - nothing to verify.`);
  }

  const pre = await checkVerified(c.cfg.key, addr);
  if (pre.unsupported) return record("failed", pre.detail);
  if (pre.verified) return record("already", pre.detail, { match: pre.match });
  if (!pre.available) return record("failed", pre.detail, { cooldown: SOFT_COOLDOWN });

  let art: Artifact;
  try {
    art = loadArtifact();
  } catch (e: any) {
    return record("failed", e?.message ?? "Build artifact unavailable.", { cooldown: SOFT_COOLDOWN });
  }
  // Different runtime length means different bytecode, so Sourcify can only reject it.
  // Answer locally instead of burning a recompile, and name the actual cause: out/ carries
  // whichever forge profile ran last, and only the deploy profile can ever match.
  if (art.runtimeLen && art.runtimeLen !== code.length) {
    return record(
      "failed",
      `Deployed bytecode is ${(code.length - 2) / 2} bytes but the build artifact is ${(art.runtimeLen - 2) / 2} - rebuild the contracts with the profile they were deployed under.`,
    );
  }

  let r: Response;
  try {
    r = await fetch(`${SOURCIFY}/v2/verify/metadata/${chainId}/${addr}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ metadata: art.metadata, sources: art.sources }),
      cache: "no-store",
      signal: AbortSignal.timeout(HTTP_TIMEOUT * 2), // submission uploads ~31KB of sources
    });
  } catch {
    return record("failed", "Sourcify is unreachable right now - try again shortly.", { cooldown: SOFT_COOLDOWN });
  }

  const body = await getJson(r);
  if (r.status === 409 || body?.customCode === "already_verified") {
    return record("already", "Already verified on Sourcify.");
  }
  if (r.status === 400) {
    const unsupported = body?.customCode === "unsupported_chain";
    const detail = unsupported ? `Sourcify does not index ${c.cfg.label} (chain ${chainId}).` : clamp(body?.message ?? "Sourcify rejected the submission.");
    return record("failed", detail);
  }
  if (r.status === 429) {
    return record("failed", "Sourcify is rate limiting us - try again shortly.", { cooldown: SOFT_COOLDOWN });
  }
  if (!r.ok || !body?.verificationId) {
    return record("failed", clamp(body?.message ?? `Sourcify returned ${r.status}.`), { cooldown: SOFT_COOLDOWN });
  }

  const job = await pollJob(String(body.verificationId));
  if (job.match) return record("verified", `Verified on Sourcify (${job.match}).`, { match: job.match });
  if (job.pending) {
    return record("failed", "Submitted to Sourcify - still recompiling, re-check in a moment.", {
      cooldown: SOFT_COOLDOWN,
      pending: true,
    });
  }
  return record("failed", job.detail);
}

/** Poll a verification job for a bounded time. Sourcify recompiles asynchronously. */
async function pollJob(id: string): Promise<{ match: string | null; pending: boolean; detail: string }> {
  const deadline = Date.now() + POLL_BUDGET;
  let detail = "Sourcify did not report a result.";
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, POLL_EVERY));
    try {
      const r = await fetch(`${SOURCIFY}/v2/verify/${id}`, {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(HTTP_TIMEOUT),
      });
      const j = await getJson(r);
      if (!r.ok || !j) continue;
      if (!j.isJobCompleted) continue;
      const match = (j?.contract?.match ?? j?.contract?.runtimeMatch ?? null) as string | null;
      if (match) return { match, pending: false, detail: `Verified on Sourcify (${match}).` };
      // Only `message` is safe to echo: the error object also carries full bytecodes.
      return { match: null, pending: false, detail: clamp(j?.error?.message ?? "Sourcify could not match the bytecode.") };
    } catch {
      detail = "Lost contact with Sourcify while it was recompiling.";
    }
  }
  return { match: null, pending: true, detail };
}

/** Persisted outcome for a token, if we have one. Cheap: no network. */
export async function lastOutcome(chainKey: string, address: string): Promise<VerifyResult | null> {
  const c = clientsFor(chainKey);
  const addr = parseAddr(address);
  const rec = (await kvLoad<Store>(STORE_KEY, empty()))[recKey(c.cfg.key, addr)];
  return rec ? toResult(rec, addr) : null;
}
