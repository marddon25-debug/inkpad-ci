import { NextResponse } from "next/server";
import { isUnlisted } from "@/lib/unlistedTokens";
import { swr } from "@/lib/server/swr";
import { getTokenLookup, listTokens } from "@/lib/server/read";
import { behind } from "@/lib/server/behind";
import { arcLauncherSummary } from "@/lib/server/arcLauncherRead";
import { isMoveChain, getMove } from "@/lib/server/moveRead";
import { apiFail } from "@/lib/server/apiError";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN } from "@/lib/chains";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { lpPlatformCustody } from "@/lib/server/scanner";
import { multichainHomeSummary } from "@/lib/server/multichainHome";
import { aptosResetState } from "@/lib/server/aptos/resetState";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const chain = new URL(req.url).searchParams.get("chain") ?? DEFAULT_CHAIN;
  if (!rateLimit(`token:${callerIp(req)}`, 120, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  // Unlisted by the owner (2026-10-17): the token page answers as not found.
  if (isUnlisted(chain, address)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // Move chains (Sui/Aptos) use 0x+64 object/account ids, not EVM addresses - resolve them
  // through the Move reader before the EVM shape-check below would reject the longer id.
  if (isMoveChain(chain)) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(address)) return NextResponse.json({ error: "bad address" }, { status: 400 });
    try {
      const token = await getMove(chain, address);
      if (!token) {
        const reset = await aptosResetState(chain).catch(() => null);
        return reset ? NextResponse.json({ error: reset, reset: true }, { status: 503 }) : NextResponse.json({ error: "not found" }, { status: 404 });
      }
      return NextResponse.json({ token }, { headers: cdnHeaders(5, 60) });
    } catch (e: any) {
      // An Aptos test network that was reset: say that in words (503, the relaunch is under way).
      const reset = await aptosResetState(chain).catch(() => null);
      if (reset) return NextResponse.json({ error: reset, reset: true }, { status: 503 });
      // The chain did not answer: say so, never "not found" for a market that exists.
      return apiFail("read", e, {});
    }
  }
  // Shape-check before touching the chain: a malformed path segment otherwise reached
  // getAddress() deep inside the scan and surfaced as a 500. Deliberately not viem's
  // isAddress - that enforces EIP-55 checksum case, and a lowercase address is valid here.
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json({ error: "bad address" }, { status: 400 });
  }
  const t0 = Date.now();
  // TIME BUDGET. A cold read of a brand-new token (a Uni-stock pair walks the launcher, the pool and the quote's own
  // price) took 116 s under Arc RPC throttling (2026-11-02), and the whole page sat on its skeleton for it. The read
  // gets BUDGET_MS; past that, the token's Discover feed entry (the same summary shape, read by the feed's own
  // background pass) answers at once with `partial: true`, the read keeps going and fills the caches, and the page's
  // next poll (10 s) gets the full summary. Not on the feed: wait for the read, as before (never a false "not found").
  const read = readToken(chain, address);
  read.catch(() => {});
  const early = await Promise.race([read, new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), BUDGET_MS))]).catch(() => PENDING);
  if (early === PENDING) {
    const partial = await feedEntry(chain, address);
    if (partial) return NextResponse.json({ token: partial, partial: true }, { headers: { "cache-control": "no-store", "server-timing": `token;dur=${Date.now() - t0};desc="feed"` } });
  }
  try {
    if (early === PENDING) behind(read); // whatever is answered now, the read finishes and the next poll has it
    const token = early === PENDING
      ? await Promise.race([read, new Promise<never>((_, no) => setTimeout(() => no(UNREAD()), Math.max(0, t0 + LIMIT_MS - Date.now())))])
      : early;
    // (Ink: that the pad never launched it says nothing about whether there is such a token on the chain)
    const ink = chain === "ink-mainnet";
    if (!token) return ink ? NextResponse.json({ error: "not found", launchedHere: false }, { status: 404, headers: cdnHeaders(2, 5) }) : NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ token }, { headers: { ...(ink ? cdnHeaders(5, 2) : cdnHeaders(5, 60)), "server-timing": `token;dur=${Date.now() - t0}` } });
  } catch (e: any) {
    return apiFail("read", e);
  }
}

const BUDGET_MS = 3_000;
/** The longest a visitor waits: past it the page is told "could not read it just now" and asks again by itself. */
const LIMIT_MS = 9_000;
const UNREAD = () => Object.assign(new Error("the token did not read just now"), { status: 503 });
const PENDING = Symbol("pending");

/** The full summary: the Arc launcher's own read first, then the scanner, then a multi-chain home pool. */
async function readToken(chain: string, address: string) {
  // ArcV4Launcher tokens (Uniswap v4 venue) first on Arc; null when not one / not configured.
  // Memoized (fresh 4 s, stale up to 60 s while one refresh runs): the page and its panels ask for this
  // several times per load, and each read walks the launcher + pool state.
  const arc = chain === "arc-mainnet" ? await swr(`tok:arc:${address.toLowerCase()}`, 4_000, 60_000, () => arcLauncherSummary(address).catch(() => null)) : null;
  if (arc) return arc;
  // (a multi-chain token whose registered home pool is not a launch of ours: its pool's own summary)
  const found = await getTokenLookup(chain, address);
  // (Ink has neither multi-chain pools nor a platform's hold on the liquidity: the pad's answer is all there is)
  if (chain === "ink-mainnet") { if (found.state === "unread") throw UNREAD(); return found.token; }
  const token = found.token ?? (await multichainHomeSummary(chain, address).catch(() => null));
  // (the chain did not answer: that is not "no such token", which the page would tell the visitor as a fact)
  if (!token && found.state === "unread") throw UNREAD();
  if (!token) return null;
  // New pads record platform custody of the LP on chain; the page then says so in one line.
  // Bounded (cached per token, 10 min) and best effort: unread leaves the lock row as read today. 400 ms, not 2.5 s:
  // cold after every deploy this cap WAS the read (lock-mode tokens answered at exactly 2.50 s, measured 2026-11-02 on
  // v297) for a flag the token page doesn't show; the read keeps going, fills its cache, and the next poll carries it.
  const custody = await Promise.race([
    lpPlatformCustody(chain, token).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 400)),
  ]);
  if (custody === true) token.lpPlatformHeld = true;
  return token;
}

/** This token's Discover feed entry as a summary (the card-only fields dropped), within a short wait, or null. */
async function feedEntry(chain: string, address: string) {
  // (from this chain's own list, which has the same summary: the feed behind it also reads every other site's chains)
  const list = await Promise.race([listTokens(chain).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1_500))]);
  const a = address.toLowerCase();
  return list?.find((t) => t.address.toLowerCase() === a) ?? null;
}
