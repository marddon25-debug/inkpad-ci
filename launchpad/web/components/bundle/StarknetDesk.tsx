"use client";
// STARKNET BUNDLE DESK (owner 2026-12-06: "fund wallets even with tokens, better UX, at the top"). Top to bottom:
// a summary bar, the Fund card (any token, from your wallet or a desk wallet, four amount modes, fees shown first),
// the Trade card (Buy / Sell, a master slider, Go) and the wallet table (checkbox, balances, an always-on slider per
// row with its own Buy / Sell that trades that one wallet at once, status). Imported wallets are rows like any other.
// Everything acts on the CHECKED wallets (all by default). A row shows funded / bought / sold only after its
// transaction landed (funding: after its balance read back the amount). Keys are derived in this tab and never leave
// it; only the settings (modes, slider, slippage) are remembered on this browser.
// Layout (UX pass 2026-12-12, owner: "a perfect fit and even needs to be flexible to edit and fix things"; then "make
// sections dynamic, like i can move them to places and so on .."): two columns from 1400 px (by default the wallets and
// what acts on them on the left; chart, STRK, holders and trades on the right) plus a full-width band above and below,
// left then right on one column. Every section collapses, (tables, charts) resizes, and moves anywhere: drag its grip
// or use its Move menu (components/bundle/DeskGrid.tsx); desk wallets take a name and a note. All of it on this browser (lib/client/deskLayout.ts) and, signed in, on the wallet too (lib/client/deskPrefs.ts); "Reset layout" on the page puts it back.
import { T } from "@/lib/i18n/client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { useAccount } from "wagmi";
import { formatUnits, parseUnits, type Hex } from "viem";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { BundleWalletManager, type ArchivedRow } from "@/components/bundle/BundleWalletManager";
import { DeskClaims } from "@/components/bundle/DeskClaims";
import { DeskSection } from "@/components/bundle/DeskSection";
import { DeskGrid } from "@/components/bundle/DeskGrid";
import { DeskTokenPicker } from "@/components/bundle/DeskTokenPicker";
import { DESK_RECENT_KEY, TERMINAL_RECENT_KEY, feltKey, mergeRecents, pushRecentToken, readRecentTokens, removeRecentToken, togglePinToken, type RecentToken } from "@/lib/starknet/deskRecent";
import { FEATURED_EXTRA } from "@/lib/starknet/featuredTokens";
import { STARKPAD_TOKEN } from "@/lib/starknet/starkpadToken";
import { saveWalletLabel, useWalletLabels } from "@/lib/client/deskLayout";
import { DESK_PREFS_APPLIED, useDeskPrefsSync } from "@/lib/client/deskPrefs";
import { emitDeskPrefsChanged } from "@/lib/starknet/deskPrefs";
import { NAME_MAX, NOTE_MAX, type SectionId } from "@/lib/starknet/deskLayout";
import { canonical } from "@/lib/devWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { cachedStarknetBundleSeed, getStarknetBundleSeed } from "@/lib/client/starknetBundleSeed";
import { cachedBundleSeed, getBundleSeed } from "@/lib/client/bundleDerive";
import { loadAdapter } from "@/lib/client/bundle/registry";
import type { BundleAdapter, BundleWallet, LegResult, RunTiming, WalletBalances } from "@/lib/bundle/adapter";
import { ageText, cleanAmount, isGasShort, newerLaunchWarning, otherSetTokens, selectOnFocus, timingLine, typedAmount } from "@/lib/starknet/deskInput";
import { tallyLegs } from "@/lib/bundleDesk";
import { emptySet, parseSet, serializeSet, setKey, archive, restore, addFresh, defaultsSet, buildIds, parseId, tid, type WalletSet, type WalletId } from "@/lib/bundleWalletSet";
import { putMultisendPrefill } from "@/lib/client/snMultisendPrefill";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
import { CORE_TOKENS, SN_DESK_BUNDLE_FEE_BPS, STRK } from "@/lib/starknet/constants";
import { withBase } from "@/lib/basePath";
import { walletError } from "@/lib/client/walletError";
import { fmtAmount } from "@/lib/format";
import { SN_BUY_KEEP, strkText } from "@/lib/bundle/snGasFit";
import { importStoreKey, mergeImported, openImported, parseImport, resolveImport, sealImported, KIND_LABEL, type ImportBlob, type ImportedWallet } from "@/lib/starknet/snImport";
import { usePoll } from "@/lib/client/poll";
import { addPending, applyLanded, bookKey, curvePriceE18, dropPending, parseBook, pnlOf, rowOf, serializeBook, usdRatioE18, type Book, type Pending, type RunCost } from "@/lib/starknet/bundleBook";
import { bundleNotes, curveFacts, directFacts, type LaunchFacts } from "@/lib/starknet/bundleRules";
import { snNormalize } from "@/lib/bundle/specs/starknet";
import { CURVE, CURVE_V2, CURVE_V3, CURVE_V4 } from "@/lib/starknet/curvePad";
import { V5, V6 } from "@/lib/starknet/v2";
import { V7 } from "@/lib/starknet/v7";
import { bounds as sizeBounds, inRange, pickEdge, sortWallets, totalsOf, type SizeBasis, type WalletSort } from "@/lib/starknet/deskWalletPick";
import { legAmounts, legTotals, matchAddresses, parseAddressList, parsePresets, parseRange, PRESET_KEY, savePreset, serializePresets, type AmountMode, type Preset } from "@/lib/starknet/bundleAmounts";

type Asset = { address: string; symbol: string; decimals: number };
// the token's live chart (the terminal's PriceChart and reads): its own chunk, fetched only once a token is loaded
const DeskChart = dynamic(() => import("@/components/bundle/DeskChart").then((m) => m.DeskChart), { ssr: false, loading: () => <div className="glass h-12" /> });
type FundMode = "each" | "total" | "random" | "pct";
type Side = "buy" | "sell";
// pass 2: how each wallet's amount is chosen (`mode`), the amounts for the fixed modes, the STRK kept back for gas and the
// send timing; settings only (no addresses, no keys)
type Settings = { fundMode: FundMode; side: Side; master: number; slipBps: number; mode: AmountMode; each: string; total: string; rMin: string; rMax: string; keep: string; staggerS: number };
const SETTINGS_KEY = "unipad.sn-desk-settings.v1";
const SORT_KEY = "starkpad.sn-desk-sort.v1"; // the wallet list's rank, this tab only (sessionStorage)
const DEFAULTS: Settings = { fundMode: "each", side: "buy", master: 50, slipBps: 300, mode: "pct", each: "", total: "", rMin: "", rMax: "", keep: "", staggerS: 0 };
const RESERVE = 5n * 10n ** 17n; // the funding wallet keeps 0.5 STRK for its own gas when it sends STRK
const BUY_RESERVE = SN_BUY_KEEP; // each bundle wallet keeps this for its later sell's AND collect's gas (lib/bundle/snGasFit.ts)
const FUND_FEE_BPS = 50n;
const QUICK_ASSETS: Asset[] = CORE_TOKENS.filter((t) => ["STRK", "ETH", "USDC"].includes(t.symbol)).map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }));

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const fmt = (v: bigint, d: number) => fmtAmount(Number(formatUnits(v, d)));
const toUnits = (v: string, d: number): bigint => { const c = cleanAmount(v); try { return c ? parseUnits(c, d) : 0n; } catch { return 0n; } };
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
const between = (lo: string, hi: string, d: number): bigint => {
  const a = Number(lo), b = Number(hi);
  if (!(a >= 0) || !(b >= a)) return 0n;
  return toUnits((a + Math.random() * (b - a)).toFixed(Math.min(6, d)), d);
};
/** The contract a token launched on, as the desk names it (STARKPad's own configs; anything else is "-"). */
function padLabel(pad: string | undefined): string {
  if (!pad) return "-";
  if (CURVE_V4 && same(pad, CURVE_V4.pad)) return "Curve pad v4";
  if (CURVE_V3 && same(pad, CURVE_V3.pad)) return "Curve pad v3";
  if (CURVE_V2 && same(pad, CURVE_V2.pad)) return "Curve pad v2";
  return same(pad, CURVE.pad) ? "Curve pad v1" : "Curve pad";
}
function lockerLabel(locker: string | undefined, version: number | undefined, feeLocker: boolean): string {
  if (locker && V7 && same(locker, V7.locker)) return "Buyback locker v7";
  if (locker && V6 && same(locker, V6.locker)) return "Fee locker";
  if (feeLocker) return "Fee locker";
  if (locker && V5 && same(locker, V5.locker)) return "Locker v5";
  return version === 2 ? "Locker v4" : "Classic launch";
}
/** The STRK each buying wallet keeps for gas: the user's keep-back, never below the adapter's own reserve. */
const keepOf = (v: string): bigint => { const k = toUnits(v, 18); return k > BUY_RESERVE ? k : BUY_RESERVE; };
const legKey = (a: string) => { try { return snNormalize(a).toLowerCase(); } catch { return a.toLowerCase(); } };
type CurvePageLite = { pad?: string; strkUsd?: number; launch?: Record<string, unknown>; curve?: { virtualQuoteReserves: string; virtualTokenReserves: string; migrated: boolean } };
type Review = { what: string; side: Side; cost: RunCost; done: (ok: boolean) => void };
/** The token a run trades, as the review shows it (u30: the owner sent 112k STRK into an older token by mistake). */
type TokenView = { address: string; symbol: string; age: string | null; warn: string | null };
/** A Sell or Collect whose wallets could not pay their gas: the top-up offer, and the same action again for them. */
type GasRetry = { what: string; wallets: string[]; retry: (ws: BundleWallet[]) => Promise<LegResult[]> };
/** Wallets per batch of one Buy / Sell run: what plans well inside the 60 s price window on the live server. */
const RUN_BATCH = 100;
/** A run's legs in order, RUN_BATCH at a time; the last two batches are evened out so no batch is a handful of wallets. */
export function runBatches<T>(legs: readonly T[], size: number): T[][] {
  if (legs.length <= size) return [legs.slice()];
  const n = Math.ceil(legs.length / size), per = Math.ceil(legs.length / n);
  return Array.from({ length: n }, (_, k) => legs.slice(k * per, (k + 1) * per));
}
const loadSettings = (): Settings => { try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>) }; } catch { return DEFAULTS; } };

const FEATURED_PICKS = [{ address: STARKPAD_TOKEN, symbol: "STARKPAD", name: "STARKPad" }, ...FEATURED_EXTRA.map((f) => ({ address: f.token, symbol: f.symbol, name: f.name }))];

export function StarknetDesk({ initialToken }: { initialToken?: string }) {
  const toast = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const { address: evmOwner } = useAccount();
  const { address: snOwner, conn: snConn } = useStarknetWallet();
  // the layout, alerts and recents follow the signed-in wallet to every device (lib/client/deskPrefs.ts)
  useDeskPrefsSync(evmOwner, snOwner ?? undefined, snConn);
  const [ad, setAd] = useState<BundleAdapter | null>(null);
  const [collectWhat, setCollectWhat] = useState<"all" | "native" | "tokens">("all");
  const [adErr, setAdErr] = useState("");
  useEffect(() => { loadAdapter("starknet").then(setAd, (e) => setAdErr(e?.message ?? "unavailable")); }, []);
  type SnMod = typeof import("@/lib/client/bundle/starknetAdapter");
  const [sn, setSn] = useState<SnMod | null>(null);
  useEffect(() => { void import("@/lib/client/bundle/starknetAdapter").then(setSn); }, []);

  // ── layout (this browser): where each section sits is read by DeskGrid (lib/client/deskLayout.ts); the market
  // sections' code is fetched early so the desk grid is not held back by it once a token loads ──
  useEffect(() => { void import("@/components/bundle/DeskChart"); }, []);

  // ── settings (this browser) ──
  const [st, setSt] = useState<Settings>(DEFAULTS);
  useEffect(() => setSt(loadSettings()), []);
  const put = (p: Partial<Settings>) => setSt((s) => { const n = { ...s, ...p }; try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(n)); } catch { /* private window */ } return n; });

  // ── token ──
  const [input, setInput] = useState(initialToken ?? "");
  const [token, setToken] = useState<Asset | null>(null);
  const [isCurve, setIsCurve] = useState(false);
  const [tokErr, setTokErr] = useState("");
  const [tokBusy, setTokBusy] = useState(false);
  const load = useCallback(async (raw: string) => {
    if (!ad || !raw.trim()) return;
    setTokBusy(true); setTokErr("");
    const r = await ad.resolveToken(raw.trim()).catch(() => ({ error: "Couldn't read that token." }));
    setTokBusy(false);
    if ("error" in r) { setTokErr(r.error); toast({ kind: "err", text: r.error }); return; }
    setIsCurve(!!r.note);
    setToken({ address: r.token, symbol: r.symbol, decimals: r.decimals });
    saveRecent((l) => pushRecentToken(l, { address: r.token, symbol: r.symbol }, Date.now()));
  }, [ad, toast]); // eslint-disable-line react-hooks/exhaustive-deps
  // ── the token picker (owner 2026-12-12: pick by name, recents, no pasting every time): recents on this browser (the
  //    terminal search's too), the URL keeps the token (?token=) so a refresh or a shared link opens it ──
  const [recent, setRecent] = useState<RecentToken[]>([]);
  useEffect(() => {
    const readAll = () => { try { setRecent(mergeRecents(readRecentTokens(JSON.parse(localStorage.getItem(DESK_RECENT_KEY) ?? "[]")), JSON.parse(localStorage.getItem(TERMINAL_RECENT_KEY) ?? "[]"))); } catch { /* private window */ } };
    readAll();
    // the signed-in wallet's saved desk was just loaded (lib/client/deskPrefs.ts): its recents too
    window.addEventListener(DESK_PREFS_APPLIED, readAll);
    return () => window.removeEventListener(DESK_PREFS_APPLIED, readAll);
  }, []);
  function saveRecent(f: (l: RecentToken[]) => RecentToken[]) {
    setRecent((l) => { const n = f(l); try { localStorage.setItem(DESK_RECENT_KEY, JSON.stringify(n)); } catch { /* private window */ } return n; });
    emitDeskPrefsChanged();
  }
  const pickToken = (raw: string) => {
    const k = feltKey(raw.trim());
    if (!k) { void load(raw); return; }
    setInput(k);
    if (feltKey(initialToken) === k) { void load(k); return; }
    router.replace(`${pathname}?token=${k}`, { scroll: false });
  };

  // ── what the token's contracts allow (notes) and its price in STRK (the P&L column) ──
  const curveQ = usePoll<CurvePageLite>(token && isCurve ? withBase(`/api/starknet/curve?token=${token.address}`) : null, { every: 30_000 });
  const launchQ = usePoll<{ launch?: unknown }>(token && !isCurve ? withBase(`/api/starknet/launches?token=${token.address}`) : null, { every: 300_000 });
  const graduated = !!curveQ.data?.curve?.migrated;
  const pxQ = usePoll<{ prices?: { t: string; p: number }[] }>(token && (!isCurve || graduated) ? withBase(`/api/starknet/prices/stream?once=1&tokens=${token.address},${STRK.address}`) : null, { every: 30_000 });
  const priceE18 = useMemo((): bigint | null => {
    if (!token) return null;
    const c = curveQ.data?.curve;
    if (isCurve && c && !c.migrated) { try { return curvePriceE18(BigInt(c.virtualQuoteReserves), BigInt(c.virtualTokenReserves), token.decimals); } catch { return null; } }
    const key = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
    const ps = pxQ.data?.prices ?? [];
    const pt = ps.find((x) => x.t === key(token.address))?.p, pq = ps.find((x) => x.t === key(STRK.address))?.p ?? curveQ.data?.strkUsd;
    return pt && pq ? usdRatioE18(pt, pq) : null;
  }, [token, isCurve, curveQ.data, pxQ.data]);
  const facts = useMemo((): LaunchFacts | null => {
    if (isCurve) return curveQ.data ? curveFacts(curveQ.data, padLabel(curveQ.data.pad)) : null;
    if (!launchQ.data) return null;
    return directFacts(launchQ.data, lockerLabel) ?? { launcher: "external", contract: "-" };
  }, [isCurve, curveQ.data, launchQ.data]);
  const notes = useMemo(() => (facts && token ? bundleNotes(facts, Math.floor(Date.now() / 1000), token.decimals) : []), [facts, token, curveQ.updatedAt, launchQ.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (initialToken && ad) void load(initialToken); }, [initialToken, ad, load]);
  // the connected wallet's own launches (newest first by time): a run on any other token says so in its review
  const mineQ = usePoll<{ tokens?: { token: string; symbol: string; at?: number }[] }>(snOwner && token ? withBase(`/api/starknet/creator?account=${snOwner}`) : null, { every: 60_000 });
  const tokenView = useMemo((): TokenView | null => {
    if (!token) return null;
    const rec = (isCurve ? curveQ.data?.launch : (launchQ.data?.launch as Record<string, unknown> | undefined)) ?? {};
    const raw = Number((rec as { createdAt?: unknown }).createdAt ?? 0);
    const at = raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : (mineQ.data?.tokens ?? []).find((t) => same(t.token, token.address))?.at ?? null;
    return { address: token.address, symbol: token.symbol, age: ageText(at), warn: newerLaunchWarning(mineQ.data?.tokens ?? [], { address: token.address, symbol: token.symbol }) };
  }, [token, isCurve, curveQ.data, launchQ.data, mineQ.data]);

  // ── wallets (same derivation and saved set as the shared desk: the same wallets come back) ──
  const [count, setCount] = useState(10);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [bal, setBal] = useState<WalletBalances[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState("");
  const [legs, setLegs] = useState<Map<string, LegResult>>(new Map());
  const [lastRun, setLastRun] = useState<{ what: string; legs: LegResult[] } | null>(null);
  const [wset, setWset] = useState<WalletSet>(emptySet);
  const [keys, setKeys] = useState<Map<WalletId, BundleWallet>>(new Map());
  const [archBal, setArchBal] = useState<WalletBalances[]>([]);
  const seedOwner = evmOwner ?? snOwner ?? undefined;
  const skey = ad && token && seedOwner ? setKey("starknet", seedOwner, token.address) : "";
  useEffect(() => { try { setWset(skey ? parseSet(localStorage.getItem(skey)) : emptySet()); } catch { setWset(emptySet()); } setKeys(new Map()); setWallets([]); setBal([]); setSel(new Set()); setLegs(new Map()); }, [skey]);
  const saveSet = (s: WalletSet) => { setWset(s); if (skey) { try { localStorage.setItem(skey, serializeSet(s)); } catch { /* private window */ } } };

  const refresh = useCallback(async (ws: BundleWallet[] = wallets) => {
    if (!ad || !token || !ws.length) return;
    const r = await ad.readBalances(token.address, ws.map((w) => w.address)).catch(() => null);
    if (r) setBal(r);
  }, [ad, token, wallets]);

  const seedNow = async (): Promise<Hex> => {
    const snOnly = !evmOwner && !!snConn && !!snOwner;
    return (snOnly ? cachedStarknetBundleSeed(snOwner!) ?? (await getStarknetBundleSeed(snConn!, snOwner!)) : cachedBundleSeed() ?? (await getBundleSeed())) as Hex;
  };
  // ── imported accounts: decrypted only in this tab (key from the desk seed), stored encrypted on this browser ──
  const [imp, setImp] = useState<ImportedWallet[]>([]);
  const impKey = seedOwner ? importStoreKey(seedOwner) : "";
  useEffect(() => setImp([]), [impKey]);
  const loadImported = async (seed: Hex): Promise<ImportedWallet[]> => {
    if (!impKey) return [];
    let blob: ImportBlob | null = null;
    try { blob = JSON.parse(localStorage.getItem(impKey) ?? "null") as ImportBlob | null; } catch { /* private window */ }
    const l = await openImported(blob, seed);
    setImp(l);
    return l;
  };
  const saveImported = async (l: ImportedWallet[]) => {
    if (!impKey) return;
    const blob = await sealImported(l, await seedNow());
    try { localStorage.setItem(impKey, JSON.stringify(blob)); } catch { toast({ kind: "err", text: "This browser won't store the imported wallets (private window?)." }); }
    setImp(l);
  };
  const importNow = async (text: string) => {
    const { rows, errors } = parseImport(text);
    if (!rows.length) { toast({ kind: "err", text: errors[0] ?? "No private keys found." }); return; }
    setBusy("import");
    try {
      const probe = (sn ?? (await import("@/lib/client/bundle/starknetAdapter"))).snChainProbe();
      const found = await resolveImport(rows, probe);
      await saveImported(mergeImported(imp, found));
      await show(wset);
      const ok = found.filter((w) => w.usable).length;
      toast({ kind: ok ? "ok" : "err", text: `Imported ${ok} of ${found.length}${found.length - ok ? ` · ${found.length - ok} can't be used yet (see the list)` : ""}${errors.length ? ` · ${errors.length} lines skipped` : ""}` });
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  };
  const forgetNow = async (a: string) => {
    if (!window.confirm(`Forget ${short(a)} on this browser? Its key is removed from the desk; the account and its funds stay on chain. Export the keys first if you have no other copy.`)) return;
    setBusy("import");
    try { await saveImported(imp.filter((w) => !same(w.address, a))); setSel((s) => { const n = new Set(s); n.delete(a); return n; }); await show(wset); }
    catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  };
  // ── wallets from another token (u30 b): desk wallets are derived per token, so a new launch starts with new ones. The
  //    sets this owner keeps on this browser for other tokens are listed; loading one derives the same keys here (from
  //    the same seed) and keeps them with the imported wallets, sealed on this browser. Keys never leave the browser. ──
  const setPrefix = ad && seedOwner ? setKey("starknet", seedOwner, "") : "";
  const otherSets = useMemo(() => {
    if (!setPrefix || !token) return [] as { token: string; n: number }[];
    try {
      const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
      return otherSetTokens(keys, setPrefix, token.address)
        .map((t) => ({ token: t, n: parseSet(localStorage.getItem(setPrefix + t)).active.filter((id) => parseId(id).kind === "t").length }))
        .filter((x) => x.n > 0);
    } catch { return []; }
  }, [setPrefix, token, wset]);
  // the tokens this browser keeps desk wallets for (the picker's "Your desk tokens"; no chain read)
  const deskTokens = useMemo(() => {
    if (!setPrefix) return [] as { address: string; symbol: string; n: number }[];
    try {
      const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
      return otherSetTokens(keys, setPrefix, "0x0")
        .map((t) => ({ address: t, symbol: recent.find((r) => feltKey(r.address) === feltKey(t))?.symbol ?? "", n: parseSet(localStorage.getItem(setPrefix + t)).active.filter((id) => parseId(id).kind === "t").length }))
        .filter((x) => x.n > 0);
    } catch { return []; }
  }, [setPrefix, recent, wset]);
  const loadFrom = async (from: string) => {
    if (!ad || !token || !setPrefix) return;
    setBusy("import");
    try {
      const set = parseSet(localStorage.getItem(setPrefix + from));
      const seed = await seedNow();
      const derived: BundleWallet[] = [];
      for (const id of set.active) {
        const q = parseId(id);
        if (q.kind !== "t") continue;
        const [w] = await ad.deriveWallets(seed, from, q.index, q.index + 1);
        if (w) derived.push(w);
      }
      const probe = (sn ?? (await import("@/lib/client/bundle/starknetAdapter"))).snChainProbe();
      const found = await resolveImport(derived.map((w, k) => ({ secret: w.secret, address: w.address, line: k + 1 })), probe);
      // merged into what this browser already holds (read fresh: the list in state is empty until the desk is unlocked)
      await saveImported(mergeImported(await loadImported(seed), found));
      await show(wset);
      const ok = found.filter((w) => w.usable).length;
      toast({ kind: ok ? "ok" : "err", text: `Loaded ${ok} of ${derived.length} wallets from ${short(from)} onto this token's desk${found.length - ok ? ` · ${found.length - ok} can't be used yet` : ""}` });
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  };
  const hasStoredImports = useMemo(() => { try { return !!impKey && !!localStorage.getItem(impKey); } catch { return false; } }, [impKey, imp]); // eslint-disable-line react-hooks/exhaustive-deps
  const impMeta = useMemo(() => new Map(imp.map((w) => [w.address.toLowerCase(), w])), [imp]);

  const walletsFor = async (ids: readonly WalletId[], known = keys) => {
    if (!ad || !token) return { list: [] as BundleWallet[] };
    const seed = await seedNow();
    const map = new Map(known);
    for (const id of ids) {
      const p = parseId(id);
      if (map.has(id) || p.kind !== "t") continue;
      const [w] = await ad.deriveWallets(seed, token.address, p.index, p.index + 1);
      if (w) map.set(id, w);
    }
    setKeys(map);
    return { list: ids.flatMap((id) => { const w = map.get(id); return w ? [w] : []; }) };
  };
  const show = async (s: WalletSet) => {
    const { list: derived } = await walletsFor(s.active);
    const im = await loadImported(await seedNow());
    const list = [...derived, ...im.filter((w) => w.usable && !derived.some((d) => same(d.address, w.address))).map((w) => ({ address: w.address, secret: w.secret }))];
    setWallets(list);
    // checked by default: everything acts on the checked wallets, all of them until you uncheck some
    setSel((cur) => { const kept = [...cur].filter((a) => list.some((w) => w.address === a)); return new Set(kept.length ? kept : list.map((w) => w.address)); });
    await refresh(list);
  };
  const unlock = async () => {
    if (!ad || !token) return;
    setBusy("unlock");
    try {
      const n = Math.max(1, Math.min(ad.limits.maxWallets, count));
      // imported accounts only (nothing generated yet): unlock opens them without creating new wallets
      const hasImports = (() => { try { return !!impKey && !!localStorage.getItem(impKey); } catch { return false; } })();
      const s = wset.active.length || hasImports ? wset : buildIds(wset, n, ad.limits.maxWallets).set;
      if (s !== wset) saveSet(s);
      await show(s);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  };
  const manage = async (f: () => WalletSet) => { setBusy("manage"); try { const s = f(); saveSet(s); await show(s); } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); } };
  const idOfAddr = (a: string) => [...keys].find(([, w]) => w.address === a)?.[0];
  const archivedRows: ArchivedRow[] = wset.archived.map((id) => {
    const w = keys.get(id), b = w ? archBal.find((x) => x.address === w.address) : undefined;
    return { id, address: w?.address ?? null, hasKey: !!w, quote: b?.ok ? fmt(b.quote, 18) : null, tokens: b?.ok && token ? fmt(b.tokens, token.decimals) : null };
  });

  const balOf = useCallback((a: string) => bal.find((b) => same(b.address, a)), [bal]);
  // the token's supply in base units (a STARKPad launch's record), for the size pick's "% of supply"; null = unknown
  const supplyRaw = useMemo(() => { const v = (launchQ.data?.launch as { supply?: unknown } | undefined)?.supply; return typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : null; }, [launchQ.data]);
  const picked = wallets.filter((w) => sel.has(w.address));
  const totals = bal.reduce((a, b) => (b.ok ? { q: a.q + b.quote, t: a.t + b.tokens } : a), { q: 0n, t: 0n });
  const selTotals = picked.reduce((a, w) => { const b = balOf(w.address); return b?.ok ? { q: a.q + b.quote, t: a.t + b.tokens } : a; }, { q: 0n, t: 0n });

  // ── gas top-up (live log 2026-12-12: sells and collects refused on wallets left with 0.01 STRK): exactly the wallets
  //    short, each up to what a buy keeps (sell + collect gas), from the connected wallet in one transaction, then the
  //    same action again for them ──
  const topUpOf = (a: string): bigint => { const b = balOf(a); const have = b?.ok ? b.quote : 0n; return have >= BUY_RESERVE ? 5n * 10n ** 17n : BUY_RESERVE - have; };
  const topUpTotal = (g: GasRetry) => g.wallets.reduce((t, a) => t + topUpOf(a), 0n);
  const topUpAndRetry = async (g: GasRetry) => {
    if (!sn || !snOwner || bulkLock.current) return;
    bulkLock.current = true;
    setBusy("topup");
    try {
      const ws = wallets.filter((w) => g.wallets.some((a) => same(a, w.address)));
      const funded = await sn.fundAsset({ asset: STRK.address, source: { kind: "owner" }, legs: ws.map((w) => ({ to: w.address, amount: topUpOf(w.address) })), referrer, onLeg, own: ws });
      const ok = ws.filter((w) => funded.some((l) => same(l.address, w.address) && l.phase === "done"));
      if (!ok.length) { finish("Gas top-up", funded); return; }
      setGasRetry(null);
      setBusy("trade");
      finish(g.what, await g.retry(ok), g.retry);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); bulkLock.current = false; void refresh(); }
  };

  // ── referrer (paid 20% of the fee; never the owner or a desk wallet) ──
  const [referrer, setReferrer] = useState<string | null>(null);
  useEffect(() => {
    if (!snOwner) { setReferrer(null); return; }
    let dead = false;
    fetch(withBase(`/api/starknet/referral?trader=${snOwner}`), { cache: "no-store" }).then((r) => r.json()).then((j) => { if (!dead) setReferrer(j?.payout || null); }).catch(() => {});
    return () => { dead = true; };
  }, [snOwner]);

  // ── the desk's book on this browser (P&L from landed receipts) and the sends still in flight (resumed after a reload) ──
  const bkey = token && seedOwner ? bookKey(seedOwner, token.address) : "";
  const [store, setStore] = useState<{ book: Book; pending: Pending[] }>({ book: new Map(), pending: [] });
  useEffect(() => { try { setStore(parseBook(bkey ? localStorage.getItem(bkey) : null)); } catch { setStore({ book: new Map(), pending: [] }); } }, [bkey]);
  const saveStore = useCallback((f: (s: { book: Book; pending: Pending[] }) => { book: Book; pending: Pending[] }) => setStore((cur) => {
    const n = f(cur);
    if (n !== cur && bkey) { try { localStorage.setItem(bkey, serializeBook(n)); } catch { /* private window */ } }
    return n;
  }), [bkey]);
  // a sent leg is remembered by its hash; its landing (with the receipt's fill) books it once and forgets the hash
  const track = (kind: Pending["side"], ls: LegResult[]) => saveStore((s) => {
    let { book, pending } = s;
    for (const l of ls) {
      if (!l.hash) continue;
      const had = pending.some((x) => x.hash === l.hash);
      if (l.phase === "sent" && !had) pending = addPending(pending, { address: l.address, hash: l.hash, side: kind, at: Date.now(), ...(l.plan ? { spent: l.plan.quote, fee: l.plan.fee, tokens: l.plan.tokens, ...(l.plan.nonce !== undefined ? { nonce: l.plan.nonce } : {}) } : {}) });
      else if ((l.phase === "done" || l.phase === "failed") && had) {
        if (l.phase === "done" && l.fill && (kind === "buy" || kind === "sell")) book = applyLanded(book, l.address, kind, l.fill.quote, l.fill.tokens);
        // a fund multicall's hash is shared by its wallets: forget it once every one of them has settled
        if (!ls.some((o) => o.hash === l.hash && (o.phase === "sent" || o.phase === "queued"))) pending = dropPending(pending, l.hash);
      }
    }
    return book === s.book && pending === s.pending ? s : { book, pending };
  });
  const resumed = useRef("");
  // "Check again": reconciles every remembered send from chain (receipt, then the wallet's nonce); never sends anything
  const [recheck, setRecheck] = useState(0);
  const checkAgain = () => { resumed.current = ""; setRecheck((x) => x + 1); };
  useEffect(() => {
    if (!sn || !token || !bkey || resumed.current === bkey || !store.pending.length) return;
    resumed.current = bkey;
    const list = store.pending;
    setLegs((m) => { const n = new Map(m); for (const pd of list) n.set(legKey(pd.address), { address: pd.address, phase: "sent", hash: pd.hash, note: "sent before the reload: checking its receipt" }); return n; });
    void Promise.all(list.map(async (pd) => {
      const r = await sn.checkSent({ hash: pd.hash, side: pd.side, token: token.address, owner: pd.address, quote: pd.spent, fee: pd.fee, tokens: pd.tokens, timeoutMs: 20_000, nonce: pd.nonce, at: pd.at }).catch(() => ({ state: "pending" as const, note: undefined, fill: undefined }));
      if (r.state === "pending") { setLegs((m) => { const n = new Map(m); n.set(legKey(pd.address), { address: pd.address, phase: "sent", hash: pd.hash, note: "status unknown: not confirmed yet. Check again in a moment" }); return n; }); return; }
      const phase: "done" | "failed" = r.state;
      saveStore((s) => (s.pending.some((x) => x.hash === pd.hash)
        ? { book: r.fill && (pd.side === "buy" || pd.side === "sell") ? applyLanded(s.book, pd.address, pd.side, r.fill.quote, r.fill.tokens) : s.book, pending: dropPending(s.pending, pd.hash) }
        : s));
      setLegs((m) => { const n = new Map(m); n.set(legKey(pd.address), { address: pd.address, phase, hash: pd.hash, ...(r.note ? { note: r.note } : {}) }); return n; });
    })).then(() => refresh());
  }, [sn, token, bkey, store.pending, recheck]); // eslint-disable-line react-hooks/exhaustive-deps
  // wallets with a send from before a reload still unconfirmed: they sit out new runs until its receipt is in (no second
  // transaction for one intent; the adapter also refuses a wallet already running in this tab)
  const pendingSet = useMemo(() => new Set(store.pending.map((x) => legKey(x.address))), [store.pending]);
  // one bulk action at a time, set before React re-renders (a double click lands before `busy` is visible)
  const bulkLock = useRef(false);
  const pnlFor = (a: string): bigint | null => { const b = balOf(a); return b?.ok && token ? pnlOf(rowOf(store.book, a), b.tokens, token.decimals, priceE18) : null; };
  const pnlTotal = wallets.reduce<bigint | null>((acc, w) => { const v = pnlFor(w.address); return v === null ? acc : (acc ?? 0n) + v; }, null);

  // ── review: a trade's whole cost, shown once every wallet is planned and dry-run, before anything is sent ──
  const [review, setReview] = useState<Review | null>(null);
  const reviewOpen = useRef(false);
  const confirmFor = (what: string, side: Side) => (cost: RunCost) => new Promise<boolean>((resolve) => {
    if (reviewOpen.current) { toast({ kind: "info", text: "Finish the open review first." }); resolve(false); return; }
    reviewOpen.current = true;
    setReview({ what, side, cost, done: (ok) => { reviewOpen.current = false; setReview(null); resolve(ok); } });
  });

  // ── results: a row's status comes from its last leg ──
  const onLegRaw = (ls: LegResult[]) => setLegs((m) => { const n = new Map(m); for (const l of ls) n.set(l.address.toLowerCase(), l); return n; });
  // "x of y wallets done" for the run in flight, from the legs' own states (done = landed or failed with its reason)
  const [prog, setProg] = useState<{ done: number; total: number; sent: number } | null>(null);
  const onLegFor = (kind: Pending["side"]) => (ls: LegResult[]) => {
    onLegRaw(ls); track(kind, ls);
    const live = ls.filter((l) => l.phase !== "skipped");
    setProg({ total: live.length, done: live.filter((l) => l.phase === "done" || l.phase === "failed").length, sent: live.filter((l) => l.phase === "sent").length });
  };
  const onLeg = onLegFor("fund");
  // measured phases of the last run (u30 e), one small line on the desk
  const [timing, setTiming] = useState<RunTiming | null>(null);
  const [gasRetry, setGasRetry] = useState<GasRetry | null>(null);
  const finish = (what: string, res: LegResult[], retry?: GasRetry["retry"]) => {
    const short = res.filter((l) => l.phase === "failed" && isGasShort(l.note)).map((l) => l.address);
    setGasRetry(short.length && retry ? { what, wallets: short, retry } : null);
    setLastRun({ what, legs: res });
    const t = tallyLegs(res);
    const why = firstFailure(res);
    toast({ kind: t.failed ? "err" : t.landed ? "ok" : "info", text: `${what}: ${t.landed} landed${t.failed ? ` · ${t.failed} failed` : ""}${t.skipped ? ` · ${t.skipped} sat out` : ""}${why ? `. ${why}` : ""}` });
  };

  if (!ad) return <p className="py-10 text-center text-[13px] text-mut">{adErr || "Loading…"}</p>;

  /** A wallet section (fund, trade, wallets, claims, tools); undefined for a market one (DeskChart draws those). */
  const walletSection = (id: SectionId): ReactNode => {
    const mineIds: readonly string[] = ["fund", "trade", "wallets", "claims", "tools"];
    if (!mineIds.includes(id)) return undefined;
    if (!token || !sn || !wallets.length) return null;
    switch (id) {
      case "fund":
        return (
          <DeskSection key={id} id="fund" title="Fund wallets" count={`${picked.length} selected`}>
            {/* (b) fund */}
            <FundCard bare sn={sn} token={token} wallets={wallets} picked={picked} balOf={balOf} owner={snOwner ?? null} referrer={referrer}
              mode={st.fundMode} setMode={(m) => put({ fundMode: m })} busy={busy} setBusy={setBusy} onLeg={onLeg}
              onDone={(res) => { finish("Fund", res); void refresh(); }} />
          </DeskSection>
        );
      case "trade":
        return (
          <DeskSection key={id} id="trade" title="Buy and sell" count={`${picked.length} selected`}>
            {/* (c) trade */}
            <TradeCard bare ad={ad} token={token} wallets={wallets} picked={picked} balOf={balOf} st={st} put={put} referrer={referrer}
              busy={busy} setBusy={setBusy} onLeg={onLegFor(st.side)} owner={snOwner ?? null} confirmFor={confirmFor} reviewing={!!review}
              onDone={(what, res, retry) => { finish(what, res, retry); void refresh(); }} rowPct={rowPctState} pending={pendingSet} bulkLock={bulkLock} onTiming={setTiming} />
            {!isCurve && st.side === "buy" && (
              <p className="mt-2 px-1 text-[11px] text-mut" data-desk-pro-gap>Bundle buys after a Pro launch can be bought ahead of: each wallet sends its own transaction after the launch, so other buyers can land first. Only a curve launch puts the bundle inside the launch transaction.</p>
            )}
          </DeskSection>
        );
      case "wallets":
        return (
          <DeskSection key={id} id="wallets" title="Wallets" count={`${picked.length} / ${wallets.length}`} resizable bodyClass="!px-0 !pb-2">
            {/* (d) wallets */}
            <WalletTable bare ad={ad} token={token} supply={supplyRaw} wallets={wallets} imported={impMeta} sel={sel} setSel={setSel} balOf={balOf} legs={legs} side={st.side} master={st.master} rowPct={rowPctState}
              referrer={referrer} slipBps={st.slipBps} busy={busy} onLegFor={onLegFor} onDone={(what, res) => { finish(what, res); void refresh(); }} pnlFor={pnlFor} confirmFor={confirmFor} reviewing={!!review}
              pending={pendingSet} keep={keepOf(st.keep)} />
          </DeskSection>
        );
      case "claims":
        return (
          <DeskSection key={id} id="claims" title="Fees & rewards">
            {/* (e) fees & rewards: what each desk wallet can claim, claimed with its own key (components/bundle/DeskClaims.tsx) */}
            <DeskClaims bare sn={sn} token={token} isCurve={isCurve} picked={picked.filter((w) => !pendingSet.has(legKey(w.address)))} owner={snOwner ?? null}
              busy={busy} setBusy={setBusy} bulkLock={bulkLock} onLeg={onLegFor("sweep")} onTiming={setTiming} finish={finish} refresh={refresh} />
          </DeskSection>
        );
      case "tools":
        return (
          <DeskSection key={id} id="tools" title="Wallet tools" meta="copy, export, collect, import, manage">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-mut [&>button]:min-h-11 sm:[&>button]:min-h-8">
                <button onClick={() => { void navigator.clipboard?.writeText(picked.map((w) => w.address).join("\n")).then(() => toast({ kind: "ok", text: `Copied ${picked.length} addresses.` })).catch(() => {}); }} className="rounded-lg px-2 hover:text-fg" data-desk-copy-addresses>Copy addresses</button>
                <button onClick={() => { const url = URL.createObjectURL(new Blob([["address", ...picked.map((w) => w.address)].join("\n")], { type: "text/csv" })); const a = document.createElement("a"); a.href = url; a.download = `bundle-starknet-addresses-${picked.length}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5_000); }} className="rounded-lg px-2 hover:text-fg">Addresses CSV</button>
                {STARKNET_TOOLS && <button onClick={() => { putMultisendPrefill(picked.map((w) => w.address)); router.push("/tools?tool=starknet"); }} className="rounded-lg px-2 text-acc hover:underline" data-desk-multisend>Send to these</button>}
                <button onClick={() => void exportEncrypted(wallets, token, toast)} className="rounded-lg px-2 hover:text-fg" title="Addresses and keys in a password-encrypted file only you hold">Export keys (encrypted)</button>
                {snOwner && <select value={collectWhat} onChange={(e) => setCollectWhat(e.target.value as "all" | "native" | "tokens")} disabled={!!busy} aria-label="What to collect" data-desk-collect-what
                  className="ml-auto min-h-11 rounded-lg border border-white/10 bg-transparent px-2 text-fg disabled:opacity-40 sm:min-h-8">
                  <option value="all">STRK + {token.symbol}</option><option value="native">STRK only</option><option value="tokens">{token.symbol} only</option>
                </select>}
                {snOwner && <button disabled={!!busy || !picked.length} onClick={async () => {
                  if (bulkLock.current) return;
                  bulkLock.current = true;
                  setBusy("sweep");
                  // Collect goes to the connected Starknet wallet only (the adapter refuses any other destination)
                  const collect = (ws: BundleWallet[]) => ad.sweep({ token: token.address, to: snOwner, what: collectWhat, wallets: ws.filter((w) => !pendingSet.has(legKey(w.address))), onLeg: onLegFor("sweep") });
                  try { finish("Collect", await collect(picked), collect); await refresh(); }
                  catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); bulkLock.current = false; }
                }} className="rounded-lg border border-white/10 px-3 py-1 hover:text-fg disabled:opacity-40">{busy === "sweep" ? "Collecting…" : `Collect ${picked.length} to my wallet`}</button>}
              </div>

              {otherSets.length > 0 && (
                <details className="rounded-xl border border-white/[0.07] p-3 text-[12px]" data-desk-other-sets>
                  <summary className="cursor-pointer font-semibold">Use wallets from another token ({otherSets.length})</summary>
                  <p className="mt-2 text-[11px] text-mut">Your desk wallets of another token, loaded here with the same keys (no export or import). The keys stay on this browser, sealed with your desk signature; nothing is sent to the server. Imported wallets are already on every token&apos;s desk.</p>
                  <ul className="mt-2 space-y-1">
                    {otherSets.map((o) => {
                      const sym = (mineQ.data?.tokens ?? []).find((t) => same(t.token, o.token))?.symbol;
                      return (
                        <li key={o.token} className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono">{sym ? `$${sym} · ` : ""}{short(o.token)} · {o.n} wallet{o.n === 1 ? "" : "s"}</span>
                          <button type="button" disabled={!!busy} onClick={() => void loadFrom(o.token)} className="min-h-11 rounded-md border border-white/10 px-2 text-acc disabled:opacity-40 sm:min-h-8">{busy === "import" ? "Loading…" : "Load here"}</button>
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
              <ImportCard imported={imp} busy={!!busy} explorer={(a) => ad.explorerAddress(a)} onImport={importNow} onForget={forgetNow} />

              <details className="glass p-4">
                <summary className="cursor-pointer font-semibold">Manage wallets (add, archive, restore)</summary>
                <div className="mt-3">
                  <BundleWalletManager
                    activeCount={wallets.length} max={ad.limits.maxWallets} selectedCount={sel.size} busy={!!busy} archived={archivedRows}
                    onAdd={(n) => void manage(() => addFresh(wset, n, ad.limits.maxWallets).set)}
                    onArchiveSelected={() => void manage(() => archive(wset, [...sel].map(idOfAddr).filter((x): x is WalletId => !!x)))}
                    onRestore={(ids) => void manage(() => restore(wset, ids, ad.limits.maxWallets).set)}
                    onRestoreNumber={(k) => void manage(() => restore(wset, [tid(k - 1)], ad.limits.maxWallets).set)}
                    onDefaults={(n) => void manage(() => defaultsSet(wset, n, ad.limits.maxWallets))}
                    onRefreshArchived={async () => { const { list } = await walletsFor(wset.archived); const r = await ad.readBalances(token.address, list.map((w) => w.address)).catch(() => null); if (r) setArchBal(r); }}
                    quoteSymbol="STRK" tokenSymbol={token.symbol}
                  />
                </div>
              </details>
            </div>
          </DeskSection>
        );
      default:
        return undefined;
    }
  };

  return (
    <div className="w-full space-y-3 text-[12px]" data-testid="sn-desk">
      {/* token (relative z-30: .glass makes each card its own stacking layer, so without it the sections below painted over the search results) */}
      <div className="glass relative z-30 space-y-2 p-3 sm:p-4">
        <div className="flex gap-2">
          <DeskTokenPicker value={input} onChange={setInput} onPick={pickToken} busy={tokBusy} recent={recent} deskTokens={deskTokens} featured={FEATURED_PICKS}
            onPin={(a) => saveRecent((l) => togglePinToken(l, a))} onRemove={(a) => saveRecent((l) => removeRecentToken(l, a))} />
          <button onClick={() => pickToken(input)} disabled={tokBusy || !input.trim()} className="btn btn-primary !min-h-11 px-4 text-[13px] disabled:opacity-40 sm:!min-h-9">{tokBusy ? "Reading…" : "Load"}</button>
        </div>
        {tokErr && <p className="text-[11px] text-down" role="alert" data-desk-token-error>{tokErr}</p>}
        {!token && !tokErr && !tokBusy && <p className="text-[11px] text-mut" data-desk-empty>Search by name or ticker, pick a recent token, or paste any contract: STARKPad curve launches, Pro launches on every locker, or any other token with an Ekubo or AVNU route.</p>}
        {!snOwner && !evmOwner && <div className="flex flex-wrap items-center gap-2 text-mut"><span>Connect your Starknet wallet: it unlocks your bundle wallets (one signature) and pays for funding.</span><StarknetConnect /></div>}
      </div>

      {/* the desk's places (components/bundle/DeskGrid.tsx): a full-width band on top, two columns from 1400 px (left then
          right below that), a full-width band at the bottom; every section can be dragged or moved (its Move menu) to any
          of them. The summary, run progress and errors head the left column. */}
      {token && (
        <DeskChart token={token.address} symbol={token.symbol} wallets={wallets.map((w) => w.address)}>
          {(market) => <DeskGrid wide render={(id) => walletSection(id) ?? market(id)} head={<>
      {token && !wallets.length && (
        <div className="glass flex flex-col items-center gap-3 p-6 text-center" data-desk-unlock>
          <p className="text-sm font-semibold">No wallets loaded for ${token.symbol}</p>
          <p className="max-w-md text-mut">Your bundle wallets come from one signature with your wallet: the same wallets come back on any device.</p>
          <div className="flex items-center gap-2">
            <input type="number" min={1} max={ad.limits.maxWallets} value={count} onChange={(e) => setCount(+e.target.value || 1)} onFocus={selectOnFocus} inputMode="numeric" aria-label="How many wallets" className="min-h-11 w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-2 text-right font-mono text-[16px] text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40" />
            <button onClick={() => void unlock()} disabled={!!busy || (!snOwner && !evmOwner)} className="btn btn-primary !min-h-11 px-5 text-[13px] disabled:opacity-40">
              {busy === "unlock" ? "Sign in your wallet…" : wset.active.length ? `Unlock my ${wset.active.length} wallets` : hasStoredImports ? "Unlock my imported wallets" : `Create ${Math.max(1, Math.min(ad.limits.maxWallets, count))} wallets`}
            </button>
          </div>
          {!snOwner && !evmOwner && <p className="text-[11px] text-mut">Connect your wallet above first: the desk wallets come from its signature.</p>}
          {(snOwner || evmOwner) && <div className="w-full max-w-xl text-left"><ImportCard imported={imp} busy={!!busy} explorer={(a) => ad.explorerAddress(a)} onImport={importNow} onForget={forgetNow} open /></div>}
        </div>
      )}

      {token && wallets.length > 0 && sn && (
        <>
          {/* (a) summary */}
          <div className="glass flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-desk-summary>
            <span className="font-display text-sm font-bold">${token.symbol}</span>
            <span className="text-mut">{wallets.length} wallets · <b className="text-fg">{picked.length}</b> selected</span>
            <span className="font-mono">{fmt(totals.q, 18)} STRK · {fmt(totals.t, token.decimals)} ${token.symbol}</span>
            <span className="text-mut" data-desk-contract title="The contract this token launched on">{facts ? (facts.launcher === "external" ? "Not a STARKPad launch" : facts.contract) : "-"}</span>
            <span className="font-mono" data-desk-pnl title="P&L in STRK of the trades this desk landed on this browser: received + value now - spent (bundle fee included, gas not)">
              P&L <b className={pnlTotal === null ? "text-mut" : pnlTotal >= 0n ? "text-up" : "text-down"}>{pnlTotal === null ? "-" : `${pnlTotal >= 0n ? "+" : "-"}${fmt(pnlTotal >= 0n ? pnlTotal : -pnlTotal, 18)} STRK`}</b>
            </span>
            {picked.length !== wallets.length && <span className="font-mono text-mut">selection: {fmt(selTotals.q, 18)} STRK · {fmt(selTotals.t, token.decimals)}</span>}
            <button onClick={() => void refresh()} disabled={!!busy} className="ml-auto min-h-11 rounded-lg border border-white/10 px-3 py-1 text-mut hover:text-fg disabled:opacity-40 sm:min-h-8">Refresh</button>
          </div>

          {notes.length > 0 && (
            <ul className="glass space-y-1 px-4 py-3 text-[11.5px] leading-snug" aria-label="What this token's contracts allow" data-desk-notes>
              {notes.map((n) => <li key={n.text} className={n.level === "block" ? "text-down" : n.level === "limit" ? "text-warn" : "text-mut"}>{n.text}</li>)}
            </ul>
          )}

          {review && <ReviewPanel r={review} symbol={token.symbol} decimals={token.decimals} tok={tokenView} />}

          {/* what a run is doing, always above the sections (they can be collapsed or moved) */}
          {(prog || store.pending.length > 0) && (
            <div className="glass flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-[12px]" data-desk-progress aria-live="polite">
              {prog && prog.total > 0 && <span className="font-mono">{prog.done} of {prog.total} wallet{prog.total === 1 ? "" : "s"} done{prog.sent ? ` · ${prog.sent} confirming` : ""}</span>}
              {store.pending.length > 0 && <>
                <span className="text-mut">{store.pending.length} send{store.pending.length === 1 ? "" : "s"} not confirmed yet: {store.pending.length === 1 ? "that wallet sits" : "those wallets sit"} out until checked (nothing is sent again)</span>
                <button type="button" onClick={checkAgain} disabled={!!busy} className="min-h-11 text-acc hover:underline disabled:opacity-40 sm:min-h-0">Check again</button>
              </>}
            </div>
          )}

          {timing && <p className="px-1 font-mono text-[11px] text-mut" data-desk-timing-line>{timingLine(timing)}</p>}

          {gasRetry && snOwner && (
            <div className="glass flex flex-wrap items-center gap-x-3 gap-y-2 p-3 text-[12px]" data-desk-gas-topup>
              <span>{gasRetry.wallets.length} wallet{gasRetry.wallets.length === 1 ? " couldn't" : "s couldn't"} pay {gasRetry.wallets.length === 1 ? "its" : "their"} gas for {gasRetry.what}.</span>
              <button type="button" disabled={!!busy} onClick={() => void topUpAndRetry(gasRetry)} className="btn !min-h-11 px-3 text-[12px] font-bold disabled:opacity-40">
                {busy === "topup" ? "Topping up…" : `Top up gas from my wallet (${strkText(topUpTotal(gasRetry))} STRK) and ${gasRetry.what.toLowerCase()} again`}
              </button>
              <button type="button" onClick={() => setGasRetry(null)} className="min-h-11 text-mut hover:text-fg">Dismiss</button>
            </div>
          )}

          {lastRun && lastRun.legs.some((l) => l.phase === "failed") && (
            <div className="glass space-y-1 p-3" role="alert">
              <p className="font-semibold text-down">{lastRun.what}: {lastRun.legs.filter((l) => l.phase === "failed").length} failed</p>
              <ul className="space-y-0.5 font-mono text-[11px]">{lastRun.legs.filter((l) => l.phase === "failed").map((l) => <li key={l.address}>{short(l.address)} · {l.note ?? "failed"}</li>)}</ul>
            </div>
          )}

        </>
      )}
          </>} />}
        </DeskChart>
      )}
    </div>
  );
}

// per-row slider overrides live in a tiny module-level store so the Trade card (Go) and the table (sliders) share them
// without threading another state pair through the page
type RowPct = { get: (a: string) => number | undefined; set: (a: string, v: number | undefined) => void; clear: () => void; useVersion: () => number };
const rowPctState: RowPct = (() => {
  const m = new Map<string, number>();
  const subs = new Set<() => void>();
  const ping = () => subs.forEach((f) => f());
  return {
    get: (a) => m.get(a.toLowerCase()),
    set: (a, v) => { if (v === undefined) m.delete(a.toLowerCase()); else m.set(a.toLowerCase(), v); ping(); },
    clear: () => { m.clear(); ping(); },
    useVersion: () => { const [v, setV] = useState(0); useEffect(() => { const f = () => setV((x) => x + 1); subs.add(f); return () => { subs.delete(f); }; }, []); return v; },
  };
})();

/** The first failed leg's reason (already a plain sentence from the adapter), for the run's toast and its error log. */
function firstFailure(res: LegResult[]): string {
  const f = res.find((l) => l.phase === "failed" && l.note);
  return f?.note ? f.note.charAt(0).toUpperCase() + f.note.slice(1) : "";
}

/** A wallet's slider value (its override, else the master) and what it means in raw units for this side. */
function rowAmount(side: Side, pct: number, b: WalletBalances | undefined, keep: bigint = BUY_RESERVE): bigint {
  if (!b?.ok) return 0n;
  if (side === "sell") return pct >= 100 ? b.tokens : (b.tokens * BigInt(pct)) / 100n;
  const room = b.quote > keep ? b.quote - keep : 0n;
  return pct >= 100 ? room : (room * BigInt(pct)) / 100n;
}

function FundCard(p: {
  bare?: boolean; sn: typeof import("@/lib/client/bundle/starknetAdapter"); token: Asset; wallets: BundleWallet[]; picked: BundleWallet[]; balOf: (a: string) => WalletBalances | undefined;
  owner: string | null; referrer: string | null; mode: FundMode; setMode: (m: FundMode) => void; busy: string; setBusy: (s: string) => void;
  onLeg: (l: LegResult[]) => void; onDone: (res: LegResult[]) => void;
}) {
  const toast = useToast();
  const { sn, token, picked, owner } = p;
  const assets = useMemo(() => [...QUICK_ASSETS, ...(QUICK_ASSETS.some((a) => same(a.address, token.address)) ? [] : [token])], [token]);
  const [asset, setAsset] = useState<Asset>(QUICK_ASSETS[0] ?? { address: STRK.address, symbol: "STRK", decimals: 18 });
  const [custom, setCustom] = useState(""), [customErr, setCustomErr] = useState("");
  const [source, setSource] = useState<string>("owner");
  const [amount, setAmount] = useState(""), [rMin, setRMin] = useState(""), [rMax, setRMax] = useState(""), [pct, setPct] = useState(50);
  const [srcBal, setSrcBal] = useState<bigint | null>(null);
  const [net, setNet] = useState<{ fee: bigint | null; error?: string } | null>(null);
  const isStrk = same(asset.address, STRK.address);
  const srcWallet = source === "owner" ? null : p.wallets.find((w) => w.address === source) ?? null;
  const srcAddr = srcWallet?.address ?? owner;
  const targets = picked.filter((w) => !srcWallet || w.address !== srcWallet.address);
  const n = BigInt(targets.length);

  useEffect(() => {
    setSrcBal(null);
    if (!srcAddr) return;
    let dead = false;
    sn.assetBalance(asset.address, srcAddr).then((b) => { if (!dead) setSrcBal(b); }, () => { if (!dead) setSrcBal(null); });
    return () => { dead = true; };
  }, [sn, asset.address, srcAddr, p.busy]);

  // what the source can give: its balance minus the 0.5% fee, minus 0.5 STRK for its own gas when sending STRK
  const avail = srcBal === null ? null : (() => { const room = isStrk ? (srcBal > RESERVE ? srcBal - RESERVE : 0n) : srcBal; return (room * 10_000n) / (10_000n + FUND_FEE_BPS); })();
  const each: { lo: bigint; hi: bigint } = (() => {
    if (!n) return { lo: 0n, hi: 0n };
    if (p.mode === "each") { const v = toUnits(amount, asset.decimals); return { lo: v, hi: v }; }
    if (p.mode === "total") { const v = toUnits(amount, asset.decimals) / n; return { lo: v, hi: v }; }
    if (p.mode === "random") return { lo: toUnits(rMin, asset.decimals), hi: toUnits(rMax, asset.decimals) };
    const v = avail === null ? 0n : (avail * BigInt(pct)) / 100n / n; return { lo: v, hi: v };
  })();
  const sumHi = each.hi * n, feeHi = (sumHi * FUND_FEE_BPS) / 10_000n;
  const legsFor = (): { to: string; amount: bigint }[] => targets.map((w) => ({ to: w.address, amount: p.mode === "random" ? between(rMin, rMax, asset.decimals) : each.lo }));

  // the network fee, simulated without a signature (debounced)
  useEffect(() => {
    setNet(null);
    if (!srcAddr || !n || each.hi <= 0n || (avail !== null && sumHi > avail)) return;
    const t = setTimeout(() => {
      void sn.estimateFund(srcWallet ? { kind: "wallet", wallet: srcWallet } : { kind: "owner" }, asset.address, targets.map((w) => ({ to: w.address, amount: each.hi })), p.referrer).then(setNet);
    }, 600);
    return () => clearTimeout(t);
  }, [sn, srcAddr, asset.address, each.hi, n, avail, sumHi, p.referrer]); // eslint-disable-line react-hooks/exhaustive-deps

  const reason = !owner && !srcWallet ? "Connect your Starknet wallet"
    : !n ? "Check the wallets to fund"
    : each.hi <= 0n ? "Enter an amount"
    : p.mode === "random" && each.lo > each.hi ? "The minimum is above the maximum"
    : avail !== null && sumHi > avail ? `Not enough ${asset.symbol} in the source${isStrk ? " (it keeps 0.5 STRK for gas)" : ""}`
    : net?.error ? net.error
    : "";

  async function fund() {
    if (reason || p.busy) return;
    p.setBusy("fund");
    try {
      const res = await sn.fundAsset({ asset: asset.address, source: srcWallet ? { kind: "wallet", wallet: srcWallet } : { kind: "owner" }, legs: legsFor(), referrer: p.referrer, onLeg: p.onLeg, own: targets });
      p.onDone(res);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { p.setBusy(""); }
  }
  const max = () => {
    if (avail === null || !n) return;
    setAmount(formatUnits(p.mode === "each" ? avail / n : avail, asset.decimals));
  };
  const tab = (on: boolean) => `rounded-lg px-3 py-1.5 font-semibold ${on ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`;

  return (
    <div className={p.bare ? "space-y-3" : "glass space-y-3 p-4"} data-desk-fund>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!p.bare && <p className="font-display text-sm font-bold">Fund wallets</p>}
        <span className="text-mut">{targets.length} selected{srcWallet ? " (the source wallet is left out)" : ""}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Asset">
        {assets.map((a) => (
          <button key={a.address} type="button" role="radio" aria-checked={same(asset.address, a.address)} onClick={() => { setAsset(a); setAmount(""); }}
            className={`min-h-11 rounded-lg border px-3 font-semibold sm:min-h-[34px] ${same(asset.address, a.address) ? "border-acc/60 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{same(a.address, token.address) ? `$${a.symbol}` : a.symbol}</button>
        ))}
        <input value={custom} onChange={(e) => setCustom(e.target.value.trim())} onFocus={selectOnFocus} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="any token address" aria-label="Any token address"
          onBlur={async () => {
            setCustomErr(""); if (!custom) return;
            try { const t = snFelt(custom); const meta = await readMeta(t); if (meta) { setAsset(meta); setAmount(""); } else setCustomErr("Not a token STARKPad can read."); }
            catch { setCustomErr("That isn't a Starknet address."); }
          }}
          className="min-h-11 min-w-[10rem] flex-1 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-[16px] text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-[34px] sm:text-[11px]" />
        {customErr && <span className="w-full text-[11px] text-down">{customErr}</span>}
      </div>
      <label className="flex flex-wrap items-center gap-2 text-mut">From
        <select value={source} onChange={(e) => setSource(e.target.value)} className="min-h-11 max-w-full rounded-lg border sm:min-h-0 border-white/10 bg-black/30 px-2 py-1.5 text-fg outline-none" aria-label="Fund from">
          <option value="owner">My wallet{owner ? ` (${short(owner)})` : ""}</option>
          {p.wallets.map((w, i) => <option key={w.address} value={w.address}>Desk wallet #{i + 1} ({short(w.address)})</option>)}
        </select>
        <span className="font-mono">{srcBal === null ? "-" : `${fmt(srcBal, asset.decimals)} ${asset.symbol}`}</span>
      </label>
      <div className="flex flex-wrap gap-1 rounded-xl border border-white/[0.07] p-1" role="tablist" aria-label="Amount">
        {([["each", "Same each"], ["total", "Split a total"], ["random", "Random range"], ["pct", "% of my balance"]] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={p.mode === k} onClick={() => p.setMode(k)} className={tab(p.mode === k)}>{l}</button>
        ))}
      </div>
      {(p.mode === "each" || p.mode === "total") && (
        <div className="flex items-center gap-2">
          <input value={amount} onChange={(e) => setAmount(typedAmount(e.target.value, amount))} onFocus={selectOnFocus} inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder="0.0" aria-label={p.mode === "each" ? "Amount each" : "Total amount"}
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-right font-mono text-base text-fg outline-none focus:border-acc/50" />
          <span className="text-mut">{asset.symbol}{p.mode === "each" ? " each" : " in all"}</span>
          <button type="button" onClick={max} disabled={avail === null || !n} className="min-h-11 rounded-lg border border-white/10 px-3 py-2 font-semibold text-acc disabled:opacity-40">Max</button>
        </div>
      )}
      {p.mode === "random" && (
        <div className="flex items-center gap-2">
          <input value={rMin} onChange={(e) => setRMin(typedAmount(e.target.value, rMin))} onFocus={selectOnFocus} inputMode="decimal" enterKeyHint="next" autoComplete="off" placeholder="min" aria-label="Random minimum" className="min-h-11 w-28 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-right font-mono text-[16px] text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:text-[12px]" />
          <span className="text-mut">to</span>
          <input value={rMax} onChange={(e) => setRMax(typedAmount(e.target.value, rMax))} onFocus={selectOnFocus} inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder="max" aria-label="Random maximum" className="min-h-11 w-28 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-right font-mono text-[16px] text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:text-[12px]" />
          <span className="text-mut">{asset.symbol} each</span>
        </div>
      )}
      {p.mode === "pct" && (
        <div className="flex items-center gap-3">
          <input type="range" min={1} max={100} value={pct} onChange={(e) => setPct(+e.target.value)} className="flex-1 accent-[var(--acc,#EC796B)]" aria-label="Percent of the source balance" />
          <span className="w-12 text-right font-mono">{pct}%</span>
        </div>
      )}
      {each.hi > 0n && n ? (
        <p className="font-mono text-[12px]" data-fund-result>
          {`≈ ${p.mode === "random" ? `${fmt(each.lo, asset.decimals)}-${fmt(each.hi, asset.decimals)}` : fmt(each.lo, asset.decimals)} ${asset.symbol} to each of ${targets.length} selected`}
        </p>
      ) : null}
      <p className="text-[11px] text-mut" data-fee-preview="fund">
        Fee 0.5% = {sumHi > 0n ? `${p.mode === "random" ? "up to " : ""}${fmt(feeHi, asset.decimals)} ${asset.symbol}` : "-"}{p.referrer ? ` (20% of it to your referrer ${short(p.referrer)})` : ""} · network ≈ {net?.fee != null ? `${fmt(net.fee, 18)} STRK` : "-"}
      </p>
      <button type="button" onClick={() => void fund()} disabled={!!reason || !!p.busy} className="btn btn-primary !min-h-11 w-full text-[14px] disabled:opacity-40">
        {p.busy === "fund" ? "Confirm in your wallet…" : reason || `Fund ${targets.length} wallet${targets.length === 1 ? "" : "s"}`}
      </button>
    </div>
  );
}

function TradeCard(p: {
  bare?: boolean; ad: BundleAdapter; token: Asset; wallets: BundleWallet[]; picked: BundleWallet[]; balOf: (a: string) => WalletBalances | undefined;
  st: Settings; put: (s: Partial<Settings>) => void; referrer: string | null; busy: string; setBusy: (s: string) => void;
  onLeg: (l: LegResult[]) => void; onDone: (what: string, res: LegResult[], retry?: (ws: BundleWallet[]) => Promise<LegResult[]>) => void; rowPct: RowPct; owner: string | null;
  confirmFor: (what: string, side: Side) => (c: RunCost) => Promise<boolean>; reviewing: boolean;
  pending: Set<string>; bulkLock: { current: boolean }; onTiming: (t: RunTiming) => void;
}) {
  const toast = useToast();
  const { st, token } = p;
  p.rowPct.useVersion();
  const keep = keepOf(st.keep);
  const dec = st.side === "buy" ? 18 : token.decimals;
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 2 ** 31));
  // each checked wallet's amount, exactly what is previewed and sent: % (the master, or the row's own slider), the same
  // amount each, a total split evenly, or a random amount between min and max (drawn once, re-rolled on request).
  // A wallet with a send still confirming from before a reload sits out.
  const base = st.mode === "pct"
    ? p.picked.map((w) => ({ wallet: w, amount: rowAmount(st.side, p.rowPct.get(w.address) ?? st.master, p.balOf(w.address), keep) }))
    : legAmounts({ side: st.side, mode: st.mode, wallets: p.picked.map((w) => ({ address: w.address, bal: p.balOf(w.address) })), keep, pctOf: () => st.master, each: toUnits(st.each, dec), total: toUnits(st.total, dec), min: toUnits(st.rMin, dec), max: toUnits(st.rMax, dec), seed })
      .map((l, k) => ({ wallet: p.picked[k], amount: l.amount }));
  const legsIn = base.filter((l) => l.amount > 0n && !p.pending.has(legKey(l.wallet.address)))
    .map((l) => ({ ...l, all: st.side === "sell" && st.mode === "pct" && (p.rowPct.get(l.wallet.address) ?? st.master) >= 100 }));
  const tot = legTotals(legsIn.map((l) => ({ address: l.wallet.address, amount: l.amount, all: l.all })));
  const total = tot.total;
  const sitOut = p.picked.length - legsIn.length;
  const feeBps = p.wallets.length > 0 ? SN_DESK_BUNDLE_FEE_BPS : 0;
  const reason = !p.picked.length ? "Check the wallets to trade"
    : st.mode === "random" && toUnits(st.rMin, dec) > toUnits(st.rMax, dec) ? "The minimum is above the maximum"
    : !legsIn.length ? (st.side === "buy" ? `Fund the checked wallets first: each keeps ${strkText(BUY_RESERVE)} STRK for gas` : `No checked wallet holds $${token.symbol}`)
    : "";
  async function go() {
    if (reason || p.busy || p.bulkLock.current) return;
    p.bulkLock.current = true;
    p.setBusy("trade");
    const what = st.side === "buy" ? "Buy" : "Sell";
    // Large runs go in batches (owner 2026-12-12: 50 wallets land, 100 planned for over a minute and every wallet sat
    // out on stale prices). Each batch is planned on fresh prices and has its own review; a cancelled or wholly unsent
    // batch stops the rest. One result for the whole run.
    const parts = runBatches(legsIn, RUN_BATCH);
    const all: LegResult[] = [];
    try {
      for (let k = 0; k < parts.length; k++) {
        const label = parts.length > 1 ? `${what} (batch ${k + 1} of ${parts.length})` : what;
        const res = await p.ad.trade({ token: token.address, side: st.side, legs: parts[k], feeBps, referrer: p.referrer, slipBps: st.slipBps, onLeg: p.onLeg, confirm: p.confirmFor(label, st.side), keepQuote: keep, onTiming: p.onTiming, ...(st.staggerS > 0 ? { staggerMs: st.staggerS * 1000 } : {}) });
        all.push(...res);
        if (k < parts.length - 1 && !res.some((r) => r.phase === "done")) { toast({ kind: "info", text: `Batch ${k + 1} sent nothing, so the remaining ${parts.length - k - 1} batch${parts.length - k - 1 === 1 ? " was" : "es were"} not started.` }); break; }
      }
      p.onDone(what, all, again(what));
    }
    catch (e) { if (all.length) p.onDone(what, all, again(what)); toast({ kind: "err", text: walletError(e) }); } finally { p.setBusy(""); p.bulkLock.current = false; }
  }
  // the same run again for some of its wallets (after a gas top-up): their own amounts, reviewed again
  const again = (what: string) => (ws: BundleWallet[]) => {
    const mine = legsIn.filter((l) => ws.some((w) => same(w.address, l.wallet.address)));
    return p.ad.trade({ token: token.address, side: st.side, legs: mine, feeBps, referrer: p.referrer, slipBps: st.slipBps, onLeg: p.onLeg, confirm: p.confirmFor(what, st.side), keepQuote: keep, onTiming: p.onTiming });
  };

  // ── staged "Sell all" (u30 c): every checked wallet's whole balance in N parts a few blocks apart; the expected STRK
  //    first (on-chain quotes of the pool), refused when the pool can't pay; a live progress line ──
  const [stageN, setStageN] = useState(3);
  const [stage, setStage] = useState<string>("");
  async function sellStaged() {
    if (p.busy || p.bulkLock.current) return;
    const sn = await import("@/lib/client/bundle/starknetAdapter");
    const ws = p.picked.filter((w) => !p.pending.has(legKey(w.address)) && (p.balOf(w.address)?.tokens ?? 0n) > 0n);
    if (!ws.length) { toast({ kind: "err", text: `No checked wallet holds $${token.symbol}` }); return; }
    p.bulkLock.current = true;
    p.setBusy("trade");
    try {
      setStage("Pricing the whole sale…");
      const pv = await sn.sellPreview({ token: token.address, wallets: ws.map((w) => w.address), feeBps }).catch(() => null);
      if (pv?.empty) { setStage(""); toast({ kind: "err", text: "The pool has no STRK left to sell into. Nothing was sent." }); return; }
      if (pv && !pv.canPay) { setStage(""); toast({ kind: "err", text: `The pool's STRK side can't pay for all ${fmt(pv.tokens, token.decimals)} $${token.symbol}, even in parts. Sell less. Nothing was sent.` }); return; }
      const head = pv ? `Sell all ${fmt(pv.tokens, token.decimals)} $${token.symbol} (${token.address.slice(0, 6)}…${token.address.slice(-4)}) from ${ws.length} wallet${ws.length === 1 ? "" : "s"} in ${stageN} parts, a few blocks apart.\n\nExpected ≈ ${fmt(pv.expected, 18)} STRK in all after fees at today's pool (parts sold later can get less if others sell meanwhile).` : `Sell all $${token.symbol} from ${ws.length} wallets in ${stageN} parts. Each part is priced on chain when it runs.`;
      // owner 2026-12-19 ("the bundler tx needs to go directly without re-confirming from my side"): no Continue? box;
      // the summary shows on the stage line while the first part goes out (the pool checks above still refuse)
      setStage(head.split("\n")[0]);
      const r = await sn.stagedSell({ token: token.address, wallets: ws, parts: stageN, feeBps, referrer: p.referrer, slipBps: st.slipBps, gapMs: 6_000, onLeg: p.onLeg, onTiming: p.onTiming,
        onProgress: (g) => setStage(`Part ${g.part} of ${g.parts}${g.waiting ? " done, next in a few blocks" : ""} · ${g.sold} wallet${g.sold === 1 ? "" : "s"} sold${g.failed ? ` · ${g.failed} failed` : ""} · ≈ ${fmt(g.received, 18)} STRK received`) });
      setStage(`${r.stopped ? `Stopped after part ${r.partsDone}: ${r.stopped}` : `Sold in ${r.partsDone} part${r.partsDone === 1 ? "" : "s"}`} · ≈ ${fmt(r.received, 18)} STRK received${pv ? ` (expected ≈ ${fmt(pv.expected, 18)})` : ""}`);
      p.onDone(`Sell all in ${stageN} parts`, r.legs);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { p.setBusy(""); p.bulkLock.current = false; }
  }
  // presets: settings only, on this browser
  const [presets, setPresets] = useState<Preset[]>([]);
  useEffect(() => { try { setPresets(parsePresets(localStorage.getItem(PRESET_KEY))); } catch { setPresets([]); } }, []);
  const storePresets = (l: Preset[]) => { setPresets(l); try { localStorage.setItem(PRESET_KEY, serializePresets(l)); } catch { /* private window */ } };
  const savePresetNow = () => {
    const name = window.prompt("Name this preset (settings only: no wallets, no keys).")?.trim();
    if (!name) return;
    storePresets(savePreset(presets, { name, side: st.side, mode: st.mode, pct: st.master, each: st.each, total: st.total, min: st.rMin, max: st.rMax, slipBps: st.slipBps, keep: st.keep, staggerS: st.staggerS }));
  };
  const applyPreset = (name: string) => {
    const x = presets.find((q) => q.name === name);
    if (x) p.put({ side: x.side, mode: x.mode, master: x.pct, each: x.each, total: x.total, rMin: x.min, rMax: x.max, slipBps: x.slipBps, keep: x.keep, staggerS: x.staggerS });
  };
  // typed amounts keep a decimal comma ("0,5" = 0.5); a paste reads "1,000" as 1000 (lib/starknet/deskInput.ts typedAmount)
  const num = (v: string, prev: string) => typedAmount(v, prev);
  const field = "min-h-11 min-w-0 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-right font-mono text-[16px] text-fg outline-none focus:border-acc/50 focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-0 sm:text-[12px]";
  const unit = st.side === "buy" ? "STRK" : `$${token.symbol}`;
  const sideBtn = (s: Side) => `flex-1 rounded-lg py-2 font-bold ${st.side === s ? (s === "buy" ? "bg-up/20 text-up" : "bg-down/20 text-down") : "text-mut hover:text-fg"}`;
  const tab = (on: boolean) => `rounded-lg px-3 py-1.5 font-semibold ${on ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`;
  return (
    <div className={p.bare ? "space-y-3" : "glass space-y-3 p-4"} data-desk-trade>
      <div className="flex gap-1 rounded-xl border border-white/[0.07] p-1" role="tablist" aria-label="Side">
        <button type="button" role="tab" aria-selected={st.side === "buy"} onClick={() => p.put({ side: "buy" })} className={sideBtn("buy")}>Buy</button>
        <button type="button" role="tab" aria-selected={st.side === "sell"} onClick={() => p.put({ side: "sell" })} className={sideBtn("sell")}>Sell</button>
      </div>
      <div className="flex flex-wrap gap-1 rounded-xl border border-white/[0.07] p-1" role="tablist" aria-label="Amount per wallet" data-desk-mode>
        {([["pct", st.side === "buy" ? "% of each STRK" : "% of each wallet"], ["each", "Same each"], ["split", "Split a total"], ["random", "Random range"]] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={st.mode === k} onClick={() => p.put({ mode: k })} className={tab(st.mode === k)}>{l}</button>
        ))}
      </div>
      {st.mode === "pct" && <>
        <div className="flex items-center gap-3">
          <span className="w-24 shrink-0 text-mut sm:w-28">{st.side === "buy" ? "Of each STRK" : `Of each $${token.symbol}`}</span>
          <input type="range" min={0} max={100} step={1} value={st.master} onChange={(e) => p.put({ master: +e.target.value })} className="flex-1 accent-[var(--acc,#EC796B)]" aria-label="Master slider" />
          <input type="number" min={0} max={100} value={st.master} onChange={(e) => p.put({ master: Math.max(0, Math.min(100, Math.round(+e.target.value || 0))) })} onFocus={selectOnFocus} inputMode="numeric" enterKeyHint="done" aria-label="Percent" className="min-h-11 w-16 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-[16px] text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-0 sm:text-[12px]" />
          <button type="button" onClick={() => p.rowPct.clear()} className="shrink-0 whitespace-nowrap text-[11px] text-acc hover:underline" title="Every checked row back to the master value">reset rows</button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]" role="group" aria-label="Quick amount" data-desk-quick>
          {[25, 50, 75, 100].map((v) => (
            <button key={v} type="button" onClick={() => p.put({ master: v })} aria-pressed={st.master === v}
              className={`min-h-11 rounded-md border px-2.5 font-semibold sm:min-h-[30px] transition motion-reduce:transition-none ${st.master === v ? "border-acc/50 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>
              {v === 100 && st.side === "sell" ? "All" : `${v}%`}
            </button>
          ))}
          <span className="text-mut">{st.side === "sell" ? "of each wallet's tokens (All = its exact balance on chain)" : "of each wallet's STRK above its gas"}</span>
        </div>
      </>}
      {(st.mode === "each" || st.mode === "split") && (
        <div className="flex items-center gap-2">
          <input value={st.mode === "each" ? st.each : st.total} onChange={(e) => p.put(st.mode === "each" ? { each: num(e.target.value, st.each) } : { total: num(e.target.value, st.total) })} onFocus={selectOnFocus} inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder="0.0"
            aria-label={st.mode === "each" ? "Amount each" : "Total amount"} className={`flex-1 text-base ${field}`} />
          <span className="text-mut">{unit}{st.mode === "each" ? " each" : " in all, split evenly"}</span>
        </div>
      )}
      {st.mode === "random" && (
        <div className="flex flex-wrap items-center gap-2">
          <input value={st.rMin} onChange={(e) => p.put({ rMin: num(e.target.value, st.rMin) })} onFocus={selectOnFocus} enterKeyHint="next" autoComplete="off" inputMode="decimal" placeholder="min" aria-label="Random minimum" className={`w-28 ${field}`} />
          <span className="text-mut">to</span>
          <input value={st.rMax} onChange={(e) => p.put({ rMax: num(e.target.value, st.rMax) })} onFocus={selectOnFocus} enterKeyHint="done" autoComplete="off" inputMode="decimal" placeholder="max" aria-label="Random maximum" className={`w-28 ${field}`} />
          <span className="text-mut">{unit} each</span>
          <button type="button" onClick={() => setSeed(Math.floor(Math.random() * 2 ** 31))} className="rounded-md border border-white/10 px-2 py-1 text-[11px] text-acc" title="Draw new random amounts (the preview shows exactly what is sent)">Re-roll</button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut">
        <span>Slippage</span>
        {[100, 300, 500, 1000].map((b) => <button key={b} type="button" onClick={() => p.put({ slipBps: b })} aria-pressed={st.slipBps === b} className={`min-h-11 rounded-md border px-2.5 py-0.5 sm:min-h-7 ${st.slipBps === b ? "border-acc/40 text-acc" : "border-white/10"}`}>{b / 100}%</button>)}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-mut" data-desk-timing>
        {st.side === "buy" && (
          <label className="flex items-center gap-2" title={`Each buying wallet keeps this much STRK for its later sell's gas (at least ${strkText(BUY_RESERVE)})`}>Keep for gas
            <input value={st.keep} onChange={(e) => p.put({ keep: num(e.target.value, st.keep) })} onFocus={selectOnFocus} inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder={strkText(BUY_RESERVE)} aria-label="STRK kept for gas per wallet" className="min-h-11 w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-[16px] text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-0 sm:text-[12px]" />
            <span>STRK each</span>
          </label>
        )}
        <span className="flex items-center gap-1.5" role="radiogroup" aria-label="Send timing">
          <button type="button" role="radio" aria-checked={st.staggerS === 0} onClick={() => p.put({ staggerS: 0 })} className={`rounded-md border px-2 py-0.5 ${st.staggerS === 0 ? "border-acc/40 text-acc" : "border-white/10"}`}>All at once</button>
          <button type="button" role="radio" aria-checked={st.staggerS > 0} onClick={() => p.put({ staggerS: st.staggerS > 0 ? st.staggerS : 3 })} className={`rounded-md border px-2 py-0.5 ${st.staggerS > 0 ? "border-acc/40 text-acc" : "border-white/10"}`}>One by one</button>
          {st.staggerS > 0 && <><input type="number" min={1} max={60} value={st.staggerS} onChange={(e) => p.put({ staggerS: Math.max(1, Math.min(60, Math.round(+e.target.value || 1))) })} onFocus={selectOnFocus} inputMode="numeric" aria-label="Seconds between wallets" className="min-h-11 w-14 rounded-lg sm:min-h-0 border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" /><span>s apart</span></>}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut" data-desk-presets>
        <span>Presets</span>
        <select value="" onChange={(e) => applyPreset(e.target.value)} aria-label="Apply a preset" className="rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-fg outline-none">
          <option value="">{presets.length ? "Apply…" : "none saved"}</option>
          {presets.map((x) => <option key={x.name} value={x.name}>{x.name}</option>)}
        </select>
        <button type="button" onClick={savePresetNow} className="text-acc hover:underline">Save current</button>
        {presets.length > 0 && <button type="button" onClick={() => { const n = window.prompt(`Delete which preset? (${presets.map((x) => x.name).join(", ")})`)?.trim(); if (n) storePresets(presets.filter((x) => x.name !== n)); }} className="hover:text-fg">Delete…</button>}
      </div>
      {legsIn.length > 0 && <p className="text-[11px] text-mut" data-fee-preview={st.side}>
        {st.side === "buy"
          ? `Spends ${fmt(total, 18)} STRK across ${legsIn.length} wallet${legsIn.length === 1 ? "" : "s"}${legsIn.length > 1 ? ` (${fmt(tot.min, 18)}-${fmt(tot.max, 18)} each)` : ""} · fee ${feeBps / 100}% = ${fmt((total * BigInt(feeBps)) / 10_000n, 18)} STRK · each keeps ${strkText(keep)} STRK for gas`
          : `Sells ${fmt(total, token.decimals)} $${token.symbol} from ${legsIn.length} wallet${legsIn.length === 1 ? "" : "s"} · fee ${feeBps / 100}% of the STRK each sale returns`}
        {sitOut > 0 ? ` · ${sitOut} checked wallet${sitOut === 1 ? " sits" : "s sit"} out (nothing to trade${p.pending.size ? " or a send still confirming" : ""})` : ""}
        {p.referrer ? ` · 20% of the fee to your referrer ${short(p.referrer)}` : ""}
        {st.staggerS > 0 ? ` · one wallet every ${st.staggerS} s` : ""}
        {" · network fee ≈ 0.35-0.55 STRK per wallet; the exact total is shown for review before anything is sent"}
      </p>}
      <button type="button" onClick={() => void go()} disabled={!!reason || !!p.busy || p.reviewing} className={`btn !min-h-11 w-full text-[14px] font-bold ${reason ? "!bg-white/[0.05] !font-medium !text-mut" : `disabled:opacity-40 ${st.side === "buy" ? "bg-up text-black" : "bg-down text-white"}`}`}>
        {p.busy === "trade" ? (p.reviewing ? "Review below…" : "Planning and sending…") : reason || `${st.side === "buy" ? "Buy" : "Sell"} with ${legsIn.length} wallet${legsIn.length === 1 ? "" : "s"}`}
      </button>
      {st.side === "sell" && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut" data-desk-staged>
          <span>Thin pool?</span>
          <button type="button" onClick={() => void sellStaged()} disabled={!!p.busy || p.reviewing || !p.picked.length} className="rounded-md border border-down/40 px-2.5 py-1 font-semibold text-down disabled:opacity-40">Sell all in parts</button>
          <span className="flex items-center gap-1" role="radiogroup" aria-label="Parts">
            {[2, 3, 4, 5].map((n) => <button key={n} type="button" role="radio" aria-checked={stageN === n} onClick={() => setStageN(n)} className={`rounded-md border px-2 py-0.5 ${stageN === n ? "border-acc/40 text-acc" : "border-white/10"}`}>{n}</button>)}
          </span>
          <span>parts, a few blocks apart (shows the expected STRK first)</span>
          {stage && <p className="w-full font-mono text-fg" aria-live="polite" data-desk-staged-progress>{stage}</p>}
        </div>
      )}
    </div>
  );
}

function WalletTable(p: {
  bare?: boolean; ad: BundleAdapter; token: Asset; supply: bigint | null; wallets: BundleWallet[]; imported: Map<string, ImportedWallet>; sel: Set<string>; setSel: (f: (s: Set<string>) => Set<string>) => void;
  balOf: (a: string) => WalletBalances | undefined; legs: Map<string, LegResult>; side: Side; master: number; rowPct: RowPct;
  referrer: string | null; slipBps: number; busy: string; onLegFor: (kind: Side) => (l: LegResult[]) => void; onDone: (what: string, res: LegResult[]) => void;
  pnlFor: (a: string) => bigint | null; confirmFor: (what: string, side: Side) => (c: RunCost) => Promise<boolean>; reviewing: boolean;
  pending: Set<string>; keep: bigint;
}) {
  p.rowPct.useVersion();
  const toast = useToast();
  const { token, wallets, sel } = p;
  // names + notes per desk wallet (this browser only, lib/client/deskLayout.ts); one row edited at a time
  const labels = useWalletLabels();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ name: "", note: "" });
  const startEdit = (a: string) => { const l = labels[canonical(a)]; setDraft({ name: l?.name ?? "", note: l?.note ?? "" }); setEditing(a); };
  const saveEdit = () => { if (editing) saveWalletLabel(canonical(editing), draft.name, draft.note); setEditing(null); };
  // One wallet, right now, at its own slider. Rows trade independently (each wallet has its own nonce), so several
  // can run at once; a bulk action (Fund / Go / sweep) blocks them.
  const [rowBusy, setRowBusy] = useState<Set<string>>(new Set());
  const feeBps = wallets.length > 0 ? SN_DESK_BUNDLE_FEE_BPS : 0;
  const rowTip = (side: Side, amt: bigint) => side === "buy"
    ? `Buy with ${fmt(amt, 18)} STRK · fee ${feeBps / 100}% = ${fmt((amt * BigInt(feeBps)) / 10_000n, 18)} STRK · keeps ${strkText(p.keep)} STRK for gas`
    : `Sell ${fmt(amt, token.decimals)} $${token.symbol} · fee ${feeBps / 100}% of the STRK it returns`;
  async function tradeRow(w: BundleWallet, side: Side, amount: bigint) {
    if (amount <= 0n || p.busy || rowBusy.has(w.address) || p.pending.has(legKey(w.address))) return;
    setRowBusy((s) => new Set(s).add(w.address));
    // the row's slider at 100% sells its exact on-chain balance
    const all = side === "sell" && (p.rowPct.get(w.address) ?? p.master) >= 100;
    const what = side === "buy" ? "Buy" : "Sell";
    try { p.onDone(what, await p.ad.trade({ token: token.address, side, legs: [{ wallet: w, amount, all }], feeBps, referrer: p.referrer, slipBps: p.slipBps, onLeg: p.onLegFor(side), confirm: p.confirmFor(`${what} (wallet)`, side), keepQuote: p.keep })); }
    catch (e) { toast({ kind: "err", text: walletError(e) }); }
    finally { setRowBusy((s) => { const n = new Set(s); n.delete(w.address); return n; }); }
  }
  const pick = (f: (w: BundleWallet, i: number) => boolean) => p.setSel(() => new Set(wallets.filter(f).map((w) => w.address)));
  const flt = "text-acc hover:underline";
  // a range ("3-10, 15") or a pasted / uploaded ADDRESS list picks among the desk's own wallets (nothing is stored)
  const [range, setRange] = useState("");
  const [list, setList] = useState("");
  // rank + size pick (owner 2026-12-12): exact bigint compares on the balances already read (lib/starknet/deskWalletPick.ts);
  // the rank is remembered for this tab only (sessionStorage); the numbers (#) stay the desk's own
  const [sort, setSortS] = useState<WalletSort>(() => { try { const v = sessionStorage.getItem(SORT_KEY); return (["default", "tokens-desc", "tokens-asc", "strk-desc", "strk-asc"] as const).find((x) => x === v) ?? "default"; } catch { return "default"; } });
  const setSort = (v: WalletSort) => { setSortS(v); try { sessionStorage.setItem(SORT_KEY, v); } catch { /* private window */ } };
  const shown = useMemo(() => sortWallets(wallets, p.balOf, sort), [wallets, p.balOf, sort]);
  const numOf = useMemo(() => new Map(wallets.map((w, i) => [w.address, i])), [wallets]);
  const [basis, setBasis] = useState<SizeBasis>("tokens");
  const [sMin, setSMin] = useState("");
  const [sMax, setSMax] = useState("");
  const [edgeN, setEdgeN] = useState("10");
  const sizeRange = useMemo(() => { const b = sizeBounds(basis, sMin, sMax, token.decimals); return "error" in b ? null : b; }, [basis, sMin, sMax, token.decimals]);
  const inSize = useMemo(() => (sizeRange ? wallets.filter((w) => inRange(p.balOf(w.address), sizeRange, p.supply)) : []), [sizeRange, wallets, p.balOf, p.supply]);
  const inTot = totalsOf(inSize, p.balOf);
  const applyPick = (list: BundleWallet[], how: "add" | "replace", label: string) => {
    p.setSel((s) => new Set([...(how === "add" ? [...s] : []), ...list.map((w) => w.address)]));
    toast({ kind: list.length ? "ok" : "err", text: `${how === "add" ? "Added" : "Selected"} ${list.length} wallet${list.length === 1 ? "" : "s"} ${label}` });
  };
  const sizePick = (how: "add" | "replace") => {
    const b = sizeBounds(basis, sMin, sMax, token.decimals);
    if ("error" in b) { toast({ kind: "err", text: b.error }); return; }
    if (basis === "pct" && !p.supply) { toast({ kind: "err", text: "This token's supply is unknown here: pick by tokens or STRK" }); return; }
    applyPick(inSize, how, "in range");
  };
  const edgePick = (end: "top" | "bottom") => { const n = Math.max(1, Math.min(wallets.length, Math.floor(Number(edgeN)) || 0)); applyPick(pickEdge(wallets, p.balOf, basis, n, end), "replace", `(${end} ${n} by ${basis === "strk" ? "STRK" : "tokens"})`); };
  const basisUnit = basis === "strk" ? "STRK" : basis === "pct" ? "% of supply" : `$${token.symbol}`;
  const pickRange = () => { const ix = new Set(parseRange(range, wallets.length)); if (!ix.size) { toast({ kind: "err", text: "Type wallet numbers like 3-10, 15." }); return; } pick((_, i) => ix.has(i)); };
  const pickList = (text: string) => {
    const m = matchAddresses(wallets.map((w) => w.address), parseAddressList(text));
    p.setSel(() => new Set(m.picked));
    toast({ kind: m.picked.length ? "ok" : "err", text: `Selected ${m.picked.length} desk wallet${m.picked.length === 1 ? "" : "s"}${m.unknown ? ` · ${m.unknown} address${m.unknown === 1 ? " isn't" : "es aren't"} desk wallets for this token` : ""}` });
  };
  return (
    <div className={p.bare ? "" : "glass p-0"} data-desk-wallets>
      <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] px-4 py-2 text-[11px] max-sm:[&>button]:min-h-11 max-sm:[&>button]:px-1.5">
        <span className="text-mut">Select</span>
        <button onClick={() => pick(() => true)} className={flt}>all</button>
        <button onClick={() => pick(() => false)} className={flt}>none</button>
        <button onClick={() => pick((w) => (p.balOf(w.address)?.tokens ?? 0n) > 0n)} className={flt}>has ${token.symbol}</button>
        <button onClick={() => pick((w) => (p.balOf(w.address)?.quote ?? 0n) > BUY_RESERVE)} className={flt}>has STRK</button>
        <button onClick={() => pick((w) => (p.balOf(w.address)?.quote ?? 0n) === 0n)} className={flt}>empty</button>
        <button onClick={() => p.setSel((s) => new Set(wallets.filter((w) => !s.has(w.address)).map((w) => w.address)))} className={flt}>invert</button>
        <span className="flex items-center gap-1" data-desk-range>
          <input value={range} onChange={(e) => setRange(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") pickRange(); }} onFocus={selectOnFocus} enterKeyHint="go" autoComplete="off" placeholder="#3-10, 15" aria-label="Select wallets by number" className="min-h-11 w-24 rounded-md text-[16px] sm:min-h-0 sm:text-[11px] border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-fg outline-none" />
          <button onClick={pickRange} className={flt}>pick</button>
        </span>
        <span className="flex items-center gap-1" data-desk-sort>
          <span className="text-mut">Rank</span>
          <select value={sort} onChange={(e) => setSort(e.target.value as WalletSort)} aria-label="Rank wallets" className="rounded-md border border-white/10 bg-black/30 px-1.5 py-0.5 text-fg outline-none">
            <option value="default">Desk order</option>
            <option value="tokens-desc">${token.symbol}: high to low</option>
            <option value="tokens-asc">${token.symbol}: low to high</option>
            <option value="strk-desc">STRK: high to low</option>
            <option value="strk-asc">STRK: low to high</option>
          </select>
        </span>
        <details className="w-full" data-desk-size-pick>
          <summary className="cursor-pointer text-mut hover:text-fg">Size pick: select wallets by how much they hold</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select value={basis} onChange={(e) => setBasis(e.target.value as SizeBasis)} aria-label="Size basis" className="rounded-md border border-white/10 bg-black/30 px-1.5 py-0.5 text-fg outline-none">
              <option value="tokens">${token.symbol} held</option>
              <option value="strk">STRK held</option>
              <option value="pct" disabled={!p.supply}>% of supply{p.supply ? "" : " (supply unknown)"}</option>
            </select>
            <input value={sMin} onChange={(e) => setSMin(typedAmount(e.target.value, sMin))} onFocus={selectOnFocus} autoComplete="off" inputMode="decimal" placeholder="min" aria-label="Minimum" className="w-24 rounded-md border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-fg outline-none" />
            <span className="text-mut">to</span>
            <input value={sMax} onChange={(e) => setSMax(typedAmount(e.target.value, sMax))} onFocus={selectOnFocus} autoComplete="off" inputMode="decimal" placeholder="max" aria-label="Maximum" className="w-24 rounded-md border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-fg outline-none" />
            <span className="text-mut">{basisUnit} (both ends included)</span>
            <button onClick={() => sizePick("replace")} className="rounded-md border border-white/10 px-2 py-0.5 text-acc" data-size-replace>Select in range</button>
            <button onClick={() => sizePick("add")} className="rounded-md border border-white/10 px-2 py-0.5 text-acc" data-size-add>Add to selection</button>
            <span className="font-mono text-mut" data-size-count>{sizeRange ? `${inSize.length} wallet${inSize.length === 1 ? "" : "s"} in range, ${fmt(inTot.quote, 18)} STRK / ${fmt(inTot.tokens, token.decimals)} tokens` : "-"}</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2" data-size-edges>
            <span className="text-mut">Quick pick</span>
            <input value={edgeN} onChange={(e) => setEdgeN(e.target.value.replace(/[^0-9]/g, ""))} onFocus={selectOnFocus} autoComplete="off" inputMode="numeric" aria-label="How many wallets" className="w-14 rounded-md border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-fg outline-none" />
            <button onClick={() => edgePick("top")} className={flt}>top N</button>
            <button onClick={() => edgePick("bottom")} className={flt}>bottom N</button>
            <span className="text-mut">by {basis === "strk" ? "STRK" : `$${token.symbol}`}; a wallet whose balance didn&apos;t read is never picked</span>
          </div>
        </details>
        <details className="w-full" data-desk-address-list>
          <summary className="cursor-pointer text-mut hover:text-fg">Select from an address list</summary>
          <div className="mt-2 flex flex-wrap items-start gap-2">
            <textarea value={list} onChange={(e) => setList(e.target.value)} rows={3} spellCheck={false} autoComplete="off" placeholder="One address per line (addresses only, never keys)" aria-label="Addresses to select"
              className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-2 py-1 font-mono text-[11px] text-fg outline-none focus:border-acc/50" />
            <div className="flex flex-col gap-1">
              <button disabled={!list.trim()} onClick={() => pickList(list)} className="rounded-md border border-white/10 px-2 py-1 text-acc disabled:opacity-40">Select these</button>
              <label className="cursor-pointer rounded-md border border-white/10 px-2 py-1 text-mut hover:text-fg">CSV…
                <input type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void f.text().then(pickList); }} />
              </label>
            </div>
          </div>
        </details>
      </div>
      <div className="overflow-y-auto overscroll-contain" style={{ maxHeight: "var(--desk-h, 520px)" }}>
        {!shown.length && <p className="px-4 py-6 text-center text-mut">No wallets on this desk yet: add some under Wallet tools, Manage wallets.</p>}
        {shown.map((w) => {
          const i = numOf.get(w.address) ?? 0;
          const b = p.balOf(w.address);
          const own = p.rowPct.get(w.address);
          const v = own ?? p.master;
          const amt = rowAmount(p.side, v, b, p.keep);
          const buyAmt = rowAmount("buy", v, b, p.keep), sellAmt = rowAmount("sell", v, b, p.keep);
          const rb = rowBusy.has(w.address), off = !!p.busy || rb || p.reviewing || p.pending.has(legKey(w.address));
          const pn = p.pnlFor(w.address);
          const l = p.legs.get(w.address.toLowerCase());
          return (
            <div key={w.address} className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1 border-t border-white/[0.04] px-4 py-2 first:border-t-0 sm:grid-cols-[auto_9rem_10rem_1fr_auto_5rem]" style={{ contentVisibility: "auto", containIntrinsicSize: "auto 44px" }}>
              <input type="checkbox" className="h-4 w-4 accent-[#EC796B] max-sm:h-6 max-sm:w-6" checked={sel.has(w.address)} aria-label={`Select wallet ${i + 1}`} onChange={() => p.setSel((s) => { const n = new Set(s); n.has(w.address) ? n.delete(w.address) : n.add(w.address); return n; })} />
              <span className="flex min-w-0 flex-wrap items-center gap-x-1">
              {labels[canonical(w.address)]?.name && <button type="button" onClick={() => startEdit(w.address)} className="max-w-[10rem] truncate font-semibold text-fg hover:text-acc" title={labels[canonical(w.address)]?.note || "Rename or add a note"} data-wallet-label>{labels[canonical(w.address)]!.name}</button>}
              <a href={p.ad.explorerAddress(w.address)} target="_blank" rel="noreferrer" className="font-mono hover:text-acc"><span className="text-mut">#{i + 1}</span> {short(w.address)}{(() => { const m = p.imported.get(w.address.toLowerCase()); return m ? <span className="ml-1 rounded bg-acc/15 px-1 text-[10px] text-acc" title={`Imported ${KIND_LABEL[m.kind]} account${m.deployed ? "" : " (not deployed yet)"}`} data-desk-imported>imported{m.deployed ? "" : " · new"}</span> : null; })()}</a>
              {!labels[canonical(w.address)]?.name && <button type="button" onClick={() => startEdit(w.address)} className="rounded px-1 text-[10px] text-mut hover:text-acc max-sm:min-h-9" title="Name this wallet or add a note (this browser only)" data-wallet-rename>Name</button>}
              {labels[canonical(w.address)]?.note && <span className="w-full truncate text-[10px] text-mut" title={labels[canonical(w.address)]!.note}>{labels[canonical(w.address)]!.note}</span>}
              </span>
              <span className="whitespace-nowrap text-right font-mono text-[11px] leading-tight sm:text-left">{b ? (b.ok ? <><span className="block truncate">{fmt(b.quote, 18)} STRK</span><span className="block truncate text-mut">{fmt(b.tokens, token.decimals)} ${token.symbol}</span>{pn !== null && <span className={`block truncate ${pn >= 0n ? "text-up" : "text-down"}`} title="P&L in STRK: received + value now - spent (landed trades on this browser, gas not included)" data-row-pnl>{pn >= 0n ? "+" : "-"}{fmt(pn >= 0n ? pn : -pn, 18)} STRK</span>}</> : "unread") : "-"}</span>
              <div className="col-span-2 flex min-w-0 items-center gap-2 sm:col-span-1">
                <input type="range" min={0} max={100} value={v} onChange={(e) => p.rowPct.set(w.address, +e.target.value)} aria-label={`Percent for wallet ${i + 1}`} data-row-slider className={`min-h-11 min-w-[4rem] flex-1 sm:min-h-0 accent-[var(--acc,#EC796B)] ${own !== undefined ? "" : "opacity-80"}`} />
                <span className="w-10 text-right font-mono text-[11px]">{v}%</span>
                <span className="w-20 truncate text-right font-mono text-[11px] text-mut sm:w-24">{amt > 0n ? `${fmt(amt, p.side === "buy" ? 18 : token.decimals)} ${p.side === "buy" ? "STRK" : `$${token.symbol}`}` : "-"}</span>
              </div>
              <div className="flex justify-end gap-1.5" data-row-trade>
                <button type="button" onClick={() => void tradeRow(w, "buy", buyAmt)} disabled={off || buyAmt <= 0n} title={buyAmt > 0n ? rowTip("buy", buyAmt) : `No STRK above the ${strkText(BUY_RESERVE)} gas reserve: fund this wallet first`}
                  aria-label={`Buy with wallet ${i + 1} at ${v}%`} className="min-h-11 min-w-11 rounded-md bg-up/15 px-2.5 py-1 sm:min-h-0 sm:min-w-0 text-[11px] font-bold text-up hover:bg-up/25 disabled:opacity-35">{rb ? "…" : "Buy"}</button>
                <button type="button" onClick={() => void tradeRow(w, "sell", sellAmt)} disabled={off || sellAmt <= 0n} title={sellAmt > 0n ? rowTip("sell", sellAmt) : `This wallet holds no $${token.symbol}`}
                  aria-label={`Sell with wallet ${i + 1} at ${v}%`} className="min-h-11 min-w-11 rounded-md bg-down/15 px-2.5 py-1 sm:min-h-0 sm:min-w-0 text-[11px] font-bold text-down hover:bg-down/25 disabled:opacity-35">{rb ? "…" : "Sell"}</button>
              </div>
              <span className={`col-span-3 truncate text-[11px] sm:col-span-1 sm:text-right ${l?.phase === "done" ? "text-up" : l?.phase === "failed" ? "text-down" : l?.phase === "sent" ? "text-fg motion-safe:animate-pulse" : "text-mut"}`} title={l?.note} aria-live="polite">
                {l ? <>{l.phase === "done" ? "landed" : l.phase === "sent" ? "sent, confirming" : l.phase === "queued" ? "waiting" : l.phase}{l.hash ? <> · <a href={p.ad.explorerTx(l.hash)} target="_blank" rel="noreferrer" className="underline decoration-dotted">tx</a></> : null}</> : ""}
              </span>
              {l?.phase === "failed" && l.note ? <p className="col-span-full break-words text-[11px] leading-snug text-down" data-row-reason>{l.note.charAt(0).toUpperCase() + l.note.slice(1)}</p> : null}
              {editing === w.address && (
                <form className="col-span-full flex flex-wrap items-center gap-2 rounded-lg border border-acc/30 bg-acc/[0.04] p-2" onSubmit={(e) => { e.preventDefault(); saveEdit(); }} data-wallet-label-editor>
                  <input autoFocus value={draft.name} maxLength={NAME_MAX} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} onFocus={selectOnFocus} onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }}
                    placeholder={`Name (e.g. Sniper ${i + 1})`} aria-label={`Name for wallet ${i + 1}`} autoComplete="off" enterKeyHint="next"
                    className="min-h-11 w-40 rounded-md border border-white/10 bg-black/30 px-2 text-[16px] text-fg outline-none focus:border-acc/50 sm:min-h-8 sm:text-[12px]" />
                  <input value={draft.note} maxLength={NOTE_MAX} onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))} onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }}
                    placeholder="Note" aria-label={`Note for wallet ${i + 1}`} autoComplete="off" enterKeyHint="done"
                    className="min-h-11 min-w-0 flex-1 rounded-md border border-white/10 bg-black/30 px-2 text-[16px] text-fg outline-none focus:border-acc/50 sm:min-h-8 sm:text-[12px]" />
                  <button type="submit" className="min-h-11 rounded-md bg-acc/20 px-3 font-semibold text-acc sm:min-h-8">Save</button>
                  <button type="button" onClick={() => setEditing(null)} className="min-h-11 rounded-md px-2 text-mut hover:text-fg sm:min-h-8">Cancel</button>
                  {(labels[canonical(w.address)]?.name || labels[canonical(w.address)]?.note) && <button type="button" onClick={() => { saveWalletLabel(canonical(w.address), "", ""); setEditing(null); }} className="min-h-11 rounded-md px-2 text-mut hover:text-down sm:min-h-8">Clear</button>}
                  <span className="w-full text-[10px] text-mut">Stored on this browser only. Shown in the Holder book and the Trade history too.</span>
                </form>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Import existing accounts: paste keys or upload a CSV / the desk's own encrypted export. The keys stay in this
 *  tab: only addresses are read from chain, and the desk stores them encrypted on this browser. */
function ImportCard(p: { open?: boolean; imported: ImportedWallet[]; busy: boolean; explorer: (a: string) => string; onImport: (text: string) => Promise<void>; onForget: (address: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const toast = useToast();
  const onFile = async (f: File) => {
    const raw = await f.text();
    if (!raw.trim().startsWith("{")) { await p.onImport(raw); return; }
    try {
      const file = JSON.parse(raw);
      const pw = window.prompt("The password of this wallet file.");
      if (!pw) return;
      const { decryptWalletRows } = await import("@/lib/starknet/walletGen");
      const rows = await decryptWalletRows(file, pw);
      await p.onImport(rows.map((r) => `${r.address},${r.privateKey}`).join("\n"));
    } catch (e) { toast({ kind: "err", text: (e as Error).message || "Couldn't open that file." }); }
  };
  const waiting = p.imported.filter((w) => !w.usable || !w.deployed);
  return (
    <details className="glass p-4" data-desk-import open={p.open}>
      <summary className="cursor-pointer font-semibold"><T>Import wallets</T>{p.imported.length ? ` (${p.imported.length})` : ""}</summary>
      <div className="mt-3 space-y-3">
        <p className="text-mut">Existing Starknet accounts (OpenZeppelin, Argent / Ready, Braavos). One private key per line, or <span className="font-mono">address,key</span> (Braavos needs the address). Keys never leave this tab: only addresses are checked on chain, and the desk keeps them encrypted on this browser.</p>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} spellCheck={false} autoComplete="off" placeholder={"0xprivatekey\n0xaddress,0xprivatekey"} aria-label="Private keys to import"
          className="w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-[11px] text-fg outline-none focus:border-acc/50" />
        <div className="flex flex-wrap items-center gap-2">
          <button disabled={p.busy || !text.trim()} onClick={() => void p.onImport(text).then(() => setText(""))} className="btn btn-primary !min-h-9 px-4 text-[13px] disabled:opacity-40">{p.busy ? "Checking…" : <T>Import</T>}</button>
          <label className="cursor-pointer rounded-lg border border-white/10 px-3 py-1.5 text-mut hover:text-fg">Upload CSV or encrypted export
            <input type="file" accept=".csv,.txt,.json,text/csv,application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void onFile(f); }} />
          </label>
        </div>
        {p.imported.length > 0 && (
          <ul className="divide-y divide-white/[0.04] rounded-lg border border-white/[0.06]">
            {p.imported.map((w) => (
              <li key={w.address} className="flex flex-wrap items-center gap-2 px-3 py-1.5" data-import-row={w.usable ? (w.deployed ? "ready" : "undeployed") : "blocked"}>
                <a href={p.explorer(w.address)} target="_blank" rel="noreferrer" className="font-mono hover:text-acc">{short(w.address)}</a>
                <span className="text-[11px] text-mut">{KIND_LABEL[w.kind]}</span>
                <span className={`text-[11px] ${w.usable && w.deployed ? "text-up" : w.usable ? "text-mut" : "text-down"}`}>{w.usable && w.deployed ? "in the table" : w.note ?? "can't be used"}</span>
                <button disabled={p.busy} onClick={() => void p.onForget(w.address)} className="ms-auto text-[11px] text-mut hover:text-down disabled:opacity-40"><T>Forget</T></button>
              </li>
            ))}
          </ul>
        )}
        {waiting.length > 0 && <p className="text-[11px] text-mut">{waiting.length} imported account{waiting.length > 1 ? "s aren't" : " isn't"} deployed or usable yet.</p>}
      </div>
    </details>
  );
}

async function readMeta(addr: string): Promise<Asset | null> {
  const r = await fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(addr)}`)).then((x) => x.json()).catch(() => null) as { tokens?: Asset[] } | null;
  const t = r?.tokens?.find((x) => same(x.address, addr));
  return t ? { address: addr, symbol: t.symbol, decimals: t.decimals } : null;
}
function snFelt(a: string): string {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(a)) throw new Error("bad address");
  return "0x" + BigInt(a).toString(16).padStart(64, "0");
}
async function exportEncrypted(wallets: BundleWallet[], token: Asset, toast: ReturnType<typeof useToast>) {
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
}

/** The review of a trade before anything is sent (every wallet planned and dry-run): what leaves the wallets, the bundle
 *  fee, the network fee as estimated and at most. Esc or Cancel sends nothing; the answer is good for a minute. */
/** The token a run trades: ticker, launch age, the full contract (its short form highlighted, one click copies it) and,
 *  when the connected wallet's newest launch is another token, a warning (u30 a). */
function TokenLine({ tok }: { tok: TokenView }) {
  const [copied, setCopied] = useState(false);
  const a = tok.address;
  return (
    <div className="space-y-1 rounded-lg border border-white/10 bg-black/30 p-2 text-[12px]" data-desk-review-token>
      <div className="flex items-baseline justify-between gap-2"><b className="text-fg">${tok.symbol}</b><span className="text-mut">{tok.age ? `launched ${tok.age}` : "launch time unknown"}</span></div>
      <button type="button" title="Copy the contract" onClick={() => { void navigator.clipboard?.writeText(a).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); }}
        className="block w-full break-all text-left font-mono text-[11px] text-mut hover:text-fg" data-desk-review-contract>
        <b className="text-acc">{a.slice(0, 6)}</b>{a.slice(6, -4)}<b className="text-acc">{a.slice(-4)}</b> <span className="text-acc">{copied ? "copied" : "copy"}</span>
      </button>
      {tok.warn && <div className="font-bold text-down" role="alert" data-desk-token-warning>{tok.warn}</div>}
    </div>
  );
}

function ReviewPanel({ r, symbol, decimals, tok }: { r: Review; symbol: string; decimals: number; tok: TokenView | null }) {
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ok.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") r.done(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [r]);
  const c = r.cost, buy = r.side === "buy";
  const row = (k: string, v: string, strong = false) => (
    <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">{k}</dt><dd className={`text-right font-mono ${strong ? "font-semibold text-fg" : ""}`}>{v}</dd></div>
  );
  return (
    <div role="dialog" aria-modal="false" aria-labelledby="sn-desk-review-title" data-desk-review
      className="glass fixed inset-x-2 bottom-2 z-50 space-y-3 p-4 shadow-2xl sm:inset-x-auto sm:bottom-6 sm:right-6 sm:w-[26rem]">
      <p id="sn-desk-review-title" className="font-display text-sm font-bold">{r.what} ${symbol}: {c.wallets} wallet{c.wallets === 1 ? "" : "s"} ready</p>
      {tok && <TokenLine tok={tok} />}
      <dl className="space-y-1 text-[12px]">
        {buy ? row("Spends", `${fmt(c.spend, 18)} STRK`) : row(`Sells`, `$${symbol} from ${c.wallets} wallet${c.wallets === 1 ? "" : "s"}`)}
        {row(buy ? "Bundle fee (inside the spend)" : "Bundle fee (from what the sale returns)", `${buy ? "" : "≈ "}${fmt(c.fee, 18)} STRK`)}
        {row("Network fee", `≈ ${fmt(c.gasEst, 18)} STRK (at most ${fmt(c.gasMax, 18)})`)}
        {row("Price impact of the whole run", c.impactBps === undefined ? "-" : `${(c.impactBps / 100).toFixed(2)}%`, (c.impactBps ?? 0) >= 1_000)}
        {c.spread && row(`A wallet of ${fmt(c.spread.amountIn, buy ? 18 : decimals)} ${buy ? "STRK" : `$${symbol}`} gets`, `${fmt(c.spread.firstOut, buy ? decimals : 18)} landing first, ${fmt(c.spread.lastOut, buy ? decimals : 18)} last ${buy ? `$${symbol}` : "STRK"}`)}
        {c.spread?.halfOrWorse && <div className="text-[12px] font-bold text-down" data-desk-spread-warning>The last wallet of this run gets less than half of what the first one gets for the same amount: the run moves the price that much. Consider fewer or smaller wallets.</div>}
        {row("Receives at least", c.receiveMin === undefined ? "-" : buy ? `${fmt(c.receiveMin, decimals)} $${symbol}` : `${fmt(c.receiveMin, 18)} STRK (before the bundle fee)`)}
        {row(buy ? "Leaves the wallets in all" : "Leaves the wallets (gas)", buy ? `≈ ${fmt(c.total, 18)} STRK (at most ${fmt(c.totalMax, 18)})` : `≈ ${fmt(c.gasEst, 18)} STRK`, true)}
      </dl>
      <p className="text-[11px] text-mut">Every wallet sends its own transaction with its own minimum (your slippage), checked by this page against the price before signing and enforced on chain. A wallet whose plan didn't pass is not in these totals (its row says why). Prices are held for a minute from when they were quoted.</p>
      <div className="flex gap-2">
        <button type="button" onClick={() => r.done(false)} className="btn-ghost !min-h-11 flex-1 rounded-lg border border-white/10 text-[13px]">Cancel</button>
        <button ref={ok} type="button" onClick={() => r.done(true)} className={`btn !min-h-11 flex-1 text-[13px] font-bold ${buy ? "bg-up text-black" : "bg-down text-white"}`} data-desk-confirm>
          Confirm {buy ? "buy" : "sell"}
        </button>
      </div>
    </div>
  );
}
