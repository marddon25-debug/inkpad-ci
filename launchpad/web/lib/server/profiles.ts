import "server-only";
import { createPublicClient, defineChain, getAddress, http } from "viem";
import { CHAINS, getChain } from "../chains";
import { clientsFor } from "./client";
import { getTrades, listTokens, type Mode, type TokenSummary, type Trade } from "./read";
import { badgeStateOf } from "./badges";
import type { BadgeState } from "../client/badges";
import { quoteUsdInfo } from "./prices";
import { isUnread, UNREAD_QUOTE_USD } from "../unread";
import { kvLoad, kvMutate } from "./kv";
import { mapLimited, swrCache } from "./cache";
import { routerAbi } from "../generated/router.abi";
import { arcLauncherTrades, isArcLauncherToken } from "./arcLauncherRead";
import { padTrades } from "./tradeIndexer";
import { storeReady } from "./tradeStore";
import { elysiumWalletTrades } from "./elysiumWalletTrades";
import { tradesByToken } from "../elysiumWalletTrades";
import { positionFromTrades, valuePosition, type PnlTrade, type Position, type Valued } from "../pnl";

/**
 * Public wallet profiles.
 *
 * Two payloads on purpose, because they cost wildly different amounts:
 *  - IDENTITY   (`profileIdentity`): prefs + badges + launches. Reads the feed cache only.
 *  - ACTIVITY   (`profileActivity`): trades + PnL. Scans decoded trade history per token.
 *
 * PRIVACY IS THE POINT OF THIS MODULE. PnL sharing is opt-in, default OFF, and the opt-in
 * is a wallet signature. The redaction is done by CONSTRUCTING the outward object from a
 * whitelist (`publicActivity`), never by deleting fields off the internal one - a deleted
 * field comes back the moment someone adds a spread. When sharing is off we ship counts
 * and timestamps only: no sizes, no entry prices, no open position, no quote volume, i.e.
 * nothing you could re-derive a PnL from. A trade ledger with prices IS a PnL.
 *
 * What this does NOT do, and what the UI says out loud: make anyone's trading private.
 * Every trade here was decoded from public chain data. The only claim is "not shown on
 * this profile".
 */

// ---------------------------------------------------------------------------
// Preferences (wallet-signed, durable)
// ---------------------------------------------------------------------------

export interface ProfilePrefs {
  name: string;
  bio: string;
  /** Opt-in. Default false, and every read path treats absent as false. */
  sharePnl: boolean;
  /** Signed timestamp of the last accepted write - also the replay guard. */
  updatedAt: number;
}

const KEY = "profiles"; // address(lowercase) -> ProfilePrefs
type Store = Record<string, ProfilePrefs>;
const empty = (): Store => ({});
const MAX_PROFILES = 20_000; // bound the blob; every entry costs the owner a signature

export const NAME_MAX = 24;
export const BIO_MAX = 160;

// Mirrored byte-for-byte in lib/client/profile.ts. The signed message is built from the
// CLEANED values on both sides, so any drift here rejects every save with a 403.
//
// MUST BE IDEMPOTENT: clean(clean(x)) === clean(x). The client cleans once to build the
// message and once for the body; the server cleans that body again and the message builder
// cleans a third time. Without the SECOND trim, a name whose 24-char truncation happens to
// land on a space loses that space on the next pass, the two sides sign different bytes,
// and every such save 403s.
const clean = (v: unknown, n: number) =>
  String(v ?? "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n)
    .trim();
export const cleanName = (v: unknown) => clean(v, NAME_MAX);
export const cleanBio = (v: unknown) => clean(v, BIO_MAX);

/** The canonical message a wallet signs to set its own profile. */
export function profileMessage(f: { address: string; name: string; bio: string; sharePnl: boolean; at: number }): string {
  return [
    "0xvault.fun profile",
    `address: ${getAddress(f.address)}`,
    `name: ${cleanName(f.name) || "-"}`,
    `bio: ${cleanBio(f.bio) || "-"}`,
    `pnl: ${f.sharePnl ? "public" : "private"}`,
    `at: ${f.at}`,
  ].join("\n");
}

/** How far the signed `at` may sit from server time. Bounds replay of a captured message. */
export const SIGN_WINDOW_MS = 10 * 60_000;

const DEFAULTS: ProfilePrefs = { name: "", bio: "", sharePnl: false, updatedAt: 0 };

export async function getPrefs(address: string): Promise<ProfilePrefs> {
  const lc = (address || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(lc)) return { ...DEFAULTS };
  const s = await kvLoad<Store>(KEY, empty());
  const p = s[lc];
  // Absent, or a blob written by an older shape: default to PRIVATE. Never `?? true`.
  return { name: String(p?.name ?? ""), bio: String(p?.bio ?? ""), sharePnl: p?.sharePnl === true, updatedAt: Number(p?.updatedAt) || 0 };
}

/**
 * Store a wallet's own prefs. The caller has ALREADY verified the signature over
 * `profileMessage(...)` - this only enforces freshness, monotonicity and the store cap.
 *
 * Turning sharing off never deletes the record: the stored `updatedAt` is what stops a
 * captured "pnl: public" message from being replayed to switch it back on. The PnL itself
 * disappears from every payload the moment `sharePnl` is false, which is the promise made
 * to the user; the tombstone is bookkeeping they never see.
 */
export async function setPrefs(input: { address: string; name: string; bio: string; sharePnl: boolean; at: number }): Promise<ProfilePrefs> {
  const lc = getAddress(input.address).toLowerCase();
  const at = Math.trunc(Number(input.at));
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > SIGN_WINDOW_MS) {
    throw Object.assign(new Error("signature expired - try again"), { status: 400 });
  }
  const next: ProfilePrefs = { name: cleanName(input.name), bio: cleanBio(input.bio), sharePnl: input.sharePnl === true, updatedAt: at };
  return kvMutate<Store, ProfilePrefs>(KEY, empty, (s) => {
    const cur = s[lc];
    // Strictly newer only: a replayed older message must not revert a later choice.
    if (cur && Number(cur.updatedAt) >= at) return { result: cur };
    if (!cur && Object.keys(s).length >= MAX_PROFILES) {
      throw Object.assign(new Error("profile store full"), { status: 507 });
    }
    s[lc] = next;
    return { next: s, result: next };
  });
}

// ---------------------------------------------------------------------------
// Badges
// ---------------------------------------------------------------------------

/**
 * Badges come from lib/server/badges.ts, which is the ONE registry the token cards, the
 * feed and the SafetyPanel already read. The profile does not keep its own copy and does
 * not re-word them: the chip and its qualifier are drawn by components/BadgeChip.tsx, so
 * "Vetted" cannot read as a stronger claim here than it does anywhere else.
 */
async function badgesFor(address: string): Promise<BadgeState> {
  return badgeStateOf(address).catch(() => ({ kyc: false, vetted: false }));
}

// ---------------------------------------------------------------------------
// ENS (best effort, never on the critical path)
// ---------------------------------------------------------------------------

const ENS_RPC = process.env.ENS_RPC_URL?.trim() || "https://ethereum-rpc.publicnode.com";
// Keep this local instead of importing the `viem/chains` barrel. That barrel currently
// pulls every chain definition into Next's server graph, including Tempo's dynamic AMM
// loader, which produces a critical-dependency warning in otherwise clean builds.
const ensMainnet = defineChain({
  id: 1,
  name: "Ethereum",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [ENS_RPC] } },
  contracts: {
    ensUniversalResolver: {
      address: "0xeeeeeeee14d718c2b47d9923deab1335e144eeee",
      blockCreated: 23_085_558,
    },
    multicall3: {
      address: "0xca11bde05977b3631167028862be2a173976ca11",
      blockCreated: 14_353_601,
    },
  },
});
let ensClient: ReturnType<typeof createPublicClient> | null = null;

/** Reverse-resolve on ETHEREUM MAINNET regardless of the viewed chain - that is where ENS
 *  lives. Failure is "" (no name), cached like a hit so a dead RPC costs one call per
 *  window rather than one per request. */
const ensCache = swrCache<[], string>(
  async (addr) => {
    try {
      if (!ensClient) ensClient = createPublicClient({ chain: ensMainnet, transport: http(ENS_RPC, { timeout: 3000, retryCount: 0 }) });
      const n = await ensClient.getEnsName({ address: getAddress(addr) });
      return typeof n === "string" && n.length <= 80 ? n : "";
    } catch {
      return "";
    }
  },
  { fresh: 10 * 60_000, stale: 60 * 60_000, max: 500, serveStaleOnError: true },
);

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
}

// ---------------------------------------------------------------------------
// Identity payload (cheap: feed cache only)
// ---------------------------------------------------------------------------

export interface ProfileToken {
  address: string;
  name: string;
  symbol: string;
  logo: string;
  mode: Mode;
  graduated: boolean;
  progressBps: number;
  priceUsd: number;
  mcapUsd: number;
  /** The market cap in the quote asset's own units, plus that unit, plus the reads that did
   *  not come back (lib/unread.ts). `mcapUsd` is the PRODUCT of the figure and the quote
   *  asset's USD price, so it can lose either half - and with the reference refused it is a
   *  multiple of ./server/prices' anchor. These three are what let the profile print what was
   *  actually read instead of laundering a constant through a dollar sign. See lib/usd.ts. */
  mcapBase: number;
  quoteSymbol: string;
  unread: string[];
  createdAt: number;
}

export interface ChainCount {
  chain: string;
  label: string;
  color: string;
  count: number;
}

export interface ProfileIdentity {
  address: string;
  ens: string;
  chain: string;
  name: string;
  bio: string;
  /** Whether this wallet publishes its PnL. Public on purpose: the profile has to be able
   *  to say "hidden by the owner" rather than silently render nothing. */
  sharePnl: boolean;
  /** Platform badges, straight from the shared registry. Rendered by BadgeChips. */
  badges: BadgeState;
  launches: number; // this chain
  launchesAll: number; // every chain we could read
  firstLaunch: number;
  chains: ChainCount[];
  created: ProfileToken[];
}

const toProfileToken = (t: TokenSummary): ProfileToken => ({
  address: t.address,
  name: t.name,
  symbol: t.symbol,
  logo: t.logo,
  mode: t.mode,
  graduated: t.graduated,
  progressBps: t.progressBps,
  priceUsd: t.priceUsd,
  mcapUsd: t.mcapUsd,
  mcapBase: t.mcapBase,
  quoteSymbol: t.quoteSymbol,
  unread: t.unread ?? [],
  createdAt: t.createdAt,
});

/** creator(lowercase) -> launch count, per chain. ONE shared entry for the whole app, not
 *  one fan-out per profile viewed: the feed's own cache is only 6s fresh, so a per-address
 *  cache would re-scan every chain on every poll. */
type CreatorIndex = Record<string, Record<string, number>>;

/** Last known index. A refresh MERGES onto this instead of replacing it: a chain that did
 *  not answer this round is unknown, not empty, and overwriting the good map with a partial
 *  one made the profile's chain list flicker between 4 chains and 1 as refreshes landed. */
let lastIndex: CreatorIndex = {};

const creatorIndex = swrCache<[], CreatorIndex>(
  async () => {
    const out: CreatorIndex = { ...lastIndex };
    await mapLimited(CHAINS, 4, async (c) => {
      try {
        // Per-chain cap, so one chain whose RPC is refusing connections (viem retries a
        // 10s timeout three times) cannot hold the WHOLE index open. Generous on purpose:
        // a healthy chain with a cold feed genuinely takes ~20s to scan, and cutting it
        // short would drop a chain the wallet really did launch on. A chain that misses
        // the window is simply not counted this round and is retried on the next refresh.
        const ts = await withTimeout(listTokens(c.key), 20_000, null as TokenSummary[] | null);
        if (!ts) return;
        const m: Record<string, number> = {};
        for (const t of ts) {
          const k = (t.creator || "").toLowerCase();
          if (k) m[k] = (m[k] ?? 0) + 1;
        }
        out[c.key] = m;
      } catch {
        /* chain unreachable right now - omit it rather than failing the whole profile */
      }
    });
    lastIndex = out;
    return out;
  },
  { fresh: 60_000, stale: 600_000, max: 4, serveStaleOnError: true },
);

export async function profileIdentity(chainKey: string, address: string): Promise<ProfileIdentity> {
  const addr = getAddress(address);
  const lc = addr.toLowerCase();
  const cfg = getChain(chainKey);

  const [prefs, badges, tokens, ens, index] = await Promise.all([
    getPrefs(lc),
    badgesFor(lc),
    listTokens(cfg.key).catch(() => [] as TokenSummary[]),
    // Never block first paint on a mainnet round trip; the next poll picks up the name.
    withTimeout(ensCache(lc), 1500, ""),
    // Same for the cross-chain index: while it is still warming, serve whatever it already
    // knows (lastIndex) rather than an empty map, so the chain list only ever grows.
    withTimeout(creatorIndex("all").catch(() => lastIndex), 4000, lastIndex),
  ]);

  const created = tokens.filter((t) => (t.creator || "").toLowerCase() === lc).map(toProfileToken);
  const chains: ChainCount[] = Object.entries(index)
    .map(([key, m]) => ({ chain: key, label: getChain(key).label, color: getChain(key).color, count: m[lc] ?? 0 }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count);
  // The viewed chain always counts, even if the cross-chain index has not warmed yet.
  if (created.length && !chains.some((c) => c.chain === cfg.key)) {
    chains.unshift({ chain: cfg.key, label: cfg.label, color: cfg.color, count: created.length });
  }

  return {
    address: addr,
    ens,
    chain: cfg.key,
    name: prefs.name,
    bio: prefs.bio,
    sharePnl: prefs.sharePnl,
    badges,
    launches: created.length,
    launchesAll: chains.reduce((s, c) => s + c.count, 0),
    firstLaunch: created.reduce((m, t) => (t.createdAt && (!m || t.createdAt < m) ? t.createdAt : m), 0),
    chains,
    created,
  };
}

// ---------------------------------------------------------------------------
// Activity + PnL (expensive: decoded trade history)
// ---------------------------------------------------------------------------

/** Newest N launches on the chain are scanned for this wallet's trades. Every token costs
 *  a decoded log scan, so this is a hard bound and the payload says when it bit. */
const MAX_SCAN = 40;
/** The trade store answers a token's newest PAD_LIMIT trades (lib/server/tradeIndexer.ts): a tape that long may have cut
 *  this wallet's oldest ones. */
const STORE_TAPE_CAP = 10_000;

interface TokenPnl {
  realizedQuote: number;
  quoteSymbol: string;
  quoteUsdRate: number;
  /** The rate above came back as ./prices' fixed anchor rather than a live quote. Every USD
   *  figure this module publishes is `<a quote figure> * quoteUsdRate`, so without this the
   *  payload cannot tell "-$3,000 realised" from "-5 WBNB realised times a constant". */
  quoteUsdUnread: boolean;
  openQty: number;
  /** Quote units still paid for `openQty` (average cost of what is still held). */
  openCostQuote: number;
  volumeQuote: number;
  /** True when a sell had no tracked cost basis (tokens acquired outside these venues),
   *  so the realised figure for that token is incomplete rather than merely approximate. */
  partial: boolean;
}

/**
 * Weighted-average-cost realised PnL from one token's decoded trades.
 *
 * Amounts come from the VENUE's own events - curve `CurveTrade`, and the pool's `Swap` -
 * so they are measured AT THE POOL, before the router skims the platform fee and before
 * the token's transfer tax. That is stated in the UI; it is not a rounding detail.
 */
function tokenPnl(mine: Trade[], quoteSymbol: string, quoteUsdRate: number, quoteUsdUnread: boolean): TokenPnl {
  let qty = 0; // token units bought here and not yet sold
  let cost = 0; // quote units paid for `qty`
  let realized = 0;
  let volume = 0;
  let partial = false;
  for (const t of mine) {
    const tokens = Number(t.tokenAmount) || 0;
    const quote = Number(t.baseAmount) || 0;
    if (!(tokens > 0)) continue;
    volume += quote;
    if (t.side === "buy") {
      qty += tokens;
      cost += quote;
      continue;
    }
    const matched = Math.min(tokens, qty);
    if (matched < tokens) partial = true; // sold more than we ever saw them buy here
    if (matched > 0) {
      const proceeds = quote * (matched / tokens);
      const basis = qty > 0 ? (cost * matched) / qty : 0;
      realized += proceeds - basis;
      qty -= matched;
      cost -= basis;
    }
  }
  return { realizedQuote: realized, quoteSymbol, quoteUsdRate, quoteUsdUnread, openQty: qty, openCostQuote: cost, volumeQuote: volume, partial };
}

interface FullTraded {
  address: string;
  name: string;
  symbol: string;
  logo: string;
  trades: number;
  buys: number;
  sells: number;
  firstAt: number;
  lastAt: number;
  taxBps: number;
  /** The token's current price in quote units (0 = unread): values what is still held. */
  priceBase: number;
  pnl: TokenPnl;
  /** This wallet's own trades on the token (oldest first) - for the OWNER's P&L view only;
   *  publicActivity never copies it out. */
  tape: PnlTrade[];
}

interface FullActivity {
  address: string;
  chain: string;
  traded: FullTraded[];
  trades: number;
  buys: number;
  sells: number;
  firstTrade: number;
  lastTrade: number;
  scanned: number;
  total: number;
  truncated: boolean;
  /** Platform fee in bps, read from the router. -1 = the node would not answer, in which
   *  case we show no fee estimate at all rather than a plausible-looking guess. */
  platformBps: number;
  /** Elysium: this wallet's trades on OTHER launchpads (the ElysPad indexer). `latest` = only the latest N were read
   *  ("showing the latest N"); `complete` false = the indexer is still reading this wallet's history. */
  otherLaunchpads?: { trades: number; latest: number | null; complete: boolean };
  /** Elysium: the indexer's per-wallet trades did not read (other launchpads' rows are missing, not absent) */
  otherLaunchpadsUnread?: boolean;
}

// Unknown is NOT cached - a node blip must not pin "no fee data" for the process lifetime.
const feeBpsCache = new Map<string, number>();
async function platformFeeBps(chainKey: string): Promise<number> {
  const c = clientsFor(chainKey);
  const hit = feeBpsCache.get(c.cfg.key);
  if (hit !== undefined) return hit;
  try {
    const v = Number(await c.publicClient.readContract({ address: c.addr.router, abi: routerAbi, functionName: "platformFeeBps" }));
    if (Number.isFinite(v) && v >= 0 && v <= 10_000) {
      feeBpsCache.set(c.cfg.key, v);
      return v;
    }
  } catch {
    /* fall through to unknown */
  }
  return -1;
}

async function scanActivity(key: string): Promise<FullActivity> {
  const [chainKey, lc] = key.split("|");
  const cfg = getChain(chainKey);
  const all = await listTokens(cfg.key).catch(() => [] as TokenSummary[]);
  const scan = all.slice(0, MAX_SCAN); // listTokens is newest-first
  const platformBps = await platformFeeBps(cfg.key).catch(() => -1);

  const rows = await mapLimited(scan, 4, async (t) => {
    // Arc v4 launcher tokens trade on the launcher's hook pool, whose tape is NOT in the pad-log
    // store getTrades reads (it comes back empty), so read theirs directly - oldest first, as
    // tokenPnl's average-cost walk requires.
    // THE TRADE STORE FIRST (lib/server/tradeIndexer.ts padTrades): the same tape the token page's chart and trades list
    // show. The direct readers below came back EMPTY for Arc UNIPAD (an AS-launcher token: 9,059 trades in the store), so
    // a wallet with dozens of UNIPAD buys showed no activity and no P&L (2026-11-11, owner: "what's in the wallet doesn't
    // reflect on the dapp"). Oldest first, as tokenPnl's average-cost walk requires; a tape at the store's per-token cap
    // may be missing this wallet's oldest trades, so its P&L is marked partial instead of silently short.
    const stored = storeReady() ? (() => { try { return padTrades(cfg.key, t.address, null).trades; } catch { return null; } })() : null;
    const v4 = !stored?.length && cfg.key === "arc-mainnet" && (await isArcLauncherToken(t.address).catch(() => false));
    const trades = stored?.length
      ? stored.slice().sort((a, b) => a.time - b.time)
      : v4
        ? ((await arcLauncherTrades(t.address).catch(() => null)) ?? []).slice().sort((a, b) => a.time - b.time)
        : await getTrades(cfg.key, t.address).catch(() => [] as Trade[]);
    const tapeCapped = !!stored && stored.length >= STORE_TAPE_CAP;
    const mine = trades.filter((x) => (x.trader || "").toLowerCase() === lc);
    if (mine.length === 0) return null;
    // The summary already carries the server-side USD conversion for this token's quote
    // asset; fall back to the price table when the token has no live price yet.
    //
    // AND WHICHEVER BRANCH ANSWERS, IT SAYS WHERE ITS RATE CAME FROM. The summary carries
    // `unread` for exactly this; the fallback used the BLIND getter, whose own docstring
    // says it "cannot say where it came from" - so with CoinGecko refused this wallet's
    // realised PnL, its volume and its estimated fees were all `<quote figure> x 600` and
    // nothing downstream could tell. `!live && usd > 0` is the shared gate (see ./prices).
    const fromSummary = t.priceBase > 0 && t.priceUsd > 0;
    const q = fromSummary ? null : await quoteUsdInfo(t.quoteSymbol).catch(() => ({ usd: 0, live: false }));
    const rate = fromSummary ? t.priceUsd / t.priceBase : (q?.usd ?? 0);
    const rateUnread = fromSummary ? isUnread(t, UNREAD_QUOTE_USD) : !!q && !q.live && q.usd > 0;
    const row: FullTraded = {
      address: t.address,
      name: t.name,
      symbol: t.symbol,
      logo: t.logo,
      trades: mine.length,
      buys: mine.filter((x) => x.side === "buy").length,
      sells: mine.filter((x) => x.side === "sell").length,
      firstAt: mine[0]?.time ?? 0,
      lastAt: mine[mine.length - 1]?.time ?? 0,
      taxBps: t.taxBps,
      priceBase: t.priceBase > 0 ? t.priceBase : 0,
      pnl: (() => { const p = tokenPnl(mine, t.quoteSymbol, rate, rateUnread); return tapeCapped ? { ...p, partial: true } : p; })(),
      tape: mine.map((x) => ({ time: x.time, side: x.side, tokens: Number(x.tokenAmount) || 0, quote: Number(x.baseAmount) || 0 })),
    };
    return row;
  });

  // ELYSIUM: every other launchpad's token this wallet traded (Volta, Boxa, Montra…), from the ElysPad indexer's own
  // per-wallet trades (lib/server/elysiumWalletTrades.ts); our pad's launches above keep their own tapes. Average cost in
  // HYPE from landed trades only; an unknown price leaves the held value unread ("-"), never 0.
  const ours = new Set(scan.map((t) => t.address.toLowerCase()));
  const ext = cfg.key === "elysium-mainnet" ? await elysiumWalletTrades(lc).catch(() => null) : null;
  const extRows: FullTraded[] = [];
  if (ext?.available) {
    for (const [token, list] of tradesByToken(ext, ours)) {
      const m = ext.tokens.get(token);
      const mine = list.map((x): Trade => ({ time: x.time, side: x.side, priceBase: x.tokens > 0 ? x.hype / x.tokens : 0, baseAmount: x.hype, tokenAmount: x.tokens, trader: lc, txHash: x.tx, venue: "pool" }));
      const priceBase = m?.priceHype ?? (m?.priceUsd && ext.hypeUsd ? m.priceUsd / ext.hypeUsd : 0);
      extRows.push({
        address: getAddress(token), name: m?.name || token.slice(0, 8), symbol: m?.symbol || "", logo: "",
        trades: mine.length, buys: mine.filter((x) => x.side === "buy").length, sells: mine.filter((x) => x.side === "sell").length,
        firstAt: mine[0]?.time ?? 0, lastAt: mine[mine.length - 1]?.time ?? 0, taxBps: 0,
        priceBase: priceBase > 0 ? priceBase : 0,
        // a capped or still-reading history may be missing this wallet's oldest buys: partial, never a confident basis
        pnl: (() => { const p = tokenPnl(mine, "HYPE", ext.hypeUsd ?? 0, ext.hypeUsd == null); return ext.truncated || !ext.complete ? { ...p, partial: true } : p; })(),
        tape: mine.map((x) => ({ time: x.time, side: x.side, tokens: x.tokenAmount, quote: x.baseAmount })),
      });
    }
  }

  const traded = [...rows.filter((r): r is FullTraded => r !== null), ...extRows].sort((a, b) => b.lastAt - a.lastAt);
  return {
    address: getAddress(lc),
    chain: cfg.key,
    traded,
    trades: traded.reduce((s, r) => s + r.trades, 0),
    buys: traded.reduce((s, r) => s + r.buys, 0),
    sells: traded.reduce((s, r) => s + r.sells, 0),
    firstTrade: traded.reduce((m, r) => (r.firstAt && (!m || r.firstAt < m) ? r.firstAt : m), 0),
    lastTrade: traded.reduce((m, r) => Math.max(m, r.lastAt), 0),
    scanned: scan.length,
    total: all.length,
    truncated: all.length > scan.length,
    platformBps,
    ...(ext?.available ? { otherLaunchpads: { trades: ext.trades.length, latest: ext.truncated ? ext.limit ?? ext.trades.length : null, complete: ext.complete } } : {}),
    ...(cfg.key === "elysium-mainnet" && !ext ? { otherLaunchpadsUnread: true } : {}),
  };
}

const activityCache = swrCache<[], FullActivity>(scanActivity, {
  fresh: 30_000,
  stale: 5 * 60_000,
  max: 200,
  // A profile that already rendered must degrade to a slightly old number, not to an error.
  serveStaleOnError: true,
});

// ---------------------------------------------------------------------------
// The redacted, outward-facing activity payload
// ---------------------------------------------------------------------------

export interface PublicTradedToken {
  address: string;
  name: string;
  symbol: string;
  logo: string;
  trades: number;
  buys: number;
  sells: number;
  lastAt: number;
  /** PnL block. Present ONLY when this wallet opted in. Everything money-shaped lives in
   *  here, so "private" is enforced by this key being absent, not by zeroing fields. */
  pnl?: {
    realizedUsd: number;
    realizedQuote: number;
    quoteSymbol: string;
    /** See `PublicPnl.unread`. Per row, because a wallet can hold a WETH pair whose rate
     *  read and a WBNB pair whose rate did not. */
    unread: string[];
    openQty: number;
    /** What is still held, at the current price (0 when the price is unread). */
    valueUsd: number;
    /** `valueUsd` minus the average cost of what is still held. */
    unrealizedUsd: number;
    partial: boolean;
  };
}

/**
 * A WALLET'S MONEY, AND WHICH HALF OF EACH FIGURE WAS ACTUALLY READ.
 *
 * Every number here is `<a figure in the pair's quote asset> * <that asset's USD price>`, the
 * same two-read product as a market cap, and this payload used to publish only the product.
 * So `PnlPanel` printed `+$1.2K realised / $8.4K volume` and `WalletLeaderboard` ranked on it
 * with CoinGecko refused, off ./server/prices' fixed anchor, with nothing on either surface
 * saying so - and a leaderboard is a claim about a person, published under their address.
 *
 * The quote twins ride along and `unread` names the missing half, in the vocabulary of
 * `lib/unread.ts`. `quoteSymbol` is the unit only when EVERY traded pair shares one; a wallet
 * spanning WETH and USDC pairs has no unit to fall back to, and `lib/usd.ts` withholds rather
 * than inventing one (its `no-unit` state, which is the one place a dash is right).
 */
export interface PublicPnl {
  realizedUsd: number;
  volumeUsd: number;
  /** Estimated platform fee + creator tax across this wallet's traded volume. -1 when the
   *  platform fee could not be read. NOT subtracted from `realizedUsd` - it is shown next
   *  to it so the headline number is never mistaken for net. */
  feeEstUsd: number;
  /** The three figures above in quote units. `feeEstQuote` is -1 alongside `feeEstUsd`. */
  realizedQuote: number;
  volumeQuote: number;
  feeEstQuote: number;
  /** The single quote asset every traded pair shares, or "" when they do not share one. */
  quoteSymbol: string;
  /** The reads that did not come back, by name. A sum is unfounded the moment ANY row in it
   *  is: the rows are added, and nothing on screen could say which one carried the anchor. */
  unread: string[];
  /** Sum of `valueUsd` / `unrealizedUsd` over the traded rows (the held part only). */
  holdingsUsd: number;
  unrealizedUsd: number;
  tokens: number;
  wins: number;
  losses: number;
  partial: boolean;
}

export interface PublicActivity {
  address: string;
  chain: string;
  /** Aggregates only - safe whether or not PnL is shared. */
  trades: number;
  buys: number;
  sells: number;
  tokens: number;
  firstTrade: number;
  lastTrade: number;
  scanned: number;
  total: number;
  truncated: boolean;
  /** Elysium: trades on other launchpads (see FullActivity.otherLaunchpads) */
  otherLaunchpads?: { trades: number; latest: number | null; complete: boolean };
  otherLaunchpadsUnread?: boolean;
  sharePnl: boolean;
  traded: PublicTradedToken[];
  /** null whenever sharing is off. */
  pnl: PublicPnl | null;
}

/** Build the outward payload from a whitelist. The `share` flag decides whether the money
 *  fields are ever constructed - they are not computed-then-hidden. */
function publicActivity(f: FullActivity, share: boolean): PublicActivity {
  const usd = (t: FullTraded) => t.pnl.realizedQuote * t.pnl.quoteUsdRate;
  const heldUsd = (t: FullTraded) => t.pnl.openQty * t.priceBase * t.pnl.quoteUsdRate;
  const base: PublicActivity = {
    address: f.address,
    chain: f.chain,
    trades: f.trades,
    buys: f.buys,
    sells: f.sells,
    tokens: f.traded.length,
    firstTrade: f.firstTrade,
    lastTrade: f.lastTrade,
    scanned: f.scanned,
    total: f.total,
    truncated: f.truncated,
    ...(f.otherLaunchpads ? { otherLaunchpads: f.otherLaunchpads } : {}),
    ...(f.otherLaunchpadsUnread ? { otherLaunchpadsUnread: true } : {}),
    sharePnl: share,
    traded: f.traded.map((t) => ({
      address: t.address,
      name: t.name,
      symbol: t.symbol,
      logo: t.logo,
      trades: t.trades,
      buys: t.buys,
      sells: t.sells,
      lastAt: t.lastAt,
    })),
    pnl: null,
  };
  if (!share) return base;

  base.traded = f.traded.map((t, i) => ({
    ...base.traded[i],
    pnl: {
      realizedUsd: usd(t),
      realizedQuote: t.pnl.realizedQuote,
      quoteSymbol: t.pnl.quoteSymbol,
      unread: t.pnl.quoteUsdUnread ? [UNREAD_QUOTE_USD] : [],
      openQty: t.pnl.openQty,
      valueUsd: heldUsd(t),
      unrealizedUsd: t.priceBase > 0 ? (t.pnl.openQty * t.priceBase - t.pnl.openCostQuote) * t.pnl.quoteUsdRate : 0,
      partial: t.pnl.partial,
    },
  }));
  const closed = f.traded.filter((t) => t.sells > 0);
  const volumeUsd = f.traded.reduce((s, t) => s + t.pnl.volumeQuote * t.pnl.quoteUsdRate, 0);
  const feeRate = (t: FullTraded) => (f.platformBps + t.taxBps) / 10_000;
  const feeEstUsd =
    f.platformBps < 0 ? -1 : f.traded.reduce((s, t) => s + t.pnl.volumeQuote * t.pnl.quoteUsdRate * feeRate(t), 0);
  // ONE unfounded row makes the whole sum unfounded, and the unit survives only if every row
  // shares it. Same rule as `lib/usd.ts`'s `totalUsd`, applied here because these sums are
  // computed server-side and the client only ever sees the results.
  const syms = new Set(f.traded.map((t) => t.pnl.quoteSymbol).filter(Boolean));
  base.pnl = {
    realizedUsd: closed.reduce((s, t) => s + usd(t), 0),
    volumeUsd,
    feeEstUsd,
    realizedQuote: closed.reduce((s, t) => s + t.pnl.realizedQuote, 0),
    volumeQuote: f.traded.reduce((s, t) => s + t.pnl.volumeQuote, 0),
    feeEstQuote: f.platformBps < 0 ? -1 : f.traded.reduce((s, t) => s + t.pnl.volumeQuote * feeRate(t), 0),
    quoteSymbol: syms.size === 1 ? [...syms][0] : "",
    unread: f.traded.some((t) => t.pnl.quoteUsdUnread) ? [UNREAD_QUOTE_USD] : [],
    holdingsUsd: f.traded.reduce((s, t) => s + heldUsd(t), 0),
    unrealizedUsd: f.traded.reduce((s, t) => s + (t.priceBase > 0 ? (t.pnl.openQty * t.priceBase - t.pnl.openCostQuote) * t.pnl.quoteUsdRate : 0), 0),
    tokens: closed.length,
    // Counted on the QUOTE figure, not the product. A win is a win in either unit when the
    // rate is positive, and when there is no reference at all the product is 0 for every
    // token - which would report a wallet that closed ten green positions as 0 wins,
    // 0 losses. The sign is a reading; the conversion is not needed to state it.
    wins: closed.filter((t) => t.pnl.realizedQuote > 0).length,
    losses: closed.filter((t) => t.pnl.realizedQuote < 0).length,
    partial: closed.some((t) => t.pnl.partial),
  };
  return base;
}

/** Trades + (only if the wallet opted in) PnL, for one wallet on one chain. */
export async function profileActivity(chainKey: string, address: string): Promise<PublicActivity> {
  const lc = getAddress(address).toLowerCase();
  const cfg = getChain(chainKey);
  // Prefs are read OUTSIDE the cache, so flipping the toggle takes effect on the very next
  // request instead of when a cached payload happens to expire.
  const [full, prefs] = await Promise.all([activityCache(`${cfg.key}|${lc}`), getPrefs(lc)]);
  return publicActivity(full, prefs.sharePnl);
}

// ---------------------------------------------------------------------------
// The OWNER's positions (signed-in wallet only - the route checks the session)
// ---------------------------------------------------------------------------

export interface OwnPosition {
  chain: string;
  address: string;
  name: string;
  symbol: string;
  logo: string;
  quoteSymbol: string;
  /** USD per quote unit; null when that rate did not read live. */
  quoteUsd: number | null;
  /** current price in quote units; null = unread */
  priceQuote: number | null;
  pos: Position;
  val: Valued;
}

/**
 * Every launch this wallet traded on one chain, as positions with average cost (fees included,
 * lib/pnl.ts). Off the SAME cached scan the public profile uses (activityCache), so a viewer adds
 * no RPC beyond that one scan per wallet per 30 s. Held quantity is the tape's: tokens received by
 * transfer are not on it (the client merges the wallet balance it already reads).
 */
export async function ownPositions(chainKey: string, address: string): Promise<{ chain: string; positions: OwnPosition[]; truncated: boolean; feeBps: number; otherLaunchpads: FullActivity["otherLaunchpads"] | null; otherLaunchpadsUnread: boolean }> {
  const lc = getAddress(address).toLowerCase();
  const cfg = getChain(chainKey);
  const full = await activityCache(`${cfg.key}|${lc}`);
  const feeBps = full.platformBps >= 0 ? full.platformBps : 0;
  const positions = full.traded.map((t) => {
    const pos = positionFromTrades(t.tape ?? [], feeBps);
    const priceQuote = t.priceBase > 0 ? t.priceBase : null;
    return {
      chain: cfg.key, address: t.address, name: t.name, symbol: t.symbol, logo: t.logo,
      quoteSymbol: t.pnl.quoteSymbol,
      quoteUsd: t.pnl.quoteUsdRate > 0 && !t.pnl.quoteUsdUnread ? t.pnl.quoteUsdRate : null,
      priceQuote, pos, val: valuePosition(pos, priceQuote),
    };
  });
  return { chain: cfg.key, positions, truncated: full.truncated, feeBps: full.platformBps, otherLaunchpads: full.otherLaunchpads ?? null, otherLaunchpadsUnread: !!full.otherLaunchpadsUnread };
}
