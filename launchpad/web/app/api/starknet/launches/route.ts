import { cachedGET } from "@/lib/server/routeCache";
import { swr } from "@/lib/server/swr";
import { NextResponse } from "next/server";
import { loadBoardSnapshot, saveBoardSnapshot } from "@/lib/server/starknet/boardSnapshot";
import { stages } from "@/lib/server/stageDeadline";
import { getLaunch, indexSource, launchImage, launchIndex, listLaunches, registerLaunch, setProfile, setKyc } from "@/lib/server/starknet/launches";

// (seeded once from the last build on disk, so a restart serves the board at once and rebuilds behind it)
let boardMemo: { at: number; v: unknown } | null = loadBoardSnapshot();
let boardJob: Promise<unknown> | null = null;
const BOARD_BUILD_MS = 25_000;
/** one part of the build (a read, a chain call): late = its fallback, so the whole build fits BOARD_BUILD_MS */
const PART_MS = 4_500;
const LATE = Symbol("late");
/** launches read on chain each build (status + lock); the rest show the background sweeps' last reads */
const FULL_READS = 40;
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("board build timed out")), ms); })]).finally(() => clearTimeout(t));
}
import { launchStatus, launchStatusPeek } from "@/lib/server/starknet/tape";
import { lpLockOf, lpLockPeek } from "@/lib/server/starknet/lpLock";
import { snSeedOurs, snStoredActivity, SN_OURS_MAX } from "@/lib/server/tradeIndexer";
import { quoteUsd } from "@/lib/server/starknet/prices";
import { STRK } from "@/lib/starknet/constants";
import { feeConfig, supplyShareBps, swapFeeBps } from "@/lib/server/starknet/fees";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { externalTokens, FEATURED_TOKENS } from "@/lib/server/starknet/external";
import { v2Live, v6Live, v7Live } from "@/lib/server/starknet/v2";
import { V7 } from "@/lib/starknet/v7";
import { V6 } from "@/lib/starknet/v2";
import { V2 } from "@/lib/starknet/v2";
import { warmBoard } from "@/lib/server/starknet/warm";
import { lastMarket } from "@/lib/server/starknet/market";
import { lockedTotal } from "@/lib/server/starknet/lockedTotal";
import { slimExternal, sparksFor } from "@/lib/starknet/boardSlim";
import { barBoard } from "@/lib/starknet/boardBar";
import { setVetted, vettedMap, vettingRows } from "@/lib/server/starknet/vetting";
import { hiddenLaunches } from "@/lib/server/starknet/launchStage";
import { onlyListed, stageKey } from "@/lib/starknet/launchStage";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

// GET [?token=0x…] -> UniPad launches on Starknet (or one)
async function getUncached(req: Request) {
  if (!rateLimit(`sn:launches:r:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const u = new URL(req.url);
    const img = u.searchParams.get("image");
    if (img) {
      const im = await launchImage(img);
      // No logo uploaded: a neutral placeholder instead of a 404 (a broken image + a console error per card).
      if (!im) return new NextResponse(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="#1b1530"/><circle cx="32" cy="32" r="12" fill="none" stroke="#6b5f8a" stroke-width="4"/></svg>`, { status: 200, headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=3600", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff" } });
      // (opened directly, the logo is an inert image: no scripts, no frames, nothing sniffed)
      return new NextResponse(new Uint8Array(im.bytes), { headers: { "content-type": im.type, "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "content-disposition": "inline" } });
    }
    const token = u.searchParams.get("token");
    if (token) return NextResponse.json({ launch: await getLaunch(token) });
    const sparks = u.searchParams.get("sparks");
    if (!u.searchParams.get("live") && !u.searchParams.get("summary") && !sparks) return NextResponse.json({ launches: onlyListed(await listLaunches(100), await hiddenLaunches()) });
    // The board: one shared answer for every visitor, refreshed at most every 10 s, reading only
    // the 30 newest records plus two chain reads each (themselves cached).
    // One build at a time per instance: a burst of cold visitors shares it. A copy up to 2 min old
    // is served AT ONCE while that build runs behind it: a rebuild measured 3.7-14.5 s
    // (2026-10-16), and every visitor after the 10 s mark used to wait on it (/chains included).
    const age = boardMemo ? Date.now() - boardMemo.at : Infinity;
    // 2026-12-07 outage: a build that never settled pinned boardJob, so every board read waited forever (524s).
    // Each build now has a hard deadline (BOARD_BUILD_MS) that frees the slot, and any older copy is served while a
    // fresh one is missing or late, instead of making visitors wait.
    const rebuild = () => (boardJob ??= withDeadline(buildBoard(), BOARD_BUILD_MS).finally(() => { boardJob = null; }));
    if (boardMemo && age >= 10_000) void rebuild().catch(() => {});
    const board = (boardMemo ? boardMemo.v : await rebuild().catch((e) => { if (boardMemo) return boardMemo.v; throw e; })) as Awaited<ReturnType<typeof buildBoard>>;
    // ?summary=1: the launchpad's chain directory card (a few hundred bytes, not the whole board).
    if (u.searchParams.get("summary")) {
      return NextResponse.json({
        stats: board.stats,
        newest: board.launches.slice(0, 6).map((l) => ({ token: l.token, symbol: l.symbol, name: l.name })),
      }, { headers: { "cache-control": "public, max-age=10, s-maxage=10, stale-while-revalidate=60" } });
    }
    // ?sparks=<token,...>: the full price histories of tokens the slimmed board cut (lib/starknet/boardSlim.ts).
    if (sparks) return NextResponse.json({ sparks: sparksFor(board.external, sparks.split(",").map((s) => s.trim()).filter(Boolean)) }, { headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=60" } });
    // ?bar=1: the trending bar's cut for pages that show no board (token, docs, terms): the same shape, only the bar's
    // top rows and the fields it reads (lib/starknet/boardBar.ts), a few KB instead of the whole board every 30 s.
    // (any value: a junk ?bar=x never holds a second copy of the whole board in the route cache)
    if (u.searchParams.has("bar")) return NextResponse.json(barBoard(board), { headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=60" } });
    // Same board for every visitor: the CDN answers repeats (a function run only every ~10 s). Sparks past the first
    // 100 tokens are cut to their last point unless ?full=1 (lib/starknet/boardSlim.ts).
    return NextResponse.json(u.searchParams.get("full") === "1" ? board : { ...board, external: slimExternal(board.external) }, { headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=60" } });
  } catch (e) {
    return apiFail("starknet launches", e);
  }
}

/** A launch's last trade, its 24 h trades / volume and holders: the market reader's cache, else the indexer's stored
 *  snapshot of it (our launches are followed streams: snSeedOurs), else null (unknown, shown "-", never 0). */
function activityOf(token: string): { lastTradeAt: number | null; trades24h: number; vol24Usd: number; holders?: number | null } | null {
  const m = lastMarket(token);
  const stored = (() => { try { return snStoredActivity(token); } catch { return null; } })();
  if (!m) return stored;
  const since = Date.now() / 1000 - 86_400;
  const day = m.trades.filter((t) => t.time >= since);
  return { lastTradeAt: m.trades.reduce<number | null>((a, t) => (a === null || t.time > a ? t.time : a), null), trades24h: day.length, vol24Usd: day.reduce((s, t) => s + (t.valueUsd || 0), 0), holders: stored?.holders ?? null };
}

async function buildBoard() {
  // Each part answers within PART_MS (else its fallback: unknown, never a made-up value) and a late one is logged by name.
  const sg = stages();
  setTimeout(() => { if (sg.pending().length) console.warn("[board] build still waiting on", sg.pending().join(", ")); }, BOARD_BUILD_MS - 1_000).unref?.();
  // Independent parts (2026-12-05, the store rate-limited): our own list failing must not hide Launchy's tokens,
  // and Launchy failing must not hide ours. A part that didn't answer is said so (`ownUnread`), never shown as 0.
  const [idxR, topR, extR, vetR] = await Promise.allSettled([launchIndex(), listLaunches(SN_OURS_MAX), externalTokens(), vettedMap()].map((p, i) => sg.part(["launchIndex", "listLaunches", "externalTokens", "vettedMap"][i], p as Promise<unknown>, PART_MS, LATE).then((x) => (x === LATE ? Promise.reject(Object.assign(new Error("the launch list is slow to load - try again"), { status: 503, expose: true })) : x)))) as [PromiseSettledResult<Awaited<ReturnType<typeof launchIndex>>>, PromiseSettledResult<Awaited<ReturnType<typeof listLaunches>>>, PromiseSettledResult<Awaited<ReturnType<typeof externalTokens>>>, PromiseSettledResult<Awaited<ReturnType<typeof vettedMap>>>];
  const ownUnread = idxR.status === "rejected" || topR.status === "rejected";
  if (ownUnread && extR.status === "rejected") throw idxR.status === "rejected" ? idxR.reason : (topR as PromiseRejectedResult).reason;
  // staged access (flag-dark): a launch not yet opened to everyone is on no shared list (board, trending, search, summary)
  const hidden = await hiddenLaunches();
  const index = onlyListed(idxR.status === "fulfilled" ? idxR.value : [], hidden);
  // Every launch of ours gets a card (2026-12-07: past the newest 30 they were names only); the newest FULL_READS (+ the
  // vetted ones) are read on chain each build, the rest show the last reads the background sweeps hold (lockedTotal:
  // status + lock; the indexer: activity), never a fresh chain read per build.
  const all = onlyListed(topR.status === "fulfilled" ? topR.value : [], hidden);
  const newest = all.slice(0, FULL_READS);
  const rest = all.slice(FULL_READS);
  // our launches are followed by the indexer (leader-only; a no-op where the store isn't up), so activity is filled
  // whether or not anyone opened them
  try { snSeedOurs(all.map((l) => l.token)); } catch { /* indexer off in this build */ }
  // STARKPad's vetted tokens (owner list, lib/server/starknet/vetting.ts; null = the store didn't answer: no badges). The
  // board's Utility section leads with them, so a vetted launch older than the newest 30 is read too (after them).
  const vetted = vetR.status === "fulfilled" ? vetR.value : null;
  const inTop = new Set(newest.map((l) => BigInt(l.token)));
  const extra = ownUnread ? [] : (await Promise.all(Object.keys(vetted ?? {}).filter((t) => !inTop.has(BigInt(t))).slice(0, 30).map((t) => sg.part("getLaunch", getLaunch(t).catch(() => null), PART_MS, null)))).filter((l): l is NonNullable<typeof l> => !!l && !hidden.has(stageKey(l.token)));
  const top = [...newest, ...extra];
  const inExtra = new Set(extra.map((l) => BigInt(l.token)));
  const restOf = rest.filter((l) => !inExtra.has(BigInt(l.token)));
  const external = (extR.status === "fulfilled" ? extR.value : []).filter((t) => !hidden.has(stageKey(t.token)));
  const status = await Promise.all(top.map((l) => sg.part("launchStatus", launchStatus(l), PART_MS, null)));
  // Live-contract audit H-1: a launch whose locked range doesn't hold the price is flagged and kept out of the vetted
  // and trending lists (activity null is never trending); "unknown" is shown "-", never "locked".
  const locks = await Promise.all(top.map((l) => sg.part("lpLockOf", lpLockOf(l), PART_MS, "unknown" as const)));
  const notLocked = new Set(top.filter((_, i) => locks[i] === "not-effective").map((l) => BigInt(l.token)));
  const vettedShown = vetted ? Object.fromEntries(Object.entries(vetted).filter(([t]) => !notLocked.has(BigInt(t)))) : vetted;
  const [strkUsd, v2, v6, v7] = await Promise.all([sg.part("quoteUsd", quoteUsd(STRK.address, 18).catch(() => 0), PART_MS, 0), sg.part("v2Live", v2Live().catch(() => false), PART_MS, false), sg.part("v6Live", v6Live().catch(() => false), PART_MS, false), sg.part("v7Live", v7Live().catch(() => false), PART_MS, false)]);
  const launches = [
    ...top.map((l, i) => ({ ...l, live: status[i], lpLock: locks[i], activity: locks[i] === "not-effective" ? null : activityOf(l.token) })),
    ...restOf.map((l) => { const lock = lpLockPeek(l); return { ...l, live: launchStatusPeek(l.token), lpLock: lock, activity: lock === "not-effective" ? null : activityOf(l.token) }; }),
  ];
  const v = {
    // activity: from the market reader's CACHE only (pages and the warm pass fill it; no scan here). A launch it hasn't
    // read yet has `activity: null` (unknown, so never pinned as "trending"), not zero trades.
    launches,
    // Registry entries past the cards (SN_OURS_MAX), names only (board search finds them).
    older: index.slice(SN_OURS_MAX).map(({ token, symbol, name, createdAt }) => ({ token, symbol, name, createdAt })),
    // Starknet's trending tokens, traded here too; featured ones first. (Where they were
    // launched is not part of the answer.)
    external: [...external].map(({ url: _u, source: _s, ...t }) => t).sort((a, b) => Number(FEATURED_TOKENS.includes(b.token)) - Number(FEATURED_TOKENS.includes(a.token)) || (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0)),
    featured: FEATURED_TOKENS.filter((t) => !hidden.has(stageKey(t))),
    vetted: vettedShown && Object.fromEntries(Object.entries(vettedShown).filter(([t]) => !hidden.has(stageKey(t)))),
    // our own list: unread (a notice on the board, never "0 launches"), or rebuilt from the chain (no logos then)
    ownUnread,
    ownSource: ownUnread ? null : indexSource,
    stats: { count: ownUnread ? null : index.length, external: external.length, strkUsd, liquidityUsd: launches.reduce((sum, x) => sum + (x.live?.liquidityUsd ?? 0), 0),
      // every launch's locked liquidity (background sweep, 30 min; null until the first one finishes)
      locked: lockedTotal(), feeBps: feeConfig().bps, swapBps: swapFeeBps(), supplyBps: supplyShareBps(), v2, platformBps: V2.platformBps, owner: V2.platformRecipient,
      // The fee locker (new launches once live): STARKPad's fee on every trade ON CHAIN, chosen per
      // launch in this range (the planner re-reads the chain's range).
      // v7 (buyback locker) only with NEXT_PUBLIC_STARKPAD_BUYBACK=1 + v7.json addresses + deployed; else exactly v6.
      onchainFee: v2 && v7 && V7 ? { minBps: V7.minBps, maxBps: Math.min(600, V7.maxBps), defaultBps: V7.defaultBps ?? Math.max(100, V7.minBps), buyback: true }
        : v2 && v6 && V6 ? { minBps: V6.minBps, maxBps: Math.min(600, V6.maxBps), defaultBps: V6.defaultBps } : null },
  };
  boardMemo = { at: Date.now(), v };
  if (!ownUnread) saveBoardSnapshot(boardMemo.at, v);
  // The tokens people open most: featured, the newest launches here, then the busiest others.
  warmBoard([...FEATURED_TOKENS, ...top.slice(0, 8).map((l) => l.token), ...v.external.slice(0, 8).map((t) => t.token)]);
  return v;
}

// POST { txHash } -> checks the receipt and lists the token ({ pending: true } until it lands)
export async function POST(req: Request) {
  if (!rateLimit(`sn:launches:w:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = await readJsonCapped(req, 140_000);
    if (body?.profile) return NextResponse.json({ launch: await setProfile(body) });
    if (typeof body?.kyc === "boolean") return NextResponse.json({ launch: await setKyc(body) });
    // owner-only (STARKPad owner's SNIP-12 signature, as KYC): add / remove a token on the vetted list
    if (typeof body?.vet === "boolean") { const v = await setVetted(body); if (boardMemo) boardMemo.at = 0; return NextResponse.json({ vet: v }); }
    const r = await registerLaunch(body?.txHash).catch((e) => {
      // A refused listing is worth seeing in the logs (a hand-built honeypot, a broken form).
      if (e?.status === 400) console.warn("[starknet] listing refused", JSON.stringify({ tx: String(body?.txHash ?? "").slice(0, 66), reason: String(e.message).slice(0, 200) }));
      throw e;
    });
    if (r.launch) if (boardMemo) boardMemo.at = 0; // a new launch shows on the next board read
    return NextResponse.json(r);
  } catch (e) {
    return apiFail("starknet launches", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  if (new URL(req.url).searchParams.has("vetting")) return vettingGET(req);
  if (new URL(req.url).searchParams.has("vetted")) return vettedGET(req);
  return cachedGET(req, 15000, 300000, (r) => getUncached(r), LAUNCHES_PARAMS);
}

// ?vetting=1: every launch with its vet entry and the checklist (lib/server/starknet/vetting.ts vettingRows). Never through
// the route cache (audit 2026-12-07 #3/#5). The OWNER (x-sn-cond-auth signed by V2.platformRecipient's account, the same
// account-contract SNIP-12 check as the vet write) gets every mark and the creator-site checks, read fresh each time (the
// panel sees its own save at once). Anyone else gets ONE shared copy (15 s) with marks still in the holders' window left
// out and no creator site fetched, whatever the param's value.
async function vettingGET(req: Request) {
  if (!rateLimit(`sn:launches:r:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const noStore = { "cache-control": "no-store" };
  try {
    let owner = false;
    if (req.headers.get("x-sn-cond-auth")) {
      const { snConditionAuthorized } = await import("@/lib/server/starknet/conditions");
      owner = await snConditionAuthorized(req, V2.platformRecipient).catch(() => false);
    }
    const rows = owner ? await vettingRows({ owner: true }) : await swr("starknet:vetting:public", 15_000, 120_000, () => vettingRows({ owner: false }));
    return NextResponse.json({ rows, owner }, { headers: noStore });
  } catch (e) {
    return apiFail("starknet launches", e);
  }
}
// ?vetted=1: just the PUBLIC vetted map (token -> note; the same vettedMap the board carries), for the token page's
// "Vetted by STARKPad team" + "SAFU" badges without the whole board. One shared copy (15 s); null = store unread.
async function vettedGET(req: Request) {
  if (!rateLimit(`sn:launches:r:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const vetted = await swr("starknet:vetted:public", 15_000, 120_000, () => vettedMap());
    return NextResponse.json({ vetted }, { headers: { "cache-control": "public, max-age=15" } });
  } catch (e) {
    return apiFail("starknet launches", e);
  }
}
/** Every param getUncached reads: any other is left out of the cache key (audit 2026-12-07 HIGH-2). */
const LAUNCHES_PARAMS = ["image", "token", "live", "summary", "sparks", "full", "bar"] as const;
