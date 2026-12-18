import { getAddress, isAddress } from "viem";
import { arcLaunchersFor, requireChain } from "@/lib/chains";
import { resolveArcTokenLauncher, type ArcLauncherRead } from "@/lib/arcLaunchers";
import { clientsFor } from "@/lib/server/client";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// PUBLIC: is this Arc launch's token contract source-verified on Sourcify? When it isn't yet and the token was
// launched by one of OUR launchers, submit it - using the token's own launcher's verified build (same solc and
// settings; the launcher embeds LaunchToken's creation code, so its stdJsonInput already holds the exact source).
// Sourcify forwards the result to Arc's Etherscan + Blockscout. Answers only what Sourcify says: never "verified"
// on our own say-so.
const SOURCIFY = "https://sourcify.dev/server/v2";
const CHAIN = 5042;
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const RESUBMIT_MS = 10 * 60_000;

type Match = "exact_match" | "match" | null;
const verified = new Map<string, Match>(); // positive answers only (a match never goes away)
const submitted = new Map<string, number>(); // token -> when we last submitted it
const notYet = new Map<string, number>(); // token -> when Sourcify last said "no match"
const inflight = new Map<string, ReturnType<typeof sourcifyMatch>>();
const MISS_MS = 60_000;
const buildOf = new Map<string, Promise<{ stdJsonInput: unknown; compilerVersion: string } | null>>();

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(10_000), cache: "no-store" });

async function sourcifyMatch(addr: string): Promise<Match> {
  const r = await get(`${SOURCIFY}/contract/${CHAIN}/${addr}`);
  if (!r.ok && r.status !== 404) throw new Error(`sourcify ${r.status}`);
  const j = (await r.json().catch(() => ({}))) as { match?: Match };
  return j.match ?? null;
}

function launcherBuild(launcher: string) {
  const k = launcher.toLowerCase();
  let p = buildOf.get(k);
  if (!p) {
    p = get(`${SOURCIFY}/contract/${CHAIN}/${launcher}?fields=stdJsonInput,compilation`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: any) => (j?.stdJsonInput && j?.compilation?.compilerVersion ? { stdJsonInput: j.stdJsonInput, compilerVersion: j.compilation.compilerVersion } : null))
      .catch(() => null);
    p.then((v) => { if (!v) buildOf.delete(k); });
    buildOf.set(k, p);
  }
  return p;
}

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!isAddress(token)) return Response.json({ error: "token must be a 0x address" }, { status: 400, headers: HEADERS });
  const addr = getAddress(token);
  const k = addr.toLowerCase();
  const url = `https://repo.sourcify.dev/${CHAIN}/${addr}`;
  const cached = verified.get(k);
  if (cached) return Response.json({ match: cached, url }, { headers: HEADERS });
  // "Not verified" is kept for a minute and one Sourcify read serves every viewer meanwhile: each page view of an
  // unverified token used to cost a Sourcify call (10k arrivals = 15-20 calls/s to a free service).
  const miss = notYet.get(k);
  if (miss && Date.now() - miss < MISS_MS) return Response.json({ match: null, pending: Date.now() - (submitted.get(k) ?? 0) < RESUBMIT_MS || undefined }, { headers: HEADERS });
  if (!rateLimit(`arc-verify:${callerIp(request)}`, 30)) return Response.json({ error: "Too many requests." }, { status: 429, headers: HEADERS });
  try {
    let lookup = inflight.get(k);
    if (!lookup) { lookup = sourcifyMatch(addr).finally(() => inflight.delete(k)); inflight.set(k, lookup); }
    const match = await lookup;
    if (!match) { notYet.set(k, Date.now()); if (notYet.size > 5_000) notYet.delete(notYet.keys().next().value!); }
    if (match) { verified.set(k, match); return Response.json({ match, url }, { headers: HEADERS }); }
    if (Date.now() - (submitted.get(k) ?? 0) < RESUBMIT_MS) return Response.json({ match: null, pending: true }, { headers: HEADERS });

    // Only tokens our launchers created; anything else stays "not verified".
    let launchers: string[] = [];
    try { launchers = arcLaunchersFor(requireChain("arc-mainnet")); } catch { launchers = []; }
    const pub = clientsFor("arc-mainnet").publicClient;
    const read: ArcLauncherRead = (a) => pub.readContract({ address: a.address, abi: a.abi, functionName: a.functionName, args: a.args }) as Promise<unknown>;
    const owner = launchers.length ? await resolveArcTokenLauncher(read, addr, launchers) : null;
    if (!owner) return Response.json({ match: null }, { headers: HEADERS });
    const build = await launcherBuild(owner.launcher);
    if (!build) return Response.json({ match: null }, { headers: HEADERS });

    submitted.set(k, Date.now());
    const r = await fetch(`${SOURCIFY}/verify/${CHAIN}/${addr}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...build, contractIdentifier: "src/LaunchToken.sol:LaunchToken" }),
      signal: AbortSignal.timeout(20_000),
    });
    // 409 = Sourcify already has it (raced another request): read it back on the next poll.
    if (!r.ok && r.status !== 409) submitted.delete(k);
    return Response.json({ match: null, pending: r.ok || r.status === 409 }, { headers: HEADERS });
  } catch {
    return Response.json({ match: null, error: "could not reach Sourcify" }, { status: 502, headers: HEADERS });
  }
}
