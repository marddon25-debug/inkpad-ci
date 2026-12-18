import "server-only";
import { isUnlisted } from "@/lib/unlistedTokens";
import { hiddenFromFeeds } from "@/lib/feedHidden";
import { CHAINS, NEAR_CHAINS, STELLAR_CHAINS, isDeployed, nearLive, stellarLive, starknetTokenHref, STARKNET_LIVE } from "@/lib/chains";
import { listTokens, type TokenSummary } from "@/lib/server/read";
import { isMoveChain, listMove } from "@/lib/server/moveRead";
import { curveBoard } from "@/lib/server/starknet/curve";
import { GET as starknetLaunches } from "@/app/api/starknet/launches/route";
import { GET as nearMarkets } from "@/app/api/near/markets/route";
import { marketsAnswer } from "@/lib/server/stellar/history";
import { mcapNear, priceNear } from "@/lib/near/padNear";
import { boardFor, boardFromTokens, launchMeta, type BoardResult, type BoardCard } from "@/lib/server/board";
import { statsForFeed, statsKey, type StatsTarget } from "@/lib/server/tokenStats";
import { approvedTokens, isApprovedIn } from "@/lib/server/kycApplications";
import { hotInputOf, hotScore, type HotScore, type TokenStats } from "@/lib/tokenStats";
import { trendInputOf, trendScore, type TrendScore } from "@/lib/trendScore";
import { swrCache } from "@/lib/server/cache";
import { ARC_ONLY, arcOnlyFilter } from "@/lib/arcOnly";

/**
 * ONE feed of every launch on every live network, for Discover, search, the board's All networks
 * view and the portfolio's price map. Each token carries its network (`chain`) and the in-app
 * page that opens it on that network (`href`), so nothing needs the global chain switcher set.
 *
 * Each source is read on its own budget and a source that misses it serves its last good list
 * (and is reported in `sources` as not answered): one slow chain never empties the feed, and a
 * chain that did not answer is never shown as "no launches". One shared answer per server,
 * refreshed at most every FRESH_MS; a copy up to STALE_MS old is served at once while it refreshes.
 */

export type DiscoverToken = TokenSummary & {
  /** Set on networks whose feed does not read the LP disposition (the card draws no LP badge). */
  lpUnknown?: boolean;
  chain: string;
  family: "evm" | "move" | "starknet" | "near" | "stellar";
  href: string;
  /** The unit a base-denominated figure is in when no USD reference was read. */
  baseSymbol: string;
  /** Market stats (lib/server/tokenStats.ts) from the last completed background pass. Absent =
   *  not read yet: the card shows "–", never a zero. */
  stats?: TokenStats | null;
  /** The Hot score (lib/tokenStats.ts hotScore), computed off `stats`. */
  hot?: HotScore | null;
  /** The shared trending score (lib/trendScore.ts): Discover's Trending sort and its hover line. */
  trend?: TrendScore | null;
};
export interface DiscoverSource { key: string; ok: boolean; count: number }
export interface DiscoverAnswer { tokens: DiscoverToken[]; sources: DiscoverSource[]; at: number }

const BUDGET_MS = 6500;
const FRESH_MS = 20_000;
const STALE_MS = 300_000;

function withBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => null),
    new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); }),
  ]).finally(() => clearTimeout(timer!));
}

/** A launch from a network whose feed is not the EVM/Move scanner, in the card's shape. The
 *  fields this network does not have read as "nothing" (no tax, no lock), never as a claim. */
function blank(t: Partial<TokenSummary> & Pick<TokenSummary, "address" | "name" | "symbol"> & { lpUnknown?: boolean }): TokenSummary & { lpUnknown?: boolean } {
  return {
    lpUnknown: true,
    description: "", creator: "", mode: "CURVE", graduated: false, pool: "", priceBase: 0, mcapBase: 0, priceUsd: 0, mcapUsd: 0,
    progressBps: 0, realBase: 0, createdAt: 0, spark: [], category: "meme", taxBps: 0, launchTaxBps: 0, launchTaxDurationSec: 0,
    currentTaxBps: 0, launchTaxLeftSec: 0, launchTaxVolumeLeft: 0, lpMode: "burn", gradV2: false, sector: "meme", utilityUrl: "",
    utilityLive: "none", quote: "", quoteSymbol: "", socials: {}, pitch: "", logo: "", lockUnlockTime: 0, vault: "", devHoldsBps: 0, kyc: false,
    ...t,
  } as TokenSummary;
}

type Source = { key: string; read: () => Promise<DiscoverToken[]> };

function sources(): Source[] {
  const out: Source[] = [];
  // ARC-ONLY: discovery/board surface only Arc launches. The non-Arc source blocks below stay in
  // the file (and still work with NEXT_PUBLIC_ARC_ONLY=0) but are gated off. The bridge reads the
  // full chain set elsewhere, never this feed.
  for (const c of arcOnlyFilter(CHAINS.filter(isDeployed))) {
    const move = isMoveChain(c.key);
    out.push({
      key: c.key,
      read: async () => {
        const list = await (move ? listMove(c.key) : listTokens(c.key));
        // The v3 pad's getLaunch carries no timestamp: the age comes from the board's memoised
        // Launched sweep, which also names each launch transaction (for the dev-wallet scan).
        const meta = move ? null : await launchMeta(c.key, list, { wait: false }).catch(() => null);
        return list.map((t) => {
          const a = t.address.toLowerCase();
          const tx = meta?.launchTx.get(a);
          if (tx) launchTxs.set(statsKey(c.key, t.address), tx);
          return {
            ...t, createdAt: t.createdAt || meta?.launched.get(a) || 0,
            chain: c.key, family: move ? "move" : "evm", href: `/token/${t.address}?chain=${c.key}`, baseSymbol: c.baseSymbol,
          } as DiscoverToken;
        });
      },
    });
  }
  if (!ARC_ONLY && STARKNET_LIVE.length) {
    out.push({
      key: "starknet",
      read: async () => {
        const res = await starknetLaunches(new Request("http://local/api/starknet/launches?live=1"));
        if (!res.ok) throw new Error(`starknet ${res.status}`);
        const board = (await res.json()) as { launches?: { token: string; name: string; symbol: string; creator: string; createdAt: number; quoteSymbol?: string; quote?: string; kyc?: { verified?: boolean }; live?: { priceUsd: number; mcapUsd: number } | null; profile?: { description?: string; logo?: string } }[] };
        return (board.launches ?? []).map((l) => ({
          ...blank({
            address: l.token, name: l.name, symbol: l.symbol, creator: l.creator, createdAt: Math.floor((l.createdAt || 0) / (l.createdAt > 1e12 ? 1000 : 1)),
            mode: "V3LP", graduated: true, priceUsd: l.live?.priceUsd ?? 0, mcapUsd: l.live?.mcapUsd ?? 0, quoteSymbol: l.quoteSymbol ?? "STRK",
            description: l.profile?.description ?? "", lpMode: "lock", lpUnknown: false, quote: l.quote ?? "",
            // STARKPad's own owner mark (SNIP-12 signed, lib/server/starknet/launches.ts setKyc).
            kyc: l.kyc?.verified === true,
          }),
          chain: "starknet", family: "starknet" as const, href: starknetTokenHref(l.token), baseSymbol: "STRK",
        }));
      },
    });
    out.push({
      key: "starknet-curve",
      read: async () => {
        const b = await curveBoard();
        if (!b.live) return [];
        return b.launches.map((l) => ({
          ...blank({
            address: l.token, name: l.name, symbol: l.symbol, creator: l.creator, createdAt: Math.floor((l.createdAt || 0) / (l.createdAt > 1e12 ? 1000 : 1)),
            mode: "CURVE", graduated: !!l.migrated, mcapUsd: l.mcapUsd || 0, progressBps: Math.round((l.progress || 0) * (l.progress <= 1 ? 10_000 : 100)), quoteSymbol: "STRK",
          }),
          chain: "starknet", family: "starknet" as const, href: `/starknet/curve/${l.token}`, baseSymbol: "STRK",
        }));
      },
    });
  }
  for (const c of (ARC_ONLY ? [] : NEAR_CHAINS.filter(nearLive))) {
    out.push({
      key: c.key,
      read: async () => {
        const res = await nearMarkets(new Request(`http://local/api/near/markets?chain=${c.key}&limit=50`));
        if (!res.ok) throw new Error(`near ${res.status}`);
        const body = (await res.json()) as { markets?: { token: string; name: string; symbol: string; creator: string; created_ms: string; status: string; state: { progress_bps?: number; phase?: string; v_n?: string; v_t?: string; total_supply?: string } | null }[] };
        return (body.markets ?? []).map((m) => ({
          ...blank({
            address: m.token, name: m.name, symbol: m.symbol, creator: m.creator, createdAt: Math.floor(Number(m.created_ms || 0) / 1000),
            progressBps: Number(m.state?.progress_bps ?? 0), graduated: m.status !== "Live" || m.state?.phase === "Graduated", quoteSymbol: "NEAR",
            // NEAR-denominated, as NEAR's own feed shows them (no USD reference is read here).
            ...(m.state?.v_n && m.state?.v_t ? { priceBase: priceNear(m.state.v_n, m.state.v_t), mcapBase: m.state.total_supply ? mcapNear(m.state.v_n, m.state.v_t, m.state.total_supply) : 0 } : {}),
          }),
          chain: c.key, family: "near" as const, href: `/near/${m.token}?chain=${c.key}`, baseSymbol: "NEAR",
        }));
      },
    });
  }
  for (const c of (ARC_ONLY ? [] : STELLAR_CHAINS.filter(stellarLive))) {
    out.push({
      key: c.key,
      read: async () => {
        const v = (await marketsAnswer(c, 50)) as { markets: { market: { token: string; creator: string; graduated: boolean; createdAt: number }; meta?: { name?: string; symbol?: string }; derived: { priceXlm: number; mcapXlm: number; progressBps: number } }[] };
        return v.markets.map((m) => ({
          ...blank({
            address: m.market.token, name: m.meta?.name || m.market.token.slice(0, 6), symbol: m.meta?.symbol || "", creator: m.market.creator,
            createdAt: Number(m.market.createdAt || 0), graduated: !!m.market.graduated, priceBase: Number(m.derived.priceXlm) || 0,
            mcapBase: Number(m.derived.mcapXlm) || 0, progressBps: Number(m.derived.progressBps) || 0, quoteSymbol: "XLM",
          }),
          chain: c.key, family: "stellar" as const, href: `/token/${m.market.token}?chain=${c.key}`, baseSymbol: "XLM",
        }));
      },
    });
  }
  return out;
}

const lastGood = new Map<string, DiscoverToken[]>();
/** statsKey -> the launch tx, collected by the EVM sources for the stats pass. */
const launchTxs = new Map<string, string>();
let memo: { at: number; v: DiscoverAnswer } | null = null;
let flight: Promise<DiscoverAnswer> | null = null;

async function build(): Promise<DiscoverAnswer> {
  const list = sources();
  const results = await Promise.all(list.map((s) => withBudget(s.read(), BUDGET_MS)));
  const tokens: DiscoverToken[] = [];
  const out: DiscoverSource[] = [];
  list.forEach((s, i) => {
    const got = results[i];
    if (got) lastGood.set(s.key, got);
    const use = got ?? lastGood.get(s.key) ?? [];
    tokens.push(...use);
    out.push({ key: s.key, ok: !!got, count: use.length });
  });
  // Newest first; the client re-sorts for other orders.
  tokens.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  // (+ the owner's own tokens, hidden from feeds for now: lib/feedHidden.ts; their pages stay open)
  const listed = tokens.filter((t) => !isUnlisted(t.chain, t.address) && !hiddenFromFeeds(t.chain, t.address, t.creator));
  const v = { tokens: await enrich(listed), sources: out, at: Date.now() };
  memo = { at: Date.now(), v };
  return v;
}
/**
 * Stats, Hot score and the KYC badge, onto the feed. Stats come from the last completed
 * background pass (lib/server/tokenStats.ts statsForFeed), so this never blocks on a market read
 * (the first pass of a cold server waits a few seconds once). An application the owner approved
 * on /dev/admin lights the badge; a store that did not read leaves the badge as the feed had it.
 */
async function enrich(tokens: DiscoverToken[]): Promise<DiscoverToken[]> {
  const targets: StatsTarget[] = tokens.map((t) => ({ chain: t.chain, family: t.family, token: t }));
  const [by, approved] = await Promise.all([
    statsForFeed(targets, launchTxs).catch(() => new Map<string, TokenStats>()),
    approvedTokens().catch(() => null),
  ]);
  const now = Math.floor(Date.now() / 1000);
  // New objects: the per-source last-good lists are never mutated, so a revoked badge or a
  // refreshed figure cannot linger in them.
  return tokens.map((t) => {
    const stats = by.get(statsKey(t.chain, t.address)) ?? null;
    const createdAt = t.createdAt || stats?.createdAt || 0;
    return { ...t, createdAt, stats, hot: stats ? hotScore(hotInputOf(stats, createdAt), now) : null, trend: stats ? trendScore(trendInputOf(stats, t.mcapUsd), now) : null, kyc: t.kyc || isApprovedIn(approved, t.chain, t.address, t.creator) };
  });
}

export const refreshDiscover = () => (flight ??= build().finally(() => { flight = null; }));


export async function discoverAnswer(): Promise<DiscoverAnswer> {
  const age = memo ? Date.now() - memo.at : Infinity;
  if (memo && age < FRESH_MS) return memo.v;
  if (memo && age < STALE_MS) { void refreshDiscover().catch(() => {}); return memo.v; }
  return refreshDiscover();
}

/**
 * The lifecycle board across every live network: each EVM chain's own enriched board (market
 * data, flags), plus the other networks' launches laid into the same lanes from the feed above.
 * A chain whose board misses its budget contributes its feed entries instead, never nothing.
 */
async function buildAllNetworksBoard(): Promise<BoardResult> {
  const feed = await discoverAnswer();
  // ARC-ONLY: the all-networks board enriches only Arc (feed above is already Arc-only).
  const evm = arcOnlyFilter(CHAINS.filter((c) => isDeployed(c) && !isMoveChain(c.key)));
  const boards = await Promise.all(evm.map((c) => withBudget(boardFor(c.key), BUDGET_MS)));
  const cards: BoardCard[] = [];
  const covered = new Set<string>();
  boards.forEach((b, i) => {
    if (!b) return;
    const key = evm[i].key;
    covered.add(key);
    for (const c of b.cards) cards.push({ ...c, chain: key, href: `/token/${c.address}?chain=${key}` });
  });
  const rest = feed.tokens.filter((t) => !covered.has(t.chain));
  const byChain = new Map<string, DiscoverToken[]>();
  for (const t of rest) byChain.set(t.chain, [...(byChain.get(t.chain) ?? []), t]);
  for (const [key, list] of byChain) {
    const b = boardFromTokens(key, list);
    // These feeds do not read the creator, KYC, LP or tax state the board's flags grade, so the
    // cards carry no flags and an unknown risk rather than verdicts built on defaults.
    const graded = list[0]?.family === "move"; // Sui/Aptos: the Move feed reads what the flags grade
    b.cards.forEach((c, i) => cards.push(graded ? { ...c, chain: key, href: list[i].href } : { ...c, chain: key, href: list[i].href, flags: [], risk: "unknown" }));
  }
  const lanes = (boards.find(Boolean) ?? boardFromTokens("all", [])).lanes.map((l) => ({ ...l, count: cards.filter((c) => c.lane === l.id).length }));
  // Which networks answered. An EVM chain whose board missed its budget still answered if its
  // feed source did (its cards came from there); one that answered neither is UNREAD, whatever
  // last-good cards it still shows. Never collapsed into "no launches on that network".
  const feedOk = new Map(feed.sources.map((s) => [s.key, s.ok]));
  const evmKeys = new Set(evm.map((c) => c.key));
  const perChain = new Map<string, number>();
  for (const c of cards) if (c.chain) perChain.set(c.chain, (perChain.get(c.chain) ?? 0) + 1);
  const sources = [
    ...evm.map((c, i) => ({ key: c.key, ok: !!boards[i] || feedOk.get(c.key) === true, count: perChain.get(c.key) ?? 0 })),
    ...feed.sources.filter((s) => !evmKeys.has(s.key)),
  ];
  return {
    chain: "all", at: Date.now(), lanes, cards, scanned: cards.length,
    enriched: cards.filter((c) => c.enriched).length, aged: cards.filter((c) => c.createdAt > 0).length,
    sources, unread: sources.filter((s) => !s.ok).map((s) => s.key),
  };
}

/**
 * The all-networks board, shared by every viewer: it was rebuilt on EVERY poll (each viewer, every
 * ~6 s), and one network that never answered held each of those responses for the full BUDGET_MS
 * (6.5 s measured). Stale-while-revalidate: a copy under 5 s old is served as is, one under 2 min
 * is served at once while a single refresh runs behind it, and a refresh that fails keeps the
 * last board rather than an error. Which networks did not answer travels inside the board
 * (`sources` / `unread`), so a cached copy never hides an unread network as an empty one.
 */
const allBoard = swrCache<[], BoardResult>(() => buildAllNetworksBoard(), { fresh: 5_000, stale: 120_000, max: 1, serveStaleOnError: true });

export function allNetworksBoard(): Promise<BoardResult> {
  return allBoard("all");
}
