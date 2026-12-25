"use client";
// /bundle on any chain with a BundleAdapter (lib/bundle/adapter.ts): pick the chain (or paste a token and it is
// detected), unlock the bundle wallets (one free signature, the same seed on every chain), see every wallet's balances,
// buy / sell a portion with all or the selected wallets - each wallet its own transaction - fund them from your wallet
// on that chain (0.5%), sweep back, and read each wallet's result with its explorer link. Arc keeps its full dashboard.
import { cleanAmount } from "@/lib/starknet/deskInput";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { SN_GAS_RESERVE } from "@/lib/bundle/snGasFit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAccount } from "wagmi";
import { parseUnits, formatUnits } from "viem";
import { getBundleSeed, cachedBundleSeed, clearBundleSeed, BUNDLE_DERIVE_MESSAGE } from "@/lib/client/bundleDerive";
import { INK_BUNDLE_TEXT, INK_BUY_ROOM, INK_GAS_KEEP, INK_LEG_WORD, inkAsking, inkSetKey } from "@/lib/inkpad/bundleText";
import { inkBooks, inkHolder, inkWon, type InkBook, type TapeRow } from "@/lib/inkpad/holderBook";
import { inkNow, inkSpot } from "@/lib/inkpad/board";
import { inkCopy } from "@/lib/inkpad/copy";
import { inkGroupAsk, inkGroupShare, inkSupplyOf } from "@/lib/inkpad/groupBuy";
import { covers, lossPress, plainly } from "@/lib/inkpad/swap/loss";
import { tooSoon } from "@/lib/inkpad/twice";
import { forgetInkSeeds, inkBundleSeed, inkSeedAtHand, inkSignAgain } from "@/lib/inkpad/bundleSeed";
import { forgetOwnWallets, inkOwnAdd, inkOwnCount, inkOwnDrop, inkOwnForget, inkOwnJoin, inkOwnOn, inkOwnOpen, inkOwnRead, inkOwnSays, inkSealed, type OwnText, type OwnWallet } from "@/lib/inkpad/ownWallets";
import { inkHasKey } from "@/lib/inkpad/secrets";
import { InkOwnWallets, type OwnSaid } from "@/components/inkpad/InkOwnWallets";
import { InkDeskTotals, InkDeskWallets, type InkDeskRow } from "@/components/inkpad/InkDeskWallets";
import { inkReferralsOn } from "@/lib/inkpad/site";
import { bundleFeeBps } from "@/lib/arcWalletBundle";
import { ELYSIUM_BUNDLE_FEE_BPS } from "@/lib/bundle/specs/elysium";
import { detectChains, type BundleAdapter, type BundleWallet, type LegResult, type WalletBalances } from "@/lib/bundle/adapter";
import { tallyLegs } from "@/lib/bundleDesk";
import { loadAdapter, BUNDLE_CHAINS } from "@/lib/client/bundle/registry";
import { ARC_ONLY } from "@/lib/arcOnly";
import { fetchReferrerOf } from "@/lib/client/referral";
import { getHub } from "@/lib/client/wallets/hub";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { cachedStarknetBundleSeed, getStarknetBundleSeed } from "@/lib/client/starknetBundleSeed";
import { useToast } from "@/components/Toast";
import { emptySet, parseSet, serializeSet, setKey, archive, restore, addFresh, defaultsSet, buildIds, ensure, everIds, parseId, tid, type WalletSet, type WalletId } from "@/lib/bundleWalletSet";
import { BundleWalletManager, type ArchivedRow } from "@/components/bundle/BundleWalletManager";
import type { Hex } from "viem";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";
import dynamic from "next/dynamic";
import { part } from "@/lib/inkpad/parts";
import { withBase } from "@/lib/basePath";
import { V2 } from "@/lib/starknet/v2";
import { putMultisendPrefill } from "@/lib/client/snMultisendPrefill";
import { Close } from "@/components/icons";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
import { getChain } from "@/lib/chains";
import { deskFeed, type DeskSaid } from "@/lib/client/bundle/deskFeed";
import { fmtAmount, fmtUsd } from "@/lib/format";
import { dollars } from "@/lib/inkpad/dollars";
import { isUnread, UNREAD_QUOTE_USD } from "@/lib/unread";

// Arc's chart + tape (components/bundle/BundleMarket.tsx), for chains whose launches the site reads (Elysium's pad)
const BundleMarket = dynamic(() => part(() => import("@/components/bundle/BundleMarket")).then((m) => m.BundleMarket), { ssr: false });
// INK Launcher's desk (`only`): the token's figures, its chart, every trade and who holds it
const InkDeskData = dynamic(() => part(() => import("@/components/inkpad/InkDeskData")).then((m) => m.InkDeskData), { ssr: false, loading: () => <div className="skeleton h-[560px] w-full !rounded-[34px]" aria-busy="true" /> });
const AdapterAutoOrders = dynamic(() => part(() => import("@/components/bundle/AdapterAutoOrders")).then((m) => m.AdapterAutoOrders), { ssr: false });
const ELYSIUM = "elysium-mainnet";
/** Arc's cross-chain funding fee (lib/bundleFund.ts: 1% from another chain); the adapter's own fund takes 0.5% of it. */
const CROSS_EXTRA_BPS = 50n;

/** what an EVM bundle wallet keeps for its own gas on a buy (Elysium's legs cost ~0.0004 HYPE in all) */
const EVM_GAS_ROOM = 10n ** 15n;
/** how many of its numbered wallets are looked at in one go for money the list does not know of, and up to which number */
const LOOK_AHEAD = 50, LOOK_LEAST = 300, LOOK_MOST = 2_000;
const UNREAD = "The balances could not be read. Try again.";
/** (`only`) an open desk that nobody touches is shut after this long */
const IDLE_MS = 30 * 60_000;
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
// lib/format: one locale, floored (a balance never reads more than the wallet holds)
const fmt = (v: bigint, d: number) => fmtAmount(Number(formatUnits(v, d)));
const signed = (n: number) => `${n > 0 ? "+" : ""}${fmtAmount(n)}`;
/** How long a run took. */
const inTime = (ms: number) => { const s = Math.round(ms / 1000); return ms < 59_950 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
const toUnits = (v: string, d: number): bigint => { const c = cleanAmount(v); try { return c ? parseUnits(c, d) : 0n; } catch { return 0n; } };
/** A uniform draw in [lo, hi] (whole units as typed), 6 significant decimals: the Arc desk's "random range". */
const between = (lo: string, hi: string, d: number): bigint => {
  const a = Number(lo), b = Number(hi);
  if (!(a >= 0) || !(b >= a)) return 0n;
  return toUnits((a + Math.random() * (b - a)).toFixed(Math.min(6, d)), d);
};
type BuyMode = "pct" | "equal" | "random" | "manual";
type SellMode = "pct" | "random";
type FundMode = "each" | "total" | "random";
type Book = { buyQ: number; sellQ: number; buyTok: number; sellTok: number; n: number };

export function ChainPicker({ chain, token }: { chain: string; token?: string }) {
  const router = useRouter();
  // the Arc-only launcher offers its launch chains only, and the /bundle page's own tab row already shows every one of them
  // (Arc, Elysium and NEXT_PUBLIC_LAUNCH_EXTRA's chains): no second picker here
  if (ARC_ONLY) return null;
  const list = BUNDLE_CHAINS;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
      <span className="mr-1 text-mut">Chain</span>
      {list.map((c) => (
        <button key={c.chain} onClick={() => router.push(`/bundle?chain=${c.chain}${token ? `&token=${encodeURIComponent(token)}` : ""}`)}
          className={`rounded-lg border px-2.5 py-1 ${chain === c.chain ? "border-acc/40 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{c.label}</button>
      ))}
    </div>
  );
}

/** `only`: the desk of a site that serves this one chain (INK Launcher): no chain picker, and an address that looks
 *  like another chain's is not sent to another chain's desk. Its token's data stands beside it. `onOpen`: a token is open. */
export function MultiChainBundle({ chain, initialToken, only = false, onOpen }: { chain: string; initialToken?: string; only?: boolean; onOpen?: (open: boolean) => void }) {
  const toast = useToast();
  const router = useRouter();
  const { address: evmOwner } = useAccount();
  const [ad, setAd] = useState<BundleAdapter | null>(null);
  // Elysium's flat bundle fee (1%, owner 2026-11-09), the shared schedule elsewhere
  // (`only`, INK Launcher's desk: a flat 1% bundle fee on buys and sells, owner 2026-12-21; no funding fee)
  const feeOf = (n: number) => (only ? 100 : chain === ELYSIUM ? ELYSIUM_BUNDLE_FEE_BPS : bundleFeeBps(n));
  const fundBps = only ? 0n : 50n;
  const gasRoom = only ? INK_BUY_ROOM : EVM_GAS_ROOM;
  const [adErr, setAdErr] = useState("");
  useEffect(() => { let dead = false; setAd(null); setAdErr(""); loadAdapter(chain).then((a) => { if (!dead) setAd(a); }, (e) => { if (!dead) setAdErr(e?.message ?? "unavailable"); }); return () => { dead = true; }; }, [chain]);
  const [input, setInput] = useState(initialToken ?? "");
  const [token, setToken] = useState<{ token: string; symbol: string; decimals: number } | null>(null);
  const [count, setCount] = useState(5);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [bal, setBal] = useState<WalletBalances[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [pct, setPct] = useState(50);
  const [sellPct, setSellPct] = useState(50);
  const [each, setEach] = useState("");
  const [sweepTo, setSweepTo] = useState("");
  const [legs, setLegs] = useState<LegResult[]>([]);
  const [under, setUnder] = useState<"trade" | "fund">("trade"); // (`only`) the box whose press they come from
  const [busy, setBusy] = useState(false);
  const [ref, setRef] = useState<string | null>(null);
  // the Arc desk's sizing (owner 2026-11-03: "make the bundle works exactly like the arc one, with same features")
  const [buyMode, setBuyMode] = useState<BuyMode>("pct");
  const [sellMode, setSellMode] = useState<SellMode>("pct");
  const [fundMode, setFundMode] = useState<FundMode>("each");
  const [eachBuy, setEachBuy] = useState("");
  const [rMin, setRMin] = useState("");
  const [rMax, setRMax] = useState("");
  const [sMin, setSMin] = useState("25");
  const [sMax, setSMax] = useState("75");
  const [manual, setManual] = useState<Record<string, string>>({});
  const [fundTotal, setFundTotal] = useState("");
  const [fMin, setFMin] = useState("");
  const [fMax, setFMax] = useState("");
  // the launch's market as the site reads it (null = not one of the launches it reads: no chart, no P&L)
  const [mkt, setMkt] = useState<{ priceBase: number; quoteUsd: number; pool: string } | null>(null);
  const [books, setBooks] = useState<Map<string, Book>>(new Map());
  // (`only`) what every wallet did with the token (null: the trades have not been read), the wallet whose trades are shown, how long
  // the last run took, and how many trades each wallet had on the list when it began
  const [tape, setTape] = useState<Map<string, InkBook> | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [took, setTook] = useState(0);
  const counted = useRef<Map<string, number>>(new Map());
  // Elysium: Arc's one-transaction buy (your wallet pays every leg in ONE LaunchBundler call) and funding bridged in
  // from HyperEVM (Inbox.depositEth to your own address, then the usual one-signature fan-out)
  const [oneTx, setOneTx] = useState(false);
  const [atomicOk, setAtomicOk] = useState(false);
  const [fundFrom, setFundFrom] = useState<"here" | "hyperevm">("here");
  // WHICH wallets (ids only, per chain + owner + token; lib/bundleWalletSet.ts): add, archive, defaults, old ones back.
  const [wset, setWset] = useState<WalletSet>(emptySet);
  const [keys, setKeys] = useState<Map<WalletId, BundleWallet>>(new Map());
  const [archBal, setArchBal] = useState<WalletBalances[]>([]);
  // (`only`) which signature the wallet is asked for, and why the wallets did not open: whoever comes back from a wallet's
  // app on a phone comes when a toast is long gone
  const [asked, setAsked] = useState<{ n: number; of: number } | null>(null);
  const [shut, setShut] = useState("");
  // (`only`) why an address was not loaded, and the wallets past this browser's list that hold something ("unread": it could not be told)
  const [refused, setRefused] = useState("");
  const [more, setMore] = useState<{ id: WalletId; quote: bigint; tokens: bigint }[] | "unread" | null>(null);
  // (`only`) the visitor's own wallets, brought in by their keys (lib/inkpad/ownWallets.ts): how many this browser keeps for the
  // connected address, all of them once its signature has opened them, and what became of the last import
  const [kept, setKept] = useState(0);
  const [mine, setMine] = useState<Map<string, OwnWallet> | null>(null);
  const [brought, setBrought] = useState<OwnSaid | null>(null);
  useEffect(() => { if (evmOwner && (!only || inkReferralsOn())) void fetchReferrerOf(evmOwner).then(setRef); }, [evmOwner, only]);

  // the owner's address on THIS chain (for funding and the sweep's default destination)
  const { address: snOwner, conn: snConn } = useStarknetWallet();
  const owner = useMemo(() => {
    if (!ad) return "";
    if (ad.family === "evm") return evmOwner ?? "";
    // Starknet: the STARKPad connection, the one the adapter's fund() signs with
    if (ad.family === "starknet" && snOwner) return snOwner;
    const net = ad.family === "svm" ? "solana" : ad.family;
    return (getHub().conns as Record<string, { address?: string } | undefined>)[net]?.address ?? "";
  }, [ad, evmOwner, snOwner]);

  const load = useCallback(async (raw: string) => {
    if (!ad) return;
    // (`only`) an address goes on from here and nothing else does, not even into a message: a key may have been pasted into the wrong field
    const t = only ? /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.exec(raw)?.[0] ?? "" : raw.trim();
    if (only && !t && raw.trim()) { if (inkHasKey(raw)) setInput(""); setRefused("A token's address starts with 0x and has 42 characters."); return; }
    if (!t) return;
    const fits = detectChains(t).map((s) => s.chain);
    if (!only && fits.length && !fits.includes(chain)) {
      // the address belongs to another chain's format: offer the first that fits
      const to = fits.find((c) => BUNDLE_CHAINS.some((b) => b.chain === c));
      if (to) { router.push(`/bundle?chain=${to}&token=${encodeURIComponent(t)}`); return; }
    }
    setRefused("");
    try {
      const r = await ad.resolveToken(t);
      if ("error" in r) { toast({ kind: "err", text: r.error }); if (only) setRefused(r.error); return; }
      if (r.note) toast({ kind: "info", text: `${r.note}: $${r.symbol}` });
      setToken({ token: r.token, symbol: r.symbol, decimals: r.decimals });
      setWallets([]); setBal([]); setLegs([]); setLook(null);
      onOpen?.(true);
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Couldn't load that token.") }); }
  }, [ad, chain, router, toast, onOpen]);
  useEffect(() => { if (initialToken) void load(initialToken); }, [initialToken, load]);

  // price + every wallet's buys and sells of this token (the same trade list the token page reads): per-wallet P&L
  const readMarket = useRef<() => void>(() => {});
  useEffect(() => {
    setMkt(null); setBooks(new Map()); setEarned(new Map()); setTape(null);
    if (!token || ad?.family !== "evm") return;
    const all: DeskSaid = {};
    const feed = deskFeed(chain, token.token, 15_000, ({ market, trades }) => {
      if (only) {
        // (the price as the token's page has it: the newest trade's, where that is the later news)
        if (market) all.market = market;
        if (trades) { all.trades = trades; setTape(inkBooks(trades as TapeRow[], "all")); }
        const m = all.market, rows = (all.trades ?? []) as { time: number; priceBase: number }[];
        setMkt({ priceBase: inkSpot(Number(m?.priceBase) || 0, rows, inkNow(Math.floor(Date.now() / 1000), rows)), quoteUsd: !m || isUnread(m, UNREAD_QUOTE_USD) ? 0 : Number(m.quoteUsd) || 0, pool: "" });
        return;
      }
      if (market) setMkt({ priceBase: Number(market.priceBase) || 0, quoteUsd: isUnread(market, UNREAD_QUOTE_USD) ? 0 : Number(market.quoteUsd) || 0, pool: "" });
      if (!trades) return;
      const m = new Map<string, Book>();
      for (const x of trades as { side: string; baseAmount: number; tokenAmount: number; trader: string }[]) {
        const k = String(x.trader).toLowerCase();
        const b = m.get(k) ?? { buyQ: 0, sellQ: 0, buyTok: 0, sellTok: 0, n: 0 };
        const quote = Number(x.baseAmount) || 0, tokens = Number(x.tokenAmount) || 0;
        if (x.side === "buy") { b.buyQ += quote; b.buyTok += tokens; }
        else { b.sellQ += quote; b.sellTok += tokens; }
        b.n++; m.set(k, b);
      }
      setBooks(m);
    });
    readMarket.current = feed.again;
    return () => { readMarket.current = () => {}; feed.stop(); };
  }, [token, chain, ad?.family, only]);

  useEffect(() => {
    setAtomicOk(false);
    if (chain !== ELYSIUM || !token) return;
    let dead = false;
    void import("@/lib/client/bundle/elysiumAtomic").then((m) => m.canAtomicElysium(token.token)).then((ok) => { if (!dead) setAtomicOk(ok); }).catch(() => {});
    return () => { dead = true; };
  }, [chain, token]);

  /** the list on the page now ("" = none): what an answer that comes later is held against (another account, another token) */
  const listNow = useRef("");
  // (`only`) what wallets have earned as holders of a token that shares its tax, by address. It waits in the token's rewards
  // contract, and a sweep collects it.
  const [earned, setEarned] = useState<Map<string, { coin: bigint; second: bigint; other: { symbol: string; decimals: number } | null }>>(new Map());
  const readEarned = useCallback(async (ws: readonly BundleWallet[]) => {
    if (!only || !token || !ws.length) return;
    const at = listNow.current;
    const e = await import("@/lib/inkpad/taxes").then((m) => m.inkEarned(getChain(chain), token.token, ws.map((w) => w.address))).catch(() => null);
    if (e && listNow.current === at) setEarned((m) => { const n = new Map(m); for (const [a, d] of e.due) n.set(a, { ...d, other: e.r.second }); return n; });
  }, [only, token, chain]);
  /** the balances on their way, if any (`only`: a trade waits for them) */
  const reading = useRef<{ at: string; read: Promise<WalletBalances[] | null> } | null>(null);
  const refresh = useCallback(async (ws: BundleWallet[] = wallets) => {
    if (!ad || !token || !ws.length) return;
    const at = listNow.current;
    void readEarned(ws);
    const asked = { at, read: ad.readBalances(token.token, ws.map((w) => w.address)).catch(() => null) };
    reading.current = asked;
    const r = await asked.read;
    if (reading.current === asked) reading.current = null;
    if (r && listNow.current === at) setBal(r);
  }, [ad, token, wallets, readEarned]);

  // the wallet list is kept per (chain, the wallet whose seed made it, token): a Starknet-only owner's seed is its own
  const seedOwner = evmOwner ?? (ad?.family === "starknet" ? snOwner : undefined);
  const key0 = ad && token && seedOwner ? setKey(chain, seedOwner, token.token) : "";
  // (`only`, INK Launcher's desk) its wallets come from INK's own text and are listed under a key of their own. `old` =
  // the wallets made there before that text (up to 2026-12-22): `?old=1`, or the button a browser that has such a list shows.
  const [old, setOld] = useState(false);
  const [hasOld, setHasOld] = useState(false);
  useEffect(() => { if (only && new URLSearchParams(window.location.search).get("old") === "1") setOld(true); }, [only]);
  useEffect(() => { try { setHasOld(only && !!key0 && parseSet(localStorage.getItem(key0)).active.length > 0); } catch { setHasOld(false); } }, [only, key0]);
  const own = only && !old;
  const skey = own && key0 ? inkSetKey(key0) : key0;
  useEffect(() => { setMine(null); setKept(own && evmOwner ? inkOwnCount(evmOwner) : 0); }, [own, evmOwner]);
  useEffect(() => { setBrought(null); }, [skey]);
  const swapSet = () => { setWallets([]); setBal([]); setSel(new Set()); setLegs([]); setOld((o) => !o); };
  useEffect(() => { listNow.current = skey; setMore(null); try { setWset(skey ? parseSet(localStorage.getItem(skey)) : emptySet()); } catch { setWset(emptySet()); } setKeys(new Map()); setArchBal([]); }, [skey]);
  /** Everything an opened desk knows leaves the page's memory: the keys, and the signature that makes and opens them. */
  const forgetAll = () => { clearBundleSeed(); forgetInkSeeds(); forgetOwnWallets(); setWallets([]); setBal([]); setSel(new Set()); setLegs([]); setManual({}); setShut(""); setRested(""); setSaving(""); };
  // (`only`) "Lock", which an open desk also does by itself once nobody has touched the page for half an hour. Nothing is lost by
  // it: one signature opens the desk again.
  const [rested, setRested] = useState("");
  const sending = only && busy && legs.some((l) => l.phase === "queued" || l.phase === "sent");
  // (closing the page, or "Back", cuts it off as well: the browser asks first, where it can. A link asks by itself: InkKeyGuard)
  useEffect(() => {
    if (!sending) return;
    const ask = (e: BeforeUnloadEvent) => { if (document.querySelector("[data-desk-sending]")) e.preventDefault(); };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [sending]);
  const lock = (why = "") => { runs.current++; forgetAll(); setKeys(new Map()); setMine(null); setArchBal([]); setMore(null); setBrought(null); setRested(why); };
  const touched = useRef(0), openNow = useRef({ on: false, busy: false, lock });
  openNow.current = { on: only && (wallets.length > 0 || !!mine), busy, lock };
  useEffect(() => { touched.current = Date.now(); }, [busy, wallets]);
  useEffect(() => {
    if (!only) return;
    const used = () => { touched.current = Date.now(); };
    const look = () => { const d = openNow.current; if (d.busy) used(); else if (d.on && Date.now() - touched.current > IDLE_MS) d.lock("Locked: nobody touched this page for 30 minutes."); };
    // (left for another page: a browser may put this one aside whole, with all it knows, and bring it back with "Back")
    const left = () => { const d = openNow.current; if (d.on && !d.busy) d.lock(); };
    const ways = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"], how = { passive: true, capture: true };
    for (const w of ways) window.addEventListener(w, used, how);
    document.addEventListener("visibilitychange", look); window.addEventListener("pagehide", left); window.addEventListener("pageshow", left);
    const t = setInterval(look, 30_000);
    return () => { for (const w of ways) window.removeEventListener(w, used, how); document.removeEventListener("visibilitychange", look); window.removeEventListener("pagehide", left); window.removeEventListener("pageshow", left); clearInterval(t); };
  }, [only]);
  // The wallets, their keys and figures, and the address to sweep to belong to the account that was connected when they were
  // opened: another one, or none, starts empty.
  const shownFor = useRef("");
  useEffect(() => {
    if (!ad) return;
    const was = shownFor.current, now = (seedOwner ?? "").toLowerCase();
    shownFor.current = now;
    if (!was || was === now) return;
    forgetAll(); setSweepTo("");
  }, [ad, seedOwner]); // eslint-disable-line react-hooks/exhaustive-deps
  // (filled in once per account: a field that filled itself again at once could not be emptied)
  useEffect(() => { setSweepTo(owner); }, [owner]);
  const saveSet = (s: WalletSet) => { setWset(s); if (skey) { try { localStorage.setItem(skey, serializeSet(s)); } catch { /* private window */ } } };
  /** The list a change is made to. (`only`) as it is stored now: another tab may have added wallets since this one read it. */
  const setNow = (): WalletSet => { if (only && skey) { try { const s = parseSet(localStorage.getItem(skey)); if (everIds(s).length) return s; } catch { /* private window */ } } return wset; };
  /** (`only`) the seed of this token's wallets, asked for and checked in lib/inkpad/bundleSeed.ts. */
  const inkSeed = async (): Promise<Hex> => {
    if (!evmOwner) throw new Error("Connect your wallet first.");
    try {
      return await inkBundleSeed({
        owner: evmOwner, text: old ? BUNDLE_DERIVE_MESSAGE : INK_BUNDLE_TEXT, list: skey, asking: (n, of) => setAsked({ n, of }),
        held: async (seed) => {
          const ws = await ad!.deriveWallets(seed, token!.token, 0, Math.min(ad!.limits.maxWallets, Math.max(LOOK_AHEAD, wset.next)));
          const r = await ad!.readBalances(token!.token, ws.map((w) => w.address));
          if (r.some((b) => !b.ok)) throw new Error(UNREAD);
          return r.some((b) => b.quote > 0n || b.tokens > 0n);
        },
      });
    } finally { setAsked(null); }
  };
  /** (`only`) The visitor's own wallets, opened with the signature that opens the bundle wallets, whichever token is on the page. */
  const ownSeed = async (): Promise<Hex> => { await inkSeed(); return inkSeedAtHand(evmOwner!, INK_BUNDLE_TEXT)!; };
  const openOwn = async (): Promise<Map<string, OwnWallet>> => {
    const m = await inkOwnOpen(evmOwner!, await ownSeed());
    if (listNow.current === skey) { setMine(m); setKept(m.size); }
    return m;
  };
  /** The wallets for these ids (this launch's derived #i on this chain), in order, derived once per page. */
  const walletsFor = async (ids: readonly WalletId[], known = keys): Promise<{ list: BundleWallet[]; map: Map<WalletId, BundleWallet> }> => {
    if (!ad || !token) return { list: [], map: known };
    // Starknet with no EVM wallet connected: the STARKPad wallet's own (stability-checked) seed
    const snOnly = ad.family === "starknet" && !evmOwner && !!snConn && !!snOwner;
    const seed = (snOnly
      ? cachedStarknetBundleSeed(snOwner!) ?? (await getStarknetBundleSeed(snConn!, snOwner!))
      : only ? await inkSeed()
      : cachedBundleSeed() ?? (await getBundleSeed())) as Hex;
    const map = new Map(known);
    const theirs = own && ids.some((id) => id[0] === "x" && !map.has(id)) ? await openOwn() : null;
    for (const id of ids) {
      const p = parseId(id), w0 = p.kind === "x" ? theirs?.get(p.address) : undefined;
      if (w0) map.set(id, w0);
      if (map.has(id) || p.kind !== "t") continue;
      const [w] = await ad.deriveWallets(seed, token.token, p.index, p.index + 1);
      if (w) map.set(id, only ? inkSealed(w) : w);
    }
    if (listNow.current !== skey) throw new Error("The wallet or the token was changed. Unlock again.");
    setKeys(map);
    // (a numbered wallet whose key was brought in as well is one wallet: twice on the list it would trade twice)
    const seen = new Set<string>();
    return { list: ids.flatMap((id) => { const w = map.get(id); return w && !seen.has(w.address) && seen.add(w.address) ? [w] : []; }), map };
  };
  const show = async (s: WalletSet, known = keys): Promise<BundleWallet[]> => {
    const { list } = await walletsFor(s.active, known);
    setWallets(list); setSel((cur) => new Set([...cur].filter((a) => list.some((w) => w.address === a))));
    await refresh(list);
    return list;
  };
  /** (`only`) Funding whose end this page has not seen is looked for, and its rows say what became of it. Whatever is run next
   *  has the rows for itself. */
  const runs = useRef(0);
  // (`only`: a desk that is closed while a trade is still being worked out does not send it any more)
  useEffect(() => () => { runs.current++; if (only) listNow.current = "closed"; }, [only]);
  const fundLeft = async (list: BundleWallet[]) => {
    const n = runs.current, live = () => runs.current === n && listNow.current === skey;
    if (!evmOwner) return;
    const { inkFundLeft } = await import("@/lib/inkpad/bundleFund");
    if (await inkFundLeft(evmOwner, list, (l) => { if (live()) { setUnder("fund"); setLegs(l); } }, live).catch(() => null)) await refresh(list);
  };
  /** (`only`) Looks past this browser's list for wallets that hold something, used on another device or before its data was
   *  cleared: fifty numbers at a time, the first few hundred in any case, then for as long as some of them do. */
  const lookOn = async (s: WalletSet) => {
    if (!ad || !token) return;
    const known = new Set(everIds(s)), on = new Set(inkOwnOn(s)), found: { id: WalletId; quote: bigint; tokens: bigint }[] = [];
    const tell = (m: typeof more) => { if (listNow.current === skey) setMore(m); };
    tell(null);
    try {
      const seed = await inkSeed();
      for (let i = 0, some = true; (some || i < LOOK_LEAST) && i < LOOK_MOST;) {
        const look: number[] = [];
        for (; look.length < LOOK_AHEAD; i++) if (!known.has(tid(i))) look.push(i);
        const ws = (await ad.deriveWallets(seed, token.token, look[0], i)).filter((_, k) => look.includes(look[0] + k));
        let r: WalletBalances[] = [];
        for (let k = 0; k < 3 && !(r.length && r.every((b) => b.ok)); k++) { if (k) await new Promise((d) => setTimeout(d, 1_000)); r = await ad.readBalances(token.token, ws.map((w) => w.address)).catch(() => []); }
        if (!r.length || r.some((b) => !b.ok)) throw new Error(UNREAD);
        const here = r.flatMap((b, k) => (b.quote > 0n || b.tokens > 0n ? [{ id: tid(look[k]), quote: b.quote, tokens: b.tokens, at: ws[k].address.toLowerCase() }] : []));
        some = here.length > 0; found.push(...here.filter((x) => !on.has(x.at)));
      }
      tell(found.length ? found : null);
    } catch { tell("unread"); }
  };
  const unlock = async () => {
    if (!ad || !token) return;
    setBusy(true); setShut(""); setRested("");
    try {
      // the saved set when there is one, else the platform defaults #1..#N
      const n = Math.max(1, Math.min(ad.limits.maxWallets, count));
      const was = setNow();
      let s = was.active.length ? was : buildIds(was, n, ad.limits.maxWallets).set;
      if (s !== wset) saveSet(s);
      let list = await show(s);
      // (`only`) a list of brought-in wallets alone, whose keys this browser has lost: the numbered ones, so that the desk opens
      if (only && !list.length) { s = buildIds(s, n, ad.limits.maxWallets).set; saveSet(s); list = await show(s); }
      if (own && evmOwner && inkOwnCount(evmOwner)) await openOwn();
      if (only) { void fundLeft(list); void lookOn(s); }
    } catch (e: any) { const why = explainTradeError(e) || "Couldn't unlock."; toast({ kind: "err", text: why }); if (only) setShut(why); }
    finally { setBusy(false); }
  };
  const idsOfAddr = (a: string) => [...keys].flatMap(([id, w]) => (w.address === a ? [id] : []));
  const manage = async (f: (s: WalletSet) => WalletSet) => { setBusy(true); try { const s = f(setNow()); saveSet(s); await show(s); } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Failed.") }); } finally { setBusy(false); } };
  /** (`only`) Puts wallets that were brought in on this token's list, beside those it has. */
  const joinList = async (ws: readonly { address: string }[]) => {
    const s = setNow(), { map } = await walletsFor(everIds(s).filter((id) => id[0] === "t"));
    const j = inkOwnJoin(s, ws, new Map([...map].flatMap(([id, w]) => (id[0] === "t" ? [[w.address.toLowerCase(), id] as const] : []))), ad!.limits.maxWallets);
    saveSet(j.set);
    const list = await show(j.set, map);
    if (!wallets.length) { void fundLeft(list); void lookOn(j.set); } // (the desk opens with it, as with "Unlock")
    return j;
  };
  const ownWork = async (work: () => Promise<OwnSaid>): Promise<boolean> => {
    if (!ad || !token || !evmOwner) return false;
    setBusy(true); setShut(""); setRested(""); setBrought(null);
    try { const r = await work(); setBrought(r); return r.ok; }
    catch (e) { setBrought({ ok: false, text: explainTradeError(e) || "Failed." }); return false; }
    finally { setBusy(false); }
  };
  /** Wallets by their keys: kept for the connected address, and put on this token's list. */
  const bringIn = (t: OwnText, from: OwnSaid["from"]) => ownWork(async () => {
    const read = await inkOwnRead(t, evmOwner!);
    if (!read.wallets.length) return { ok: false, text: inkOwnSays(read, null, true) };
    const stays = await inkOwnAdd(evmOwner!, await ownSeed(), read.wallets);
    await openOwn();
    return { ok: true, text: inkOwnSays(read, await joinList(read.wallets), stays), from };
  });
  /** Those brought in on another token's desk, here too. */
  const useOwn = () => ownWork(async () => {
    const all = await openOwn(), on = new Set(inkOwnOn(setNow()));
    if (!all.size) return { ok: false, text: "This signature does not open your imported wallets. Use the wallet app you imported them with." };
    return { ok: true, text: inkOwnSays(null, await joinList([...all.values()].filter((w) => !on.has(w.address.toLowerCase()))), true) };
  });
  const isOwn = (w: { address: string }) => !!mine?.has(w.address.toLowerCase());
  const ownPicked = wallets.filter((w) => sel.has(w.address) && isOwn(w)), toForget: readonly { address: string }[] = ownPicked.length ? ownPicked : [...(mine?.values() ?? [])];
  const letGo = () => ownWork(async () => {
    const gone = new Set(toForget.map((w) => w.address.toLowerCase()));
    await inkOwnForget(evmOwner!, await ownSeed(), gone);
    const s = inkOwnDrop(setNow(), gone);
    saveSet(s); await openOwn(); await show(s);
    return { ok: true, text: `${gone.size} ${gone.size === 1 ? "wallet" : "wallets"} forgotten.` };
  });
  /** What waits for these wallets as holders, in words; "": nothing, or this token shares nothing. */
  const waits = (ws: readonly { address: string }[]): string => {
    const had = ws.flatMap((w) => earned.get(w.address.toLowerCase()) ?? []), other = had[0]?.other;
    const coin = [had.reduce((a, x) => a + x.coin, 0n), ad?.limits.quoteDecimals ?? 18, ad?.limits.quoteSymbol ?? ""] as const;
    return [coin, ...(other ? [[had.reduce((a, x) => a + x.second, 0n), other.decimals, `$${other.symbol}`] as const] : [])].filter(([v, d]) => v >= 10n ** BigInt(Math.max(0, d - 8))).map(([v, d, s]) => `${fmt(v, d)} ${s}`).join(" + ");
  };
  const archivedRows: ArchivedRow[] = wset.archived.map((id) => {
    const w = keys.get(id), b = w ? archBal.find((x) => x.address === w.address) : undefined;
    return { rewards: w ? waits([w]) : "", id, address: w?.address ?? (id[0] === "x" ? id.slice(1) : null), hasKey: !!w, quote: b?.ok ? fmt(b.quote, ad?.limits.quoteDecimals ?? 18) : null, tokens: b?.ok && token ? fmt(b.tokens, token.decimals) : null };
  });
  const readArchived = async () => {
    if (!ad || !token || !wset.archived.length) return;
    const { list } = await walletsFor(wset.archived);
    void readEarned(list);
    const r = await ad.readBalances(token.token, list.map((w) => w.address)).catch(() => null);
    if (r) setArchBal(r);
  };
  /** Why nothing is swept to the typed address (`only`: a typo in it, or a contract that cannot hold ETH, too); "": nothing says so. */
  const noSweep = async (): Promise<string> =>
    recipientBlockReason(sweepTo) ?? solRecipientBlockReason(sweepTo) ?? (only ? (await import("@/lib/inkpad/payable")).inkNoWallet(sweepTo) : "");
  const sweepArchived = async (ids: WalletId[]) => {
    if (!ad || !token || !sweepTo || !ad.detect(sweepTo)) { toast({ kind: "err", text: "Enter a sweep address first." }); return; }
    if (!(await maySweep())) return;
    setBusy(true); setLegs([]); setUnder("fund"); runs.current++;
    try {
      const why = await noSweep();
      if (why) { toast({ kind: "err", text: why }); return; }
      const { list } = await walletsFor(ids);
      const res = await ad.sweep({ token: token.token, to: sweepTo, wallets: list, onLeg: setLegs });
      const t = tallyLegs(res);
      toast({ kind: t.failed ? "err" : "ok", text: `${t.landed} swept${t.failed ? ` · ${t.failed} failed` : ""}` });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Sweep failed.") }); }
    finally { setBusy(false); void readArchived(); }
  };

  const picked = wallets.filter((w) => !sel.size || sel.has(w.address));
  const balOf = (a: string) => bal.find((b) => b.address.toLowerCase() === a.toLowerCase());
  const qd = ad?.limits.quoteDecimals ?? 18;
  // Starknet: the owner's referrer's Starknet payout account (lib/server/starknet/referrals.ts); the adapter refuses the
  // owner and the bundle's own wallets
  const [snRefPayout, setSnRefPayout] = useState<string | null>(null);
  useEffect(() => {
    if (ad?.family !== "starknet" || !snOwner) { setSnRefPayout(null); return; }
    let dead = false;
    fetch(withBase(`/api/starknet/referral?trader=${snOwner}`), { cache: "no-store" }).then((r) => r.json()).then((j) => { if (!dead) setSnRefPayout(j?.payout || null); }).catch(() => {});
    return () => { dead = true; };
  }, [ad, snOwner]);
  const referrer = ad?.family === "starknet" ? snRefPayout
    : ad?.family === "evm" && ref && evmOwner && ref.toLowerCase() !== evmOwner.toLowerCase() && !wallets.some((w) => w.address.toLowerCase() === ref.toLowerCase()) ? ref : null;

  // What each button will charge, shown BEFORE it is clicked (2026-12-06): the amounts as typed, the bundle fee on
  // them and who receives it. A random range shows its lowest-highest total; a sell's fee comes out of what it returns.
  const preview = useMemo(() => {
    if (!ad || !token) return null;
    const n = BigInt(picked.length || 0);
    const bps = BigInt(feeOf(wallets.length));
    const reserve = ad.family === "starknet" ? SN_GAS_RESERVE : ad.family === "evm" ? gasRoom : 0n;
    const roomOf = (w: BundleWallet) => { const q = balOf(w.address)?.quote ?? 0n; return q > reserve ? q - reserve : 0n; };
    const capped = (w: BundleWallet, v: bigint) => (v > roomOf(w) ? roomOf(w) : v);
    let lo = 0n, hi = 0n, buyers = 0; // (`buyers`: those with something to spend; the others sit out)
    for (const w of picked) {
      const q = balOf(w.address)?.quote ?? 0n;
      const a = buyMode === "pct" ? capped(w, (q * BigInt(pct)) / 100n) : buyMode === "equal" ? capped(w, toUnits(eachBuy, qd)) : buyMode === "manual" ? capped(w, toUnits(manual[w.address] ?? "", qd)) : capped(w, toUnits(rMin, qd));
      const b = buyMode === "random" ? capped(w, toUnits(rMax, qd)) : a;
      lo += a; hi += b; if (b > 0n) buyers++;
    }
    const fundEach = fundMode === "each" ? toUnits(each, qd) * n : fundMode === "total" ? toUnits(fundTotal, qd) : null;
    const fundLo = fundEach ?? toUnits(fMin, qd) * n, fundHi = fundEach ?? toUnits(fMax, qd) * n;
    const range = (a: bigint, b: bigint) => (a === b ? fmt(a, qd) : `${fmt(a, qd)}-${fmt(b, qd)}`);
    const to = ad.family === "starknet" ? `STARKPad (${short(V2.platformRecipient)})` : "the platform";
    const ref = referrer ? `, 20% of it to your referrer ${short(referrer)}` : "";
    const sym = ad.limits.quoteSymbol;
    // (`only`, INK Launcher's desk: 1% on buys and sells to its own fee wallet, no referrer share, no funding fee)
    const usd = mkt?.quoteUsd ?? 0, coins = (v: bigint) => Number(formatUnits(v, qd)) * usd;
    const worth = (a: number, b: number) => (a > 0 && b > 0 ? ` (about ${dollars(a) === dollars(b) ? dollars(a) : `${dollars(a)} to ${dollars(b)}`})` : "");
    const holders = picked.filter((w) => (balOf(w.address)?.tokens ?? 0n) > 0n), stock = Number(formatUnits(holders.reduce((a, w) => a + balOf(w.address)!.tokens, 0n), token.decimals)) * (mkt?.priceBase ?? 0) * usd;
    const few = sellMode === "pct" ? sellPct : Math.min(100, Number(sMin) || 0), most = sellMode === "pct" ? sellPct : Math.min(100, Number(sMax) || 0);
    if (only) return {
      buy: hi > 0n ? `Spends ${range(lo, hi)} ${sym}${worth(coins(lo), coins(hi))} across ${buyers} wallet${buyers === 1 ? "" : "s"} · fee ${range((lo * bps) / 10_000n, (hi * bps) / 10_000n)} ${sym} (1%) to INK Launcher · accepts up to 5% less` : null,
      sell: `${holders.length && most > 0 ? `Sells ${few === most ? "" : `${few} to `}${most}% of what ${holders.length} wallet${holders.length === 1 ? " holds" : "s hold"}${worth((stock * few) / 100, (stock * most) / 100)} · fee` : "Fee"} 1% of the ${sym} each sale returns, to INK Launcher · accepts up to 5% less`,
      fund: fundHi > 0n ? `Sends ${range(fundLo, fundHi)} ${sym}${worth(coins(fundLo), coins(fundHi))} from your wallet` : null,
    };
    return {
      buy: hi > 0n ? `Spends ${range(lo, hi)} ${sym} across ${picked.length} wallet${picked.length === 1 ? "" : "s"} · fee ${range((lo * bps) / 10_000n, (hi * bps) / 10_000n)} ${sym} to ${to}${ref}${reserve > 0n && ad.family === "starknet" ? ` · each keeps ${fmt(reserve, 18)} STRK for gas` : ""}` : null,
      sell: `Fee ${Number(bps) / 100}% of the ${sym} each sale returns, taken from it in the same transaction, to ${to}${ref}`,
      fund: fundHi > 0n ? `Sends ${range(fundLo, fundHi)} ${sym} from your wallet · fee ${range((fundLo * fundBps) / 10_000n, (fundHi * fundBps) / 10_000n)} ${sym} (${Number(fundBps) / 100}%) to ${to}${ref}` : null,
    };
  }, [ad, token, picked, wallets.length, bal, buyMode, pct, eachBuy, manual, rMin, rMax, fundMode, each, fundTotal, fMin, fMax, referrer, qd, mkt, sellMode, sellPct, sMin, sMax]); // eslint-disable-line react-hooks/exhaustive-deps

  // (`only`, INK Launcher's desk) What stands beside the button before a trade goes out on a second press. What it means for a token
  // when one person buys it with several wallets (`group`, before their first buy of it), and what the trade loses beyond the price
  // (`lose`, in hundredths of a percent; `stop`: a buy that loses half or more, which is not sent; `part`: how much of it would go out
  // on one press). `whole`: no wallet is ticked, so every one of them is in it. Another amount or other wallets: it is worked out again.
  // `legs`: random amounts stay what they were when it was asked.
  const [ask, setAsk] = useState<{ side: "buy" | "sell"; group: string; whole: string; line: string; stop: boolean; lose?: number | null; part: number; at: number; legs: Map<string, bigint> } | null>(null), agreed = useRef("");
  /** With no wallet ticked a trade is one of all of them, and the first press only says so. `buy`: an amount was set for just these
   *  wallets, or that was seen and pressed again. `sell`: the largest part of what all of them hold that somebody has said yes to.
   *  Other wallets, or a tick taken away: it is asked again. (One press after a sale of one ticked wallet used to sell all of them.) */
  const yesTo = useRef({ buy: false, sell: 0 }), taps = useRef(0);
  useEffect(() => { yesTo.current = { buy: false, sell: 0 }; }, [token, sel, wallets.length]);
  const forThese = (set: (v: string) => void) => (v: string) => { yesTo.current.buy = true; set(v); };
  const setBuyPct = (n: number) => { yesTo.current.buy = true; setPct(n); };
  /** What the trades are made of, as the page shows it now. */
  const says = JSON.stringify([token?.token, [...sel], wallets.length, buyMode, pct, eachBuy, rMin, rMax, manual, sellMode, sellPct, sMin, sMax]), saysNow = useRef(says);
  saysNow.current = says;
  /** The smaller part that would go out on one press, as a tap. */
  const lesser = (side: "buy" | "sell") => {
    const a = askOf(side), mode = side === "buy" ? buyMode : sellMode;
    if (!a?.part || !ad) return null;
    const n = Math.floor((side === "buy" ? pct : sellPct) * a.part), small = mode === "equal" ? plainly((toUnits(eachBuy, qd) * BigInt(Math.floor(a.part * 1e6))) / 1_000_000n) : 0n;
    if (mode === "pct" ? n < 1 : small <= 0n) return null;
    return <> <button type="button" data-desk-less onClick={() => { if (mode === "equal") forThese(setEachBuy)(formatUnits(small, qd)); else if (side === "buy") setBuyPct(n); else { if (a.whole) yesTo.current.sell = Math.max(yesTo.current.sell, n); setSellPct(n); } }} className="whitespace-nowrap font-semibold underline underline-offset-2">{side === "buy" ? "Buy" : "Sell"} {mode === "equal" ? `${fmt(small, qd)} ${ad.limits.quoteSymbol} each` : `${n}%`} instead</button></>;
  };
  // (`only`) A sweep to an address that is not the wallet at hand is asked once more, with that address in full: what is swept to a
  // stranger does not come back
  const [there, setThere] = useState<{ to: string; at: number } | null>(null);
  useEffect(() => { setThere(null); }, [sweepTo, token]);
  /** Whether a sweep may go: the first press to such an address only shows it. */
  const known = (): boolean => {
    if (!only || (evmOwner && sweepTo.toLowerCase() === evmOwner.toLowerCase())) return true;
    if (there?.to === sweepTo) return !tooSoon(taps, there.at);
    setThere({ to: sweepTo, at: Date.now() });
    return false;
  };
  /** (`only`) The same at the press. The desk is busy from the press on, or a second one would start a second sweep while the address is
   *  still being looked at. Where something speaks against the address the sweep goes on: it says so, and sends nothing. */
  const maySweep = async (): Promise<boolean> => {
    if (!only || !ad?.detect(sweepTo)) return true;
    setBusy(true);
    const may = (await noSweep().catch(() => "not looked at")) !== "" || known();
    if (!may) setBusy(false);
    return may;
  };
  useEffect(() => { setAsk(null); }, [token, sel, buyMode, pct, eachBuy, rMin, rMax, manual, sellMode, sellPct, sMin, sMax]);
  const askOf = (side: "buy" | "sell") => (ask?.side === side ? ask : null), again = (side: "buy" | "sell") => { const a = askOf(side), name = side === "buy" ? "Buy" : "Sell"; return !a || a.stop ? name : a.lose === undefined ? (a.whole && !a.group ? `${name} from all ${a.legs.size}` : `${name} anyway`) : lossPress({ bps: a.lose }, side); };

  /** (`only`) Whether the desk that was pressed is gone: another account's stands there by now, or the page was left. Nothing is sent then,
   *  and whoever left is told so: it was pressed, and would pass for done. */
  const gone = (at: string): boolean => {
    if (listNow.current === "closed") toast({ kind: "info", text: "You left the Bundler before anything was sent. Nothing left your wallets." });
    return listNow.current !== at;
  };
  const run = async (what: "buy" | "sell" | "fund" | "sweep") => {
    if (!ad || !token) return;
    if (ask && ask.side === what && tooSoon(taps, ask.at)) return; // (hurried taps agree to nothing)
    if (what === "sweep" && !(await maySweep())) return;
    setBusy(true); setLegs([]); setUnder(what === "buy" || what === "sell" ? "trade" : "fund"); runs.current++;
    const at = listNow.current, began = Date.now();
    if (only) { setTook(0); counted.current = new Map([...(tape ?? [])].map(([a, b]) => [a, b.buys + b.sells])); }
    /** (`only`: the results of a run begun for another account stay off this one's page) */
    const onLeg = (l: LegResult[]) => { if (!only || listNow.current === at) setLegs(l); };
    try {
      let res: LegResult[] = [];
      if (what === "fund") {
        if (!owner) { toast({ kind: "err", text: `Connect your ${ad.label} wallet first.` }); return; }
        const n = BigInt(Math.max(1, picked.length));
        const legsIn = picked.map((w) => ({ wallet: w, amount: fundMode === "each" ? toUnits(each, qd) : fundMode === "total" ? toUnits(fundTotal, qd) / n : between(fMin, fMax, qd) }));
        if (!legsIn.some((l) => l.amount > 0n)) { toast({ kind: "err", text: "Enter how much to fund." }); return; }
        if (chain === ELYSIUM && fundFrom === "hyperevm") {
          // bridge the whole need into your own Elysium address first (canonical deposit, minutes), then fan out
          const br = await import("@/lib/client/elysiumBridge");
          const sum = legsIn.reduce((a, l) => a + l.amount, 0n);
          const extra = (sum * CROSS_EXTRA_BPS) / 10_000n;
          const need = sum + (sum * 50n) / 10_000n + extra + 2n * 10n ** 15n; // + the fan-out's 0.5% + gas room
          setLegs(legsIn.map((l) => ({ address: l.wallet.address, phase: "sent", note: "bridging from HyperEVM" })));
          const h = await br.elysiumDeposit("HYPE", need, owner);
          const t0 = Date.now();
          for (;;) {
            const a = await br.depositArrival(h).catch(() => null);
            if (a?.included) break;
            if (Date.now() - t0 > 30 * 60_000) throw new Error(`The deposit (${h}) has not reached Elysium after 30 minutes; it will arrive at your address. Fund from Elysium once it has.`);
            await new Promise((r) => setTimeout(r, 10_000));
          }
          if (extra > 0n) {
            const { sendTransaction, waitForTransactionReceipt } = await import("wagmi/actions");
            const { wagmiConfig } = await import("@/lib/wagmi");
            const { BUNDLE_FEE_WALLET } = await import("@/lib/arcWalletBundle");
            const fh = await sendTransaction(wagmiConfig, { chainId: 99901, account: owner as `0x${string}`, to: BUNDLE_FEE_WALLET as `0x${string}`, value: extra } as never);
            await waitForTransactionReceipt(wagmiConfig, { chainId: 99901, hash: fh, timeout: 300_000 });
          }
        }
        res = await ad.fund({ owner, legs: legsIn, referrer, onLeg, ...(only ? { feeBps: 0 } : {}) });
      } else if (what === "sweep") {
        if (!sweepTo || !ad.detect(sweepTo)) { toast({ kind: "err", text: `Enter a ${ad.label} address to sweep to.` }); return; }
        const why = await noSweep();
        if (only && gone(at)) return;
        if (why) { toast({ kind: "err", text: why }); return; }
        res = await ad.sweep({ token: token.token, to: sweepTo, wallets: picked, onLeg });
      } else {
        let now = bal;
        const holds = (a: string) => now.find((b) => b.address.toLowerCase() === a.toLowerCase());
        if (only) {
          // no amount typed, or a balance that did not read, is not an empty wallet
          const set = what === "sell" || buyMode === "pct" || (buyMode === "equal" ? toUnits(eachBuy, qd) > 0n : buyMode === "random" ? toUnits(rMax, qd) > 0n && Number(rMax) >= Number(rMin) : picked.some((w) => toUnits(manual[w.address] ?? "", qd) > 0n));
          if (!set) { toast({ kind: "err", text: "Set an amount first." }); return; }
          // Nor is one that got its ETH a moment ago: balances that are on their way are waited for, and where the figures do
          // not cover what a wallet is to trade, they are read once more before it sits out or trades less than was typed.
          const wants = (w: BundleWallet) => (buyMode === "equal" ? toUnits(eachBuy, qd) : buyMode === "random" ? toUnits(rMax, qd) : buyMode === "manual" ? toUnits(manual[w.address] ?? "", qd) : 1n);
          const short = (w: BundleWallet) => { const b = holds(w.address); return !b?.ok || (what === "sell" ? b.tokens === 0n : wants(w) > 0n && b.quote < wants(w) + gasRoom); };
          if (reading.current?.at === at) now = (await reading.current.read) ?? now;
          if (picked.some(short)) now = (await ad.readBalances(token.token, wallets.map((w) => w.address)).catch(() => null)) ?? now;
          if (picked.some((w) => !holds(w.address)?.ok)) { toast({ kind: "err", text: UNREAD }); return; }
          if (listNow.current === at) setBal(now);
        }
        const drawn = only && !askOf(what)?.stop ? askOf(what)?.legs : undefined; // (what the last press was about)
        const legsIn = picked.map((w) => {
          const b = holds(w.address), was = drawn?.get(w.address);
          if (what === "sell") {
            const held = b?.tokens ?? 0n;
            if (sellMode === "random" && was !== undefined) return { wallet: w, amount: was < held ? was : held };
            const p = sellMode === "pct" ? sellPct : Math.round(Math.max(0, Math.min(100, Number(sMin) + Math.random() * (Number(sMax) - Number(sMin)))));
            return { wallet: w, amount: p >= 100 ? held : (held * BigInt(p)) / 100n };
          }
          // a buy never spends the wallet's last gas: the EVM legs pay their own (wrap, approve, swap, fee)
          // (Starknet: the adapter keeps SN_GAS_RESERVE, 1.5 STRK, per wallet for gas itself)
          const room = (b?.quote ?? 0n) > gasRoom ? (b?.quote ?? 0n) - (ad.family === "evm" ? gasRoom : 0n) : 0n;
          const want = buyMode === "pct" ? ((b?.quote ?? 0n) * BigInt(pct)) / 100n
            : buyMode === "equal" ? toUnits(eachBuy, qd)
            : buyMode === "random" ? was ?? between(rMin, rMax, qd)
            : toUnits(manual[w.address] ?? "", qd);
          return { wallet: w, amount: want > room ? room : want };
        }).filter((l) => l.amount > 0n);
        if (!legsIn.length && !(what === "buy" && oneTx && atomicOk)) { toast({ kind: "info", text: what === "sell" ? `No wallet holds $${token.symbol}.` : `No wallet holds ${ad.limits.quoteSymbol} - Fund first.` }); return; }
        let worst: { out: bigint; amount: bigint } | null = null;
        if (only) {
          // the whole group is played before anybody signs: what it does to the price itself, and what the last of them gets
          const sum = (all: bigint[]) => all.reduce((a, b) => a + b, 0n), all = sum(legsIn.map((l) => l.amount)), news = what === "buy" && legsIn.length > 1 && agreed.current !== token.token, had = askOf(what);
          const { inkGroupLoss } = await import("@/lib/inkpad/groupLoss");
          const [g, supply] = await Promise.all([inkGroupLoss({ token: token.token as `0x${string}`, symbol: token.symbol, decimals: token.decimals, side: what, amount: all, feeBps: feeOf(wallets.length), price: mkt?.priceBase ?? 0, usd: mkt?.quoteUsd ?? 0 }), news && !had?.group ? inkSupplyOf(token.token) : null]);
          if (gone(at)) return;
          if (saysNow.current !== says) { toast({ kind: "info", text: "Something was changed while this was worked out, so nothing was sent. Press again." }); return; }
          const most = sellMode === "pct" ? sellPct : Math.min(100, Number(sMax) || 0), free = !sel.size && legsIn.length > 1 && (what === "buy" ? !yesTo.current.buy && buyMode !== "manual" : most > yesTo.current.sell);
          const some = what === "buy" ? (buyMode === "pct" ? `spend ${pct}% of their ${ad.limits.quoteSymbol}` : `spend ${buyMode === "equal" ? eachBuy : `${rMin || 0} to ${rMax}`} ${ad.limits.quoteSymbol} each`) : `sell ${sellMode === "pct" ? sellPct : `${sMin || 0}% to ${sMax}`}% of what they hold`;
          const whole = !free ? "" : `All ${legsIn.length} wallets ${some}${(() => { const v = Number(formatUnits(all, what === "buy" ? qd : token.decimals)) * (what === "buy" ? 1 : mkt?.priceBase ?? 0) * (mkt?.quoteUsd ?? 0); return v > 0 ? `, about ${dollars(v)}` : ""; })()}.`;
          const group = !news ? "" : had?.group || inkGroupAsk(legsIn.length, inkGroupShare({ held: sum(now.map((b) => b.tokens)), spend: all, price: mkt?.priceBase ?? 0, supply, decimals: token.decimals, coinDecimals: qd }));
          const stop = g.loss.verdict === "stop", lose = g.loss.verdict === "ask" ? g.loss.bps : undefined;
          if (stop || (news && !had?.group) || (whole && !had?.whole) || (lose !== undefined && !covers(had?.lose, g.loss))) { setAsk({ side: what, group: stop ? "" : group, whole: stop ? "" : whole, line: g.line, stop, lose, part: g.part, at: Date.now(), legs: new Map(legsIn.map((l) => [l.wallet.address, l.amount])) }); return; }
          if (news) agreed.current = token.token;
          if (whole) yesTo.current = what === "buy" ? { ...yesTo.current, buy: true } : { ...yesTo.current, sell: most }; // (seen, and pressed again)
          setAsk(null); worst = g.last;
        }
        if (what === "buy" && oneTx && atomicOk && evmOwner) {
          // your wallet pays every leg (not the bundle wallets' own HYPE): sized by the amount modes
          if (buyMode === "pct") { toast({ kind: "err", text: "One transaction is paid from your wallet: pick Same amount, Random range or Per wallet." }); return; }
          const { atomicElysiumBuy } = await import("@/lib/client/bundle/elysiumAtomic");
          const amounts = picked.map((w) => ({ address: w.address, amount: buyMode === "equal" ? toUnits(eachBuy, qd) : buyMode === "random" ? between(rMin, rMax, qd) : toUnits(manual[w.address] ?? "", qd) })).filter((l) => l.amount > 0n);
          if (!amounts.length) { toast({ kind: "err", text: "Set an amount first." }); return; }
          res = await atomicElysiumBuy({ token: token.token as `0x${string}`, owner: evmOwner, legs: amounts, feeBps: feeOf(wallets.length), onLeg });
        } else {
          res = await ad.trade({ token: token.token, side: what, legs: legsIn, feeBps: feeOf(wallets.length), referrer: only ? null : referrer, worst, onLeg });
          // (`only`, INK Launcher's desk) a picked wallet that had nothing to trade with is listed as sat out, not left out
          const out = only ? picked.filter((w) => !legsIn.some((l) => l.wallet.address === w.address)) : [];
          if (out.length) { res = [...res, ...out.map((w) => ({ address: w.address, phase: "skipped" as const, note: what === "sell" ? "holds none of the token" : `not enough ${ad.limits.quoteSymbol} to buy` }))]; onLeg(res); }
        }
      }
      const t = tallyLegs(res), open = only ? t.working : 0;
      if (only) setTook(Date.now() - began);
      toast({ kind: t.failed || open ? "err" : "ok", text: `${t.landed} landed${t.failed ? ` · ${t.failed} failed` : ""}${open ? ` · ${open} not known yet` : ""}${t.skipped ? ` · ${t.skipped} sat out` : ""}` });
      await refresh();
      if (only && what === "fund" && (t.failed || open)) void fundLeft(wallets);
      if (only) setTimeout(() => readMarket.current(), 2_500); // (the list of trades has them a moment later)
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Failed.") }); }
    finally { setBusy(false); }
  };

  /** An auto order's trade: `pctOf` of each target wallet's balance, through the desk's adapter (Arc's in-tab orders). */
  const runAuto = useCallback(async (side: "buy" | "sell", pctOf: number, targets: string[] | null) => {
    if (!ad || !token) return { landed: 0, failed: 0 };
    const fresh = (await ad.readBalances(token.token, wallets.map((w) => w.address)).catch(() => null)) ?? bal;
    setBal(fresh);
    const legsIn = wallets.filter((w) => !targets || targets.includes(w.address)).map((w) => {
      const b = fresh.find((x) => x.address.toLowerCase() === w.address.toLowerCase());
      if (side === "sell") { const held = b?.tokens ?? 0n; return { wallet: w, amount: pctOf >= 100 ? held : (held * BigInt(pctOf)) / 100n }; }
      const q = b?.quote ?? 0n, room = q > EVM_GAS_ROOM ? q - EVM_GAS_ROOM : 0n, want = (q * BigInt(pctOf)) / 100n;
      return { wallet: w, amount: want > room ? room : want };
    }).filter((l) => l.amount > 0n);
    if (!legsIn.length) return { landed: 0, failed: 0 };
    const res = await ad.trade({ token: token.token, side, legs: legsIn, feeBps: feeOf(wallets.length), referrer, onLeg: setLegs });
    const t = tallyLegs(res);
    void refresh();
    return { landed: t.landed, failed: t.failed };
  }, [ad, token, wallets, bal, referrer, refresh]);

  /** P&L in the quote coin from the site's trade list: sold + held at the live price − bought (null off the launches it reads). */
  const plOf = (addr: string, b?: WalletBalances) => {
    const k = books.get(addr.toLowerCase());
    if (!mkt || !token) return null;
    // What the wallet holds now, or the price, may not have read: its worth is then unknown ("-"), never 0, which showed
    // everything it had bought as a loss.
    const heldT = b?.ok ? Number(formatUnits(b.tokens, token.decimals)) : null;
    const heldQ = heldT === null ? null : heldT === 0 ? 0 : mkt.priceBase > 0 ? heldT * mkt.priceBase : null;
    if (!k && heldQ === 0) return null;
    const buyQ = k?.buyQ ?? 0, sellQ = k?.sellQ ?? 0;
    return { buyQ, sellQ, heldQ, pnl: heldQ === null ? null : sellQ + heldQ - buyQ };
  };
  const pnlTotal = only ? null : (() => {
    const rows = wallets.map((w) => plOf(w.address, balOf(w.address))).filter((x): x is NonNullable<ReturnType<typeof plOf>> => !!x);
    if (!rows.length) return null;
    // (a sum with a hole in it is not a total)
    const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
    return rows.reduce<{ buyQ: number; sellQ: number; heldQ: number | null; pnl: number | null }>((a, r) => ({ buyQ: a.buyQ + r.buyQ, sellQ: a.sellQ + r.sellQ, heldQ: add(a.heldQ, r.heldQ), pnl: add(a.pnl, r.pnl) }), { buyQ: 0, sellQ: 0, heldQ: 0, pnl: 0 });
  })();
  /** (`only`) The wallets as INK's list has them: what each holds, did and made of it (lib/inkpad/holderBook.ts). */
  const inkRows = ((): InkDeskRow[] => {
    if (!only || !token) return [];
    const has = new Map(bal.map((b) => [b.address.toLowerCase(), b])), price = mkt?.priceBase ?? 0;
    // (what a trade of a moment ago moved is not "received" or "moved out" for as long as the list of trades does not have it)
    const fresh = new Set(under === "trade" ? legs.filter((l) => l.phase === "done").map((l) => l.address.toLowerCase()) : []);
    return wallets.map((w) => {
      const a = w.address.toLowerCase(), b = has.get(a), book = tape?.get(a) ?? null;
      const h = inkHolder(w.address, b?.ok ? Number(formatUnits(b.tokens, token.decimals)) : null, book, price);
      const known = !!tape && !(fresh.has(a) && (book ? book.buys + book.sells : 0) <= (counted.current.get(a) ?? 0));
      return { address: w.address, own: isOwn(w), state: b ? (b.ok ? "ok" : "unread") : "wait", coin: b?.ok ? Number(formatUnits(b.quote, qd)) : null, h: known ? h : { ...h, extra: false, sent: false } };
    });
  })();
  const inkAddresses = useMemo(() => wallets.map((w) => w.address), [wallets]);
  const inkData = useMemo(() => (only && token ? <InkDeskData key={token.token} token={token.token} symbol={token.symbol} wallets={inkAddresses} look={look} onLook={setLook} /> : null), [only, token, inkAddresses, look]);
  const copyAddresses = async () => {
    const list = picked.map((w) => w.address), ok = await inkCopy(list.join("\n"));
    toast(ok ? { kind: "ok", text: `Copied ${list.length} ${list.length === 1 ? "address" : "addresses"}.` } : { kind: "err", text: "Your browser did not allow it." });
  };
  /** The loaded wallets' keys as a CSV the owner saves (the Arc desk's export): nothing leaves the browser. */
  // (`only`) First the wallet signs once more, so that a page somebody left open hands no keys to whoever sits down at it; then, for
  // a minute, a press saves the file. (that press is its own: a browser lets a page save nothing while no finger is on it)
  const [saving, setSaving] = useState<"" | "sign" | "ready">("");
  useEffect(() => { if (saving !== "ready") return; const t = setTimeout(() => setSaving(""), 60_000); return () => clearTimeout(t); }, [saving]);
  const exportKeys = async () => {
    if (!token || !wallets.length) return;
    if (only && saving !== "ready") {
      if (saving || !evmOwner) return;
      const at = listNow.current;
      setSaving("sign");
      try { await inkSignAgain(evmOwner, old ? BUNDLE_DERIVE_MESSAGE : INK_BUNDLE_TEXT); setSaving(listNow.current === at ? "ready" : ""); }
      catch (e) { setSaving(""); toast({ kind: "err", text: explainTradeError(e) || "Failed." }); }
      return;
    }
    setSaving("");
    // (`only`) the wallets that were put away are in the file as well, marked: it is the way back when the signature is gone
    let away: BundleWallet[] = [];
    if (only && wset.archived.length) {
      try { away = (await walletsFor(wset.archived)).list; } catch (e) { toast({ kind: "err", text: explainTradeError(e) || "Failed." }); return; }
    }
    const csv = away.length
      ? ["address,private_key,archived", ...wallets.map((w) => `${w.address},${w.secret},no`), ...away.map((w) => `${w.address},${w.secret},yes`)].join("\n")
      : ["address,private_key", ...wallets.map((w) => `${w.address},${w.secret}`)].join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url; a.download = `bundle-${chain}-${token.symbol.toLowerCase()}-${wallets.length + away.length}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // (an iPhone asks first: the file must still be there when the answer comes)
  };
  /** Starknet: the same keys as an ENCRYPTED file (AES-GCM, password-derived; lib/starknet/walletGen.ts), which the
   *  /tools Starknet "Open a wallet file" reads back (each key re-checked against its address). */
  const exportKeysEncrypted = async () => {
    if (!token || !wallets.length) return;
    const pw = window.prompt("A password for the file (10+ characters). You need it to open the file again.");
    if (!pw) return;
    try {
      const { encryptWallets } = await import("@/lib/starknet/walletGen");
      const file = await encryptWallets(wallets.map((w, i) => ({ index: i, address: w.address, privateKey: w.secret, publicKey: "" })), pw);
      const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url; a.download = `bundle-starknet-${token.symbol.toLowerCase()}-${wallets.length}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (e) { toast({ kind: "err", text: (e as Error).message }); }
  };

  if (!ad) return <p className="py-10 text-center text-[13px] text-mut">{adErr || "Loading…"}</p>;
  const tot = bal.reduce((a, b) => ({ q: a.q + b.quote, t: a.t + b.tokens }), { q: 0n, t: 0n });
  // (`only`) the visitor's own wallets that are not on this token's list, and the picked ones' money, in words
  const onList = new Set([...inkOwnOn(wset), ...[...keys.values()].map((w) => w.address.toLowerCase())]);
  const away = !own ? 0 : mine ? [...mine.keys()].filter((a) => !onList.has(a)).length : Math.max(0, kept - inkOwnOn(wset).length);
  const lost = own && wallets.length && !busy ? wset.active.filter((id) => id[0] === "x" && !keys.has(id)) : [];
  const theirs = (): string => {
    const at = new Map(bal.map((b) => [b.address.toLowerCase(), b])), had = toForget.flatMap((w) => at.get(w.address.toLowerCase()) ?? []);
    const sum = [[had.reduce((a, b) => a + b.quote, 0n), qd, ad.limits.quoteSymbol] as const, [had.reduce((a, b) => a + b.tokens, 0n), token!.decimals, `$${token!.symbol}`] as const].filter(([v]) => v > 0n);
    return `${sum.length ? ` ${had.length < toForget.length ? "Those on this list" : had.length === 1 ? "It" : "They"} ${had.length === 1 ? "holds" : "hold"} ${sum.map(([v, d, s]) => `${fmt(v, d)} ${s}`).join(" and ")}.` : ""}${had.some((b) => !b.ok) ? " Not every balance could be read." : ""}`;
  };
  const ownPart = own && token && (
    <InkOwnWallets owner={evmOwner} busy={busy} asked={asked} kept={kept} away={away} said={brought} onImport={bringIn} onUse={() => void useOwn()}
      lost={lost.length} onLost={() => void manage((s) => archive(s, lost))}
      {...(wallets.length ? { picked: ownPicked.length, onForget: () => void letGo(), holds: theirs } : {})} />
  );
  const extra = Array.isArray(more) ? more.filter((x) => !everIds(wset).includes(x.id)) : [];
  const t = tallyLegs(legs);
  /** What each wallet did. (`only`: right below the box that was pressed, so nothing moves under the finger; it stood under the chart
   *  and the trades, a page and a half away) */
  const results = legs.length > 0 && (
    <div className={`${only ? "rounded-lg border border-white/[0.06]" : "glass"} space-y-1 p-3 text-[11px]`}>
      <div className={only ? "flex flex-wrap items-center gap-x-2.5 gap-y-1.5 font-semibold" : "font-semibold"}><span>Results · {t.landed} landed{t.failed ? ` · ${t.failed} failed` : ""}{t.working ? ` · ${t.working} in flight` : ""}{t.skipped ? ` · ${t.skipped} sat out` : ""}{took ? ` · ${inTime(took)}` : ""}</span>
        {/* (INK: the next press is for these alone, not for the whole bundle once more) */}
        {only && t.failed > 0 && !busy && <button type="button" data-desk-failed onClick={() => { const no = new Set(legs.filter((l) => l.phase === "failed").map((l) => l.address.toLowerCase())); setSel(new Set(wallets.filter((w) => no.has(w.address.toLowerCase())).map((w) => w.address))); }} className="ink-pick px-3">Pick the {t.failed === 1 ? "one" : t.failed} that failed</button>}
      </div>
      <div data-desk-results className="max-h-48 overflow-y-auto font-mono">
        {legs.map((l) => (
          <div key={l.address} data-leg={l.phase} className="flex justify-between gap-2">
            <span className="text-mut">{short(l.address)}</span>
            <span className={`truncate ${l.phase === "done" ? "text-up" : l.phase === "failed" ? "text-down" : "text-mut"}`} title={l.note}>
              {only ? INK_LEG_WORD[l.phase] ?? l.phase : l.phase}{l.note ? ` · ${l.note}` : ""}{l.hash ? <> · <a href={ad.explorerTx(l.hash)} target="_blank" rel="noreferrer" className="whitespace-nowrap underline decoration-dotted">{short(l.hash)}</a></> : null}{l.block != null ? ` #${l.block}` : ""}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div className="mx-auto w-full max-w-[1100px] space-y-4" data-desk-sending={sending ? "" : undefined} data-desk-open={only && token ? "" : undefined}>
      <div className="glass space-y-3 p-4">
        {only ? null : <ChainPicker chain={chain} token={token?.token} />}
        <div className="flex gap-2">
          <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !(only && busy)) void load(input); }} placeholder={`Token address on ${ad.label}`}
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-[12px] text-fg outline-none focus:border-acc/50" />
          <button onClick={() => void load(input)} disabled={only && busy} className="btn btn-primary !min-h-9 px-4 text-[13px]">Load</button>
          {/* (INK: back to its lists of tokens, loaded whole: nothing this desk knew stays behind) */}
          {only && (token || initialToken) && <a href={withBase("/ink/bundle")} aria-label="Other tokens" title="Other tokens" data-desk-close className="ink-x self-center"><Close size={14} /></a>}
        </div>
        {refused && <p role="alert" data-bundle-refused className="text-[12px] text-down">{refused}</p>}
        {!(only && token) && <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-mut">{ad.limits.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      </div>

      {token && (
        <div className="glass space-y-3 p-4 text-[12px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-display text-sm font-bold">${token.symbol} on {ad.label}</span>
            <span className="font-mono text-mut">{short(token.token)}</span>
            {(hasOld || old) && <button type="button" onClick={swapSet} aria-pressed={old} disabled={busy} data-bundle-old className="btn-ghost btn-sm">Earlier wallets</button>}
            {wallets.length > 0 && <span className="ml-auto font-mono text-mut">{wallets.length} wallets · {fmt(tot.q, qd)} {ad.limits.quoteSymbol} · {fmt(tot.t, token.decimals)} ${token.symbol}</span>}
            {/* (on a phone the chart stands below the whole desk) */}
            {only && <button type="button" data-desk-jump onClick={() => document.getElementById("ink-desk-chart")?.scrollIntoView({ behavior: "smooth", block: "start" })} className="ink-pick px-4">Chart and trades</button>}
            {only && wallets.length > 0 && <button type="button" data-desk-lock onClick={() => lock()} disabled={busy} className="ink-pick px-4">Lock</button>}
          </div>
          {!wallets.length ? (
            <>
            <div className="flex items-center gap-2">
              <input type="number" min={1} max={ad.limits.maxWallets} value={count} onChange={(e) => setCount(+e.target.value || 1)} aria-label="Wallets" className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-right font-mono text-fg outline-none" />
              <span className="text-mut">wallets (up to {ad.limits.maxWallets})</span>
              <button onClick={() => void unlock()} disabled={busy} className="btn btn-primary ml-auto !min-h-9 px-4 text-[13px] disabled:opacity-40">{asked ? inkAsking(asked) : "Unlock bundle wallets"}</button>
            </div>
            {asked?.n === 2 && <p role="status" data-bundle-asked className="text-mut">Once more, to see that your wallet always signs the same.</p>}
            {shut && !busy && <p role="alert" data-bundle-shut className="text-down">{shut}</p>}
            {rested && !busy && <p role="status" data-desk-rested className="text-mut">{rested}</p>}
            {ownPart}
            </>
          ) : (
            <>
              <BundleWalletManager
                activeCount={wallets.length} max={ad.limits.maxWallets} selectedCount={sel.size} busy={busy} archived={archivedRows}
                onAdd={(n) => void manage((s) => addFresh(s, n, ad.limits.maxWallets).set)}
                onArchiveSelected={() => void manage((s) => archive(s, [...sel].flatMap(idsOfAddr)))}
                onRestore={(ids) => void manage((s) => restore(s, ids, ad.limits.maxWallets).set)}
                onRestoreNumber={(k) => void manage((s) => restore(s, [tid(k - 1)], ad.limits.maxWallets).set)}
                onDefaults={(n) => void manage((s) => defaultsSet(s, n, ad.limits.maxWallets))}
                onRefreshArchived={() => void readArchived()} onSweepArchived={(ids) => void sweepArchived(ids)}
                quoteSymbol={ad.limits.quoteSymbol} tokenSymbol={token.symbol}
              >{ownPart}</BundleWalletManager>
              {only ? <>
                <InkDeskTotals rows={inkRows} price={mkt?.priceBase ?? 0} usd={mkt?.quoteUsd ?? 0} read={!!tape} />
                <InkDeskWallets rows={inkRows} symbol={token.symbol} usd={mkt?.quoteUsd ?? 0} read={!!tape} look={look} onLook={setLook} url={ad.explorerAddress}
                  picked={sel} onPick={(a) => setSel((s) => { const n = new Set(s); if (!n.delete(a)) n.add(a); return n; })}
                  amounts={buyMode === "manual" ? manual : undefined} onAmount={(a, v) => setManual((m) => ({ ...m, [a]: v }))} />
              </> : <div data-desk-wallets className="max-h-[360px] overflow-y-auto rounded-lg border border-white/[0.06]">
                {wallets.map((w) => { const b = balOf(w.address); const pl = plOf(w.address, b); return (
                  <label key={w.address} style={{ contentVisibility: "auto", containIntrinsicSize: "auto 30px" }} className="flex flex-wrap items-center gap-2 border-t border-white/[0.04] px-3 py-1.5 font-mono first:border-t-0">
                    <input type="checkbox" checked={sel.has(w.address)} onChange={() => setSel((s) => { const n = new Set(s); n.has(w.address) ? n.delete(w.address) : n.add(w.address); return n; })} />
                    <a href={ad.explorerAddress(w.address)} target="_blank" rel="noreferrer" className="text-fg hover:text-acc">{short(w.address)}</a>
                    {isOwn(w) && <span data-desk-own className="rounded-full bg-white/[0.08] px-2 py-0.5 font-sans text-[10px] text-mut">Imported</span>}
                    {buyMode === "manual" && (
                      <input value={manual[w.address] ?? ""} onClick={(e) => e.preventDefault()} onChange={(e) => setManual((m) => ({ ...m, [w.address]: e.target.value.replace(/[^0-9.]/g, "") }))} inputMode="decimal" placeholder="0.0"
                        aria-label={`Buy amount for ${short(w.address)}`} className="w-20 rounded border border-white/10 bg-black/30 px-1.5 py-0.5 text-right text-fg outline-none" />
                    )}
                    <span className="ml-auto text-mut">{b ? (b.ok ? `${fmt(b.quote, qd)} ${ad.limits.quoteSymbol} · ${fmt(b.tokens, token.decimals)} $${token.symbol}` : "unread") : "-"}</span>
                    {pl && <span className={`w-28 text-right ${pl.pnl === null ? "text-mut" : pl.pnl >= 0 ? "text-up" : "text-down"}`} title={`bought ${fmtAmount(pl.buyQ)} · sold ${fmtAmount(pl.sellQ)} ${ad.limits.quoteSymbol} · held worth ${pl.heldQ === null ? "-" : fmtAmount(pl.heldQ)}`}>{pl.pnl === null ? "-" : signed(pl.pnl)}</span>}
                  </label>
                ); })}
              </div>}
              {more === "unread" ? (
                <div role="status" data-bundle-more="unread" className="flex flex-wrap items-center gap-2 text-mut">
                  <span>Wallets used on another device could not be looked up.</span>
                  <button type="button" onClick={() => void lookOn(wset)} disabled={busy} className="btn-ghost btn-sm disabled:opacity-40">Look again</button>
                </div>
              ) : extra.length > 0 && (
                <div role="status" data-bundle-more={extra.length} className="flex flex-wrap items-center gap-2">
                  <span>{extra.length === 1 ? "1 more of your wallets holds" : `${extra.length} more of your wallets hold`} <b className="font-mono">{[[extra.reduce((a, x) => a + x.quote, 0n), qd, ad.limits.quoteSymbol] as const, [extra.reduce((a, x) => a + x.tokens, 0n), token.decimals, `$${token.symbol}`] as const].filter(([v]) => v > 0n).map(([v, d, s]) => `${fmt(v, d)} ${s}`).join(" · ")}</b></span>
                  <button type="button" onClick={() => void manage((s) => ensure(s, extra.map((x) => x.id), ad.limits.maxWallets))} disabled={busy} className="btn-ghost btn-sm disabled:opacity-40">{extra.length === 1 ? "Add it" : "Add them"}</button>
                </div>
              )}
              {pnlTotal && (
                <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-mut">
                  <span>Bought <b className="text-fg">{fmtAmount(pnlTotal.buyQ)}</b> {ad.limits.quoteSymbol}</span>
                  <span>Sold <b className="text-fg">{fmtAmount(pnlTotal.sellQ)}</b></span>
                  <span>Held worth <b className="text-fg">{pnlTotal.heldQ === null ? "-" : fmtAmount(pnlTotal.heldQ)}</b></span>
                  <span>P&amp;L {pnlTotal.pnl === null ? <b className="text-fg">-</b> : <b className={pnlTotal.pnl >= 0 ? "text-up" : "text-down"}>{signed(pnlTotal.pnl)} {ad.limits.quoteSymbol}{mkt?.quoteUsd ? ` (${fmtUsd(pnlTotal.pnl * mkt.quoteUsd)})` : ""}</b>}</span>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-mut">{sel.size ? `${sel.size} of ${wallets.length} picked` : wallets.length === 1 ? "The one wallet" : `All ${wallets.length} wallets`}</span>
                <button onClick={() => setSel(new Set(wallets.map((w) => w.address)))} className="text-acc hover:underline">All</button>
                <button onClick={() => setSel(new Set())} className="text-acc hover:underline">None</button>
                <button onClick={() => setSel(new Set(wallets.filter((w) => (balOf(w.address)?.quote ?? 0n) > gasRoom).map((w) => w.address)))} className="text-acc hover:underline">Funded</button>
                <button onClick={() => setSel(new Set(wallets.filter((w) => (balOf(w.address)?.tokens ?? 0n) > 0n).map((w) => w.address)))} className="text-acc hover:underline">Holders</button>
                <button onClick={() => setSel((s) => new Set(wallets.filter((w) => !s.has(w.address)).map((w) => w.address)))} className="text-acc hover:underline">Invert</button>
                {wallets.some(isOwn) && <button onClick={() => setSel(new Set(wallets.filter(isOwn).map((w) => w.address)))} className="text-acc hover:underline">Imported</button>}
                {/* (only where there are some: with none picked, all of them would trade) */}
                {([["In profit", 1], ["At a loss", -1]] as const).map(([name, way]) => { const of = inkRows.filter((r) => inkWon(r.h) === way); return of.length > 0 && <button key={name} onClick={() => setSel(new Set(of.map((r) => r.address)))} data-desk-pick={way} className="text-acc hover:underline">{name} {of.length}</button>; })}
                {only && <button onClick={() => void copyAddresses()} className="text-mut hover:text-fg" data-desk-copy-addresses>Copy addresses</button>}
                {!only && <button onClick={() => void exportKeys()} className="ml-auto text-mut hover:text-fg" title="Addresses and private keys of these wallets, as a CSV file only you hold">Export keys</button>}
                {ad.family === "starknet" && <button onClick={() => void exportKeysEncrypted()} className="text-mut hover:text-fg" title="The same keys in a password-encrypted file">Encrypted</button>}
                {ad.family === "starknet" && (() => {
                  // addresses only (public): the selection, or every wallet when none is selected
                  const picked = (sel.size ? wallets.filter((w) => sel.has(w.address)) : wallets).map((w) => w.address);
                  return <>
                    <button onClick={() => { void navigator.clipboard?.writeText(picked.join("\n")).then(() => toast({ kind: "ok", text: `Copied ${picked.length} addresses.` })).catch(() => {}); }} className="text-mut hover:text-fg" data-desk-copy-addresses>Copy addresses</button>
                    <button onClick={() => { const url = URL.createObjectURL(new Blob([["address", ...picked].join("\n")], { type: "text/csv" })); const a = document.createElement("a"); a.href = url; a.download = `bundle-starknet-addresses-${picked.length}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5_000); }} className="text-mut hover:text-fg">Addresses CSV</button>
                    {STARKNET_TOOLS && <button onClick={() => { putMultisendPrefill(picked); router.push("/tools?tool=starknet"); }} className="text-acc hover:underline" data-desk-multisend>Send to these</button>}
                  </>;
                })()}
                <button onClick={() => void refresh()} disabled={busy} className={`${only ? "ml-auto " : ""}text-mut hover:text-fg disabled:opacity-40`}>Refresh</button>
              </div>

              <div className="space-y-2 rounded-lg border border-white/[0.06] p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 font-semibold text-up">Buy</span>
                  {(["pct", "equal", "random", "manual"] as const).map((m) => (
                    <button key={m} onClick={() => setBuyMode(m)} className={`rounded-md border px-2 py-0.5 ${buyMode === m ? "border-acc/40 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{{ pct: "% of balance", equal: "Same amount", random: "Random range", manual: "Per wallet" }[m]}</button>
                  ))}
                  {atomicOk && (
                    <label className="ml-auto flex items-center gap-1.5 text-mut" title="Your wallet pays every wallet's buy in ONE transaction (the LaunchBundler), each floored at its simulated fill">
                      <input type="checkbox" checked={oneTx} onChange={(e) => { setOneTx(e.target.checked); if (e.target.checked && buyMode === "pct") setBuyMode("equal"); }} />
                      One transaction, paid from your wallet
                    </label>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {buyMode === "pct" && <><input type="range" min={1} max={100} value={pct} onChange={(e) => setBuyPct(+e.target.value)} aria-label="Portion" className={`w-40 ${only ? "accent-[#7132f5]" : "accent-[#ff4fa3]"}`} /><span className="w-10 text-right font-mono">{pct}%</span></>}
                  {buyMode === "equal" && <><input value={eachBuy} onChange={(e) => forThese(setEachBuy)(e.target.value)} inputMode="decimal" placeholder="0.0" aria-label="Buy per wallet" className="w-24 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">{ad.limits.quoteSymbol} each</span></>}
                  {buyMode === "random" && <><input value={rMin} onChange={(e) => forThese(setRMin)(e.target.value)} inputMode="decimal" placeholder="min" aria-label="Random buy minimum" className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">to</span><input value={rMax} onChange={(e) => forThese(setRMax)(e.target.value)} inputMode="decimal" placeholder="max" aria-label="Random buy maximum" className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">{ad.limits.quoteSymbol} each</span></>}
                  {buyMode === "manual" && <span className="text-mut">Type each wallet&apos;s amount in the list above.</span>}
                  <button onClick={() => void run("buy")} disabled={busy} className="ml-auto rounded-lg bg-up/15 px-4 py-1.5 font-semibold text-up disabled:opacity-40">{again("buy")}</button>
                </div>
                {askOf("buy")?.whole && <p role="alert" data-desk-whole className="text-warn">{ask!.whole}</p>}
                {askOf("buy")?.line && <p role="alert" data-desk-loss={ask!.stop ? "stop" : "ask"} className={ask!.stop ? "text-down" : "text-warn"}>{ask!.line}{lesser("buy")}</p>}
                {askOf("buy")?.group && <p role="alert" data-desk-group className="text-warn">{ask!.group}</p>}
                {preview?.buy && <p className="font-mono text-[10px] text-mut" data-fee-preview="buy">{preview.buy}</p>}
                <div className="flex flex-wrap items-center gap-1.5 border-t border-white/[0.06] pt-2">
                  <span className="mr-1 font-semibold text-down">Sell</span>
                  {(["pct", "random"] as const).map((m) => (
                    <button key={m} onClick={() => setSellMode(m)} className={`rounded-md border px-2 py-0.5 ${sellMode === m ? "border-acc/40 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{{ pct: "% of holdings", random: "Random %" }[m]}</button>
                  ))}
                  {sellMode === "pct"
                    ? <>{[25, 50, 100].map((v) => <button key={v} onClick={() => setSellPct(v)} className={`rounded-md px-1.5 py-0.5 font-mono ${sellPct === v ? "text-acc" : "text-mut hover:text-fg"}`}>{v}%</button>)}<input type="range" min={1} max={100} value={sellPct} onChange={(e) => setSellPct(+e.target.value)} aria-label="Sell portion" className={`w-32 ${only ? "accent-[#7132f5]" : "accent-[#ff4fa3]"}`} /><span className="w-10 text-right font-mono">{sellPct}%</span></>
                    : <><input value={sMin} onChange={(e) => setSMin(e.target.value.replace(/[^0-9]/g, ""))} inputMode="numeric" aria-label="Random sell minimum %" className="w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">to</span><input value={sMax} onChange={(e) => setSMax(e.target.value.replace(/[^0-9]/g, ""))} inputMode="numeric" aria-label="Random sell maximum %" className="w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">% each</span></>}
                  <button onClick={() => void run("sell")} disabled={busy} className="ml-auto rounded-lg bg-down/15 px-4 py-1.5 font-semibold text-down disabled:opacity-40">{again("sell")}</button>
                </div>
                {askOf("sell")?.whole && <p role="alert" data-desk-whole className="text-warn">{ask!.whole}</p>}
                {askOf("sell")?.line && <p role="alert" data-desk-loss="ask" className="text-warn">{ask!.line}{lesser("sell")}</p>}
                {preview?.sell && <p className="font-mono text-[10px] text-mut" data-fee-preview="sell">{preview.sell}</p>}
              </div>
              {only && under === "trade" && results}

              <div className="space-y-2 rounded-lg border border-white/[0.06] p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 font-semibold">Fund</span>
                  {(["each", "total", "random"] as const).map((m) => (
                    <button key={m} onClick={() => setFundMode(m)} className={`rounded-md border px-2 py-0.5 ${fundMode === m ? "border-acc/40 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{{ each: "Same each", total: "Split a total", random: "Random range" }[m]}</button>
                  ))}
                  {chain === ELYSIUM && (
                    <select value={fundFrom} onChange={(e) => setFundFrom(e.target.value as "here" | "hyperevm")} aria-label="Fund from" className="ml-auto rounded-lg border border-white/10 bg-black/30 px-2 py-0.5 text-fg">
                      <option value="here">from your Elysium HYPE · 0.5%</option>
                      <option value="hyperevm">from HyperEVM (bridged in, minutes) · 1%</option>
                    </select>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {fundMode === "each" && <><input value={each} onChange={(e) => setEach(e.target.value)} inputMode="decimal" placeholder="0.0" aria-label="Amount per wallet" className="w-24 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">{ad.limits.quoteSymbol} each</span></>}
                  {fundMode === "total" && <><input value={fundTotal} onChange={(e) => setFundTotal(e.target.value)} inputMode="decimal" placeholder="0.0" aria-label="Total to fund" className="w-24 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">{ad.limits.quoteSymbol} across {picked.length}</span></>}
                  {fundMode === "random" && <><input value={fMin} onChange={(e) => setFMin(e.target.value)} inputMode="decimal" placeholder="min" aria-label="Random fund minimum" className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">to</span><input value={fMax} onChange={(e) => setFMax(e.target.value)} inputMode="decimal" placeholder="max" aria-label="Random fund maximum" className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span className="text-mut">{ad.limits.quoteSymbol} each</span></>}
                  <button onClick={() => void run("fund")} disabled={busy} className="ml-auto rounded-lg border border-white/10 px-3 py-1 text-fg hover:border-acc/40 disabled:opacity-40">{only ? "Fund" : <>Fund · {chain === ELYSIUM && fundFrom === "hyperevm" ? "1%" : "0.5%"}</>}</button>
                </div>
                {preview?.fund && !(chain === ELYSIUM && fundFrom === "hyperevm") && <p className="font-mono text-[10px] text-mut" data-fee-preview="fund">{preview.fund}</p>}
                <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-2">
                  <input value={sweepTo} onChange={(e) => setSweepTo(e.target.value)} placeholder="sweep to" aria-label="Sweep destination" className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-2 py-1 font-mono text-[11px] text-fg outline-none" />
                  <button onClick={() => void run("sweep")} disabled={busy} className="rounded-lg border border-white/10 px-3 py-1 text-acc hover:border-acc/40 disabled:opacity-40" title="Tokens and coins back to this address (no fee)">{there?.to === sweepTo ? "Sweep there" : "Sweep"}</button>
                </div>
                {there?.to === sweepTo && <p role="alert" data-desk-there className="break-words text-warn">Everything goes to <span className="break-all font-mono text-fg">{there.to}</span>. That is not the wallet you are connected with, and it cannot be undone.</p>}
                {only && <p className="font-mono text-[10px] text-mut" data-fee-preview="sweep">Sends tokens and ETH there · leaves about {formatUnits(INK_GAS_KEEP, 18)} {ad.limits.gasSymbol} in each wallet</p>}
                {waits(wallets) && <p data-desk-rewards className="text-mut">Rewards waiting for these wallets: <b className="font-mono text-fg">{waits(wallets)}</b>. Sweep collects them.</p>}
              </div>
              {only && under === "fund" && results}
              {/* (`only`, INK Launcher's desk: auto orders are left out until they are proven on its chain) */}
              {!only && ad.family === "evm" && mkt && <AdapterAutoOrders chain={chain} token={token.token} symbol={token.symbol} selected={sel} run={runAuto} />}
              <p className="text-[10px] text-mut">Each wallet trades in its own transaction{atomicOk ? " (or all in one, paid from your wallet)" : ""}. {only ? "Bundle fee 1% on buys and sells, no fee to fund wallets" : <>Bundle fee {feeOf(wallets.length) / 100}% on buys and sells</>}{referrer && !only ? " (20% of it to your referrer)" : ""}. A buy keeps {formatUnits(gasRoom, 18)} {ad.limits.gasSymbol} in each wallet for gas. Your keys never leave this browser.</p>
              {only && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" data-desk-export>
                  <button type="button" onClick={() => void exportKeys()} disabled={busy || saving === "sign"} aria-pressed={saving === "ready"} className="ink-pick px-4">{saving === "sign" ? "Sign in your wallet" : saving ? "Save the keys" : "Export keys"}</button>
                  {saving === "ready" && <span role="status" className="text-warn">Whoever has this file has the wallets.</span>}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {inkData}
      {!only && token && mkt && ad.family === "evm" && <BundleMarket chain={chain} token={token.token} pool={mkt.pool} wallets={wallets.map((w) => w.address)} symbol={token.symbol} />}

      {(!only || !wallets.length) && results}
    </div>
  );
}
