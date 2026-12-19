import "server-only";
import { discoverAnswer } from "./discover";
import { swrCache } from "./cache";
import { CHAINS, isDeployed } from "@/lib/chains";
import { INDEXED_CHAINS } from "@/lib/terminalChains";
import { dedupeHits, detectQuery, flagsFor, rankHit, type SearchHit } from "@/lib/tokenSearch";
import { tokenInfoAnyChain } from "./tokenInfo";
import { hitFromElysium, hitFromTokenInfo } from "@/lib/searchSources";

// Any-token search: UniPad's own launches (the shared Discover answer, already in memory) plus
// every chain the terminal can open, from Dexscreener's keyless search (GeckoTerminal when it does
// not answer). One cached answer per query (60 s), so a popular query costs one upstream call
// however many people type it.

const MAX = 24;
const TIMEOUT = 3_500;

/** Dexscreener / GeckoTerminal network id -> the chain key our pages open it on. */
const NETWORK: Record<string, string> = (() => {
  const m: Record<string, string> = {};
  for (const c of INDEXED_CHAINS) { if (c.ds) m[c.ds] = c.key; m[c.gt] = c.key; }
  const app: Record<string, string> = { base: "base-mainnet", bsc: "bsc-mainnet", monad: "monad-mainnet", zksync: "zksync-mainnet", robinhood: "robinhood", arc: "arc-mainnet" };
  const served = new Set(CHAINS.filter(isDeployed).map((c) => c.key));
  for (const [net, key] of Object.entries(app)) if (served.has(key)) m[net] = key; // our own page knows our launches too
  Object.assign(m, { solana: "solana", sui: "sui-mainnet", "sui-network": "sui-mainnet", aptos: "aptos-mainnet", starknet: "starknet", "starknet-alpha": "starknet" });
  return m;
})();

const num = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
/** A signed percent (a 24h move can be negative); missing is null, never 0. */
const pctOf = (v: unknown): number | null => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const terminalHref = (chain: string, address: string) => `/terminal/${encodeURIComponent(address)}?chain=${chain}`;

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT), cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

type Raw = Omit<SearchHit, "score" | "flags">;

async function fromDexscreener(q: string): Promise<Raw[]> {
  const d = await getJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
  const out: Raw[] = [];
  for (const p of Array.isArray(d?.pairs) ? d.pairs : []) {
    const chain = NETWORK[String(p?.chainId)];
    const t = p?.baseToken;
    if (!chain || !t?.address) continue;
    out.push({
      chain, address: String(t.address), name: String(t.name ?? "").trim(), symbol: String(t.symbol ?? "").trim(),
      logo: String(p?.info?.imageUrl ?? ""), priceUsd: num(p?.priceUsd), mcapUsd: num(p?.marketCap ?? p?.fdv),
      liquidityUsd: num(p?.liquidity?.usd), vol24hUsd: num(p?.volume?.h24),
      txns24h: p?.txns?.h24 ? (num(p.txns.h24.buys) ?? 0) + (num(p.txns.h24.sells) ?? 0) : null,
      change24hPct: pctOf(p?.priceChange?.h24),
      ours: false, href: terminalHref(chain, String(t.address)),
    });
  }
  return out;
}

async function fromGeckoTerminal(q: string, network?: string): Promise<Raw[]> {
  const d = await getJson(`https://api.geckoterminal.com/api/v2/search/pools?query=${encodeURIComponent(q)}${network ? `&network=${network}` : ""}`);
  const out: Raw[] = [];
  for (const p of Array.isArray(d?.data) ? d.data : []) {
    const net = String(p?.relationships?.network?.data?.id ?? "");
    const chain = NETWORK[net];
    const id = String(p?.relationships?.base_token?.data?.id ?? "");
    const address = id.slice(id.indexOf("_") + 1);
    if (!chain || !address) continue;
    const a = p.attributes ?? {};
    const sym = String(a.name ?? "").split(" / ")[0].trim();
    out.push({
      chain, address, name: sym, symbol: sym, logo: "", priceUsd: num(a.base_token_price_usd), mcapUsd: num(a.market_cap_usd ?? a.fdv_usd),
      liquidityUsd: num(a.reserve_in_usd), vol24hUsd: num(a.volume_usd?.h24),
      txns24h: a.transactions?.h24 ? (num(a.transactions.h24.buys) ?? 0) + (num(a.transactions.h24.sells) ?? 0) : null,
      change24hPct: pctOf(a.price_change_percentage?.h24),
      ours: false, href: terminalHref(chain, address),
    });
  }
  return out;
}

async function ours(q: string): Promise<Raw[]> {
  const feed = await discoverAnswer().catch(() => null);
  const s = q.toLowerCase();
  return (feed?.tokens ?? [])
    .filter((t) => t.address.toLowerCase() === s || t.symbol.toLowerCase().includes(s) || t.name.toLowerCase().includes(s) || (t.coinType ?? "").toLowerCase() === s)
    .slice(0, 40)
    .map((t) => {
      const usd = t.stats?.quoteUsd ? t : null; // a USD figure only when the reference read (lib/usd.ts)
      return {
        chain: t.chain, address: t.address, name: t.name, symbol: t.symbol, logo: t.logo,
        priceUsd: usd && t.priceUsd > 0 ? t.priceUsd : null, mcapUsd: usd && t.mcapUsd > 0 ? t.mcapUsd : null,
        liquidityUsd: t.stats?.liquidityUsd ?? null, vol24hUsd: t.stats?.volume24hUsd ?? null,
        txns24h: t.stats?.buys24h != null && t.stats?.sells24h != null ? t.stats.buys24h + t.stats.sells24h : null,
        ours: true, href: t.href,
      };
    });
}

// Beyond the feed (lib/searchSources.ts): an exact address is looked up in token-info (every launch, the owner's hidden
// ones too) and in the ElysPad indexer (any Elysium launchpad's token); text also asks the indexer's own search.
const ELYSPAD = () => (/^https:\/\/\S+$/.test(process.env.ELYSPAD_API?.trim() ?? "") ? process.env.ELYSPAD_API!.trim().replace(/\/$/, "") : "https://elyspad-api.fly.dev");
async function beyondFeed(kind: string, q: string): Promise<Raw[]> {
  if (kind === "evm") {
    const [info, elys] = await Promise.all([
      Promise.race([tokenInfoAnyChain(q).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), TIMEOUT))]),
      getJson(`${ELYSPAD()}/api/token/${q.toLowerCase()}`).catch(() => null),
    ]);
    const mine = hitFromTokenInfo(info as never);
    const ely = elys && (elys as { pool?: unknown }).pool ? hitFromElysium({ ...(elys as object), address: (elys as { address?: string }).address ?? q }) : null;
    // our launch wins when both know it (an Elysium pad launch is in both)
    return [mine, mine && ely && mine.chain === ely.chain ? null : ely].filter((h): h is Raw => !!h);
  }
  if (kind !== "text" || q.length < 2) return [];
  const d = await getJson(`${ELYSPAD()}/api/tokens?q=${encodeURIComponent(q)}&limit=10&sort=top`).catch(() => null);
  return ((d as { tokens?: unknown[] } | null)?.tokens ?? []).map((t) => hitFromElysium(t as never)).filter((h): h is Raw => !!h);
}

export interface SearchResult {
  q: string;
  kind: string;
  at: number;
  hits: SearchHit[];
  /** An address no index knew: open it in the terminal, which asks for the chain. */
  open: string | null;
  sources: { ours: boolean; indexer: "dexscreener" | "geckoterminal" | "none" };
}

async function run(key: string): Promise<SearchResult> {
  // "sn|" = a STARKPad host's search (owner 2026-12-16: "it has to be only starknet and for all pages, no search outside
  // it"): Starknet only. Our feed's Starknet rows, GeckoTerminal scoped to Starknet's network, and Dexscreener's answer
  // cut to Starknet pairs; no ElysPad indexer, no EVM token-info lookup, no other chain's row ever returned.
  const sn = key.startsWith(STARKNET_KEY);
  const { kind, q } = detectQuery(sn ? key.slice(STARKNET_KEY.length) : key);
  if (sn) return runStarknet(kind, q);
  const [mine, ds, beyond] = await Promise.all([ours(q).catch(() => []), fromDexscreener(q).then((v) => ({ v, ok: true }), () => ({ v: [] as Raw[], ok: false })), beyondFeed(kind, q).catch(() => [] as Raw[])]);
  let ext = ds.v;
  let indexer: SearchResult["sources"]["indexer"] = ds.ok ? "dexscreener" : "none";
  if (!ds.ok || ext.length === 0) {
    const gt = await fromGeckoTerminal(q).catch(() => null);
    if (gt) { ext = gt; indexer = "geckoterminal"; }
  }
  return finish(kind, q, dedupeHits([...mine, ...beyond, ...ext]), indexer);
}

function finish(kind: string, q: string, raw: Raw[], indexer: SearchResult["sources"]["indexer"], max = MAX): SearchResult {
  const now = Math.floor(Date.now() / 1000);
  const hits = raw.map((h) => {
    const flags = flagsFor(h);
    return { ...h, flags, score: rankHit({ ...h, flags }, q, now) };
  });
  hits.sort((a, b) => b.score - a.score);
  const open = kind !== "text" && !hits.some((h) => h.address.toLowerCase() === q.toLowerCase()) ? `/terminal?address=${encodeURIComponent(q)}` : null;
  return { q, kind, at: Date.now(), hits: hits.slice(0, max), open, sources: { ours: true, indexer } };
}

const STARKNET_KEY = "sn|";
const onlyStarknet = (rows: Raw[]): Raw[] => rows.filter((h) => h.chain === "starknet");
const SN_MAX = 40;
const feltOf = (a: string): bigint | null => { try { return /^0x[0-9a-fA-F]{1,64}$/.test(a) ? BigInt(a) : null; } catch { return null; } };
const inTime = <T,>(p: Promise<T>, fallback: T): Promise<T> => Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), TIMEOUT))]);

/** STARKPad's own Starknet board, read server-side: every STARKPad launch (the launch index) and the other Starknet
 *  pads' tokens it lists (Launchy, Qubyt; already in memory for the board). The general indexers answer few Starknet
 *  pairs for a common word (Dexscreener's search is global and caps at 30 pairs; GeckoTerminal rate-limits keyless
 *  callers), so "test" found nothing while the board holds dozens (live 2026-12-16). Loaded on demand: the any-chain
 *  search never imports the board modules. */
async function starknetBoard(q: string): Promise<Raw[]> {
  const s = q.toLowerCase();
  const felt = feltOf(q);
  const hit = (token: string, symbol: string, name: string) =>
    felt !== null ? feltOf(token) === felt : symbol.toLowerCase().includes(s) || name.toLowerCase().includes(s);
  const [{ launchIndex }, { externalTokens }] = await Promise.all([import("./starknet/launches"), import("./starknet/external")]);
  const [idx, ext] = await Promise.all([inTime(launchIndex(), [] as Awaited<ReturnType<typeof launchIndex>>), inTime(externalTokens(), [] as Awaited<ReturnType<typeof externalTokens>>)]);
  const out: Raw[] = [];
  for (const l of idx) {
    if (!l?.token || !hit(l.token, String(l.symbol ?? ""), String(l.name ?? ""))) continue;
    out.push({
      chain: "starknet", address: l.token, name: String(l.name ?? ""), symbol: String(l.symbol ?? ""), logo: "",
      priceUsd: null, mcapUsd: null, liquidityUsd: null, vol24hUsd: null, txns24h: null, change24hPct: null,
      ours: true, href: terminalHref("starknet", l.token),
    });
  }
  for (const t of ext) {
    if (!t?.token || !hit(t.token, String(t.symbol ?? ""), String(t.name ?? ""))) continue;
    out.push({
      chain: "starknet", address: t.token, name: String(t.name ?? ""), symbol: String(t.symbol ?? ""), logo: t.logo ?? "",
      priceUsd: null, mcapUsd: num(t.mcapUsd), liquidityUsd: null, vol24hUsd: num(t.volume24hUsd), txns24h: num(t.trades24h),
      change24hPct: pctOf(t.change24hPct), ours: false, href: terminalHref("starknet", t.token),
    });
  }
  return out.slice(0, 80);
}

/** One row per token (same felt): the deeper pool's row, its unknown figures filled from the others, "ours" if any
 *  source says so (the board's STARKPad launch keeps the indexer's price instead of losing it). */
function mergeStarknet(rows: Raw[]): Raw[] {
  const by = new Map<string, Raw>();
  for (const h of rows) {
    const a = by.get(h.address);
    if (!a) { by.set(h.address, h); continue; }
    const [m, o] = (h.liquidityUsd ?? -1) > (a.liquidityUsd ?? -1) ? [h, a] : [a, h];
    by.set(h.address, {
      ...m, name: m.name || o.name, symbol: m.symbol || o.symbol, logo: m.logo || o.logo,
      priceUsd: m.priceUsd ?? o.priceUsd, mcapUsd: m.mcapUsd ?? o.mcapUsd, liquidityUsd: m.liquidityUsd ?? o.liquidityUsd,
      vol24hUsd: m.vol24hUsd ?? o.vol24hUsd, txns24h: m.txns24h ?? o.txns24h, change24hPct: m.change24hPct ?? o.change24hPct ?? null,
      ours: a.ours || h.ours,
    });
  }
  return [...by.values()];
}

/** One spelling per felt (leading zeros dropped) so the board's row and an indexer's row for one token merge. */
const feltNorm = (h: Raw): Raw => { const f = feltOf(h.address); return f === null ? h : { ...h, address: "0x" + f.toString(16).padStart(64, "0") }; };

async function runStarknet(kind: string, q: string): Promise<SearchResult> {
  // a contract of another chain's shape (Solana, TON, Tron, Move) is not a Starknet token: nothing, no "open" link
  // (a 40-hex "EVM" shape can be a Starknet felt with leading zeros, so it is still looked up on Starknet)
  if (kind !== "text" && kind !== "starknet" && kind !== "evm") return { q, kind, at: Date.now(), hits: [], open: null, sources: { ours: true, indexer: "none" } };
  const [board, mine, gt, ds] = await Promise.all([
    starknetBoard(q).catch(() => [] as Raw[]),
    ours(q).then(onlyStarknet).catch(() => [] as Raw[]),
    fromGeckoTerminal(q, "starknet-alpha").then((v) => ({ v: onlyStarknet(v), ok: true }), () => ({ v: [] as Raw[], ok: false })),
    fromDexscreener(q).then((v) => ({ v: onlyStarknet(v), ok: true }), () => ({ v: [] as Raw[], ok: false })),
  ]);
  const indexer: SearchResult["sources"]["indexer"] = ds.ok ? "dexscreener" : gt.ok ? "geckoterminal" : "none";
  const r = finish(kind, q, mergeStarknet([...board, ...mine, ...ds.v, ...gt.v].map(feltNorm)), indexer, SN_MAX);
  // hidden from listings: the owner's hidden tokens (external.ts HIDDEN_TOKENS) for every query; staged launches only from
  // a name / symbol search (a pasted address still finds a staged launch)
  const stg = await import("./starknet/launchStage");
  const hidden = kind === "text" ? await stg.hiddenLaunches().catch(() => new Set<string>(stg.ownerHidden())) : new Set<string>(stg.ownerHidden());
  const { stageKey } = await import("@/lib/starknet/launchStage");
  return { ...r, hits: r.hits.filter((h) => h.chain === "starknet" && !hidden.has(stageKey(h.address))), open: kind === "starknet" ? r.open : null };
}

const cached = swrCache<[], SearchResult>((key) => run(key), { fresh: 60_000, stale: 300_000, max: 500, serveStaleOnError: true });

/** `starknetOnly`: a STARKPad host's request (app/api/search/route.ts): Starknet tokens only, its own cache entry. */
export function searchTokens(raw: string, opts: { starknetOnly?: boolean } = {}): Promise<SearchResult> {
  const { kind, q } = detectQuery(raw);
  // addresses are case-sensitive on Solana/TON/Tron; tickers and EVM addresses are not
  const key = kind === "text" || kind === "evm" ? q.toLowerCase() : q;
  return cached(opts.starknetOnly ? STARKNET_KEY + key : key);
}
