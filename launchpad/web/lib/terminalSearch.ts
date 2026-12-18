// The terminal's always-visible token search bar (components/TerminalSearch.tsx), dexscreener / pump.fun style:
// one field at the top, "/" or Cmd/Ctrl+K to focus, instant results from /api/search, chain chips, arrow keys.
// Pure (no imports) so scripts/terminal-search.test.mjs runs it as is.

export interface ChipHit { chain: string }
export interface Chip { key: string; count: number }

/** Which shortcut a keydown is: "/" (only when not typing in a field) or Cmd/Ctrl+K (anywhere). */
export function searchHotkey(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }, typing: boolean): "slash" | "mod-k" | null {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") return "mod-k";
  if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !typing) return "slash";
  return null;
}

/** "All" first, then the page's own chain (when any hit is on it), then the other chains by hit count. */
export function chainChips(hits: readonly ChipHit[], prefer?: string | null): Chip[] {
  const n = new Map<string, number>();
  for (const h of hits) n.set(h.chain, (n.get(h.chain) ?? 0) + 1);
  const rest = [...n.entries()].filter(([k]) => k !== prefer).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => ({ key, count }));
  const own = prefer && n.has(prefer) ? [{ key: prefer, count: n.get(prefer)! }] : [];
  return [{ key: "all", count: hits.length }, ...own, ...rest];
}

/** The chip in effect: one the user picked; otherwise ("auto") the page's chain when it has hits, else "all". */
export function activeChip(picked: string, hits: readonly ChipHit[], prefer?: string | null): string {
  if (picked !== "auto") return picked;
  return prefer && hits.some((h) => h.chain === prefer) ? prefer : "all";
}

export function filterByChip<T extends ChipHit>(hits: readonly T[], chip: string): T[] {
  return chip === "all" ? [...hits] : hits.filter((h) => h.chain === chip);
}

/** STARKPad's hosts (lib/site.ts isStarkpadHost) search Starknet only (owner 2026-12-16: "it has to be only starknet
 *  and for all pages, no search outside it"): the /api/search query string (?chain=starknet: the server answers
 *  Starknet only, and a CDN entry never mixes the two answers) ... */
export const searchParams = (q: string, starknetOnly: boolean): string => `q=${encodeURIComponent(q)}${starknetOnly ? "&chain=starknet" : ""}`;
/** ... and the hits kept (the page's own rows included): Starknet only there, every chain elsewhere. */
export function starknetOnlyHits<T extends ChipHit>(hits: readonly T[], starknetOnly: boolean): T[] {
  return starknetOnly ? hits.filter((h) => h.chain === "starknet") : [...hits];
}

/** Arrow-key move through the list: clamped, never below 0 (an empty list stays at 0). */
export function moveSel(i: number, len: number, dir: 1 | -1): number {
  if (len <= 0) return 0;
  return Math.max(0, Math.min(len - 1, i + dir));
}

/** A 24h move as text; unknown is "-" (never "0%"). */
export function fmtChange(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "-";
  if (n === 0) return "0%";
  const a = Math.abs(n);
  return `${n > 0 ? "+" : ""}${a >= 1000 ? Math.round(n).toLocaleString("en-US") : n.toFixed(a < 10 ? 2 : 1)}%`;
}

/** A pasted contract no index knew: a Starknet felt opens its STARKPad page directly; anything else uses the
 *  server's "open in the terminal" link (it asks for the chain). */
export function directOpen(q: string, serverOpen: string | null): string | null {
  const s = q.trim();
  if (/^0x[0-9a-fA-F]{50,64}$/.test(s)) return `/terminal/${s.toLowerCase()}?chain=starknet`;
  return serverOpen;
}

// ── one ranked list (owner 2026-12-07: "the search needs to be better, and clear") ──────────────────────────────────
/** The fields ranking reads (lib/tokenSearch.ts SearchHit has them all). */
export interface RankableHit {
  chain: string; address: string; name: string; symbol: string; ours: boolean;
  priceUsd: number | null; mcapUsd: number | null; liquidityUsd: number | null;
  change24hPct?: number | null; logo: string; href: string; flags: string[]; score: number;
  vol24hUsd: number | null; txns24h: number | null;
  /** STARKPad's team vetted it (the board's vetted list) */
  vetted?: boolean;
}

const normQ = (q: string) => q.trim().toLowerCase().replace(/^\$/, "");
const isHex = (q: string) => /^0x[0-9a-f]{10,64}$/.test(q);
/** One address spelling: felts and EVM addresses compare by value, anything else lowercase. */
export function addrKey(a: string): string {
  const s = String(a ?? "").trim().toLowerCase();
  if (/^0x[0-9a-f]{1,64}$/.test(s)) { try { return "0x" + BigInt(s).toString(16); } catch { /* fall through */ } }
  return s;
}
/** Every character of `q`, in order, inside `s` ("wlf" in "SWOLF"). */
function subsequence(q: string, s: string): boolean {
  let i = 0;
  for (const c of s) if (c === q[i] && ++i === q.length) return true;
  return q.length === 0;
}

/**
 * How well a token matches the query (higher is better; -1 = no match): 5 exact contract, 4 exact ticker, 3 ticker or
 * name prefix, 2 contained ("wolf" finds SWOLF), 1 fuzzy (letters in order, 3+ typed), -1 otherwise.
 */
export function matchTier(h: { address: string; symbol: string; name: string }, query: string): number {
  const q = normQ(query);
  if (!q) return -1;
  if (isHex(q)) {
    if (addrKey(h.address) === addrKey(q)) return 5;
    return h.address.toLowerCase().replace(/^0x0*/, "0x").includes(q.replace(/^0x0*/, "0x")) ? 2 : -1;
  }
  const sym = h.symbol.toLowerCase(), name = h.name.toLowerCase();
  if (sym === q) return 4;
  if (sym.startsWith(q) || name.startsWith(q)) return 3;
  if (sym.includes(q) || name.includes(q)) return 2;
  if (q.length >= 3 && (subsequence(q, sym) || subsequence(q, name))) return 1;
  return -1;
}

/** Server hits and the page's own tokens as one list: the same token (chain + address by value) once, its known
 *  figures kept from either side, ours / vetted if either says so. */
export function mergeHits<T extends RankableHit>(server: readonly T[], local: readonly T[]): T[] {
  const out = new Map<string, T>();
  for (const h of [...local, ...server]) {
    const k = `${h.chain}:${addrKey(h.address)}`;
    const a = out.get(k);
    if (!a) { out.set(k, { ...h }); continue; }
    out.set(k, {
      ...a,
      name: a.name || h.name, symbol: a.symbol || h.symbol, logo: a.logo || h.logo,
      priceUsd: a.priceUsd ?? h.priceUsd, mcapUsd: a.mcapUsd ?? h.mcapUsd, liquidityUsd: a.liquidityUsd ?? h.liquidityUsd,
      change24hPct: a.change24hPct ?? h.change24hPct ?? null, vol24hUsd: a.vol24hUsd ?? h.vol24hUsd, txns24h: a.txns24h ?? h.txns24h,
      ours: a.ours || h.ours, vetted: !!(a.vetted || h.vetted), flags: [...new Set([...a.flags, ...h.flags])], score: Math.max(a.score, h.score),
    });
  }
  return [...out.values()];
}

/**
 * The ranked results: look-alikes last; exact contract / ticker matches, then our tokens, then by match (exact contract, exact ticker, prefix, contained, fuzzy), then
 * the indexer's own score, then market cap. Local tokens that don't match are dropped; a server hit the matcher can't
 * place (the server matched it some other way) ranks as fuzzy.
 */
export function rankHits<T extends RankableHit>(hits: readonly T[], query: string, local: ReadonlySet<string> = new Set()): T[] {
  const tiered = hits.map((h, n) => {
    const t = matchTier(h, query);
    return { h, n, t: t >= 0 ? t : local.has(`${h.chain}:${addrKey(h.address)}`) ? -1 : 1 };
  }).filter((x) => x.t >= 0);
  // audit 2026-12-07 B1: a look-alike never outranks anything (Enter opens the top row), and an exact ticker or contract
  // match beats "ours" (a launch named STRKDOG / STRK2 must not take the Enter for "STRK"); ours first otherwise.
  const flagged = (h: T) => Number(h.flags.some((f) => /look-?alike|not the official/i.test(f)));
  const ours = (h: T) => Number(h.ours || !!h.vetted);
  const exact = (t: number) => Number(t >= 4);
  tiered.sort((a, b) => flagged(a.h) - flagged(b.h) || exact(b.t) - exact(a.t) || ours(b.h) - ours(a.h) || b.t - a.t || (b.h.score ?? 0) - (a.h.score ?? 0) || (b.h.mcapUsd ?? -1) - (a.h.mcapUsd ?? -1) || a.n - b.n);
  return tiered.map((x) => x.h);
}

/** A pasted contract no result carries: still one row for it, every figure unknown ("-"), opening its page (a Starknet
 *  felt directly; another address through the server's link). null = not a contract, or already listed. */
export function pastedHit(query: string, hits: readonly { address: string }[], serverOpen: string | null): RankableHit | null {
  const s = query.trim();
  if (!/^0x[0-9a-fA-F]{40,64}$/.test(s)) return null;
  if (hits.some((h) => addrKey(h.address) === addrKey(s))) return null;
  const href = directOpen(s, serverOpen);
  if (!href) return null;
  const felt = /^0x[0-9a-fA-F]{50,64}$/.test(s);
  return {
    chain: felt ? "starknet" : "unknown", address: s.toLowerCase(), name: "Pasted contract", symbol: "-", ours: false,
    priceUsd: null, mcapUsd: null, liquidityUsd: null, change24hPct: null, logo: "", href, flags: [], score: 0, vol24hUsd: null, txns24h: null,
  };
}

export const SEARCH_PLACEHOLDER = "Search any token by name, ticker or contract";
export const SEARCH_EMPTY = "No token found. Paste the contract address to open it.";
