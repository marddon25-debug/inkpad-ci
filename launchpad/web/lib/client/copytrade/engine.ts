"use client";
// The pump.fun copier, running IN THIS TAB. Nothing here runs on a server and no key leaves the
// page: the copy wallets are derived from the user's own Solana wallet signature
// (lib/copytrade/wallets.ts) and held as non-extractable WebCrypto keys in memory. Close the tab
// and copying stops; open it again, sign again, and the same wallets (and their tokens) are back.
//
// Hot path, per followed wallet:
//   logsSubscribe(mentions: [wallet], processed)  - one websocket, one subscription per target
//   → decode the pump TradeEvent / PumpSwap Buy/SellEvent from the notification's log lines
//   → size it (lib/copytrade/sizing.ts) against the event's own post-trade reserves
//   → build the copy locally (lib/copytrade/pumpTx.ts) on a blockhash refreshed every 2 s
//   → sign with the copy wallet → broadcast to Helius Sender (staked + Jito, keyless) and the RPC
// No quote API and no getTransaction sit between "seen" and "sent"; the only reads in the path
// are cached after the first trade of a mint (its token program, a pool's vaults) and, for a
// mirrored curve sell, the target's remaining balance.
//
// Persisted (localStorage, behind try/catch): targets and their settings, positions, the feed
// and today's spend. Never a key, a seed or the signature.
import {
  getBase58Decoder, getBase64EncodedWireTransaction, getSignatureFromTransaction, getTransactionEncoder, signTransaction, type Address,
} from "@solana/kit";
import { getWallets } from "@wallet-standard/app";
import type { WalletAccount } from "@wallet-standard/base";
import { getHub } from "@/lib/client/wallets/hub";
import { withBase } from "@/lib/basePath";
import { stockFeeWalletSol } from "@/lib/stocks";
import { PUMP_AMM_PROGRAM, PUMP_PROGRAM, WSOL_MINT, isSwapLike, logsUseToken2022, tradesBy, type TargetTrade } from "@/lib/copytrade/pumpEvents";
import {
  AMM_GLOBAL_CONFIG, CURVE_BUYBACK_WALLETS, PUMP_GLOBAL, SENDER_TIP_ACCOUNTS, TOKEN_PROGRAM, ammBuybackAtas, ata, bondingCurvePda,
  buildCopyTx, canonicalPoolPda, createAltIx, extendAltIx, speedTableAddresses, speedTablePda, parseAmmBuybacks, parseCurve, parseCurveBuybacks, parsePool, tokenProgramOf, transferSol,
  unitsFor, userVolumePda, type PoolInfo, type TradeLeg, type Venue,
} from "@/lib/copytrade/pumpTx";
import {
  DEFAULT_SETTINGS, buyAmounts, copyFeeBps, splitReferral, lessSlippage, quoteBuy, dayKey, decideCopy, exitFor, mcapLamports, slippageFor, lamportsToSol, quoteSell, sanitizeSettings, sellAmounts, solToLamports, type TargetSettings,
} from "@/lib/copytrade/sizing";
import { ROUTE_SLIPPAGE_BPS, USDC_SOL_POOL, inSol, planRoutedBuy, planRoutedSell, toLamports, type QuoteRate } from "@/lib/copytrade/stable";
import { JupCache, jupLeg, jupQuoteOut, parseAlt, rateOf, type JupLeg } from "@/lib/client/copytrade/jupiter";
import { appFeeOf, splitAppFee } from "@/lib/appFee";
import { COPY_DERIVE_MESSAGE, copySeedFromSignature, deriveCopyWallet, exportSecret, type CopyWallet } from "@/lib/copytrade/wallets";

// ── Types ────────────────────────────────────────────────────────────────────────────────────
export type FeedStatus = "detected" | "skipped" | "sending" | "landed" | "failed" | "expired";
export interface FeedItem {
  id: string;
  at: number;
  target: string;
  targetLabel: string;
  side: "buy" | "sell";
  venue: "curve" | "amm" | "other";
  mint: string | null;
  targetSig: string;
  targetSol: number;
  /** Our copy, once one is decided. */
  copySig?: string;
  copySol?: number;
  copyTokens?: string;
  status: FeedStatus;
  reason?: string;
  /** Slippage the copy was sent with, bps. */
  slippageBps?: number;
  /** ms from the websocket notification to the copy's first broadcast. */
  detectToSentMs?: number;
  /** Slots between the target's trade and our copy landing (0 = same slot). */
  slotLag?: number;
  targetSlot?: number;
  manual?: boolean;
}
export interface Position {
  wallet: number;
  mint: string;
  tokens: string; // raw, bigint as string
  costLamports: string; // SOL spent on what is held (average cost basis)
  realizedLamports: string;
  buys: number;
  sells: number;
  lastTarget: string;
  /** Liquidation value of the bag now (lamports, after venue fees), from the venue's reserves. */
  valueLamports?: string;
  venue?: "curve" | "amm" | "other";
  markedAt?: number;
  /** Best value since the bag was opened (for the trailing stop), lamports. */
  peakLamports?: string;
  /** The take profit already sold part of this bag. */
  tpDone?: boolean;
  /** Market cap at the last mark, lamports (pump supply × venue price). */
  mcapLamports?: string;
}
/** What a followed wallet did in one coin, from the trades seen while copying (so a bag they held
 *  before we followed them is only partly known; `exact` says the remaining balance came from the
 *  venue's own event). Lamports / raw tokens as strings. */
export interface TraderBag { target: string; mint: string; spent: string; received: string; bought: string; sold: string; buys: number; sells: number; remaining: string; exact: boolean; at: number; /** What their remaining bag fetches now, lamports. */ valueLamports?: string }
/** "Potential plays & holds": wallets watched (never copied one by one) for confluence: when at
 *  least `minBuyers` of them buy the same coin within `windowMin`, a signal fires (alert, and a
 *  buy when `autoBuy`). */
export interface WatchConfig {
  /** `group`: a section of the list ("Leaderboard picks"); `stats`: what earned it a place (a tooltip). */
  wallets: WatchWallet[]; minBuyers: number; windowMin: number; autoBuy: boolean; buySol: number; walletIndex: number; maxMcapSol: number;
  /** A single watched buy worth at least this many USD is a signal on its own (0 = off). */
  bigBuyUsd: number;
  /** Which signals auto-buy: shared buys, big buys, or both. */
  autoOn: "confluence" | "big" | "both";
  /** Ignore watched buys smaller than this (SOL) when counting buyers. */
  minBuySol: number;
  slippageBps: number;
}
export interface WatchWallet { wallet: string; label: string; group?: string; stats?: string }
/** Watched wallets per tab (and so per relay stream, together with the copied ones). */
export const MAX_WATCH = 60;
export { LEADERBOARD_PICKS } from "@/lib/copytrade/picks";
import { LEADERBOARD_PICKS, OWNER_WATCH } from "@/lib/copytrade/picks";
export interface Signal { id: string; at: number; mint: string; kind: "confluence" | "big"; usd?: number; buyers: { wallet: string; label: string; sol: number; at: number }[]; mcapSol: number | null; venue: "curve" | "amm" | "other"; bought?: string; error?: string }
// The owner's starting list (2026-10-27): long-hold traders whose shared buys are worth a look.
const DEFAULT_WATCH: WatchConfig = { wallets: OWNER_WATCH.map((w) => ({ ...w })), minBuyers: 2, windowMin: 360, autoBuy: false, buySol: 0.05, walletIndex: 0, maxMcapSol: 5000, bigBuyUsd: 5000, autoOn: "both", minBuySol: 0.1, slippageBps: 2500 };
export interface TargetStats { copies: number; failed: number; skipped: number; spentLamports: string; realizedLamports: string; latencies: number[] }
/** rpcWs: one or more wss:// URLs, space or comma separated. */
export interface EngineConfig { rpcHttp: string; rpcWs: string; useSender: boolean; useRelay: boolean }
export interface EngineView {
  armed: boolean;
  unlocked: boolean;
  owner: string | null;
  wallets: { index: number; address: string; lamports: string | null }[];
  targets: TargetSettings[];
  stats: Record<string, TargetStats>;
  feed: FeedItem[];
  positions: Position[];
  traders: Record<string, TraderBag>;
  watch: WatchConfig;
  signals: Signal[];
  /** Per held coin: [ms, value lamports as number, mcap SOL] points since the tab opened. */
  charts: Record<string, [number, number, number][]>;
  alerts: { enabled: boolean; permission: NotificationPermission | "unsupported" };
  speedTables: Record<number, "ready" | "creating" | "none">;
  /** Copytrade referral: who referred this tab's owner, whether their share is paid, the fee rate. */
  referral: { by: string | null; active: boolean; feeBps: number };
  ws: "off" | "connecting" | "live" | "down";
  /** Each websocket's state (the stream is live while any one is). */
  sockets: { host: string; state: "connecting" | "live" | "down" }[];
  wsError: string;
  blockhashAgeMs: number | null;
  rpcMs: number | null;
  feeWallet: string | null;
  config: EngineConfig;
}

// The stream comes through UniPad's relay by default (lib/server/copytradeRelay.ts says why no
// keyless websocket works from a browser); a user's own wss (a Helius key) can be added beside it.
const DEFAULT_CONFIG: EngineConfig = { rpcHttp: "https://solana-rpc.publicnode.com", rpcWs: "", useSender: true, useRelay: true };
interface Sock { url: string; ws: WebSocket | null; state: "connecting" | "live" | "down"; error: string; subs: Map<number, string>; pending: Map<number, string>; backoff: number; reconnect: ReturnType<typeof setTimeout> | null; ping: ReturnType<typeof setInterval> | null }
const SENDER = "https://sender.helius-rpc.com/fast";
const PUBLIC_WS = ["wss://solana-rpc.publicnode.com", "wss://api.mainnet-beta.solana.com"];
const FALLBACK_HTTP = ["https://api.mainnet-beta.solana.com"];
const KEY = "unipad:copytrade:v1";
const ROUTED_CURVES = true;
/** Slippage on a routing hop through a quote coin's own pump venue (a memecoin: wider than Jupiter's). */
const HOP_SLIPPAGE_BPS = 1000;
/** How a copy of a coin not priced in SOL gets from / back to SOL: a Jupiter leg, or a pump leg on
 *  the quote coin's own venue (pre = before the coin leg, post = after). */
interface PumpHop { venue: Venue; amountIn: bigint; minOut: bigint }
interface CopyRoute { pre?: JupLeg; post?: JupLeg; preLeg?: PumpHop; postLeg?: PumpHop }
const STABLES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo"]);
const FEED_MAX = 200;
const TIP_MIN_DUAL = 1_000_000n; // Sender's floor for staked + Jito routing
const TIP_MIN_SWQOS = 500_000n; // Sender's floor for its swqos_only route

// ── Persistence (no secrets) ─────────────────────────────────────────────────────────────────
interface Saved { ref?: string | null; watchSeed?: number; alts: Record<string, string>; watch: WatchConfig; signals: Signal[]; alerts: boolean; rev?: number; quotes: Record<string, string>; traders: Record<string, TraderBag>; targets: TargetSettings[]; positions: Position[]; feed: FeedItem[]; stats: Record<string, TargetStats>; spent: Record<string, { day: string; lamports: string }>; config: EngineConfig; owner: string | null; walletCount: number }
function load(): Saved {
  const empty: Saved = { alts: {}, watch: DEFAULT_WATCH, signals: [], alerts: true, quotes: {}, traders: {}, targets: [], positions: [], feed: [], stats: {}, spent: {}, config: DEFAULT_CONFIG, owner: null, walletCount: 1 };
  try {
    const j = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!j || typeof j !== "object") return empty;
    return {
      traders: j.traders && typeof j.traders === "object" ? j.traders : {},
      quotes: j.quotes && typeof j.quotes === "object" ? j.quotes : {},
      alts: j.alts && typeof j.alts === "object" ? j.alts : {},
      ref: typeof j.ref === "string" && isAddr(j.ref) ? j.ref : null,
      watch: { ...DEFAULT_WATCH, ...(j.watch && typeof j.watch === "object" ? j.watch : {}), wallets: seedPicks(Array.isArray(j.watch?.wallets) ? j.watch.wallets.filter((w: { wallet?: unknown }) => typeof w?.wallet === "string").slice(0, MAX_WATCH) : DEFAULT_WATCH.wallets, (j.watchSeed ?? 0) < 1) },
      signals: Array.isArray(j.signals) ? j.signals.slice(0, 50) : [],
      alerts: j.alerts !== false,
      // rev 2 (2026-10-27): buy once per coin + auto slippage became the defaults; targets saved
      // before carry the old 0 / fixed values, so they move to the new defaults once.
      targets: Array.isArray(j.targets) ? j.targets.filter((t: { wallet?: unknown }) => typeof t?.wallet === "string").map((t: Partial<TargetSettings> & { wallet: string }) => sanitizeSettings((j.rev ?? 1) < 2 ? { ...t, maxBuysPerToken: 1, autoSlippage: true } : t)) : [],
      positions: Array.isArray(j.positions) ? j.positions : [],
      feed: Array.isArray(j.feed) ? j.feed.slice(0, FEED_MAX) : [],
      stats: j.stats && typeof j.stats === "object" ? j.stats : {},
      spent: j.spent && typeof j.spent === "object" ? j.spent : {},
      // Saved public websockets (earlier defaults) are dropped: none delivers logs to a browser.
      config: ((c: EngineConfig) => ({ ...c, rpcWs: c.rpcWs.split(/[\s,]+/).filter((u) => u && !PUBLIC_WS.includes(u)).join(" "), useRelay: c.useRelay !== false }))({ ...DEFAULT_CONFIG, ...(j.config ?? {}) }),
      owner: typeof j.owner === "string" ? j.owner : null,
      walletCount: Math.min(20, Math.max(1, Number(j.walletCount) || 1)),
    };
  } catch { return empty; }
}

/** Add the leaderboard picks once (rev watchSeed 1) behind whatever the user already watches. */
function seedPicks(list: WatchWallet[], seed: boolean): WatchWallet[] {
  if (!seed) return list;
  const have = new Set(list.map((w) => w.wallet));
  return [...list, ...LEADERBOARD_PICKS.filter((p) => !have.has(p.wallet))].slice(0, MAX_WATCH);
}

const B = (s: string | undefined | null) => { try { return BigInt(s || "0"); } catch { return 0n; } };
const isAddr = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// ── Engine ───────────────────────────────────────────────────────────────────────────────────
class CopyEngine {
  private s: Saved = { alts: {}, watch: DEFAULT_WATCH, signals: [], alerts: true, quotes: {}, traders: {}, targets: [], positions: [], feed: [], stats: {}, spent: {}, config: DEFAULT_CONFIG, owner: null, walletCount: 1 };
  private loaded = false;
  private listeners = new Set<() => void>();
  private view: EngineView | null = null;
  private seed: Uint8Array | null = null;
  private wallets: CopyWallet[] = [];
  private balances = new Map<number, bigint>();
  private armed = false;
  private socks = new Map<string, Sock>();
  private relay: EventSource | null = null;
  private relayKey = "";
  private relayState: "connecting" | "live" | "down" = "down";
  private relayTimer: ReturnType<typeof setTimeout> | null = null;
  private reqId = 1000;
  private seen = new Set<string>();
  private blockhash: { blockhash: string; lastValidBlockHeight: bigint; at: number } | null = null;
  private rpcMs: number | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private tokenProgram = new Map<string, string>();
  private pools = new Map<string, Promise<PoolInfo | null>>();
  private canonical = new Map<string, boolean>();
  /** Coins priced in a token other than SOL (USDC, wXRP, …): the SOL⇄quote leg comes from Jupiter
   *  (lib/client/copytrade/jupiter.ts), prefetched for each target's copy size; `rates` prices
   *  each quote token in SOL (from those quotes) for sizing, filters and marks. */
  private jup = new JupCache();
  private rates = new Map<string, QuoteRate>();
  private quoteSeen = new Map<string, number>(); // quote mint → last time a target traded in it
  /** Each copy wallet's speed table (pumpTx.ts): its address → its addresses, once live. */
  private speed = new Map<string, { table: string; addrs: Address[] }>();
  private speedBusy = new Set<string>();
  /** Make sure `w` has a live speed table: read the saved one, or create it (two transactions,
   *  ~0.009 SOL of rent held by the table) when the wallet can afford it. Never in the hot path. */
  async ensureSpeedTable(w: CopyWallet): Promise<void> {
    if (this.speed.has(w.address) || this.speedBusy.has(w.address)) return;
    this.speedBusy.add(w.address);
    try {
      const saved = this.s.alts[w.address];
      if (saved) {
        const [a] = await this.accounts([saved], "confirmed");
        if (a) { this.speed.set(w.address, { table: saved, addrs: parseAlt(a.data) }); return; }
      }
      if ((this.balances.get(w.index) ?? 0n) < 20_000_000n) return; // keep 0.02 SOL for copies
      if (!this.ammBuybackOwners.length) await this.loadProgramState();
      const addrs = await speedTableAddresses(w.address, this.curveBuybacks, this.ammBuybacks, this.feeOk ? this.feeWallet : null);
      const slot = BigInt(await this.rpc<number>("getSlot", [{ commitment: "finalized" }]));
      const { address: table, bump } = await speedTablePda(w.address, slot);
      const send = async (ixs: Parameters<typeof buildCopyTx>[0]["pre"]) => {
        await this.refreshBlockhash();
        const { pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction, address: addr } = await import("@solana/kit");
        const bh = this.blockhash!;
        const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(addr(w.address), m),
          (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as never, lastValidBlockHeight: bh.lastValidBlockHeight }, m),
          (m) => appendTransactionMessageInstructions(ixs!, m));
        const signed = await signTransaction([w.keys], compileTransaction(msg));
        const sig = getSignatureFromTransaction(signed);
        this.broadcast(getBase64EncodedWireTransaction(signed), false);
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const st = await this.rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[sig]]).catch(() => null);
          const v = st?.value[0];
          if (v?.err) throw new Error("speed table transaction failed");
          if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return;
        }
        throw new Error("speed table transaction did not land");
      };
      await send([createAltIx(table, w.address, slot, bump), extendAltIx(table, w.address, addrs.slice(0, 20))]);
      if (addrs.length > 20) await send([extendAltIx(table, w.address, addrs.slice(20, 40))]);
      this.s.alts[w.address] = table;
      // A table is usable from the slot after its last extension.
      await new Promise((r) => setTimeout(r, 1200));
      this.speed.set(w.address, { table, addrs: addrs.map((a) => a as Address) });
      this.emit();
    } catch { /* retried on the next arm */ } finally { this.speedBusy.delete(w.address); }
  }
  /** Lookup tables change rarely: read once per table, kept for the tab's life. */
  private altCache = new Map<string, Address[]>();
  private async resolveAlts(legs: (JupLeg | undefined)[]): Promise<Record<string, Address[]>> {
    const out: Record<string, Address[]> = {};
    const need = new Set<string>();
    for (const l of legs) if (l) { Object.assign(out, l.alts); for (const k of l.altKeys) if (!out[k]) { const hit = this.altCache.get(k); if (hit) out[k] = hit; else need.add(k); } }
    if (need.size) {
      const keys = [...need];
      const accs = await this.accounts(keys, "confirmed");
      keys.forEach((k, i) => { const a = accs[i]; if (a) { const list = parseAlt(a.data); this.altCache.set(k, list); out[k] = list; } });
    }
    return out;
  }
  private async rateFor(q: string, user: string, maxAgeMs = 30_000): Promise<QuoteRate> {
    const r = this.rates.get(q);
    if (r && Date.now() - r.at < maxAgeMs) return r;
    const probe = solToLamports(0.05);
    let rate: QuoteRate;
    try { rate = rateOf(probe, await this.jup.buy(q, probe, ROUTE_SLIPPAGE_BPS, user)); }
    catch (e) {
      // No Jupiter route (a quote that is itself a pump coin on its curve): its own SOL venue.
      const h = await this.solVenueOf(q);
      if (!h) throw e;
      rate = { lamports: h.reserves.quote, units: h.reserves.base, at: Date.now() };
    }
    this.rates.set(q, rate);
    return rate;
  }
  /** A quote token's own SOL-priced pump venue (curve or pool), for routing through it. */
  private async solVenueOf(q: string) {
    const v = await this.liveVenue(q).catch(() => null);
    return v && !v.quote ? v : null;
  }
  /** SOL → Q for `net` lamports: Jupiter, else Q's own pump venue as an extra leg of the copy. */
  private async routeBuy(q: string, net: bigint, user: string): Promise<{ route: CopyRoute; quoteIn: bigint }> {
    try { const leg = await this.jup.buy(q, net, ROUTE_SLIPPAGE_BPS, user); return { route: { pre: leg }, quoteIn: leg.minOut }; }
    catch (e) {
      const h = await this.solVenueOf(q);
      if (!h) throw e;
      const minQ = lessSlippage(quoteBuy(h.reserves, net, h.feeBps), HOP_SLIPPAGE_BPS);
      return { route: { preLeg: { venue: h.venue, amountIn: net, minOut: minQ > 0n ? minQ : 1n } }, quoteIn: minQ };
    }
  }
  /** Q → SOL for exactly `quoteAmt`: Jupiter, else Q's own pump venue. */
  private async routeSell(q: string, quoteAmt: bigint, user: string): Promise<{ route: CopyRoute; minLamports: bigint; expected: bigint }> {
    try { const leg = await jupLeg(q, WSOL_MINT, quoteAmt, ROUTE_SLIPPAGE_BPS, user); return { route: { post: leg }, minLamports: leg.minOut, expected: leg.outAmount }; }
    catch (e) {
      const h = await this.solVenueOf(q);
      if (!h) throw e;
      const out = quoteSell(h.reserves, quoteAmt, h.feeBps), min = lessSlippage(out, HOP_SLIPPAGE_BPS);
      return { route: { postLeg: { venue: h.venue, amountIn: quoteAmt, minOut: min } }, minLamports: min, expected: out };
    }
  }
  /** Keep the buy legs of recently seen quote tokens warm for every target's fixed copy size. */
  private warmRoutes() {
    const w = this.wallets[0];
    if (!w) return;
    for (const [q, at] of this.quoteSeen) {
      if (Date.now() - at > 30 * 60_000) { this.quoteSeen.delete(q); continue; }
      void this.rateFor(q, w.address, 10_000).catch(() => {});
      for (const t of this.s.targets) {
        const cw = this.wallets[t.walletIndex];
        if (!cw || t.mode !== "fixed") continue;
        const net = this.feeOk ? splitAppFee(solToLamports(t.fixedSol), this.feeBps()).net : solToLamports(t.fixedSol);
        void this.jup.buy(q, net, ROUTE_SLIPPAGE_BPS, cw.address).catch(() => {});
      }
    }
  }
  /** `${program}:${wallet}` → does its user_volume_accumulator exist. Prefetched at arm, set on a
   *  landed copy, so the hot path never reads it. */
  private uva = new Map<string, boolean>();
  private curveBuybacks = CURVE_BUYBACK_WALLETS;
  private ammBuybacks: string[] = [];
  private ammBuybackOwners: string[] = [];
  /** quote mint → the buyback recipients' accounts in it that exist (read once). */
  private quoteBuybacks = new Map<string, Promise<string[]>>();
  /** Buyback recipients' accounts in a non-SOL quote: PumpSwap's recipients for a pool, the curve's
   *  (pump global) for a curve - each venue's own list, in the quote mint (measured 2026-10-27). */
  private buybacksIn(quoteMint: string, quoteTokenProgram: string, venue: "amm" | "curve" = "amm"): Promise<string[]> {
    const key = `${venue}:${quoteMint}`;
    let p = this.quoteBuybacks.get(key);
    if (!p) {
      p = ammBuybackAtas(venue === "amm" ? this.ammBuybackOwners : this.curveBuybacks, quoteMint, quoteTokenProgram).then(async (atas) => {
        const accs = await this.accounts(atas, "confirmed").catch(() => null);
        const live = accs ? atas.filter((_, i) => accs[i]) : atas;
        return live.length ? live : atas;
      });
      p.catch(() => this.quoteBuybacks.delete(key));
      this.quoteBuybacks.set(key, p);
    }
    return p;
  }
  private feeWallet: string | null = null;
  private feeOk = false;
  /** The fee wallet was looked up on chain (until then the view shows the configured wallet). */
  private feeChecked = false;
  private inflight = new Map<string, { item: FeedItem; wire: string; until: number; wallet: number; mint: string; side: "buy" | "sell"; sentAt: number; initKeys: string[]; swqosOnly: boolean }>();
  private lock = new Map<string, Promise<unknown>>(); // per wallet:mint, so a buy and a sell never race
  /** Learned extra slippage per target, bps: +1000 after each slippage failure (to +3000), -200
   *  after each landed copy. Lets auto slippage settle where that trader's copies actually land. */
  private slipBump = new Map<string, number>();
  private learnSlippage(target: string, failedOnSlippage: boolean) {
    const b = this.slipBump.get(target) ?? 0;
    this.slipBump.set(target, failedOnSlippage ? Math.min(3000, b + 1000) : Math.max(0, b - 200));
  }
  /** wallet:mint bags to sell as soon as the buy in flight lands (the target already left). */
  private pendingExit = new Set<string>();
  /** wallet:mint buys that landed but are not booked yet (settle reads the transaction). */
  private settling = new Set<string>();
  private buyInFlight(wallet: number, mint: string) {
    if (this.settling.has(`${wallet}:${mint}`)) return true;
    for (const f of this.inflight.values()) if (f.wallet === wallet && f.mint === mint && f.side === "buy") return true;
    return false;
  }

  // ── store plumbing ──
  private ensure() {
    if (this.loaded || typeof window === "undefined") return;
    this.loaded = true;
    this.s = load();
    this.feeWallet = stockFeeWalletSol();
    if (this.s.ref) setTimeout(() => void this.checkReferrer(), 0);
  }
  subscribe = (f: () => void) => { this.ensure(); this.listeners.add(f); return () => { this.listeners.delete(f); }; };
  private emit() {
    this.view = null;
    this.s.rev = 2;
    this.s.watchSeed = 1;
    try { localStorage.setItem(KEY, JSON.stringify(this.s)); } catch { /* storage off: in-memory only */ }
    for (const l of this.listeners) l();
  }
  getView = (): EngineView => {
    this.ensure();
    if (this.view) return this.view;
    this.view = {
      armed: this.armed, unlocked: !!this.seed, owner: this.s.owner,
      wallets: this.wallets.map((w) => ({ index: w.index, address: w.address, lamports: this.balances.has(w.index) ? String(this.balances.get(w.index)) : null })),
      targets: this.s.targets, stats: this.s.stats, feed: this.s.feed, positions: this.s.positions, traders: this.s.traders,
      watch: this.s.watch, signals: this.s.signals, charts: Object.fromEntries(this.charts),
      referral: { by: this.s.ref ?? null, active: this.refOk(), feeBps: copyFeeBps(this.refOk()) },
      speedTables: Object.fromEntries(this.wallets.map((w) => [w.index, this.speed.has(w.address) ? "ready" : this.speedBusy.has(w.address) ? "creating" : "none"])),
      alerts: { enabled: this.s.alerts, permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission },
      ws: this.wsState, sockets: [...(this.relay ? [{ host: "UniPad relay", state: this.relayState }] : []), ...[...this.socks.values()].map((k) => ({ host: new URL(k.url).host, state: k.state }))], wsError: this.wsError, blockhashAgeMs: this.blockhash ? Date.now() - this.blockhash.at : null, rpcMs: this.rpcMs,
      feeWallet: this.feeOk || !this.feeChecked ? this.feeWallet : null, config: this.s.config,
    };
    return this.view;
  };
  private static SERVER: EngineView = { armed: false, unlocked: false, owner: null, wallets: [], targets: [], stats: {}, feed: [], positions: [], traders: {}, watch: DEFAULT_WATCH, signals: [], charts: {}, alerts: { enabled: true, permission: "unsupported" }, speedTables: {}, referral: { by: null, active: false, feeBps: 100 }, ws: "off", sockets: [], wsError: "", blockhashAgeMs: null, rpcMs: null, feeWallet: null, config: DEFAULT_CONFIG };
  getServerView = () => CopyEngine.SERVER;

  // ── RPC ──
  private async rpc<T>(method: string, params: unknown[], urls?: string[]): Promise<T> {
    const list = urls ?? [this.s.config.rpcHttp, ...FALLBACK_HTTP];
    let last: unknown = null;
    for (const url of list) {
      try {
        const t0 = now();
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), keepalive: false, signal: AbortSignal.timeout(8000) });
        const j = await r.json();
        // Keep the first node's own error: a fallback's 403 to a browser says nothing about the call.
        if (j?.error) { if (!last) last = new Error(j.error.message || JSON.stringify(j.error)); continue; }
        if (url === list[0]) this.rpcMs = Math.round(now() - t0);
        return j.result as T;
      } catch (e) { last = e; }
    }
    throw last instanceof Error ? last : new Error(`${method} failed`);
  }
  private async accounts(addrs: string[], commitment = "processed"): Promise<({ owner: string; lamports: bigint; data: Uint8Array } | null)[]> {
    const out: ({ owner: string; lamports: bigint; data: Uint8Array } | null)[] = [];
    for (let i = 0; i < addrs.length; i += 100) {
      const r = await this.rpc<{ value: ({ owner: string; lamports: number; data: [string, string] } | null)[] }>("getMultipleAccounts", [addrs.slice(i, i + 100), { encoding: "base64", commitment }]);
      for (const v of r.value) out.push(v ? { owner: v.owner, lamports: BigInt(v.lamports), data: Uint8Array.from(atob(v.data[0]), (c) => c.charCodeAt(0)) } : null);
    }
    return out;
  }
  private async refreshBlockhash() {
    try {
      const r = await this.rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
      this.blockhash = { blockhash: r.value.blockhash, lastValidBlockHeight: BigInt(r.value.lastValidBlockHeight), at: Date.now() };
    } catch { /* keep the last one; age shows on the dashboard */ }
  }
  private async refreshBalances() {
    if (!this.wallets.length) return;
    try {
      const a = await this.accounts(this.wallets.map((w) => w.address), "confirmed");
      this.wallets.forEach((w, i) => this.balances.set(w.index, a[i]?.lamports ?? 0n));
      this.emit();
    } catch { /* next tick */ }
  }

  // ── wallets ──
  async unlock(count?: number) {
    this.ensure();
    const conn = getHub().conns.solana;
    if (!conn) throw new Error("Connect a Solana wallet first.");
    const w = getWallets().get().find((x) => x.name === conn.name && "solana:signMessage" in x.features);
    if (!w) throw new Error(`${conn.name} can't sign messages from this page.`);
    const account = w.accounts.find((a) => a.address === conn.address) as WalletAccount | undefined;
    if (!account) throw new Error(`${conn.name} isn't on the connected account any more. Reconnect it.`);
    const f = w.features["solana:signMessage"] as { signMessage: (...i: { account: WalletAccount; message: Uint8Array }[]) => Promise<readonly { signature: Uint8Array }[]> };
    const [out] = await f.signMessage({ account, message: new TextEncoder().encode(COPY_DERIVE_MESSAGE) });
    this.seed = await copySeedFromSignature(out.signature);
    if (this.s.owner && this.s.owner !== conn.address) {
      // A different main wallet = different copy wallets: positions of the old set don't apply.
      this.s.positions = [];
    }
    this.s.owner = conn.address;
    if (count) this.s.walletCount = count;
    await this.deriveWallets();
    void this.refreshBalances();
    void this.loadProgramState();
    this.emit();
  }
  private async deriveWallets() {
    if (!this.seed) return;
    const need = Math.max(this.s.walletCount, ...this.s.targets.map((t) => t.walletIndex + 1));
    for (let i = this.wallets.length; i < need; i++) this.wallets.push(await deriveCopyWallet(this.seed, i));
  }
  async addWallet() { this.s.walletCount = Math.min(20, this.s.walletCount + 1); await this.deriveWallets(); void this.refreshBalances(); this.emit(); }
  lockWallets() { this.disarm(); this.seed = null; this.wallets = []; this.balances.clear(); this.emit(); }
  async exportKey(index: number): Promise<string> { if (!this.seed) throw new Error("Unlock first."); return exportSecret(this.seed, index); }

  /** Send SOL from the connected wallet to a copy wallet (the user approves it in their wallet). */
  async fund(index: number, lamports: bigint): Promise<string> {
    const conn = getHub().conns.solana;
    const cw = this.wallets[index];
    if (!conn || !cw) throw new Error("Connect and unlock first.");
    const w = getWallets().get().find((x) => x.name === conn.name && "solana:signAndSendTransaction" in x.features);
    const account = w?.accounts.find((a) => a.address === conn.address);
    if (!w || !account) throw new Error(`${conn.name} can't send Solana transactions from this page.`);
    await this.refreshBlockhash();
    // Funding is free (owner, 2026-10-29): all of `lamports` reaches the copy wallet.
    const { pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction, getTransactionEncoder, address } = await import("@solana/kit");
    const bh = this.blockhash!;
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(conn.address), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as never, lastValidBlockHeight: bh.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions([transferSol(conn.address, cw.address, lamports)], m),
    );
    const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
    const f = w.features["solana:signAndSendTransaction"] as { signAndSendTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signature: Uint8Array }[]> };
    let out: { signature: Uint8Array };
    try {
      [out] = await f.signAndSendTransaction({ account, transaction: bytes, chain: "solana:mainnet" });
    } catch (e) {
      // Phantom's site check can refuse every request from a domain ("Request blocked"); a plain
      // transfer from the wallet's own Send screen does the same thing without the dApp.
      const m = String((e as Error)?.message ?? e);
      if (/block|malicious|unsafe|reject|denied|declin/i.test(m)) throw new Error(`${conn.name} refused the request from this site. Send the SOL to ${cw.address} from ${conn.name}'s own Send screen instead: it funds the copy wallet the same way.`);
      throw e;
    }
    setTimeout(() => void this.refreshBalances(), 2500);
    return getBase58Decoder().decode(out.signature);
  }
  /** Send SOL from a copy wallet back to the connected wallet (null = everything but the fee). */
  async withdraw(index: number, lamports: bigint | null): Promise<string> {
    const conn = getHub().conns.solana;
    const cw = this.wallets[index];
    if (!conn || !cw) throw new Error("Connect and unlock first.");
    await this.refreshBalances();
    const bal = this.balances.get(index) ?? 0n;
    const amt = lamports ?? bal - 5000n;
    if (amt <= 0n || amt > bal - 5000n) throw new Error("Not enough SOL in that copy wallet.");
    await this.refreshBlockhash();
    // Withdrawing is free (owner, 2026-10-29).
    const { pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction, address } = await import("@solana/kit");
    const bh = this.blockhash!;
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(cw.address), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as never, lastValidBlockHeight: bh.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions([transferSol(cw.address, conn.address, amt)], m),
    );
    const signed = await signTransaction([cw.keys], compileTransaction(msg));
    const sig = getSignatureFromTransaction(signed);
    await this.rpc("sendTransaction", [getBase64EncodedWireTransaction(signed), { encoding: "base64" }]);
    setTimeout(() => void this.refreshBalances(), 2500);
    return sig;
  }

  // ── fee + referral ──
  /** The referrer's account exists (a transfer below rent to an empty account would fail the copy). */
  private refExists = false;
  /** A referral pays only to an existing account that isn't this owner or one of its copy wallets. */
  private refOk(): boolean {
    const r = this.s.ref;
    return !!r && this.refExists && r !== this.s.owner && !this.wallets.some((w) => w.address === r);
  }
  /** The fee rate this tab's trades pay (0 when the fee wallet isn't reachable: fail closed). */
  private feeBps(): number { return this.feeOk ? copyFeeBps(this.refOk()) : 0; }
  /** Fee transfers for one trade: UniPad's part and the referrer's. */
  private feeTransfers(fee: bigint): { app: { to: string; lamports: bigint } | null; ref: { to: string; lamports: bigint } | null } {
    if (fee <= 0n || !this.feeWallet) return { app: null, ref: null };
    const { platform, referrer } = splitReferral(fee, this.feeBps(), this.refOk());
    return { app: platform > 0n ? { to: this.feeWallet, lamports: platform } : null, ref: referrer > 0n ? { to: this.s.ref!, lamports: referrer } : null };
  }
  /** Set (or clear) who referred this owner: from a ?ref= link, kept in this browser. */
  async setReferrer(addr: string | null) {
    this.ensure();
    const a = addr?.trim() ?? "";
    if (a && !isAddr(a)) throw new Error("That referral link isn't a Solana address.");
    if (a && a === this.s.owner) throw new Error("You can't refer yourself.");
    this.s.ref = a || null;
    this.refExists = false;
    this.emit();
    if (a) await this.checkReferrer();
  }
  private async checkReferrer() {
    if (!this.s.ref) { this.refExists = false; return; }
    try { const [a] = await this.accounts([this.s.ref], "confirmed"); this.refExists = !!a && a.lamports >= 890_880n; } catch { /* next load */ }
    this.emit();
  }

  // ── program state (buyback recipients, fee wallet) ──
  private async loadProgramState() {
    try {
      const [g, gc, fee] = await this.accounts([PUMP_GLOBAL, AMM_GLOBAL_CONFIG, ...(this.feeWallet ? [this.feeWallet] : [])], "confirmed");
      if (g) { const l = parseCurveBuybacks(g.data); if (l.length) this.curveBuybacks = l; }
      if (gc) { this.ammBuybackOwners = parseAmmBuybacks(gc.data); this.ammBuybacks = await ammBuybackAtas(this.ammBuybackOwners); }
      // Fail closed, as on /stocks: a transfer below the rent minimum to an empty account fails,
      // so the fee is only charged to a fee wallet that exists.
      this.feeOk = !!(this.feeWallet && fee);
      this.feeChecked = true;
      void this.checkReferrer();
      this.emit();
    } catch { /* retried on arm */ }
  }

  // ── targets ──
  addTarget(wallet: string, label: string) {
    this.ensure();
    const w = wallet.trim();
    if (!isAddr(w)) throw new Error("That isn't a Solana address.");
    if (this.s.targets.some((t) => t.wallet === w)) throw new Error("Already following that wallet.");
    if (this.s.targets.length >= 25) throw new Error("25 targets at most per tab.");
    if (this.wallets.some((cw) => cw.address === w)) throw new Error("That is one of your own copy wallets.");
    this.s.targets = [...this.s.targets, sanitizeSettings({ ...DEFAULT_SETTINGS, wallet: w, label })];
    this.emit();
    if (this.armed) { this.subscribeTarget(w); this.relaySoon(); }
  }
  updateTarget(wallet: string, patch: Partial<TargetSettings>) {
    this.s.targets = this.s.targets.map((t) => (t.wallet === wallet ? sanitizeSettings({ ...t, ...patch, wallet }) : t));
    void this.deriveWallets().then(() => this.emit());
    this.emit();
  }
  removeTarget(wallet: string) {
    this.s.targets = this.s.targets.filter((t) => t.wallet !== wallet);
    this.unsubscribeTarget(wallet);
    this.relaySoon();
    this.emit();
  }
  setConfig(c: Partial<EngineConfig>) {
    const next = { ...this.s.config, ...c };
    const changedWs = next.rpcWs !== this.s.config.rpcWs;
    this.s.config = next;
    this.emit();
    if (changedWs && this.armed) { for (const k of [...this.socks.keys()]) this.closeSock(k); this.connect(); }
    else if (this.armed) this.syncRelay();
  }
  clearFeed() { this.s.feed = []; this.emit(); }

  private async prefetchVolume(ws: CopyWallet[] = this.wallets) {
    const keys = ws.flatMap((w) => [PUMP_PROGRAM, PUMP_AMM_PROGRAM].map((p) => ({ k: `${p}:${w.address}`, p, w })));
    try {
      const pdas = await Promise.all(keys.map((x) => userVolumePda(x.p, x.w.address)));
      const a = await this.accounts(pdas);
      keys.forEach((x, i) => this.uva.set(x.k, !!a[i]));
    } catch { /* read in the path next time */ }
  }

  // ── arm / websocket ──
  async arm() {
    if (!this.seed) throw new Error("Unlock your copy wallets first.");
    if (this.armed) return;
    this.armed = true;
    // Asked from the Start click (a user gesture), so the browser shows the prompt.
    if (this.s.alerts && typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission().catch(() => {});
    await Promise.all([this.refreshBlockhash(), this.loadProgramState(), this.refreshBalances(), this.prefetchVolume()]);
    this.timers.push(setInterval(() => this.warmRoutes(), 10_000));
    for (const i of new Set([...this.s.targets.map((t) => t.walletIndex), this.s.watch.walletIndex])) { const w = this.wallets[i]; if (w) void this.ensureSpeedTable(w); }
    void this.refreshSolUsd();
    this.timers.push(setInterval(() => void this.refreshSolUsd(), 60_000));
    this.timers.push(setInterval(() => void this.refreshBlockhash(), 2000));
    this.timers.push(setInterval(() => void this.refreshBalances(), 8000));
    this.timers.push(setInterval(() => void this.pollInflight(), 1000));
    this.timers.push(setInterval(() => void this.markPositions(), 1500)); // one batched read for every bag
    this.timers.push(setInterval(() => this.emit(), 1000)); // ages on the dashboard
    this.connect();
    this.emit();
  }
  disarm() {
    this.armed = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const k of [...this.socks.keys()]) this.closeSock(k);
    this.syncRelay();
    this.emit();
  }
  /** The websocket endpoints: every one configured gets the same subscriptions, and a trade is
   *  acted on from whichever delivers it first (deduplicated by signature). Measured 2026-10-27:
   *  api.mainnet-beta delivered 2260 pump notifications in 15 s, publicnode 1 - so redundancy
   *  is not optional on free endpoints. */
  private wsUrls(): string[] {
    return [...new Set(this.s.config.rpcWs.split(/[\s,]+/).map((u) => u.trim()).filter((u) => /^wss?:\/\//.test(u)))].slice(0, 4);
  }
  private closeSock(url: string) {
    const k = this.socks.get(url);
    if (!k) return;
    this.socks.delete(url);
    if (k.reconnect) clearTimeout(k.reconnect);
    if (k.ping) clearInterval(k.ping);
    try { k.ws?.close(); } catch { /* closed */ }
  }
  private wsSend(m: unknown) {
    for (const k of this.socks.values()) try { if (k.ws?.readyState === 1) k.ws.send(JSON.stringify(m)); } catch { /* reconnect handles it */ }
  }
  private subscribeTarget(wallet: string, only?: Sock) {
    for (const k of only ? [only] : this.socks.values()) {
      if (k.ws?.readyState !== 1) continue;
      const id = this.reqId++;
      k.pending.set(id, wallet);
      k.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [wallet] }, { commitment: "processed" }] }));
    }
  }
  private unsubscribeTarget(wallet: string) {
    for (const k of this.socks.values()) for (const [sub, w] of k.subs) if (w === wallet) {
      try { k.ws?.send(JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method: "logsUnsubscribe", params: [sub] })); } catch { /* gone */ }
      k.subs.delete(sub);
    }
  }
  private get wsState(): EngineView["ws"] {
    if (!this.armed) return "off";
    const st = [...this.socks.values()].map((k) => k.state);
    if (this.relay) st.push(this.relayState);
    return st.includes("live") ? "live" : st.includes("connecting") ? "connecting" : "down";
  }
  private get wsError(): string {
    return [...this.socks.entries()].filter(([, k]) => k.error).map(([u, k]) => `${new URL(u).host}: ${k.error}`).join(" · ");
  }
  /** (Re)open the relay stream for the current target list; a no-op when the list is unchanged. */
  private syncRelay() {
    if (this.relayTimer) clearTimeout(this.relayTimer);
    this.relayTimer = null;
    const wallets = [...new Set([...this.s.targets.map((t) => t.wallet), ...this.s.watch.wallets.map((w) => w.wallet)])].slice(0, 25 + MAX_WATCH);
    const key = this.armed && this.s.config.useRelay ? wallets.join(",") : "";
    if (key === this.relayKey && (this.relay || !key)) return;
    this.relay?.close();
    this.relay = null;
    this.relayKey = key;
    if (!key) { this.emit(); return; }
    const anyW = this.s.watch.wallets.map((w) => w.wallet).filter((w) => wallets.includes(w));
    const es = new EventSource(withBase(`/api/copytrade/stream?w=${key}${anyW.length ? `&a=${anyW.join(",")}` : ""}`));
    this.relay = es;
    this.relayState = "connecting";
    es.addEventListener("ready", () => { this.relayState = "live"; this.emit(); });
    es.onmessage = (ev) => {
      const tRecv = now();
      let e: { w: string; sig: string; slot: number; logs: string[]; any?: boolean };
      try { e = JSON.parse(ev.data); } catch { return; }
      if (e?.any && typeof e.w === "string") { void this.onAnySwap(e.w, e.sig); return; }
      if (e && typeof e.w === "string" && Array.isArray(e.logs)) void this.onTargetTx(e.w, e.sig, e.logs, e.slot, tRecv);
    };
    es.onerror = () => { if (this.relay === es) { this.relayState = es.readyState === EventSource.CLOSED ? "down" : "connecting"; this.emit(); if (es.readyState === EventSource.CLOSED) { this.relayKey = ""; this.relayTimer = setTimeout(() => this.syncRelay(), 2000 + Math.random() * 6000) /* jittered: refused tabs don't return in one wave */; } } };
    this.emit();
  }
  private connect() {
    if (!this.armed) return;
    this.syncRelay();
    const urls = this.wsUrls();
    for (const u of [...this.socks.keys()]) if (!urls.includes(u)) this.closeSock(u);
    for (const u of urls) if (!this.socks.has(u)) { const k: Sock = { url: u, ws: null, state: "connecting", error: "", subs: new Map(), pending: new Map(), backoff: 500, reconnect: null, ping: null }; this.socks.set(u, k); this.open(k); }
    this.emit();
  }
  private open(k: Sock) {
    if (!this.armed || this.socks.get(k.url) !== k) return;
    k.state = "connecting";
    let ws: WebSocket;
    try { ws = new WebSocket(k.url); } catch (e) { k.error = (e as Error).message; this.retry(k); return; }
    k.ws = ws;
    ws.onopen = () => {
      k.state = "live"; k.error = ""; k.backoff = 500;
      k.subs.clear(); k.pending.clear();
      for (const w of new Set([...this.s.targets.map((t) => t.wallet), ...this.s.watch.wallets.map((x) => x.wallet)])) this.subscribeTarget(w, k);
      // Keep idle proxies from dropping the socket.
      k.ping = setInterval(() => { try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method: "getHealth" })); } catch { /* closing */ } }, 25_000);
      this.emit();
    };
    ws.onmessage = (ev) => {
      const tRecv = now();
      let m: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: { subscription: number; result: { context: { slot: number }; value: { signature: string; err: unknown; logs: string[] | null } } } };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id !== undefined && k.pending.has(m.id)) {
        const w = k.pending.get(m.id)!;
        k.pending.delete(m.id);
        if (typeof m.result === "number") k.subs.set(m.result, w);
        else { k.error = m.error?.message ?? "subscription refused"; this.emit(); }
        return;
      }
      if (m.method !== "logsNotification" || !m.params) return;
      const target = k.subs.get(m.params.subscription);
      const v = m.params.result.value;
      if (!target || v.err || !v.logs) return;
      void this.onTargetTx(target, v.signature, v.logs, m.params.result.context.slot, tRecv);
    };
    ws.onerror = () => { k.error = "websocket error"; };
    ws.onclose = () => {
      if (k.ping) clearInterval(k.ping);
      k.ping = null;
      if (k.ws !== ws) return;
      k.ws = null;
      k.state = "down";
      this.emit();
      this.retry(k);
    };
  }
  private relaySoon() {
    if (this.relayTimer) clearTimeout(this.relayTimer);
    this.relayTimer = setTimeout(() => this.syncRelay(), 300);
  }
  private retry(k: Sock) {
    if (!this.armed || k.reconnect || this.socks.get(k.url) !== k) return;
    k.reconnect = setTimeout(() => { k.reconnect = null; this.open(k); }, k.backoff);
    k.backoff = Math.min(15_000, k.backoff * 2);
  }

  // ── alerts ──
  /** A desktop notification (when allowed) plus a short tone; never throws. */
  private notify(title: string, body: string) {
    if (!this.s.alerts || typeof window === "undefined") return;
    try { if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification(title, { body, tag: `${title}:${body}`.slice(0, 60) }); } catch { /* blocked */ }
    try {
      const AC = (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext;
      if (!AC) return;
      const ctx = (this.audio ??= new AC());
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.setValueAtTime(0.08, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
      o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.25);
    } catch { /* no audio */ }
  }
  private audio: AudioContext | null = null;
  async setAlerts(on: boolean) {
    this.s.alerts = on;
    if (on && typeof Notification !== "undefined" && Notification.permission === "default") { try { await Notification.requestPermission(); } catch { /* denied */ } }
    this.emit();
  }

  /** SOL in USD (Jupiter's keyless price API, refreshed every minute while copying). */
  private solUsd: number | null = null;
  private async refreshSolUsd() {
    try {
      const j = await (await fetch("https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112", { signal: AbortSignal.timeout(5000) })).json();
      const p = Number(j?.So11111111111111111111111111111111111111112?.usdPrice);
      if (p > 0) this.solUsd = p;
    } catch { /* keep the last */ }
  }

  // ── potential plays: confluence of watched wallets ──
  private watchBuys = new Map<string, Map<string, { sol: number; at: number }>>(); // mint → wallet → last buy
  setWatch(patch: Partial<WatchConfig>) {
    const w = { ...this.s.watch, ...patch };
    w.minBuyers = Math.max(2, Math.min(10, Math.round(Number(w.minBuyers) || 2)));
    w.windowMin = Math.max(5, Math.min(7 * 24 * 60, Math.round(Number(w.windowMin) || 360)));
    w.buySol = Math.max(0, Math.min(100, Number(w.buySol) || 0));
    w.maxMcapSol = Math.max(0, Number(w.maxMcapSol) || 0);
    w.bigBuyUsd = Math.max(0, Number(w.bigBuyUsd) || 0);
    w.minBuySol = Math.max(0, Number(w.minBuySol) || 0);
    w.slippageBps = Math.max(100, Math.min(9000, Math.round(Number(w.slippageBps) || 2500)));
    if (!["confluence", "big", "both"].includes(w.autoOn)) w.autoOn = "both";
    this.s.watch = w;
    this.emit();
    if (this.armed) this.relaySoon();
  }
  addWatch(wallet: string, label: string, extra: { group?: string; stats?: string } = {}) {
    const a = wallet.trim().replace(/^https?:\/\/(www\.)?pump\.fun\/(profile\/)?/, "").replace(/[/?#].*$/, "");
    if (!isAddr(a)) throw new Error("That isn't a Solana address.");
    if (this.s.watch.wallets.some((w) => w.wallet === a)) throw new Error("Already watching that wallet.");
    if (this.s.watch.wallets.length >= MAX_WATCH) throw new Error(`${MAX_WATCH} watched wallets at most.`);
    this.setWatch({ wallets: [...this.s.watch.wallets, { wallet: a, label: label.slice(0, 32), ...(extra.group ? { group: extra.group.slice(0, 40) } : {}), ...(extra.stats ? { stats: extra.stats.slice(0, 300) } : {}) }] });
    if (this.armed) this.subscribeTarget(a);
  }
  removeWatch(wallet: string) {
    this.setWatch({ wallets: this.s.watch.wallets.filter((w) => w.wallet !== wallet) });
    if (!this.s.targets.some((t) => t.wallet === wallet)) this.unsubscribeTarget(wallet);
  }
  clearSignals() { this.s.signals = []; this.emit(); }
  private async watchBuy(wallet: string, tr: TargetTrade, t2022: boolean) {
    const v = await this.resolveVenue(tr, t2022).catch(() => null);
    if (!v || "skip" in v) return;
    let sol = lamportsToSol(tr.solAmount), mcapRes = tr.reservesAfter;
    if (v.venue.quoteMint && v.venue.quoteMint !== WSOL_MINT) {
      const r = await this.rateFor(v.venue.quoteMint, this.wallets[0]?.address ?? wallet).catch(() => null);
      if (!r) return;
      const t2 = inSol({ ...tr, quoteMint: v.venue.quoteMint }, r);
      sol = lamportsToSol(t2.solAmount); mcapRes = t2.reservesAfter;
    }
    const mc = mcapLamports(mcapRes);
    await this.recordWatchBuy(wallet, v.mint, sol, mc === null ? null : Math.round(lamportsToSol(mc)), v.venue.kind);
  }
  /** A watched wallet's non-pump swap (Jupiter, Raydium, …): read the transaction, keep it when it
   *  BOUGHT one token with SOL (or a stable), and feed the same confluence / big-buy logic. */
  private async onAnySwap(wallet: string, sig: string) {
    if (this.seen.has(`any:${sig}`)) return;
    this.seen.add(`any:${sig}`);
    type Bal = { owner?: string; mint: string; uiTokenAmount: { amount: string } };
    type Tx = { meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: Bal[]; postTokenBalances?: Bal[] } | null; transaction: { message: { accountKeys: { pubkey: string }[] } } };
    let t = null as Tx | null;
    for (let i = 0; i < 8 && !t; i++) {
      t = await this.rpc<Tx | null>("getTransaction", [sig, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]).catch(() => null);
      if (!t) await new Promise((r) => setTimeout(r, 700));
    }
    if (!t?.meta || t.meta.err || t.transaction.message.accountKeys[0]?.pubkey !== wallet) return;
    const d = new Map<string, bigint>();
    const add = (bs: Bal[] = [], sign: bigint) => { for (const b of bs) if (b.owner === wallet) d.set(b.mint, (d.get(b.mint) ?? 0n) + sign * B(b.uiTokenAmount.amount)); };
    add(t.meta.postTokenBalances, 1n); add(t.meta.preTokenBalances, -1n);
    let lam = BigInt(t.meta.postBalances[0] - t.meta.preBalances[0]) + BigInt(t.meta.fee) + (d.get(WSOL_MINT) ?? 0n);
    d.delete(WSOL_MINT);
    for (const st of STABLES) {
      const x = d.get(st); d.delete(st);
      if (!x) continue;
      const r = await this.rateFor(st, this.wallets[0]?.address ?? wallet).catch(() => null);
      if (r) lam += x < 0n ? -toLamports(-x, r) : toLamports(x, r);
    }
    const bought = [...d].filter(([, v]) => v > 0n);
    if (bought.length !== 1 || lam >= -1_000_000n) return; // one token in, at least 0.001 SOL out
    const [mint, raw] = bought[0];
    const spent = -lam;
    const mcap = await this.mcapOf(mint, spent, raw).catch(() => null);
    await this.recordWatchBuy(wallet, mint, lamportsToSol(spent), mcap, "other");
  }
  private supply = new Map<string, Promise<bigint>>();
  /** Market cap (SOL) at the price a swap paid: spent / tokens × the mint's supply. */
  private async mcapOf(mint: string, spent: bigint, raw: bigint): Promise<number | null> {
    let p = this.supply.get(mint);
    if (!p) { p = this.rpc<{ value: { amount: string } }>("getTokenSupply", [mint]).then((r) => BigInt(r.value.amount)); p.catch(() => this.supply.delete(mint)); this.supply.set(mint, p); }
    const sup = await p;
    return raw > 0n ? Math.round(lamportsToSol((spent * sup) / raw)) : null;
  }
  private async recordWatchBuy(wallet: string, mint: string, sol: number, mcapSol: number | null, venueKind: Signal["venue"]) {
    const v = { mint, venue: { kind: venueKind } };
    const cfg = this.s.watch;
    const now0 = Date.now();
    let m = this.watchBuys.get(mint);
    if (!m) { m = new Map(); this.watchBuys.set(mint, m); }
    const lab = cfg.wallets.find((x) => x.wallet === wallet)?.label ?? "";
    const usd = this.solUsd ? sol * this.solUsd : null;
    const fire = async (kind: Signal["kind"], buyers: Signal["buyers"]) => {
      const sg: Signal = { id: `${v.mint}:${kind}:${now0}`, at: now0, mint: v.mint, kind, venue: v.venue.kind, mcapSol, buyers, ...(usd !== null && kind === "big" ? { usd: Math.round(usd) } : {}) };
      this.s.signals = [sg, ...this.s.signals].slice(0, 50);
      this.emit();
      this.notify(kind === "big" ? `Big buy by ${lab || wallet.slice(0, 4)}: $${Math.round(usd ?? 0).toLocaleString()}` : `${buyers.length} of your watched wallets bought`,
        `${v.mint.slice(0, 6)}… · ${buyers.map((b) => b.label || b.wallet.slice(0, 4)).join(", ")}${mcapSol !== null ? ` · ${mcapSol} SOL mcap` : ""}`);
      const auto = cfg.autoOn === "both" || cfg.autoOn === kind;
      const bought = this.s.signals.some((x) => x.mint === v.mint && x.bought);
      if (cfg.autoBuy && auto && !bought && this.armed && cfg.buySol > 0 && (!cfg.maxMcapSol || (mcapSol ?? Infinity) <= cfg.maxMcapSol)) {
        try { sg.bought = await this.buyMint(cfg.walletIndex, v.mint, solToLamports(cfg.buySol), kind === "big" ? `big buy by ${lab || wallet.slice(0, 4)}` : `${buyers.length} watched wallets bought`, cfg.slippageBps); }
        catch (e) { sg.error = (e as Error).message?.slice(0, 140); }
        this.emit();
      }
    };
    // A big single buy is a signal by itself (once per coin per window).
    if (cfg.bigBuyUsd > 0 && usd !== null && usd >= cfg.bigBuyUsd && !this.s.signals.some((x) => x.mint === v.mint && x.kind === "big" && now0 - x.at < cfg.windowMin * 60_000)) {
      void fire("big", [{ wallet, label: lab, sol, at: now0 }]);
    }
    if (sol < cfg.minBuySol) return;
    m.set(wallet, { sol, at: now0 });
    for (const [w, b] of m) if (now0 - b.at > cfg.windowMin * 60_000) m.delete(w);
    if (this.watchBuys.size > 2000) this.watchBuys.delete(this.watchBuys.keys().next().value!);
    if (m.size < cfg.minBuyers) return;
    const ex = this.s.signals.find((x) => x.mint === v.mint && x.kind === "confluence" && now0 - x.at < cfg.windowMin * 60_000);
    if (ex) {
      if (!ex.buyers.some((b) => b.wallet === wallet)) { ex.buyers = [...ex.buyers, { wallet, label: lab, sol, at: now0 }]; this.emit(); }
      return;
    }
    await fire("confluence", [...m].map(([w2, b]) => ({ wallet: w2, label: cfg.wallets.find((x) => x.wallet === w2)?.label ?? "", sol: b.sol, at: b.at })));
  }
  /** Buy `lamports` of `mint` now from a copy wallet, on its live venue (routed if not SOL-priced). */
  async buyMint(walletIdx: number, mint: string, lamports: bigint, why = "manual buy", slippageBps = 2500): Promise<string> {
    const w = this.wallets[walletIdx];
    if (!w) throw new Error("Unlock your copy wallets first.");
    if (!this.blockhash || Date.now() - this.blockhash.at > 10_000) await this.refreshBlockhash();
    if (!this.ammBuybacks.length) await this.loadProgramState();
    const v = await this.liveVenue(mint);
    if (!v) return this.jupSwapNow(w, "buy", mint, lamports, why, slippageBps); // not a pump coin: Jupiter
    if (v.quote && v.venue.kind === "curve" && !ROUTED_CURVES) throw new Error("This coin's curve is priced in another token: buy it once it moves to PumpSwap.");
    const fbps = this.feeBps();
    const { fee, net } = fbps > 0 ? splitAppFee(lamports, fbps) : { fee: 0n, net: lamports };
    const item: FeedItem = { id: `buy:${Date.now()}:${mint}`, at: Date.now(), target: "", targetLabel: why, side: "buy", venue: v.venue.kind, mint, targetSig: "", targetSol: 0, status: "detected", manual: true };
    const tgt = { wallet: "", priorityFeeSol: DEFAULT_SETTINGS.priorityFeeSol, tipSol: DEFAULT_SETTINGS.tipSol };
    if (v.quote) {
      const rb = await this.routeBuy(v.quote, net, w.address);
      const pl = planRoutedBuy(rb.quoteIn, v.reserves, v.feeBps, slippageBps);
      await this.send({ item, target: tgt, wallet: w, venue: v.venue, side: "buy", amountIn: rb.quoteIn, minOut: pl.minTokens, route: rb.route, appFee: fee, closeBase: false, tRecv: now(), copySol: lamports });
    } else {
      const a = buyAmounts(lamports, v.reserves, v.feeBps, slippageBps, fbps);
      await this.send({ item, target: tgt, wallet: w, venue: v.venue, side: "buy", amountIn: a.amountIn, minOut: a.minOut, appFee: a.appFee, closeBase: false, tRecv: now(), copySol: lamports });
    }
    return this.s.feed[0]?.copySig ?? "";
  }

  // ── charts of held coins (in memory: value and market cap as marks arrive) ──
  private charts = new Map<string, [number, number, number][]>();
  private chartPoint(mint: string, valueLamports: bigint, mcapLamportsV: bigint | null) {
    let c = this.charts.get(mint);
    if (!c) { c = []; this.charts.set(mint, c); }
    const t = Date.now();
    const last = c[c.length - 1];
    const pt: [number, number, number] = [t, Number(valueLamports), mcapLamportsV === null ? 0 : Number(mcapLamportsV) / 1e9];
    if (last && t - last[0] < 1000) c[c.length - 1] = pt; else c.push(pt);
    if (c.length > 1200) c.splice(0, c.length - 1200);
  }

  // ── the hot path ──
  private async onTargetTx(wallet: string, sig: string, logs: string[], slot: number, tRecv: number) {
    if (this.seen.has(sig)) return;
    this.seen.add(sig);
    if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2000));
    const trades = tradesBy(wallet, logs);
    if (!trades.length) {
      // A watched wallet's swap on some other venue: read it (own websockets carry every tx).
      if (this.s.watch.wallets.some((w) => w.wallet === wallet) && isSwapLike(logs)) { this.seen.delete(sig); void this.onAnySwap(wallet, sig); }
      return;
    }
    const t2022 = logsUseToken2022(logs);
    if (this.s.watch.wallets.some((w) => w.wallet === wallet)) for (const tr of trades) if (tr.side === "buy" && tr.pool !== USDC_SOL_POOL) void this.watchBuy(wallet, tr, t2022);
    const target = this.s.targets.find((t) => t.wallet === wallet);
    if (!target) return;
    // Their SOL⇄USDC leg is a conversion, not a trade to copy (our copy routes its own).
    for (const tr of trades) if (tr.pool !== USDC_SOL_POOL) void this.copy(target, tr, sig, slot, tRecv, t2022);
  }

  private async resolveVenue(tr: TargetTrade, t2022Hint: boolean): Promise<{ venue: Venue; mint: string } | { skip: string }> {
    if (tr.venue === "curve") {
      const mint = tr.mint!;
      let tp = this.tokenProgram.get(mint);
      if (!tp) {
        // First trade of this mint: the logs' Token-2022 CPI decides now; the mint's owner is
        // read in the background so the next trade of it is certain.
        tp = t2022Hint ? "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" : TOKEN_PROGRAM;
        void this.accounts([mint]).then(([a]) => { if (a) this.tokenProgram.set(mint, tokenProgramOf(a.owner)); }).catch(() => {});
      }
      const qm = tr.quoteMint ?? WSOL_MINT;
      if (qm === WSOL_MINT) return { venue: { kind: "curve", mint, tokenProgram: tp }, mint };
      // Not simulated yet for a non-SOL curve (its buyback account layout is unverified): skip
      // rather than pay for failures. The coin is copied once it trades on its PumpSwap pool.
      if (!ROUTED_CURVES) return { skip: "bonding curve priced in another token: copied once it moves to PumpSwap" };
      const qtp = await this.tokenProgramFor(qm);
      if (!qtp) return { skip: "its quote token is not readable" };
      return { venue: { kind: "curve", mint, tokenProgram: tp, quoteMint: qm, quoteTokenProgram: qtp }, mint };
    }
    // First sight of a pool: ONE read of the pool and the trader's base token account (owned by
    // the mint's token program). Both are cached; later trades of the pool read nothing.
    let p = await this.pools.get(tr.pool!);
    if (!p) {
      const pending = this.accounts(tr.userBaseAccount ? [tr.pool!, tr.userBaseAccount] : [tr.pool!]).then(([pa, ua]) => {
        const info = pa ? parsePool(tr.pool!, pa.data) : null;
        if (info && ua) this.tokenProgram.set(info.baseMint, tokenProgramOf(ua.owner));
        return info;
      }).catch(() => null);
      this.pools.set(tr.pool!, pending);
      p = await pending;
      if (!p) this.pools.delete(tr.pool!);
    }
    if (!p) return { skip: "pool not readable" };
    const qtp = p.quoteMint === WSOL_MINT ? TOKEN_PROGRAM : await this.tokenProgramFor(p.quoteMint);
    if (!qtp) return { skip: "its quote token is not readable" };
    // Only a pump coin's own pool (the canonical one its curve migrated to). Measured 2026-10-27:
    // a trader buying a USDC-quoted coin swaps SOL→USDC on PumpSwap's USDC/SOL pool first, and
    // copying that leg alone left the copy wallet holding USDC.
    let canon = this.canonical.get(p.pool);
    if (canon === undefined) { canon = (await canonicalPoolPda(p.baseMint, p.quoteMint)) === p.pool; this.canonical.set(p.pool, canon); }
    if (!canon || STABLES.has(p.baseMint) || p.pool === USDC_SOL_POOL) return { skip: "not a pump coin's pool (a stablecoin or other big token)" };
    if (p.cashback) return { skip: "cashback coin (pump's lean trade refuses it)" };
    let tp = this.tokenProgram.get(p.baseMint);
    if (!tp) {
      const [a] = await this.accounts([p.baseMint]);
      if (!a) return { skip: "mint not readable" };
      tp = tokenProgramOf(a.owner);
      this.tokenProgram.set(p.baseMint, tp);
    }
    return { venue: { kind: "amm", pool: p.pool, mint: p.baseMint, tokenProgram: tp, poolBase: p.poolBase, poolQuote: p.poolQuote, ...(p.quoteMint !== WSOL_MINT ? { quoteMint: p.quoteMint, quoteTokenProgram: qtp } : {}) }, mint: p.baseMint };
  }
  private async tokenProgramFor(mint: string): Promise<string | null> {
    const hit = this.tokenProgram.get(mint);
    if (hit) return hit;
    const [a] = await this.accounts([mint]).catch(() => [null]);
    if (!a) return null;
    const tp = tokenProgramOf(a.owner);
    this.tokenProgram.set(mint, tp);
    return tp;
  }
  private pool(pool: string): Promise<PoolInfo | null> {
    let p = this.pools.get(pool);
    if (!p) {
      p = this.accounts([pool]).then(([a]) => (a ? parsePool(pool, a.data) : null)).catch(() => null);
      p.then((v) => { if (!v) this.pools.delete(pool); });
      this.pools.set(pool, p);
    }
    return p;
  }

  private spentToday(wallet: string): bigint {
    const e = this.s.spent[wallet];
    return e && e.day === dayKey(Date.now()) ? B(e.lamports) : 0n;
  }
  private addSpent(wallet: string, l: bigint) {
    const day = dayKey(Date.now());
    const e = this.s.spent[wallet];
    this.s.spent[wallet] = { day, lamports: String((e && e.day === day ? B(e.lamports) : 0n) + l) };
  }
  private stat(wallet: string): TargetStats {
    return (this.s.stats[wallet] ??= { copies: 0, failed: 0, skipped: 0, spentLamports: "0", realizedLamports: "0", latencies: [] });
  }
  private pos(walletIdx: number, mint: string): Position | undefined {
    return this.s.positions.find((p) => p.wallet === walletIdx && p.mint === mint);
  }
  private pushFeed(item: FeedItem) {
    this.s.feed = [item, ...this.s.feed.filter((f) => f.id !== item.id)].slice(0, FEED_MAX);
    this.emit();
  }
  private patchFeed(id: string, patch: Partial<FeedItem>) {
    this.s.feed = this.s.feed.map((f) => (f.id === id ? { ...f, ...patch } : f));
    this.emit();
  }

  private async copy(target: TargetSettings, tr: TargetTrade, targetSig: string, slot: number, tRecv: number, t2022: boolean) {
    const id = `${targetSig}:${tr.mint ?? tr.pool}:${tr.side}`;
    const item: FeedItem = {
      id, at: Date.now(), target: target.wallet, targetLabel: target.label, side: tr.side, venue: tr.venue, mint: tr.mint, targetSig,
      targetSol: lamportsToSol(tr.solAmount), status: "detected", targetSlot: slot,
    };
    const skip = (reason: string) => { this.stat(target.wallet).skipped++; this.pushFeed({ ...item, status: "skipped", reason }); };
    if (!this.armed) return;
    const wallet = this.wallets[target.walletIndex];
    if (!wallet) return skip(`copy wallet #${target.walletIndex + 1} is not unlocked`);
    if (target.paused) return skip("paused");
    const v = await this.resolveVenue(tr, t2022);
    if ("skip" in v) return skip(v.skip);
    item.mint = v.mint;
    // A USDC-priced coin: the trade restated in SOL (sizing, filters, marks), the raw USDC one kept
    // for the legs.
    const Q = v.venue.quoteMint && v.venue.quoteMint !== WSOL_MINT ? v.venue.quoteMint : null;
    const raw = tr;
    if (Q) {
      this.quoteSeen.set(Q, Date.now());
      this.s.quotes[v.mint] = Q;
      let rate: QuoteRate;
      try { rate = await this.rateFor(Q, wallet.address); } catch (e) { return skip(`no SOL route for its quote token (${(e as Error).message.slice(0, 60)})`); }
      tr = inSol({ ...tr, quoteMint: Q }, rate);
    }
    const stableQ = !!Q;
    if (stableQ) item.targetSol = lamportsToSol(tr.solAmount);
    const bagBefore = this.s.traders[`${target.wallet}:${v.mint}`];
    const trackedBefore = bagBefore && bagBefore.buys > 0 ? B(bagBefore.remaining) : 0n;
    this.recordTrader(target.wallet, v.mint, tr);
    this.markFromEvent(v.mint, tr);
    const trade = { ...tr, mint: v.mint, quoteMint: tr.quoteMint ?? WSOL_MINT };
    const key = `${wallet.index}:${v.mint}`;
    const prev = this.lock.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const p = this.pos(wallet.index, v.mint);
      let targetRemaining: bigint | null = null;
      if (tr.side === "sell" && target.sells === "mirror" && tr.userBaseBefore === null && p && B(p.tokens) > 0n && trackedBefore > 0n) {
        // Their bag is known from the buys we saw: no read between their sell and ours. (A bag
        // they held before we followed makes this an over-estimate of the share sold: we exit more.)
        targetRemaining = trackedBefore > tr.tokenAmount ? trackedBefore - tr.tokenAmount : 0n;
      } else if (tr.side === "sell" && target.sells === "mirror" && tr.userBaseBefore === null && p && B(p.tokens) > 0n) {
        try {
          const [a] = await this.accounts([await ata(target.wallet, v.mint, v.venue.tokenProgram)]);
          targetRemaining = a && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n;
        } catch { targetRemaining = null; }
      }
      const d = decideCopy(target, trade, {
        spentToday: this.spentToday(target.wallet), walletLamports: this.balances.get(wallet.index) ?? null,
        heldTokens: B(p?.tokens),
        // A buy still in flight counts: "buy once" must not fire twice on two quick target buys.
        // A failed buy doesn't, so their next buy is copied instead.
        buysOfToken: (p?.buys ?? 0) + (tr.side === "buy" && this.buyInFlight(wallet.index, v.mint) ? 1 : 0), targetRemaining,
      });
      if (d.action === "skip" && tr.side === "sell" && target.sells !== "none" && this.buyInFlight(wallet.index, v.mint)) {
        // They sold before our copy of their buy settled: sell it the moment it lands.
        this.pendingExit.add(key);
        return skip("their sell came before your buy landed: selling it the moment it lands");
      }
      if (d.action === "skip") return skip(d.reason);
      const appBps = this.feeBps();
      const slip = slippageFor(target, trade, this.slipBump.get(target.wallet) ?? 0);
      const a = d.action === "buy"
        ? buyAmounts(d.lamports, trade.reservesAfter, trade.feeBps, slip, appBps)
        : sellAmounts(d.tokens, trade.reservesAfter, trade.feeBps, slip, appBps);
      item.slippageBps = slip;
      if (d.action === "buy") this.addSpent(target.wallet, d.lamports);
      if (Q) {
        if (d.action === "buy") {
          // SOL → Q (Jupiter, usually prefetched for this size) → coin, spending Jupiter's minimum.
          const { fee, net } = appBps > 0 ? splitAppFee(d.lamports, appBps) : { fee: 0n, net: d.lamports };
          const rb = await this.routeBuy(Q, net, wallet.address);
          const pl = planRoutedBuy(rb.quoteIn, raw.reservesAfter, raw.feeBps, slip);
          await this.send({ item, target, wallet, venue: v.venue, side: "buy", amountIn: rb.quoteIn, minOut: pl.minTokens, route: rb.route, appFee: fee, closeBase: false, tRecv, copySol: d.lamports });
        } else {
          // coin → at least minQuote Q → SOL (Jupiter, exact in = that minimum).
          const pl = planRoutedSell(d.tokens, raw.reservesAfter, raw.feeBps, slip);
          const rs = await this.routeSell(Q, pl.minQuote, wallet.address);
          await this.send({ item, target, wallet, venue: v.venue, side: "sell", amountIn: d.tokens, minOut: pl.minQuote, route: rs.route, appFee: appBps > 0 ? appFeeOf(rs.minLamports, appBps) : 0n, closeBase: d.all, tRecv, copySol: rs.expected });
        }
        return;
      }
      await this.send({ item, target, wallet, venue: v.venue, side: tr.side, amountIn: a.amountIn, minOut: a.minOut, appFee: a.appFee, closeBase: d.action === "sell" && d.all, tRecv, copySol: d.action === "buy" ? d.lamports : a.expectedOut });
    });
    this.lock.set(key, run);
    await run.catch((e) => { this.stat(target.wallet).failed++; this.pushFeed({ ...item, status: "failed", reason: (e as Error).message?.slice(0, 140) }); });
  }

  /** The copy transaction, unsigned, for `user` (send() signs it; the dev simulator doesn't). */
  private async buildCopy(o: Parameters<CopyEngine["send"]>[0], user: string) {
    const bh = this.blockhash;
    if (!bh || Date.now() - bh.at > 45_000) throw new Error("no fresh blockhash (RPC unreachable)");
    // Volume accounts: until one copy has landed on a program, the init rides along (an init of an
    // existing account would fail, so a miss is re-read; a hit is permanent). Once per program.
    const allVenues = [o.route?.preLeg?.venue, o.venue, o.route?.postLeg?.venue].filter(Boolean) as Venue[];
    const programs = [...new Set(allVenues.map((v) => (v.kind === "curve" ? PUMP_PROGRAM : PUMP_AMM_PROGRAM)))];
    if (programs.some((pg) => !this.uva.has(`${pg}:${user}`))) await this.prefetchVolume([{ address: user } as CopyWallet]);
    const toInit = new Set(programs.filter((pg) => this.uva.get(`${pg}:${user}`) === false));
    const initFor = (v: Venue) => { const pg = v.kind === "curve" ? PUMP_PROGRAM : PUMP_AMM_PROGRAM; if (!toInit.has(pg)) return false; toInit.delete(pg); return true; };
    const initKeys = programs.filter((pg) => this.uva.get(`${pg}:${user}`) === false).map((pg) => `${pg}:${user}`);
    const pick = (l: string[]) => l[Math.floor(Math.random() * l.length)];
    const quoteBbs = o.venue.quoteMint && o.venue.quoteMint !== WSOL_MINT ? await this.buybacksIn(o.venue.quoteMint, o.venue.quoteTokenProgram ?? TOKEN_PROGRAM, o.venue.kind) : null;
    const buybackFor = (v: Venue) => (quoteBbs && v === o.venue ? pick(quoteBbs) : v.kind === "curve" ? pick(this.curveBuybacks) : pick(this.ammBuybacks));
    const mk = (venue: Venue, side: "buy" | "sell", amountIn: bigint, minOut: bigint, closeBase = false): TradeLeg => ({ user: user, venue, side, amountIn, minOut, closeBase, initVolume: initFor(venue), buyback: buybackFor(venue) });
    const hop = o.route?.preLeg, hop2 = o.route?.postLeg;
    const legs: TradeLeg[] = [
      ...(hop ? [mk(hop.venue, "buy", hop.amountIn, hop.minOut)] : []),
      mk(o.venue, o.side, o.amountIn, o.minOut, o.closeBase),
      ...(hop2 ? [mk(hop2.venue, "sell", hop2.amountIn, hop2.minOut)] : []),
    ];
    const leg = legs[hop ? 1 : 0];
    const pre = o.route?.pre, post = o.route?.post;
    if (legs.some((l) => !l.buyback)) throw new Error("PumpSwap config not loaded yet");
    // Exits outbid entries: twice the priority fee, and at least the tip that buys staked + Jito.
    let tip = solToLamports(o.target.tipSol);
    if (o.side === "sell" && tip < TIP_MIN_DUAL) tip = TIP_MIN_DUAL;
    const sender = this.s.config.useSender && tip >= TIP_MIN_SWQOS;
    if (!sender && tip > 0n && tip < TIP_MIN_SWQOS) tip = 0n; // a tip no route takes is not paid
    const t = await buildCopyTx({
      leg, legs, pre: pre?.ixs, post: post?.ixs,
      alts: { ...(pre || post ? await this.resolveAlts([pre, post]) : {}), ...((sp) => (sp ? { [sp.table]: sp.addrs } : {}))(this.speed.get(user)) },
      blockhash: bh, computeUnits: Math.min(1_400_000, legs.reduce((u, l) => u + unitsFor(l), 0) + (pre?.units ?? 0) + (post?.units ?? 0)), priorityLamports: solToLamports(o.target.priorityFeeSol) * (o.side === "sell" ? 2n : 1n),
      tip: tip > 0n ? { to: SENDER_TIP_ACCOUNTS[Math.floor(Math.random() * SENDER_TIP_ACCOUNTS.length)], lamports: tip } : null,
      ...((f) => ({ appFee: f.app, refFee: f.ref }))(this.feeTransfers(o.appFee)),
    });
    const swqosOnly = sender && tip < TIP_MIN_DUAL;
    return { t, initKeys, swqosOnly };
  }
  /** buildCopy, and when a Jupiter leg makes the transaction overflow Solana's 1232 bytes, the leg
   *  re-quoted on a smaller account budget (20, then 14) and the copy rebuilt. */
  private async buildFitting(o: Parameters<CopyEngine["send"]>[0], user: string) {
    let b = await this.buildCopy(o, user);
    for (const m of [20, 14]) {
      if (!o.route || getTransactionEncoder().encode(b.t).length <= 1232) break;
      const pre = o.route.pre ? await o.route.pre.requote(m) : undefined;
      const post = o.route.post ? await o.route.post.requote(m) : undefined;
      // A buy's pump leg spends exactly the Jupiter minimum: keep them consistent.
      if (pre && o.side === "buy" && pre.minOut < o.amountIn) o = { ...o, amountIn: pre.minOut, minOut: (o.minOut * pre.minOut) / o.amountIn };
      o = { ...o, route: { ...o.route, pre, post } };
      b = await this.buildCopy(o, user);
    }
    if (getTransactionEncoder().encode(b.t).length > 1232) throw new Error("this coin's SOL route is too large for one transaction");
    return b;
  }
  /** `route`: the venue isn't priced in SOL; a Jupiter leg converts SOL → quote before the pump
   *  leg (buy: `amountIn` is then the quote amount the pump leg spends) or quote → SOL after it
   *  (sell: `minOut` is the quote amount the pump leg must return). One transaction either way. */
  private async send(o: { item: FeedItem; target: Pick<TargetSettings, "wallet" | "priorityFeeSol" | "tipSol">; wallet: CopyWallet; venue: Venue; side: "buy" | "sell"; amountIn: bigint; minOut: bigint; appFee: bigint; closeBase: boolean; tRecv: number; copySol: bigint; route?: CopyRoute }) {
    const { t, initKeys, swqosOnly } = await this.buildFitting(o, o.wallet.address);
    const signed = await signTransaction([o.wallet.keys], t);
    const sig = getSignatureFromTransaction(signed);
    const wire = getBase64EncodedWireTransaction(signed);
    this.broadcast(wire, swqosOnly);
    const sentAt = now();
    const ms = Math.round(sentAt - o.tRecv);
    const st = this.stat(o.target.wallet);
    if (!o.item.manual) { st.latencies = [...st.latencies, ms].slice(-50); }
    const item: FeedItem = { ...o.item, status: "sending", copySig: sig, copySol: lamportsToSol(o.copySol), detectToSentMs: o.item.manual ? undefined : ms };
    this.pushFeed(item);
    // The next copy must not init the volume account again (a second init fails): assume this
    // one creates it, and undo that if it does not land.
    for (const k of initKeys) this.uva.set(k, true);
    this.inflight.set(sig, { item, wire, until: Date.now() + 60_000, wallet: o.wallet.index, mint: o.venue.mint, side: o.side, sentAt: Date.now(), initKeys, swqosOnly });
  }
  /** DEV ONLY (window.__copyEngine in `next dev`): build a routed copy of a trade on `pool` for
   *  `user` exactly as the hot path would, and simulate it on mainnet (nothing is signed or sent).
   *  buy: `amount` lamports in; sell: `amount` raw coin tokens in. */
  async devSimulateRouted(pool: string, side: "buy" | "sell", amount: bigint, user: string) {
    if (process.env.NODE_ENV !== "development") throw new Error("dev only");
    await Promise.all([this.loadProgramState(), this.refreshBlockhash()]);
    const tr = { venue: "amm", side, user, mint: null, pool, solAmount: 0n, tokenAmount: 0n, reservesAfter: { quote: 0n, base: 0n }, feeBps: 125, quoteMint: null, ixName: null, cashback: false, mayhem: false, userBaseBefore: null, userBaseAccount: null, timestamp: 0 } as TargetTrade;
    // `pool` may also be a coin mint: then its live venue (curve or pool) is used.
    const lv = await this.liveVenue(pool).catch(() => null);
    let v: { venue: Venue; mint: string }, res: { quote: bigint; base: bigint };
    if (lv) { v = { venue: lv.venue, mint: pool }; res = lv.reserves; }
    else {
      const r0 = await this.resolveVenue(tr, false);
      if ("skip" in r0) return { skip: r0.skip };
      if (r0.venue.kind !== "amm") return { skip: "not a pool" };
      v = r0;
      const pi = await this.pool(pool);
      const [vb, vq] = await this.accounts([r0.venue.poolBase, r0.venue.poolQuote]);
      const amt = (a: { data: Uint8Array }) => new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true);
      res = { quote: amt(vq!) + (pi?.virtualQuote ?? 0n), base: amt(vb!) };
    }
    if (!v.venue.quoteMint) return { skip: "SOL-priced: not routed" };
    const Q = v.venue.quoteMint;
    const base = { item: { id: "sim", at: 0, target: "", targetLabel: "sim", side, venue: v.venue.kind, mint: v.mint, targetSig: "", targetSol: 0, status: "detected" as const }, target: { wallet: "", priorityFeeSol: DEFAULT_SETTINGS.priorityFeeSol, tipSol: DEFAULT_SETTINGS.tipSol }, wallet: undefined as unknown as CopyWallet, venue: v.venue, side, appFee: 1000n, closeBase: false, tRecv: 0, copySol: 0n };
    let o: Parameters<CopyEngine["send"]>[0];
    if (side === "buy") {
      const rb = await this.routeBuy(Q, amount, user);
      const pl = planRoutedBuy(rb.quoteIn, res, 125, 3000);
      o = { ...base, amountIn: rb.quoteIn, minOut: pl.minTokens, route: rb.route };
    } else {
      const pl = planRoutedSell(amount, res, 125, 3000);
      const rs = await this.routeSell(Q, pl.minQuote, user);
      o = { ...base, amountIn: amount, minOut: pl.minQuote, route: rs.route };
    }
    const b = await this.buildFitting(o, user);
    const wire = getBase64EncodedWireTransaction(b.t);
    const sim = await this.rpc<{ value: { err: unknown; unitsConsumed?: number; logs?: string[] } }>("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
    return { quote: Q, coin: v.mint, bytes: wire.length * 0.75, err: sim.value.err, units: sim.value.unitsConsumed, logs: (sim.value.logs ?? []).filter((l) => /Instruction:|Error|failed|exceed/.test(l)).slice(0, 40) };
  }
  /** DEV ONLY: simulate a plain Jupiter buy of a non-pump coin for `user` (as jupSwapNow builds it). */
  async devSimulateJup(user: string, mint: string, lamports: bigint) {
    if (process.env.NODE_ENV !== "development") throw new Error("dev only");
    await this.refreshBlockhash();
    const live = await this.liveVenue(mint).catch(() => null);
    const leg = await jupLeg(WSOL_MINT, mint, lamports, 2500, user);
    const t = await buildCopyTx({
      leg: undefined as unknown as TradeLeg, legs: [], payer: user, pre: leg.ixs, alts: await this.resolveAlts([leg]),
      blockhash: this.blockhash!, computeUnits: Math.min(1_400_000, leg.units + 30_000), priorityLamports: solToLamports(DEFAULT_SETTINGS.priorityFeeSol),
      tip: { to: SENDER_TIP_ACCOUNTS[0], lamports: solToLamports(DEFAULT_SETTINGS.tipSol) }, appFee: null,
    });
    const wire = getBase64EncodedWireTransaction(t);
    const sim = await this.rpc<{ value: { err: unknown; logs?: string[] } }>("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
    return { pumpVenue: !!live, bytes: wire.length * 0.75, out: String(leg.outAmount), err: sim.value.err, logs: (sim.value.logs ?? []).filter((l) => /Instruction:|Error|failed/.test(l)).slice(0, 12) };
  }
  /** DEV ONLY: simulate creating `user`'s speed table (both transactions), nothing signed. */
  async devSimulateSpeedTable(user: string) {
    if (process.env.NODE_ENV !== "development") throw new Error("dev only");
    await Promise.all([this.loadProgramState(), this.refreshBlockhash()]);
    const addrs = await speedTableAddresses(user, this.curveBuybacks, this.ammBuybacks, this.feeOk ? this.feeWallet : null);
    const slot = BigInt(await this.rpc<number>("getSlot", [{ commitment: "finalized" }]));
    const { address: table, bump } = await speedTablePda(user, slot);
    const { pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction, address: addr } = await import("@solana/kit");
    const bh = this.blockhash!;
    const ixs = [createAltIx(table, user, slot, bump), extendAltIx(table, user, addrs.slice(0, 20))];
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(addr(user), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as never, lastValidBlockHeight: bh.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions(ixs, m));
    const wire = getBase64EncodedWireTransaction(compileTransaction(msg));
    const sim = await this.rpc<{ value: { err: unknown; logs?: string[] } }>("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
    return { table, addresses: addrs.length, list: addrs, bytes: wire.length * 0.75, err: sim.value.err, logs: (sim.value.logs ?? []).slice(-6) };
  }
  /** DEV ONLY: pretend `user` has a live speed table (to measure copy sizes with it). */
  devUseSpeedTable(user: string, table: string, addrs: string[]) {
    if (process.env.NODE_ENV !== "development") throw new Error("dev only");
    this.speed.set(user, { table, addrs: addrs as Address[] });
  }
  /** Fire-and-forget to every route at once; the first to land wins (same signature). */
  private broadcast(wire: string, swqosOnly: boolean) {
    const body = (method: string, cfg: object) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [wire, { encoding: "base64", skipPreflight: true, maxRetries: 0, ...cfg }] });
    if (this.s.config.useSender) void fetch(SENDER + (swqosOnly ? "?swqos_only=true" : ""), { method: "POST", headers: { "content-type": "application/json" }, body: body("sendTransaction", {}) }).catch(() => {});
    for (const url of [this.s.config.rpcHttp, ...FALLBACK_HTTP]) void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body("sendTransaction", {}) }).catch(() => {});
  }

  private async pollInflight() {
    if (!this.inflight.size) return;
    const sigs = [...this.inflight.keys()].slice(0, 200); // getSignatureStatuses takes at most 256
    let res: { value: ({ slot: number; err: unknown; confirmationStatus?: string } | null)[] };
    try { res = await this.rpc("getSignatureStatuses", [sigs, { searchTransactionHistory: false }]); } catch { return; }
    for (let i = 0; i < sigs.length; i++) {
      const f = this.inflight.get(sigs[i])!;
      const v = res.value[i];
      if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized" || v.err)) {
        this.inflight.delete(sigs[i]);
        const st = this.stat(f.item.target);
        if (v.err) {
          st.failed++;
          if (!f.item.manual) this.learnSlippage(f.item.target, /"Custom":(6002|6003|6042)\b/.test(JSON.stringify(v.err)));
          if (f.side === "buy") this.pendingExit.delete(`${f.wallet}:${f.mint}`);
          for (const k of f.initKeys) this.uva.delete(k); // re-read before the next copy
          this.patchFeed(f.item.id, { status: "failed", reason: errText(v.err), slotLag: f.item.targetSlot ? v.slot - f.item.targetSlot : undefined });
          continue;
        }
        st.copies++;
        if (!f.item.manual) this.learnSlippage(f.item.target, false);
        this.patchFeed(f.item.id, { status: "landed", slotLag: f.item.targetSlot ? v.slot - f.item.targetSlot : undefined });
        this.notify(`Copy ${f.side === "buy" ? "bought" : "sold"}: ${f.item.targetLabel || f.item.target.slice(0, 4)}`, `${f.mint.slice(0, 6)}… · ${f.item.copySol !== undefined ? `${f.item.copySol.toFixed(3)} SOL` : ""}${f.item.slotLag !== undefined ? "" : ""}`);
        const k = `${f.wallet}:${f.mint}`;
        if (f.side === "buy") this.settling.add(k);
        void this.settle(sigs[i], f.wallet, f.mint, f.side, f.item).finally(() => this.settling.delete(k));
        if (f.side === "buy" && this.pendingExit.delete(k)) {
          const t = this.s.targets.find((x) => x.wallet === f.item.target);
          void this.sellPosition(f.wallet, f.mint, 10_000, exitSlippage(t ?? DEFAULT_SETTINGS), "trader already sold").catch((e) => this.pushFeed({ ...f.item, id: `exit:${Date.now()}:${f.mint}`, side: "sell", status: "failed", reason: (e as Error).message?.slice(0, 140), manual: true }));
        }
      } else if (Date.now() > f.until) {
        this.inflight.delete(sigs[i]);
        if (f.side === "buy") this.pendingExit.delete(`${f.wallet}:${f.mint}`);
        for (const k of f.initKeys) this.uva.delete(k);
        this.stat(f.item.target).failed++;
        this.patchFeed(f.item.id, { status: "expired", reason: "not landed before its blockhash expired" });
      } else if (Date.now() - f.sentAt > (f.side === "sell" ? 1000 : 2000)) {
        // Same route as the first send: Sender refuses a sub-0.001 tip on its dual route.
        this.broadcast(f.wire, f.swqosOnly); // re-send until it lands or expires
        f.sentAt = Date.now();
      }
    }
  }

  /** Book a landed copy from the chain's own record: exact tokens and SOL moved. */
  private async settle(sig: string, walletIdx: number, mint: string, side: "buy" | "sell", item: FeedItem) {
    const w = this.wallets[walletIdx];
    if (!w) return;
    // A landed copy created (or used) this wallet's volume account on that program.
    if (item.venue === "curve" || item.venue === "amm") this.uva.set(`${item.venue === "curve" ? PUMP_PROGRAM : PUMP_AMM_PROGRAM}:${w.address}`, true);
    type Bal = { owner?: string; mint: string; uiTokenAmount: { amount: string } };
    let t: { meta: { preBalances: number[]; postBalances: number[]; preTokenBalances?: Bal[]; postTokenBalances?: Bal[] }; transaction: { message: { accountKeys: string[] } } } | null = null;
    for (let i = 0; i < 5 && !t; i++) {
      try { t = await this.rpc("getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]); } catch { /* retry */ }
      if (!t) await new Promise((r) => setTimeout(r, 1200));
    }
    if (!t) return;
    const tok = (bs: Bal[] = []) => bs.filter((b) => b.owner === w.address && b.mint === mint).reduce((s, b) => s + B(b.uiTokenAmount.amount), 0n);
    const dTok = tok(t.meta.postTokenBalances) - tok(t.meta.preTokenBalances);
    const i = t.transaction.message.accountKeys.indexOf(w.address);
    const dSol = i >= 0 ? BigInt(t.meta.postBalances[i]) - BigInt(t.meta.preBalances[i]) : 0n; // all-in: fees, tip, app fee, rent
    let p = this.pos(walletIdx, mint);
    if (!p) { p = { wallet: walletIdx, mint, tokens: "0", costLamports: "0", realizedLamports: "0", buys: 0, sells: 0, lastTarget: item.target }; this.s.positions = [p, ...this.s.positions]; }
    const held = B(p.tokens), cost = B(p.costLamports);
    if (side === "buy") {
      p.tokens = String(held + (dTok > 0n ? dTok : 0n));
      p.costLamports = String(cost + (dSol < 0n ? -dSol : 0n));
      p.buys++;
      this.stat(item.target).spentLamports = String(B(this.stat(item.target).spentLamports) + (dSol < 0n ? -dSol : 0n));
    } else {
      const sold = dTok < 0n ? -dTok : 0n;
      const basis = held > 0n ? (cost * (sold > held ? held : sold)) / held : 0n;
      const pnl = dSol - basis;
      p.tokens = String(held > sold ? held - sold : 0n);
      if (p.tokens === "0") { p.peakLamports = undefined; p.tpDone = false; p.valueLamports = undefined; } // a new bag starts clean
      p.costLamports = String(cost > basis ? cost - basis : 0n);
      p.realizedLamports = String(B(p.realizedLamports) + pnl);
      p.sells++;
      const st = this.stat(item.target);
      st.realizedLamports = String(B(st.realizedLamports) + pnl);
    }
    p.lastTarget = item.target;
    this.patchFeed(item.id, { copyTokens: String(dTok < 0n ? -dTok : dTok), copySol: lamportsToSol(dSol < 0n ? -dSol : dSol) });
    void this.refreshBalances();
    void this.markPositions();
  }

  // ── positions: marks and manual sells ──
  /** Raw venue reserves → SOL terms (a USDC-priced coin's quote side at the USDC/SOL price). */
  private solRes(res: { quote: bigint; base: bigint }, quote: string | null): { quote: bigint; base: bigint } | null {
    if (!quote) return res;
    const r = this.rates.get(quote);
    if (!r || Date.now() - r.at > 30_000) { const w = this.wallets[0]; if (w) void this.rateFor(quote, w.address).catch(() => {}); }
    return r ? { quote: toLamports(res.quote, r), base: res.base } : null;
  }
  /** Where `mint` trades now: its curve, or (once complete) its canonical PumpSwap pool, priced in
   *  SOL or in USDC (`stable`; reserves stay raw, in the venue's own quote). */
  private async liveVenue(mint: string): Promise<{ venue: Venue; reserves: { quote: bigint; base: bigint }; feeBps: number; quote: string | null } | null> {
    const bc = await bondingCurvePda(mint);
    const [c, m] = await this.accounts([bc, mint]);
    if (!m) return null;
    const tp = tokenProgramOf(m.owner);
    this.tokenProgram.set(mint, tp);
    const curve = c ? parseCurve(c.data) : null;
    const cq = curve?.quoteMint ?? WSOL_MINT;
    if (curve && !curve.complete && !curve.cashback) {
      const qtp = cq === WSOL_MINT ? TOKEN_PROGRAM : await this.tokenProgramFor(cq);
      if (!qtp) return null;
      return { venue: { kind: "curve", mint, tokenProgram: tp, ...(cq !== WSOL_MINT ? { quoteMint: cq, quoteTokenProgram: qtp } : {}) }, reserves: { quote: curve.virtualQuote, base: curve.virtualToken }, feeBps: 125, quote: cq === WSOL_MINT ? null : cq };
    }
    // Its SOL pool, else its pool in the quote token it was copied in (or its curve's).
    let pool = await canonicalPoolPda(mint);
    let p = await this.pool(pool);
    const known = this.s.quotes[mint] ?? (cq !== WSOL_MINT ? cq : null);
    if (!p && known) { pool = await canonicalPoolPda(mint, known); p = await this.pool(pool); }
    if (!p || p.cashback) return null;
    const qtp = p.quoteMint === WSOL_MINT ? TOKEN_PROGRAM : await this.tokenProgramFor(p.quoteMint);
    if (!qtp) return null;
    const st = p.quoteMint !== WSOL_MINT;
    const [vb, vq] = await this.accounts([p.poolBase, p.poolQuote]);
    if (!vb || !vq) return null;
    const amt = (a: { data: Uint8Array }) => new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true);
    return { venue: { kind: "amm", pool, mint, tokenProgram: tp, poolBase: p.poolBase, poolQuote: p.poolQuote, ...(st ? { quoteMint: p.quoteMint, quoteTokenProgram: qtp } : {}) }, reserves: { quote: amt(vq) + p.virtualQuote, base: amt(vb) }, feeBps: 125, quote: st ? p.quoteMint : null };
  }
  /** Where each held mint is marked from: its curve account, or its pool's two vaults. Resolved
   *  once (liveVenue), then every mark of every position is ONE getMultipleAccounts. */
  private markSrc = new Map<string, ({ kind: "curve"; curve: string } | { kind: "amm"; base: string; quote: string; virtualQuote: bigint }) & { qm: string | null }>();
  /** A held coin's value straight from a trade event's post-trade reserves: no read at all, so the
   *  P&L moves the moment anyone (the target included) trades it on the venue we'd sell on. */
  private markFromEvent(mint: string, tr: TargetTrade) {
    const src = this.markSrc.get(mint);
    if (src && (src.kind === "curve") !== (tr.venue === "curve")) return; // a stale venue's price
    let changed = false;
    for (const p of this.s.positions) {
      if (p.mint !== mint || B(p.tokens) <= 0n) continue;
      p.valueLamports = String(quoteSell(tr.reservesAfter, B(p.tokens), tr.feeBps));
      p.mcapLamports = String(mcapLamports(tr.reservesAfter) ?? 0n);
      this.chartPoint(mint, B(p.valueLamports), mcapLamports(tr.reservesAfter));
      this.markTraders(mint, tr.reservesAfter, tr.feeBps);
      p.venue = tr.venue; p.markedAt = Date.now(); changed = true;
      this.checkExit(p);
    }
    if (changed) this.emit();
  }
  private markTraders(mint: string, res: { quote: bigint; base: bigint }, feeBps: number) {
    for (const b of Object.values(this.s.traders)) if (b.mint === mint) b.valueLamports = String(quoteSell(res, B(b.remaining), feeBps));
  }
  private recordTrader(target: string, mint: string, tr: TargetTrade) {
    const k = `${target}:${mint}`;
    const b = this.s.traders[k] ?? { target, mint, spent: "0", received: "0", bought: "0", sold: "0", buys: 0, sells: 0, remaining: "0", exact: false, at: 0 };
    if (tr.side === "buy") { b.spent = String(B(b.spent) + tr.solAmount); b.bought = String(B(b.bought) + tr.tokenAmount); b.buys++; }
    else { b.received = String(B(b.received) + tr.solAmount); b.sold = String(B(b.sold) + tr.tokenAmount); b.sells++; }
    if (tr.userBaseBefore !== null) { // the AMM reports their balance: exact
      const after = tr.side === "buy" ? tr.userBaseBefore + tr.tokenAmount : tr.userBaseBefore - tr.tokenAmount;
      b.remaining = String(after > 0n ? after : 0n); b.exact = true;
    } else {
      const r = B(b.remaining) + (tr.side === "buy" ? tr.tokenAmount : -tr.tokenAmount);
      b.remaining = String(r > 0n ? r : 0n);
    }
    b.at = Date.now();
    this.s.traders[k] = b;
    const keys = Object.keys(this.s.traders);
    if (keys.length > 300) for (const old of keys.sort((x, y) => this.s.traders[x].at - this.s.traders[y].at).slice(0, keys.length - 300)) delete this.s.traders[old];
  }
  /** Bags with an exit sell in flight (one at a time per bag). */
  private exiting = new Set<string>();
  /** Take profit / stop loss / trailing stop of the target this bag was copied from. */
  private checkExit(p: Position) {
    if (!this.armed || !p.valueLamports) return;
    const value = B(p.valueLamports), cost = B(p.costLamports);
    if (value > B(p.peakLamports)) p.peakLamports = String(value);
    const t = this.s.targets.find((x) => x.wallet === p.lastTarget);
    const key = `${p.wallet}:${p.mint}`;
    if (!t || this.exiting.has(key)) return;
    const ex = exitFor(t, cost, value, B(p.peakLamports), !!p.tpDone);
    if (!ex) return;
    this.exiting.add(key);
    if (ex.bps < 10_000) p.tpDone = true;
    void this.sellPosition(p.wallet, p.mint, ex.bps, exitSlippage(t), ex.reason)
      .catch((e) => { if (ex.bps < 10_000) p.tpDone = false; this.pushFeed({ id: `exit:${Date.now()}:${p.mint}`, at: Date.now(), target: p.lastTarget, targetLabel: ex.reason, side: "sell", venue: p.venue ?? "curve", mint: p.mint, targetSig: "", targetSol: 0, status: "failed", reason: (e as Error).message?.slice(0, 140), manual: true }); })
      .finally(() => setTimeout(() => this.exiting.delete(key), 4000)); // let the sell land before re-checking
  }
  /** Coins with no pump venue are marked from a Jupiter quote of the whole bag, every 10 s. */
  private jupMarked = new Map<string, number>();
  private async markByJupiter(mint: string, open: Position[]) {
    const last = this.jupMarked.get(mint) ?? 0;
    if (Date.now() - last < 10_000) return;
    this.jupMarked.set(mint, Date.now());
    for (const p of open) {
      if (p.mint !== mint) continue;
      const out = await jupQuoteOut(mint, WSOL_MINT, B(p.tokens)).catch(() => null);
      if (out === null) continue;
      p.valueLamports = String(out); p.venue = "other"; p.markedAt = Date.now();
      const mc = await this.mcapOf(mint, out, B(p.tokens)).catch(() => null);
      if (mc !== null) p.mcapLamports = String(solToLamports(mc));
      this.chartPoint(mint, out, mc === null ? null : solToLamports(mc));
      this.checkExit(p);
    }
    this.emit();
  }
  private marking = false;
  async markPositions() {
    if (this.marking) return;
    this.marking = true;
    try {
      const open = this.s.positions.filter((p) => B(p.tokens) > 0n);
      for (const mint of new Set(open.map((p) => p.mint))) {
        if (this.markSrc.has(mint)) continue;
        if (this.jupMarked.has(mint)) { void this.markByJupiter(mint, open); continue; }
        const v = await this.liveVenue(mint).catch(() => null);
        if (!v) { this.jupMarked.set(mint, 0); void this.markByJupiter(mint, open); continue; }
        if (v.venue.kind === "curve") this.markSrc.set(mint, { kind: "curve", curve: await bondingCurvePda(mint), qm: v.quote });
        else { const pi = await this.pool(v.venue.pool); if (pi) this.markSrc.set(mint, { kind: "amm", base: pi.poolBase, quote: pi.poolQuote, virtualQuote: pi.virtualQuote, qm: v.quote }); }
      }
      const mints = [...new Set(open.map((p) => p.mint))].filter((m) => this.markSrc.has(m));
      const addrs = mints.flatMap((m) => { const x = this.markSrc.get(m)!; return x.kind === "curve" ? [x.curve] : [x.base, x.quote]; });
      if (!addrs.length) return;
      const accs = await this.accounts(addrs);
      const amt = (a: { data: Uint8Array }) => new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true);
      let i = 0;
      const at = Date.now();
      for (const m of mints) {
        const x = this.markSrc.get(m)!;
        let res: { quote: bigint; base: bigint } | null = null;
        if (x.kind === "curve") {
          const c = accs[i++];
          const curve = c ? parseCurve(c.data) : null;
          if (!curve || curve.complete) { this.markSrc.delete(m); continue; } // graduated: re-resolve to its pool
          res = { quote: curve.virtualQuote, base: curve.virtualToken };
        } else {
          const vb = accs[i++], vq = accs[i++];
          if (vb && vq) res = { quote: amt(vq) + x.virtualQuote, base: amt(vb) };
        }
        if (res) res = this.solRes(res, x.qm);
        if (!res) continue;
        this.markTraders(m, res, 125);
        for (const p of open) if (p.mint === m) { p.valueLamports = String(quoteSell(res, B(p.tokens), 125)); p.mcapLamports = String(mcapLamports(res) ?? 0n); p.venue = x.kind; p.markedAt = at; this.chartPoint(m, B(p.valueLamports), mcapLamports(res)); this.checkExit(p); }
      }
      this.emit();
    } catch { /* next tick */ } finally { this.marking = false; }
  }
  /** Sell `bps` of a position now, from its copy wallet (100% closes the token account). */
  async sellPosition(walletIdx: number, mint: string, bps: number, slippageBps = DEFAULT_SETTINGS.sellSlippageBps, why = "manual") {
    const w = this.wallets[walletIdx];
    if (!w) throw new Error("Unlock your copy wallets first.");
    if (!this.blockhash || Date.now() - this.blockhash.at > 10_000) await this.refreshBlockhash();
    if (!this.ammBuybacks.length) await this.loadProgramState();
    const v = await this.liveVenue(mint);
    if (!v) {
      // Not a pump coin (bought through Jupiter): sell through Jupiter.
      const tp = await this.tokenProgramFor(mint);
      const [a] = await this.accounts([await ata(w.address, mint, tp ?? TOKEN_PROGRAM)]);
      const held = a ? new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n;
      if (held <= 0n) throw new Error("This wallet holds none of it.");
      const p0 = this.pos(walletIdx, mint);
      if (p0 && p0.tokens !== String(held)) p0.tokens = String(held);
      await this.jupSwapNow(w, "sell", mint, bps >= 10_000 ? held : (held * BigInt(bps)) / 10_000n, why, slippageBps);
      return;
    }
    // Sell what the wallet really holds, not what the ledger thinks.
    const [a] = await this.accounts([await ata(w.address, mint, v.venue.tokenProgram)]);
    const held = a ? new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n;
    if (held <= 0n) throw new Error("This wallet holds none of it.");
    const all = bps >= 10_000;
    const tokens = all ? held : (held * BigInt(bps)) / 10_000n;
    const fbps = this.feeBps();
    // A coin priced in another token: coin → quote (pump) → SOL (Jupiter), in one transaction.
    const pl = v.quote ? planRoutedSell(tokens, v.reserves, v.feeBps, slippageBps) : null;
    const jl = v.quote && pl ? await this.routeSell(v.quote, pl.minQuote, w.address) : null;
    const amt = pl && jl ? { amountIn: tokens, minOut: pl.minQuote, appFee: fbps > 0 ? appFeeOf(jl.minLamports, fbps) : 0n, expectedOut: jl.expected } : sellAmounts(tokens, v.reserves, v.feeBps, slippageBps, fbps);
    const p = this.pos(walletIdx, mint);
    const target = this.s.targets.find((t) => t.wallet === p?.lastTarget);
    const item: FeedItem = { id: `manual:${Date.now()}:${mint}`, at: Date.now(), target: p?.lastTarget ?? "", targetLabel: why, side: "sell", venue: v.venue.kind, mint, targetSig: "", targetSol: 0, status: "detected", manual: true };
    if (p && p.tokens !== String(held)) p.tokens = String(held);
    await this.send({ item, target: { wallet: p?.lastTarget ?? "", priorityFeeSol: target?.priorityFeeSol ?? DEFAULT_SETTINGS.priorityFeeSol, tipSol: target?.tipSol ?? DEFAULT_SETTINGS.tipSol }, wallet: w, venue: v.venue, side: "sell", amountIn: amt.amountIn, minOut: amt.minOut, appFee: amt.appFee, closeBase: all, tRecv: now(), copySol: amt.expectedOut, ...(jl ? { route: jl.route } : {}) });
  }
  /** A plain Jupiter swap from a copy wallet (a coin that isn't on pump): buy `amount` lamports of
   *  `mint`, or sell `amount` raw tokens of it. UniPad's fee, tip and priority as on every copy. */
  private async jupSwapNow(w: CopyWallet, side: "buy" | "sell", mint: string, amount: bigint, why: string, slippageBps: number): Promise<string> {
    if (!this.blockhash || Date.now() - this.blockhash.at > 10_000) await this.refreshBlockhash();
    const fbps = this.feeBps();
    const { fee, net } = side === "buy" && fbps > 0 ? splitAppFee(amount, fbps) : { fee: 0n, net: amount };
    let leg = side === "buy" ? await jupLeg(WSOL_MINT, mint, net, slippageBps, w.address) : await jupLeg(mint, WSOL_MINT, amount, slippageBps, w.address);
    const appFee = side === "buy" ? fee : fbps > 0 ? appFeeOf(leg.minOut, fbps) : 0n;
    let tip = solToLamports(DEFAULT_SETTINGS.tipSol);
    if (side === "sell" && tip < TIP_MIN_DUAL) tip = TIP_MIN_DUAL;
    const build = async (l: JupLeg) => buildCopyTx({
      leg: undefined as unknown as TradeLeg, legs: [], payer: w.address, pre: l.ixs,
      alts: { ...(await this.resolveAlts([l])), ...((sp) => (sp ? { [sp.table]: sp.addrs } : {}))(this.speed.get(w.address)) },
      blockhash: this.blockhash!, computeUnits: Math.min(1_400_000, l.units + 30_000), priorityLamports: solToLamports(DEFAULT_SETTINGS.priorityFeeSol) * (side === "sell" ? 2n : 1n),
      tip: { to: SENDER_TIP_ACCOUNTS[Math.floor(Math.random() * SENDER_TIP_ACCOUNTS.length)], lamports: tip },
      ...((f) => ({ appFee: f.app, refFee: f.ref }))(this.feeTransfers(appFee)),
    });
    let t = await build(leg);
    for (const m of [20, 14]) { if (getTransactionEncoder().encode(t).length <= 1232) break; leg = await leg.requote(m); t = await build(leg); }
    const signed = await signTransaction([w.keys], t);
    const sig = getSignatureFromTransaction(signed);
    const wire = getBase64EncodedWireTransaction(signed);
    this.broadcast(wire, false);
    const item: FeedItem = { id: `jup:${Date.now()}:${mint}`, at: Date.now(), target: "", targetLabel: why, side, venue: "other", mint, targetSig: "", targetSol: 0, status: "sending", copySig: sig, copySol: lamportsToSol(side === "buy" ? amount : leg.outAmount), manual: true };
    this.pushFeed(item);
    this.inflight.set(sig, { item, wire, until: Date.now() + 60_000, wallet: w.index, mint, side, sentAt: Date.now(), initKeys: [], swqosOnly: false });
    return sig;
  }
  async sellAll() {
    for (const p of this.s.positions) if (B(p.tokens) > 0n && this.wallets[p.wallet]) await this.sellPosition(p.wallet, p.mint, 10_000).catch(() => {});
  }
  /** Re-read every pump token the copy wallets hold (adds positions bought elsewhere, fixes drift). */
  async resyncPositions() {
    for (const w of this.wallets) {
      for (const program of [TOKEN_PROGRAM, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]) {
        const r = await this.rpc<{ value: { account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } } } }[] }>("getTokenAccountsByOwner", [w.address, { programId: program }, { encoding: "jsonParsed" }]).catch(() => null);
        for (const it of r?.value ?? []) {
          const { mint, tokenAmount } = it.account.data.parsed.info;
          if (mint === WSOL_MINT) continue;
          const p = this.pos(w.index, mint);
          if (p) p.tokens = tokenAmount.amount;
          else if (B(tokenAmount.amount) > 0n) this.s.positions.push({ wallet: w.index, mint, tokens: tokenAmount.amount, costLamports: "0", realizedLamports: "0", buys: 0, sells: 0, lastTarget: "" });
        }
      }
    }
    this.emit();
    await this.markPositions();
  }
  forgetPosition(walletIdx: number, mint: string) {
    this.s.positions = this.s.positions.filter((p) => !(p.wallet === walletIdx && p.mint === mint));
    this.emit();
  }
}

/** Our own exits (TP/SL/trailing, a late exit) have no trade to size from: auto = the sell cap. */
function exitSlippage(t: Pick<TargetSettings, "autoSlippage" | "maxAutoSlippageBps" | "sellSlippageBps">): number {
  return t.autoSlippage ? Math.min(9000, Math.round(t.maxAutoSlippageBps * 1.5)) : t.sellSlippageBps;
}

function errText(err: unknown): string {
  const s = JSON.stringify(err);
  const m = /"Custom":(\d+)/.exec(s);
  if (m) {
    const code = Number(m[1]);
    const known: Record<number, string> = { 6042: "price moved past your slippage", 6002: "price moved past your slippage", 6003: "price moved past your slippage", 6005: "the curve has completed (migrating)", 6024: "pump refused it (same-slot buy+sell / overflow)", 6094: "cashback coin" };
    return known[code] ?? `program error ${code}`;
  }
  if (s.includes("InsufficientFunds") || s.includes("insufficient")) return "copy wallet ran out of SOL";
  return s.slice(0, 120);
}

let engine: CopyEngine | null = null;
/** The one engine for this tab (it survives client-side navigation between pages). */
export function copyEngine(): CopyEngine {
  engine ??= new CopyEngine();
  // Dev builds only: lets the browser-pane checks drive the engine. Holds no key.
  if (process.env.NODE_ENV === "development" && typeof window !== "undefined") (window as { __copyEngine?: CopyEngine }).__copyEngine = engine;
  return engine;
}
export type { CopyEngine };
