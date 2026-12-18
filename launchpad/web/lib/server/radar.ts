// Chain Radar (owner page /owner/radar): live facts about the chains in lib/radar/catalog.ts that are still
// before mainnet. Everything here is read-only and keyless, and every source reports its own failure: a probe
// that did not run is "unknown", never "quiet" (a check that did not run must not read as a clean result).
//
// Sources, each with its own cache window (module memory; one copy per server process):
//   rpc       testnet head + age, our deployer's gas balance, pad bytecode; the mainnet RPC when one is known   60 s
//   registry  chainid.network: is the mainnet chain id registered, and does it list an RPC yet                 6 h
//   feed      the chain's blog RSS/Atom                                                                        30 min
//   releases  github.com/<repo>/releases.atom (no API quota)                                                   2 h
//   x         X's public profile timeline; it rate-limits hard, so it is best effort and says when blocked     3 h
import { RADAR, RADAR_DEPLOYER, type RadarChain } from "@/lib/radar/catalog";

const UA = "Mozilla/5.0 (compatible; UniPadRadar/1.0)";
type Cached<T> = { at: number; v: T };
const g = globalThis as unknown as { __radar?: Map<string, Cached<unknown>>; __radarFlight?: Map<string, Promise<unknown>> };
const mem = (g.__radar ??= new Map());
const flights = (g.__radarFlight ??= new Map());

/** Cached read with one flight per key. A failed refresh keeps serving the last good value. A value that says
 *  `ok: false` is kept only for `badTtlMs`, so a blocked source is retried soon instead of for the full window.
 *  With `pending`, a first read does not wait: it starts the load and answers `pending` (used for X, which is slow). */
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>, opts: { badTtlMs?: number; pending?: T; maxStaleMs?: number } = {}): Promise<T> {
  const hit = mem.get(key) as Cached<T> | undefined;
  const ttl = hit && opts.badTtlMs && (hit.v as { ok?: boolean } | null)?.ok === false ? opts.badTtlMs : ttlMs;
  if (hit && Date.now() - hit.at < ttl) return hit.v;
  let running = flights.get(key) as Promise<T> | undefined;
  if (!running) {
    running = load()
      .then((v) => { mem.set(key, { at: Date.now(), v }); return v; })
      .finally(() => flights.delete(key));
    flights.set(key, running);
  }
  // stale while revalidating; past `maxStaleMs` the copy is too old to show, so the caller waits for the fresh one
  if (hit && (opts.maxStaleMs === undefined || Date.now() - hit.at < ttl + opts.maxStaleMs)) { running.catch(() => {}); return hit.v; }
  if (hit) return running.catch(() => hit.v);
  if (opts.pending !== undefined) { running.catch(() => {}); return opts.pending; }
  return running;
}

async function rpc<T>(url: string, method: string, params: unknown[], ms = 9000): Promise<T> {
  const r = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(ms),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { result?: T; error?: { message?: string } };
  if (j.error) throw new Error(j.error.message || "RPC error");
  return j.result as T;
}

export interface RpcFacts {
  ok: boolean; error?: string; chainId?: number; block?: number;
  /** Seconds since the head block. Null when the header carries no usable time. */
  ageSec?: number | null; gasLimit?: number;
  /** Our deployer's native balance, in whole coins (display only). */
  balance?: number | null;
  /** True/false once checked, null when no pad is expected here. */
  pad?: boolean | null;
}

async function probe(url: string, want: number | undefined, pad?: string): Promise<RpcFacts> {
  try {
    const [cid, head] = await Promise.all([
      rpc<string>(url, "eth_chainId", []),
      rpc<{ number: string; timestamp: string; gasLimit: string } | null>(url, "eth_getBlockByNumber", ["latest", false]),
    ]);
    const chainId = parseInt(cid, 16);
    if (want && chainId !== want) return { ok: false, error: `RPC serves chain ${chainId}, expected ${want}`, chainId };
    if (!head) return { ok: false, error: "no head block", chainId };
    const raw = parseInt(head.timestamp, 16);
    const ts = raw > 1e12 ? raw / 1000 : raw; // Seismic reports header time in milliseconds
    const [bal, code] = await Promise.all([
      rpc<string>(url, "eth_getBalance", [RADAR_DEPLOYER, "latest"]).then((h) => Number(BigInt(h) / 10n ** 12n) / 1e6).catch(() => null),
      pad ? rpc<string>(url, "eth_getCode", [pad, "latest"]).then((c) => !!c && c !== "0x").catch(() => null) : Promise.resolve(null),
    ]);
    return {
      ok: true, chainId, block: parseInt(head.number, 16), ageSec: ts > 0 ? Math.max(0, Math.round(Date.now() / 1000 - ts)) : null,
      gasLimit: parseInt(head.gasLimit, 16), balance: bal, pad: pad ? code : null,
    };
  } catch (e) {
    return { ok: false, error: why(e) };
  }
}

/** A short, plain reason for a failed read (never a stack or a raw fetch message). */
function why(e: unknown): string {
  const m = e instanceof Error ? `${e.name} ${e.message}` : "";
  if (/abort|timeout/i.test(m)) return "timed out";
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(m)) return "unreachable";
  return m.replace(/^Error /, "").slice(0, 80) || "unreachable";
}

type Registry = Map<number, { name: string; rpc: string[] }>;
async function registry(): Promise<Registry> {
  return cached("registry", 6 * 3600_000, async () => {
    const r = await fetch("https://chainid.network/chains.json", { headers: { "user-agent": UA }, cache: "no-store", signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`registry HTTP ${r.status}`);
    const all = (await r.json()) as { chainId: number; name: string; rpc?: string[] }[];
    const wanted = new Set(RADAR.flatMap((c) => [c.mainnet?.chainId, c.testnet?.chainId]).filter((n): n is number => !!n));
    const out: Registry = new Map();
    for (const c of all) if (wanted.has(c.chainId)) out.set(c.chainId, { name: c.name, rpc: (c.rpc ?? []).filter((u) => /^https:\/\//.test(u) && !u.includes("${")) });
    return out;
  });
}

export interface RadarItem { kind: "post" | "release" | "x"; chain: string; title: string; url: string; at: number }

const unescape = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/\s+/g, " ").trim();
const safeUrl = (u: string) => { try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.toString() : ""; } catch { return ""; } };

/** RSS 2.0 and Atom, by pattern: enough for titles, links and dates; nothing is rendered as HTML. */
export function parseFeed(xml: string, chain: string, kind: RadarItem["kind"], limit = 4): RadarItem[] {
  const out: RadarItem[] = [];
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? [];
  for (const b of blocks) {
    const title = unescape(/<title[^>]*>([\s\S]*?)<\/title>/.exec(b)?.[1] ?? "");
    const link = /<link[^>]*?href="([^"]+)"/.exec(b)?.[1] ?? unescape(/<link[^>]*>([\s\S]*?)<\/link>/.exec(b)?.[1] ?? "");
    const when = /<(?:pubDate|updated|published|dc:date)[^>]*>([\s\S]*?)<\/(?:pubDate|updated|published|dc:date)>/.exec(b)?.[1] ?? "";
    const at = Math.floor(Date.parse(unescape(when)) / 1000);
    const url = safeUrl(unescape(link));
    if (kind === "release" && /nightly/i.test(title)) continue; // rolling builds are not news
    if (title && url && Number.isFinite(at)) out.push({ kind, chain, title: kind === "release" ? `Node release ${title.replace(/^release\s*/i, "")}`.slice(0, 160) : title.slice(0, 160), url, at });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

type Source = { ok: boolean; error?: string; items: RadarItem[] };
async function feedOf(key: string, url: string, kind: RadarItem["kind"], ttl: number): Promise<Source> {
  return cached(`${kind}:${url}`, ttl, async () => {
    try {
      const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/atom+xml, application/rss+xml, application/xml, text/xml, */*" }, cache: "no-store", signal: AbortSignal.timeout(9000) });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}`, items: [] };
      const text = (await r.text()).slice(0, 1_500_000);
      if (!/<(rss|feed|rdf:RDF)[\s>]/.test(text)) return { ok: false, error: "not a feed", items: [] };
      return { ok: true, items: parseFeed(text, key, kind, kind === "release" ? 2 : 4) };
    } catch (e) {
      return { ok: false, error: why(e), items: [] };
    }
  }, { badTtlMs: 5 * 60_000 });
}

// X's syndication timeline answers 429 after very few calls from one address. One blocked answer stops every
// X read for 30 minutes, so the page never hammers it, and each chain's last good copy stays for 3 hours.
let xBlockedUntil = 0;
let xQueue: Promise<unknown> = Promise.resolve();
/** X reads go out one at a time, half a second apart, whatever the page asks for at once. */
function xTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = xQueue.then(job, job);
  xQueue = run.then(() => new Promise((r) => setTimeout(r, 500)), () => undefined);
  return run;
}
async function xOf(key: string, handle: string): Promise<Source> {
  return cached(`x:${handle.toLowerCase()}`, 3 * 3600_000, () => xTurn(async () => {
    if (Date.now() < xBlockedUntil) return { ok: false, error: "X is rate-limiting this server", items: [] };
    try {
      const r = await fetch(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`, {
        headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36" },
        cache: "no-store", signal: AbortSignal.timeout(9000),
      });
      if (r.status === 429) { xBlockedUntil = Date.now() + 30 * 60_000; return { ok: false, error: "X is rate-limiting this server", items: [] }; }
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}`, items: [] };
      const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(await r.text());
      if (!m) return { ok: false, error: "no timeline in the answer", items: [] };
      const entries = (JSON.parse(m[1])?.props?.pageProps?.timeline?.entries ?? []) as { content?: { tweet?: Record<string, any> } }[];
      const items: RadarItem[] = [];
      for (const e of entries) {
        const t = e.content?.tweet;
        // only the account's own posts: the timeline also carries reposts of other accounts
        if (!t?.id_str || String(t.user?.screen_name ?? "").toLowerCase() !== handle.toLowerCase()) continue;
        const at = Math.floor(Date.parse(t.created_at) / 1000);
        const text = unescape(String(t.full_text ?? t.text ?? "")).replace(/https:\/\/t\.co\/\w+/g, "").trim();
        if (text && Number.isFinite(at)) items.push({ kind: "x", chain: key, title: text.slice(0, 200), url: `https://x.com/${handle}/status/${t.id_str}`, at });
      }
      return { ok: true, items: items.sort((a, b) => b.at - a.at).slice(0, 4) };
    } catch (e) {
      return { ok: false, error: why(e), items: [] };
    }
  }), { badTtlMs: 30 * 60_000, pending: { ok: false, error: "loading", items: [] } });
}

export interface RadarRow {
  key: string;
  testnet: RpcFacts | null;
  mainnet: (RpcFacts & { rpc?: string }) | null;
  /** Mainnet chain id seen in the public registry; null when the registry could not be read. */
  registered: boolean | null;
  /** The registry lists a public mainnet RPC (the first outside sign a quiet mainnet is opening). */
  registryRpc: boolean | null;
  sources: { feed?: { ok: boolean; error?: string }; releases?: { ok: boolean; error?: string }; x?: { ok: boolean; error?: string } };
  items: RadarItem[];
}
export interface RadarPayload { at: number; rows: RadarRow[]; latest: RadarItem[]; registryOk: boolean }

async function rowOf(c: RadarChain, reg: Registry | null): Promise<RadarRow> {
  const regMain = c.mainnet?.chainId && reg ? reg.get(c.mainnet.chainId) : undefined;
  const mainRpc = c.mainnet?.rpc ?? regMain?.rpc[0];
  const [testnet, mainnet, feed, releases, x] = await Promise.all([
    c.testnet ? cached(`rpc:${c.testnet.rpc}`, 60_000, () => probe(c.testnet!.rpc, c.testnet!.chainId, c.pad)) : Promise.resolve(null),
    mainRpc ? cached(`rpc:${mainRpc}`, 60_000, () => probe(mainRpc, c.mainnet?.chainId)) : Promise.resolve(null),
    c.social.feed ? feedOf(c.key, c.social.feed, "post", 30 * 60_000) : Promise.resolve(null),
    c.social.githubReleases ? feedOf(c.key, `https://github.com/${c.social.githubReleases}/releases.atom`, "release", 2 * 3600_000) : Promise.resolve(null),
    c.social.x ? xOf(c.key, c.social.x) : Promise.resolve(null),
  ]);
  const items = [...(feed?.items ?? []), ...(releases?.items ?? []), ...(x?.items ?? [])].sort((a, b) => b.at - a.at);
  return {
    key: c.key, testnet, mainnet: mainnet ? { ...mainnet, rpc: mainRpc } : null,
    registered: c.mainnet?.chainId ? (reg ? !!regMain : null) : null,
    registryRpc: c.mainnet?.chainId ? (reg ? (regMain?.rpc.length ?? 0) > 0 : null) : null,
    sources: {
      ...(feed ? { feed: { ok: feed.ok, error: feed.error } } : {}),
      ...(releases ? { releases: { ok: releases.ok, error: releases.error } } : {}),
      ...(x ? { x: { ok: x.ok, error: x.error } } : {}),
    },
    items: items.slice(0, 6),
  };
}

export async function radar(): Promise<RadarPayload> {
  return cached("payload", 45_000, async () => {
    const reg = await registry().catch(() => null);
    const rows: RadarRow[] = [];
    // small batches, so one slow RPC cannot stall the page (X reads queue on their own, see xTurn)
    for (let i = 0; i < RADAR.length; i += 6) rows.push(...(await Promise.all(RADAR.slice(i, i + 6).map((c) => rowOf(c, reg)))));
    const latest = rows.flatMap((r) => r.items).sort((a, b) => b.at - a.at).slice(0, 40);
    return { at: Math.floor(Date.now() / 1000), rows, latest, registryOk: !!reg };
  }, { maxStaleMs: 120_000 });
}
