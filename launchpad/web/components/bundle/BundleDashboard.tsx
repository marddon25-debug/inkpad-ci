"use client";
// The FULL Arc wallet-bundle dashboard (a page of its own, /bundle?token=…). Fund up to 100 burner
// wallets, each BUYS the token itself, then manage every wallet from one table: buy more, sell any
// %, sell all, or sweep everything back to your own wallet — all in PARALLEL (bounded), with the
// 2%-per-10 platform fee charged on buys and sells to the owner (plus the on-chain 1% platform fee,
// the creator tax and the 0.3% router fee on every swap). Wallets are deterministic + recoverable
// from the connected wallet's signature, so nothing is ever stored and nothing can be lost.
//
// Pure math: lib/arcWalletBundle.ts. Money path (parallel + fees): lib/client/arcWalletBundle.ts.
// The same dashboard runs Elysium (chain="elysium-mainnet"): every chain call goes through its engine
// (lib/client/bundle/engine.ts); what Elysium doesn't have is a capability flag and its control is hidden.
import { PairRiskFor } from "@/components/elysium/PairRiskNote";
import { BundleCreatorFees } from "@/components/elysium/BundleCreatorFees";
import { BundleCollectAll } from "@/components/elysium/BundleCollectAll";
import { RelayNotice } from "@/components/elysium/RelayNotice";
import { BundleDividends } from "@/components/bundle/BundleDividends";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { peekHandoff, takeHandoff } from "@/lib/client/walletHandoff";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { erc20Abi, getAddress, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { fmtPrice } from "@/lib/format";
import { getBundleSeed, cachedBundleSeed, deriveRecoverySetAsync, deriveWalletIdsAsync } from "@/lib/client/bundleDerive";
import { emptySet, parseSet, serializeSet, setKey, ensure, addFresh, archive, restore, defaultsSet, buildIds, scanCount, tid, lid, xid, idLabel, walletStage, flowCounts, type WalletSet, type WalletId } from "@/lib/bundleWalletSet";
import { sealVault, openVault, vaultKey } from "@/lib/bundleVault";
import { BundleWalletManager, BundleSteps, type ArchivedRow } from "@/components/bundle/BundleWalletManager";
import {
  BUNDLE_FEE_WALLET, BUNDLE_FEE_BPS_PER_TRANCHE, BUNDLE_MAX_WALLETS, bundleFeeBps, bundleFeeOf, type BundleLeg,
} from "@/lib/arcWalletBundle";
import {
  fundAndBuy, fundOneTxThenSelfBuy, fundOneTx, FUNDER_MAX_WALLETS, readApprovals, approveAll,
  bundleReferrer, atomicBundleBuy, canAtomic, reportBundleFallback, primeTraderApprovals, type LegState,
  bundlePairOf, setBundleStockUsd, fundAndBuyPair, sweepQuote, type BundlePair,
} from "@/lib/client/arcWalletBundle";
import { pairOpenCost, pairOpenError } from "@/lib/arcBundlePair";
import { mirrorByAddress, mirrorDeploymentFor } from "@/lib/mirrors";
import { buyInstant, sellInstant } from "@/lib/client/mirrorRoute";
import { getBundleFunder, getBundleRouter } from "@/lib/client/arcContractsClient";
import { kickTrades } from "@/lib/client/liveTrades";
import { bumpLiveTick } from "@/lib/client/useLiveTick";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { BundleMarket } from "@/components/bundle/BundleMarket";
import { BundleTradeDesk, type DeskRun } from "@/components/bundle/BundleTradeDesk";
import { BundleResults } from "@/components/bundle/BundleResults";
import { quoteCrossFund, runCrossFund, type CrossQuote, type FundWallet } from "@/lib/client/bundleFund";
import { ARC_ENGINE, type BundleEngine, type EngineChain } from "@/lib/client/bundle/engine";
import { ELYSIUM_ENGINE } from "@/lib/client/bundle/elysiumEngine";
import { fundFeeLine } from "@/lib/bundleFund";
import { RELAY_ORIGINS, originKey } from "@/lib/relayBuy";
import { payerFor, fmtUnits } from "@/lib/client/relay";
import { fetchReferrerOf } from "@/lib/client/referral";
import { clampLeg, windowRows, parseRowRange, shiftSpan, fundAmounts, walletLedger, tallyLegs, type FundMode, type LedgerTrade } from "@/lib/bundleDesk";
import { BundleHistory } from "@/components/bundle/BundleHistory";
import { BundleAutoOrders } from "@/components/bundle/BundleAutoOrders";
import { Copy, Check, Refresh, ExternalLink } from "@/components/icons";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const USDC = getAddress(ARC_MAINNET_USDC);
const engineOf = (chain: EngineChain): BundleEngine => (chain === "elysium-mainnet" ? ELYSIUM_ENGINE : ARC_ENGINE);
const isEvm = (a: string) => isAddress(a, { strict: false });
const TOK = 10n ** 18n;

/** `unread`: the last balance read for this wallet failed - the numbers shown are the last good ones. */
/** On a Uni-stock pair token `usdc` is the wallet's USDC + its stock's USD value (readBundlePositions) and `gasUsdc` the
 *  plain USDC it holds for gas; on a USDC token `gasUsdc` is absent (= `usdc`). */
type Wallet = { address: Address; secret: Hex; usdc: bigint; tokens: bigint; unread?: boolean; gasUsdc?: bigint };
/** Per-wallet buy/sell totals from a token's trade list (P&L that doesn't depend on this browser). */
function bookOf(trades: { side: string; baseAmount: number; tokenAmount: number; trader: string }[]): Map<string, Book> {
  const m = new Map<string, Book>();
  for (const t of trades) {
    const k = String(t.trader).toLowerCase();
    const b = m.get(k) ?? { buyUsd: 0, sellUsd: 0, buyTok: 0, sellTok: 0, n: 0 };
    if (t.side === "buy") { b.buyUsd += Number(t.baseAmount) || 0; b.buyTok += Number(t.tokenAmount) || 0; }
    else { b.sellUsd += Number(t.baseAmount) || 0; b.sellTok += Number(t.tokenAmount) || 0; }
    b.n++; m.set(k, b);
  }
  return m;
}
type Sizing = "equal" | "random" | "range" | "manual";

// ── cost basis (per token+wallet) in localStorage, so the table can show invested + P&L ──
const ckey = (token: string, w: string) => `bundle:cost:${token.toLowerCase()}:${w.toLowerCase()}`;
function readCost(token: string, w: string): bigint {
  try { return BigInt(localStorage.getItem(ckey(token, w)) ?? "0"); } catch { return 0n; }
}
/** Scale a wallet's cost basis after it sells `pct`% of its tokens (100 → 0). Without this the
 *  basis only ever grew, so reused wallets showed a huge fake loss (invested $110 vs value $23). */
function scaleCost(token: string, w: string, pct: number) {
  const keep = BigInt(Math.max(0, 100 - Math.round(pct)));
  try { localStorage.setItem(ckey(token, w), ((readCost(token, w) * keep) / 100n).toString()); } catch { /* private window */ }
}
/** Scale the basis by what a partial sell actually sold (the desk's portion/slow legs). */
function scaleCostBySold(token: string, w: string, sold: bigint, heldBefore: bigint) {
  if (heldBefore <= 0n) return;
  const left = heldBefore > sold ? heldBefore - sold : 0n;
  try { localStorage.setItem(ckey(token, w), ((readCost(token, w) * left) / heldBefore).toString()); } catch { /* private window */ }
}
function addCost(token: string, w: string, delta: bigint) {
  try { localStorage.setItem(ckey(token, w), (readCost(token, w) + delta).toString()); } catch { /* private window */ }
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const SUPPLY = 1_000_000_000n * TOK; // every launcher token: fixed 1B supply
type Book = { buyUsd: number; sellUsd: number; buyTok: number; sellTok: number; n: number };
type SortKey = "tokens" | "value" | "pnl" | "usdc";
const fmtTok = (t: bigint) => Number(t / TOK).toLocaleString("en-US");
const fmtUsd = (n: number) => (n >= 0 ? "$" : "-$") + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

export function BundleDashboard({ initialToken, chain = "arc-mainnet" }: { initialToken?: string; chain?: EngineChain }) {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  // The chain's engine: Arc's calls pass straight through; Elysium maps them onto its adapter.
  const E = engineOf(chain);
  // the bundle fee: the chain's own flat rate when it has one (Elysium 1%, owner 2026-11-09), else the shared schedule
  const feeOf = (n: number) => E.bundleFeeBps ?? bundleFeeBps(n);
  const { ownGasReserve: OWN_BUY_GAS_RESERVE, legGas: LEG_GAS_USDC, fmt: fmtUsdc, parse: parseUsdc, quote: Q } = E;
  const {
    readPositions: readBundlePositions, readPositionsAll: readBundlePositionsAll, runLegsBulk, sweep: sweepBundle,
    fundSameChain, sameChainPlan, retryPayouts, resolvePastedToken,
  } = E;
  // USD per quote unit (USDC: 1; Elysium: HYPE's price), and quote units -> USD / USD -> quote units
  const [qUsd, setQUsd] = useState(1);
  // 1 is only a placeholder for a non-USDC quote (HYPE) until loadMeta reads its price: what sizes a sell by HYPE value or
  // prices the run summary gets 0 (unknown, shown "-") until then, never a $1 HYPE
  const [qUsdRead, setQUsdRead] = useState(false);
  const qUsdKnown = E.quote === "USDC" || qUsdRead ? qUsd : 0;
  const usdOf = useCallback((v: bigint) => Number(v) / 10 ** E.decimals * qUsd, [E, qUsd]);

  const [tokenInput, setTokenInput] = useState(initialToken ?? "");
  const [token, setToken] = useState<Address | null>(initialToken && isEvm(initialToken) ? getAddress(initialToken) : null);
  // `external`: a token from another launchpad (Argus, Peach, any Arc pool) - read from the terminal, traded via the aggregator.
  const [meta, setMeta] = useState<{ name: string; symbol: string; priceUsd: number; pool: string; external?: boolean; supply?: number } | null>(null);

  // Opened from the token page right after a bundle: reuse the seed unlocked there (no 2nd signature)
  // so the wallets auto-load immediately.
  const [seed, setSeed] = useState<Hex | null>(null);
  // (read after mount, not in the initializer: the page is server-rendered since 2026-11-11, and a stored value read
  // during the first render made the client disagree with the server HTML: "Hydration failed", the tree re-rendered)
  useEffect(() => { const s = cachedBundleSeed(); if (s) setSeed((cur) => cur ?? s); }, []);
  // Account switched in the wallet: drop the previous account's seed and wallets at once. Otherwise B would
  // fund wallets derived from A's seed (unrecoverable for B) and a sweep would hand A's bundle to B.
  const lastAddr = useRef<string | undefined>(address);
  useEffect(() => {
    if (lastAddr.current?.toLowerCase() === address?.toLowerCase()) return;
    lastAddr.current = address;
    setSeed(cachedBundleSeed()); setPositions([]); setLegs([]); setSelected(new Set()); setApprovals({}); setAutoLoaded(null);
    importedRef.current = []; // wallets added by key belong to the previous account's session
  }, [address]);
  const [unlocking, setUnlocking] = useState(false);
  const [bal, setBal] = useState<bigint | null>(null);
  // Your wallet pays its OWN funding transaction's gas too - on Arc out of the same USDC it sends - so it must hold the
  // total plus that gas. Checking only `bal >= total` let a fund of (almost) the whole balance through to the wallet,
  // which refused it: "needs 0.1094, has 0.1047" (2026-11-05). An unread balance is read now instead of skipping the check.
  const shortOf = async (need: bigint): Promise<bigint | null> => {
    const b = bal ?? (address ? await E.ownerBalance(address as Address).catch(() => null) : null);
    if (b === null) return null;
    const want = need + E.ownGasReserve;
    return b < want ? want - b : null;
  };
  const [busy, setBusy] = useState(false);
  const [legs, setLegs] = useState<LegState[]>([]);
  // INSTANT BALANCES (owner 2026-11-06: "needs to be faster and instant"): a leg that LANDED with a success receipt
  // carries its expected balance change (the adapter's estimate from the live price), shown on that wallet at once,
  // before the next balance read. Only landed legs carry one (2026-11-08: a merely ACCEPTED swap that later reverted or
  // never landed showed as bought). Applied once per tx; the run's own refresh then overwrites it with the real balances.
  const appliedDelta = useRef(new Set<string>());
  useEffect(() => {
    const fresh = legs.filter((l) => l.phase !== "failed" && l.hash && l.delta && !appliedDelta.current.has(l.hash));
    if (!fresh.length) return;
    for (const l of fresh) appliedDelta.current.add(l.hash!);
    setPositions((ps) => ps.map((w) => {
      const mine = fresh.filter((l) => l.address.toLowerCase() === w.address.toLowerCase());
      if (!mine.length) return w;
      const dq = mine.reduce((a, l) => a + l.delta!.quote, 0n), dt = mine.reduce((a, l) => a + l.delta!.tokens, 0n);
      const usdc = w.usdc + dq, tokens = w.tokens + dt;
      return { ...w, usdc: usdc > 0n ? usdc : 0n, tokens: tokens > 0n ? tokens : 0n };
    }));
  }, [legs]);

  // Plan (what to buy): N wallets, a sizing strategy and the per-wallet amounts.
  const [count, setCount] = useState(5);
  const [sizing, setSizing] = useState<Sizing>("equal");
  // What "Build" does: fund the wallets AND have each buy, or only fund them (they buy later from the desk).
  const [buildMode, setBuildMode] = useState<"fundbuy" | "fund">("fund"); // owner 2026-11-02: wallets, then fund, then trade
  const [budget, setBudget] = useState(E.defaults.budget);
  const [variancePct, setVariancePct] = useState(40);
  const [manual, setManual] = useState<Record<number, string>>({});
  const [rangeMin, setRangeMin] = useState(E.defaults.rangeMin);
  const [rangeMax, setRangeMax] = useState(E.defaults.rangeMax);


  // Positions (derived wallets + live balances), the manage table.
  const [positions, setPositions] = useState<Wallet[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set()); // wallets ticked for a bulk action
  const toggleSel = (a: string) => setSelected((s) => { const n = new Set(s); n.has(a) ? n.delete(a) : n.add(a); return n; });
  // Per-wallet row controls: approval state, the row's own portion slider, and which rows are trading.
  const [approvals, setApprovals] = useState<Record<string, { sell: boolean; buy: boolean }>>({});
  const [rowPct, setRowPct] = useState<Record<string, number>>({});
  const [rowBusy, setRowBusy] = useState<Set<string>>(new Set());
  const [autoLoaded, setAutoLoaded] = useState<string | null>(null); // token we've already auto-recovered for
  // Your OWN other wallets, added by private key. They live only in this tab's memory: never sent to the
  // server, never stored, gone when the tab closes. Every bundle action (trade, fund, auto orders, sweep) uses them.
  const importedRef = useRef<Wallet[]>([]);
  // WHICH wallets this bundle uses: ids only, per owner + token (lib/bundleWalletSet.ts), never keys. Removing a wallet
  // archives it; every id ever used stays reachable. Keys are re-derived from the seed (or are this tab's imports).
  const [wset, setWset] = useState<WalletSet>(emptySet);
  const setRef = useRef<WalletSet>(wset);
  const keysRef = useRef(new Map<WalletId, { address: Address; secret: Hex }>());
  const idOf = useRef(new Map<string, WalletId>()); // lowercase address → id
  const [keysTick, setKeysTick] = useState(0);
  const [archBal, setArchBal] = useState<Map<string, { usdc: bigint; tokens: bigint; ok: boolean }>>(new Map());
  useEffect(() => {
    let s = emptySet();
    if (address && token) { try { s = parseSet(localStorage.getItem(setKey(E.chain, address, token))); } catch { /* private window */ } }
    setRef.current = s; setWset(s); // the ref at once: an auto-recover in this same commit reads it
    keysRef.current = new Map(); idOf.current = new Map(); setArchBal(new Map());
  }, [address, token, E.chain]);
  const saveSet = useCallback((s: WalletSet) => {
    setRef.current = s; setWset(s);
    if (address && token) { try { localStorage.setItem(setKey(E.chain, address, token), serializeSet(s)); } catch { /* private window */ } }
  }, [address, token, E.chain]);
  // Imported keys: tab memory by default; "Remember, encrypted" keeps them in this browser as AES-GCM ciphertext under a
  // key from the bundle seed (lib/bundleVault.ts) - never in the clear.
  const vaultOnKey = address ? `bundle:vault-on:v1:${address.toLowerCase()}` : "";
  const [rememberKeys, setRememberKeysState] = useState(false);
  useEffect(() => { try { setRememberKeysState(!!vaultOnKey && localStorage.getItem(vaultOnKey) === "1"); } catch { setRememberKeysState(false); } }, [vaultOnKey]);
  const persistVault = useCallback(async (on: boolean) => {
    if (!address) return;
    try {
      if (!on) { localStorage.removeItem(vaultKey(address)); return; }
      if (!seed) return;
      const blob = await sealVault(seed, importedRef.current.map((w) => ({ address: w.address, secret: w.secret })));
      localStorage.setItem(vaultKey(address), JSON.stringify(blob));
    } catch { /* private window: the keys stay in this tab */ }
  }, [address, seed]);
  const setRememberKeys = useCallback((on: boolean) => {
    setRememberKeysState(on);
    try { if (on) localStorage.setItem(vaultOnKey, "1"); else localStorage.removeItem(vaultOnKey); } catch { /* private window */ }
    void persistVault(on);
  }, [vaultOnKey, persistVault]);
  // ArcBundleFunder — when set, ONE tx pays the fee + funds every wallet, then each wallet buys itself.
  const [funder, setFunder] = useState("");
  useEffect(() => { if (E.caps.funder) void getBundleFunder().then(setFunder); }, [E]);

  const symbol = meta?.symbol ?? "TOKEN";
  // A Uni-stock PAIR token (pair launcher): the wallets trade in the stock, the user sees USDC (lib/arcBundlePair.ts).
  const [pair, setPair] = useState<BundlePair | null>(null);
  useEffect(() => { setPair(null); if (token && E.caps.pair) void bundlePairOf(token).then(setPair).catch(() => setPair(null)); }, [token, E]);
  // Elysium: Arc's one-transaction fund & buy is its LaunchBundler, paid from your wallet (a pad launch on the venue)
  const [ownerOneTx, setOwnerOneTx] = useState(false);
  const [ownerOneTxOk, setOwnerOneTxOk] = useState(false);
  useEffect(() => { setOwnerOneTxOk(false); if (token && E.canOwnerOneTx) { let dead = false; void E.canOwnerOneTx(token).then((ok) => { if (!dead) setOwnerOneTxOk(ok); }); return () => { dead = true; }; } }, [token, E]);
  const stockUsdRef = useRef(0); // USD per whole stock (the token API's priceUsd / priceBase), 0 on a USDC token
  // On-chain trade record per wallet (the token's indexed trades), for P&L that doesn't depend on this browser.
  const [book, setBook] = useState<Map<string, Book>>(new Map());
  // the token's trade list (one row per wallet per trade): the bundle's history + per-wallet average-cost P&L
  const [trades, setTrades] = useState<LedgerTrade[]>([]);
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: "tokens", desc: true });
  const [view, setView] = useState<"all" | "holding" | "empty">("all");
  const [rangeText, setRangeText] = useState("");
  // How bulk trades go out: "separate" (default) = every wallet sends its OWN transaction, so Dexscreener / Arcscan show
  // each wallet as its own trader; "one" = one batched transaction (cheaper gas, shows as ONE trader). Kept per browser.
  const [txMode, setTxModeState] = useState<"separate" | "one">("separate");
  useEffect(() => { try { if (localStorage.getItem("bundle:txmode") === "one") setTxModeState("one"); } catch { /* private window */ } }, []); // after mount: see `seed`
  const setTxMode = useCallback((m: "separate" | "one") => { setTxModeState(m); try { localStorage.setItem("bundle:txmode", m); } catch { /* private window */ } }, []);
  const oneTx = txMode === "one";
  // The owner's bound referrer earns 20% of every bundle fee (trades and funding), paid in the same fee transaction;
  // never the owner itself or one of its bundle wallets.
  const [boundRef, setBoundRef] = useState<string | null>(null);
  useEffect(() => { if (address) void fetchReferrerOf(address).then(setBoundRef); else setBoundRef(null); }, [address]);
  const referrer = useMemo(() => bundleReferrer(boundRef, address, positions), [boundRef, address, positions]);

  // ── resolve token meta + poll the price every 20s so value/P&L stay live ──
  useEffect(() => {
    if (!token) { setMeta(null); return; }
    let dead = false;
    const loadOff = E.loadMeta;
    const load = loadOff ? (initial: boolean) => loadOff(token).then((m) => {
      if (dead) return;
      if (!m) { if (initial) { setMeta(null); toast({ kind: "err", text: `Token not found on ${E.label}.` }); } return; }
      // the trade list's amounts are in the quote coin: priced in USD like every other value here
      if (m.quoteUsd > 0) { stockUsdRef.current = m.quoteUsd; setQUsd(m.quoteUsd); setQUsdRead(true); }
      setMeta((x) => ({ ...m.meta, priceUsd: m.meta.priceUsd || (x?.priceUsd ?? 0) }));
    }).catch(() => { /* a transient read: keep the last price */ })
    : (initial: boolean) =>
      fetch(withBase(`/api/token/${token}?chain=arc-mainnet`)).then((r) => r.json()).then((d) => {
        if (dead) return;
        const t = d?.token;
        if (t) {
          // a pair token's trades and balances are in its stock: price them in USD at the stock's live price
          const isPair = !!t.quote && String(t.quote).toLowerCase() !== USDC.toLowerCase();
          const sUsd = isPair && Number(t.priceBase) > 0 ? Number(t.priceUsd) / Number(t.priceBase) : 0;
          if (sUsd > 0) { stockUsdRef.current = sUsd; setBundleStockUsd(token, sUsd); }
          setMeta((m) => ({ name: t.name ?? m?.name ?? "", symbol: t.symbol ?? m?.symbol ?? "TOKEN", priceUsd: Number(t.priceUsd) || (m?.priceUsd ?? 0), pool: t.pool ?? m?.pool ?? "" })); return;
        }
        // not a UniPad launch: any Arc token the terminal can read (another launchpad's, or a DEX pool's)
        return fetch(withBase(`/api/terminal/${token}?chain=arc-mainnet`)).then((r) => r.json()).then((x) => {
          if (dead) return;
          if (x?.info?.symbol) {
            setMeta((m) => ({ name: x.info.name ?? m?.name ?? "", symbol: x.info.symbol, priceUsd: Number(x.stats?.priceUsd) || (m?.priceUsd ?? 0), pool: x.pair?.address ?? m?.pool ?? token, external: true, supply: Number(x.info.totalSupply) || undefined }));
            if (Array.isArray(x.trades)) {
              const list = (x.trades as { time: number; side: string; quoteAmount: number; tokenAmount: number; trader: string; txHash: string }[]).map((r) => ({ time: r.time, side: r.side, baseAmount: r.quoteAmount, tokenAmount: r.tokenAmount, trader: r.trader, txHash: r.txHash }));
              setBook(bookOf(list)); setTrades(list);
            }
          } else if (initial) { setMeta(null); toast({ kind: "err", text: "Token not found on Arc." }); }
        });
      }).catch(() => { /* a transient read: keep the last price, don't blank the dashboard */ });
    const loadBook = () =>
      fetch(withBase(`/api/token/${token}/trades?chain=${E.chain}`)).then((r) => r.json()).then((d) => {
        if (dead || !Array.isArray(d?.trades) || !d.trades.length) return; // (an outside token's book comes with its meta)
        // a pair token's trade amounts are in its stock: in USD at the stock's price, like every other value here
        const k = stockUsdRef.current;
        const list = (k > 0 ? (d.trades as LedgerTrade[]).map((t) => ({ ...t, baseAmount: (Number(t.baseAmount) || 0) * k })) : d.trades) as LedgerTrade[];
        setBook(bookOf(list as { side: string; baseAmount: number; tokenAmount: number; trader: string }[]));
        setTrades(list);
      }).catch(() => { /* keep the last record */ });
    stockUsdRef.current = 0;
    void load(true).then(() => loadBook()); // the book after the meta: a pair token's stock price scales it
    const stop = visiblePoll(() => { void load(false); void loadBook(); }, 20_000);
    return () => { dead = true; stop(); };
  }, [token, toast, E]);

  // ── deployer USDC balance ──
  useEffect(() => {
    if (!address) { setBal(null); return; }
    let dead = false;
    E.ownerBalance(address)
      .then((b) => { if (!dead) setBal(b as bigint); }).catch(() => { if (!dead) setBal(null); });
    return () => { dead = true; };
  }, [address, busy, E]);

  // ── per-wallet buy amounts from the sizing strategy ──
  const amounts = useMemo<bigint[]>(() => {
    const b = parseUsdc(budget) ?? 0n;
    const n = Math.max(1, Math.min(BUNDLE_MAX_WALLETS, count));
    if (sizing === "manual") return Array.from({ length: n }, (_, i) => parseUsdc(manual[i] ?? "") ?? 0n);
    if (sizing === "range") {
      // Each wallet: a random amount between min and max USDC (no total budget to fit).
      const lo = parseUsdc(rangeMin) ?? 0n, hi = parseUsdc(rangeMax) ?? lo;
      const a = lo < hi ? lo : hi, b = lo < hi ? hi : lo;
      return Array.from({ length: n }, () => a + ((b - a) * BigInt(Math.floor(Math.random() * 1_000_000))) / 1_000_000n);
    }
    if (sizing === "equal") { const each = b / BigInt(n); return Array.from({ length: n }, () => each); }
    // random: each wallet gets a random weight in [1-v, 1+v], NORMALISED to the budget: every share is
    // floor(budget * w / sum(w)) and the last takes the rounding dust, so the total is exactly the budget
    // and no wallet is left at 0 by earlier wallets overshooting (audit bundle-tools-3, 2026-11-02: the old
    // running sum overspent the budget in 12-27% of runs).
    const v = Math.max(0, Math.min(90, variancePct)) / 100;
    const w = Array.from({ length: n }, () => BigInt(Math.round((1 + (Math.random() * 2 - 1) * v) * 1_000_000)));
    const sumW = w.reduce((x, y) => x + y, 0n);
    if (sumW <= 0n) { const each = b / BigInt(n); return Array.from({ length: n }, () => each); }
    let used = 0n;
    return w.map((wi, i) => {
      if (i === n - 1) return b - used;
      const amt = (b * wi) / sumW;
      used += amt;
      return amt;
    });
  }, [sizing, budget, count, variancePct, manual, rangeMin, rangeMax, parseUsdc]);

  // Gas-aware cost: each wallet needs its buy PLUS a gas buffer (fundingPerWallet), so the balance
  // check and the "You pay" figure use bundleOpenCost, not the raw buy sum - otherwise a big bundle
  // could start and run dry mid-funding.
  const liveAmounts = useMemo(() => amounts.filter((a) => a > 0n), [amounts]);
  const liveCount = liveAmounts.length;
  // a pair token: ONE instant stock buy for the buys + each wallet's USDC gas; the bundle fee is paid in the stock
  const cost = useMemo(() => { if (!pair) return E.openCost(liveAmounts); const c = pairOpenCost(liveAmounts); return { funding: c.total, fee: 0n, total: c.total }; }, [liveAmounts, pair, E]);
  const feePct = (feeOf(liveCount) / 100).toFixed(0);


  const unlock = useCallback(async () => {
    setUnlocking(true);
    try { setSeed(await getBundleSeed()); }
    catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Couldn't unlock.") }); }
    finally { setUnlocking(false); }
  }, [toast]);

  const loadApprovals = useCallback(async (list: Wallet[]) => {
    if (!list.length || !token || !E.caps.approvals) return;
    try {
      const a = await readApprovals(token, list.map((p) => p.address));
      setApprovals(Object.fromEntries(list.map((p, i) => [p.address.toLowerCase(), a[i]])));
    } catch { /* approval badges are informational: keep the last read */ }
  }, [token, E]);

  // Balance reads show as loading (spinning refresh) and stamp when they last landed.
  const [refreshing, setRefreshing] = useState(0);
  const [refreshedAt, setRefreshedAt] = useState(0);
  const refresh = useCallback(async (list: Wallet[]) => {
    if (!list.length || !token) return;
    setRefreshing((n) => n + 1);
    try {
      const read = await readBundlePositions(token, list.map((p) => p.address));
      // A failed read keeps the wallet's last good balances (flagged), never a fake 0 that drops it from the desk.
      // INCREMENTAL: a wallet whose balances didn't move keeps its object, so its (memoized) row doesn't re-render - at
      // 300 wallets a 5 s refresh re-renders only the rows that changed. Merged by address onto the CURRENT list, so a
      // wallet added while the read was in flight isn't dropped.
      const byAddr = new Map(list.map((p, i) => [p.address.toLowerCase(), read[i]]));
      setPositions((cur) => {
        let changed = false;
        const next = cur.map((p) => {
          const r = byAddr.get(p.address.toLowerCase());
          if (!r) return p;
          if (!r.ok) { if (p.unread) return p; changed = true; return { ...p, unread: true }; }
          // (on a pair token `usdc` already includes the gas USDC, so a gas change moves it too)
          if (p.usdc === r.usdc && p.tokens === r.tokens && !p.unread) return p;
          changed = true;
          return { ...p, usdc: r.usdc, tokens: r.tokens, gasUsdc: r.gasUsdc, unread: false };
        });
        return changed ? next : cur;
      });
      setRefreshedAt(Date.now());
      void loadApprovals(list);
    } finally { setRefreshing((n) => n - 1); }
  }, [token, loadApprovals, E]);
  // Keep every wallet's balance current while the page is open (and on returning to the tab).
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => { tick((n) => n + 1); if (document.visibilityState === "visible" && !busy && posRef.current.length) void refresh(posRef.current); }, 5_000);
    const wake = () => { if (document.visibilityState === "visible" && posRef.current.length) void refresh(posRef.current); };
    document.addEventListener("visibilitychange", wake);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", wake); };
  }, [refresh, busy]);

  // ── wallet set: ids → wallets ──
  const rememberKey = (id: WalletId, w: { address: Address; secret: Hex }) => { keysRef.current.set(id, w); idOf.current.set(w.address.toLowerCase(), id); };
  /** The wallets for these ids, in order: derived from the seed, or this tab's imported keys (an imported id whose key
   *  isn't in this tab is left out). */
  const walletsFor = useCallback(async (ids: readonly WalletId[], s: Hex | null = seed): Promise<{ id: WalletId; address: Address; secret: Hex }[]> => {
    if (!s || !token) return [];
    for (const w of importedRef.current) rememberKey(xid(w.address), { address: w.address, secret: w.secret });
    const need = ids.filter((id) => id[0] !== "x" && !keysRef.current.has(id));
    if (need.length) { for (const d of await deriveWalletIdsAsync(s, token, need)) rememberKey(d.id, { address: getAddress(d.address), secret: d.secret }); setKeysTick((n) => n + 1); }
    return ids.flatMap((id) => { const w = keysRef.current.get(id); return w ? [{ id, ...w }] : []; });
  }, [seed, token]);
  /** Show exactly the active set (balances carried over from the screen or the last scan), then re-read it. */
  const showActive = useCallback(async (set: WalletSet) => {
    const ws = await walletsFor(set.active);
    const cur = new Map(posRef.current.map((p) => [p.address.toLowerCase(), p]));
    const list: Wallet[] = ws.map((w) => {
      const k = w.address.toLowerCase(), b = archBal.get(k);
      return cur.get(k) ?? { address: w.address, secret: w.secret, usdc: b?.ok ? b.usdc : 0n, tokens: b?.ok ? b.tokens : 0n };
    });
    setPositions(list);
    setSelected((sel) => new Set([...sel].filter((a) => list.some((w) => w.address.toLowerCase() === a))));
    void refresh(list);
  }, [walletsFor, archBal, refresh]);
  const addWallets = useCallback((n: number) => {
    const r = addFresh(setRef.current, n, BUNDLE_MAX_WALLETS);
    if (!r.added.length) { toast({ kind: "info", text: `The bundle is at ${BUNDLE_MAX_WALLETS} wallets.` }); return; }
    saveSet(r.set); void showActive(r.set);
    toast({ kind: "ok", text: `Added ${r.added.length} new wallet${r.added.length === 1 ? "" : "s"}` });
  }, [saveSet, showActive, toast]);
  const archiveSelected = useCallback(() => {
    const ids = [...selected].map((a) => idOf.current.get(a)).filter((x): x is WalletId => !!x);
    if (!ids.length) return;
    const next = archive(setRef.current, ids);
    saveSet(next); void showActive(next);
    const held = positions.filter((p) => selected.has(p.address.toLowerCase()) && (p.tokens > 0n || p.usdc > 0n)).length;
    toast({ kind: "ok", text: `Archived ${ids.length}${held ? ` · ${held} still hold funds (under Archived)` : ""}` });
  }, [selected, positions, saveSet, showActive, toast]);
  const restoreIds = useCallback((ids: WalletId[]) => {
    const r = restore(setRef.current, ids, BUNDLE_MAX_WALLETS);
    if (!r.restored.length) { toast({ kind: "info", text: "Nothing to restore (or the bundle is full)." }); return; }
    saveSet(r.set); void showActive(r.set);
  }, [saveSet, showActive, toast]);
  const pickDefaults = useCallback((n: number) => {
    const next = defaultsSet(setRef.current, n, BUNDLE_MAX_WALLETS);
    saveSet(next); void showActive(next);
    toast({ kind: "ok", text: `Using default wallets #1 to #${next.active.length}` });
  }, [saveSet, showActive, toast]);
  const refreshArchived = useCallback(async () => {
    if (!token) return;
    const ws = await walletsFor(setRef.current.archived);
    if (!ws.length) return;
    const r = await readBundlePositions(token, ws.map((w) => w.address));
    setArchBal((m) => { const n = new Map(m); ws.forEach((w, i) => n.set(w.address.toLowerCase(), r[i])); return n; });
  }, [token, walletsFor, E]);
  const sweepArchived = useCallback(async (ids: WalletId[]) => {
    if (!token || !address) return;
    const ws = await walletsFor(ids);
    setBusy(true); setLegs([]);
    try {
      const res = await sweepBundle({ token, to: address as Address, wallets: ws.map((w) => ({ address: w.address, secret: w.secret })), onLeg: setLegs });
      toast({ kind: res.swept ? "ok" : "info", text: res.swept ? `Swept ${res.swept} archived wallet${res.swept === 1 ? "" : "s"} to your wallet` : "Nothing swept." });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Sweep failed.") }); }
    finally { setBusy(false); void refreshArchived(); }
  }, [token, address, walletsFor, refreshArchived, toast, E]);
  const copyKey = useCallback((id: WalletId) => {
    const w = keysRef.current.get(id);
    if (!w) return;
    void navigator.clipboard?.writeText(w.secret);
    toast({ kind: "ok", text: `Private key of ${idLabel(id)} copied` });
  }, [toast]);
  const archivedRows = useMemo<ArchivedRow[]>(() => wset.archived.map((id) => {
    const w = keysRef.current.get(id);
    const addr = w?.address ?? (id[0] === "x" ? id.slice(1) : null);
    const b = addr ? archBal.get(addr.toLowerCase()) : undefined;
    return { id, address: addr, hasKey: !!w, quote: b?.ok ? fmtUsdc(b.usdc) : null, tokens: b?.ok ? fmtTok(b.tokens) : null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [wset, archBal, keysTick, fmtUsdc]);
  const missingKeys = wset.active.filter((id) => id[0] === "x" && !importedRef.current.some((w) => xid(w.address) === id)).length;
  // Unlocked with "Remember, encrypted" on: the imported wallets come back from the encrypted store.
  useEffect(() => {
    if (!seed || !address || !rememberKeys) return;
    let dead = false;
    let blob: string | null = null;
    try { blob = localStorage.getItem(vaultKey(address)); } catch { /* private window */ }
    if (!blob) return;
    void openVault(seed, blob).then((keys) => {
      if (dead || !keys?.length) return;
      const have = new Set(importedRef.current.map((w) => w.address.toLowerCase()));
      const add = keys.filter((k) => !have.has(k.address.toLowerCase())).map((k) => ({ address: getAddress(k.address), secret: k.secret, usdc: 0n, tokens: 0n }));
      if (!add.length) return;
      importedRef.current = [...importedRef.current, ...add];
      if (setRef.current.active.some((id) => id[0] === "x")) void showActive(setRef.current);
    });
    return () => { dead = true; };
  }, [seed, address, rememberKeys, showActive]);

  const fundFromDeployer = useCallback(async (to: Address, amount: bigint) => {
    const hash = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address as Address, address: USDC, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 300 });
    if (rc.status !== "success") throw new Error("A funding transfer reverted.");
  }, [address]);

  // ── FUND & BUY (parallel, fees) ──
  const buy = useCallback(async (legs: BundleLeg[]) => {
    if (!token || !address) return;
    // Same total either way: each wallet's buy + its 0.05 USDC gas + the bundle fee (the one-tx
    // router forwards the gas stipend in the same transaction).
    const need = E.openCost(legs.map((l) => l.buyUsdc)).total;
    const short1 = await shortOf(need);
    if (short1 !== null) {
      toast({ kind: "err", text: `Not enough ${Q} for the buys plus gas and the bundle fee: add ${fmtUsdc(short1)} ${Q} (your own transaction's gas included).` }); return;
    }
    setBusy(true); setLegs([]); setLastRun(null);
    try {
      await E.ensureChain(); // funding is signed by your wallet, on this chain
      const next = legs.map((l) => ({ address: l.address, secret: l.secret, usdc: 0n, tokens: 0n }));
      // ONE TRANSACTION FOR EVERYTHING (ArcBundleBuyRouter): your wallet pays once, one swap buys for the whole
      // bundle, and every wallet receives its tokens + gas in that same transaction - all in the same block.
      // Resolved at click time; anything that stops it before it is sent (e.g. a max-wallet window) falls back.
      const liveRouter = E.caps.routerOneTx ? await getBundleRouter().catch(() => "") : "";
      // (the one-tx router BUYS as one trader: only in one-transaction mode)
      if (oneTx && liveRouter && canAtomic(liveRouter, legs.length)) {
        let sent = false;
        try {
          setLegs(legs.map((l) => ({ address: l.address, phase: "buying" as const })));
          const r = await atomicBundleBuy({ token, router: getAddress(liveRouter), owner: address, legs, onSent: () => { sent = true; } });
          setLegs(legs.map((l) => ({ address: l.address, phase: "done" as const, hash: r.hash })));
          for (const l of legs) addCost(token, l.address, l.buyUsdc);
          kickTrades(); bumpLiveTick();
          const merged = [...positions.filter((p) => !next.some((n) => n.address === p.address)), ...next];
          setPositions(merged); void refresh(merged); // the next bundle can go right away; the table catches up
          toast({ kind: "ok", text: `Bought for ${legs.length} wallet${legs.length === 1 ? "" : "s"} in one transaction` });
          if (r.topUpError) toast({ kind: "err", text: `Bundle landed, but ${r.topUpError}. Send the difference to the fee wallet or retry.` });
          return;
        } catch (e: any) {
          if (sent || /reject|denied|cancel/i.test(String(e?.message ?? ""))) throw e;
          reportBundleFallback("one-tx fund & buy", e); // sent, or the user said no: never re-run
          setLegs([]);
        }
      }
      // Elysium's one transaction: your wallet buys for every wallet (LaunchBundler), then each gets its gas to sell with
      if (ownerOneTx && ownerOneTxOk && E.ownerOneTxBuy) {
        const st = await E.ownerOneTxBuy({ token, owner: address, legs: legs.map((l) => ({ address: l.address, amount: l.buyUsdc })), feeBps: feeOf(legs.length), onLeg: setLegs });
        st.forEach((x) => { if (x.phase === "done") addCost(token, x.address, legs.find((l) => l.address.toLowerCase() === x.address.toLowerCase())?.buyUsdc ?? 0n); });
        const bought = legs.filter((l) => st.some((x) => x.phase === "done" && x.address.toLowerCase() === l.address.toLowerCase()));
        if (bought.length) {
          const g = await fundSameChain({ owner: address, wallets: bought.map((l) => ({ address: l.address, secret: l.secret, amount: E.gasTopUp })), referrer, onLeg: (f) => setLegs([...st.filter((x) => x.phase !== "done"), ...f]) }).catch((e: any) => { toast({ kind: "err", text: `Bought, but the gas top-up failed: ${(explainTradeError(e) || "error")} - use Top up gas.` }); return null; });
          if (g) setLegs(st.map((x) => g.states.find((y) => y.address.toLowerCase() === x.address.toLowerCase() && y.phase === "failed") ?? x));
        }
        const merged = [...positions.filter((p) => !next.some((n) => n.address === p.address)), ...next];
        setPositions(merged); await refresh(merged);
        toast({ kind: bought.length === legs.length ? "ok" : "err", text: `Bought for ${bought.length}/${legs.length} wallet${legs.length === 1 ? "" : "s"} in one transaction` });
        return;
      }
      // Resolve the funder AT CLICK TIME, so one registered after this page loaded is used.
      const liveFunder = E.caps.funder ? (await getBundleFunder()) || funder : "";
      if (liveFunder !== funder) setFunder(liveFunder);
      if (liveFunder && legs.length <= FUNDER_MAX_WALLETS) {
        // ONE funding tx (fee + every wallet funded), then each wallet signs its OWN buy → real buyers.
        const res = await fundOneTxThenSelfBuy({ token, funder: getAddress(liveFunder), owner: address, legs, onLeg: setLegs });
        res.states.forEach((st, i) => { if (st.phase === "done") addCost(token, legs[i].address, legs[i].buyUsdc); });
        const merged = [...positions.filter((p) => !next.some((n) => n.address === p.address)), ...next];
        setPositions(merged); await refresh(merged);
        toast({ kind: res.filled ? "ok" : "err", text: res.filled ? `Funded in one transaction · ${res.filled} wallet${res.filled === 1 ? "" : "s"} bought` : "Funded, but no wallet's buy filled - retry from the table." });
        if (res.topUpError) toast({ kind: "err", text: `Funding landed, but ${res.topUpError}.` });
      } else {
        // Over the funder's 100 (up to 300) or no funder: ONE transfer funds the first wallet, which pays every other
        // wallet (Multicall3, 150 a tx); then every wallet buys itself, the 3% bundle fee on the buys as on every path.
        const fw = legs.map((l) => ({ address: l.address, secret: l.secret, amount: l.buyUsdc }));
        const f = await fundSameChain({ owner: address, wallets: fw, feeBps: 0, batched: oneTx, onLeg: setLegs });
        const funded = new Set(f.states.filter((st) => st.phase === "done").map((st) => st.address.toLowerCase()));
        const buyLegs = legs.filter((l) => funded.has(l.address.toLowerCase())).map((l) => ({ address: l.address, secret: l.secret, amount: l.buyUsdc }));
        const res = await runLegsBulk({ token, side: "buy", legs: buyLegs, feeBps: feeOf(legs.length), oneTx, referrer, onLeg: (st) => setLegs([...st, ...f.states.filter((x) => x.phase === "failed")]) });
        res.states.forEach((st, i) => { if (st.phase === "done") addCost(token, buyLegs[i].address, buyLegs[i].amount); });
        const merged = [...positions.filter((p) => !next.some((n) => n.address === p.address)), ...next];
        setPositions(merged); await refresh(merged);
        const unfunded = legs.length - buyLegs.length;
        toast({ kind: res.ok === legs.length ? "ok" : "err", text: `Funded with one signature · bought from ${res.ok}/${legs.length} wallets${unfunded ? ` · ${unfunded} not funded (${Q} is in the first wallet) - see Results` : ""}` });
      }
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Bundle failed.") }); }
    finally { setBusy(false); }
  }, [token, address, bal, funder, fundFromDeployer, positions, refresh, toast, oneTx, referrer, E, Q, ownerOneTx, ownerOneTxOk]);

  // ── PAIR TOKEN (Uni-stock quote): FUND & BUY IN USDC ──
  // Your wallet does ONE instant USDC -> stock buy for the total, sends each wallet its pro-rata share of the stock that
  // arrived + its 0.05 USDC gas, then (doBuy) every wallet buys with its stock; the bundle fee is paid in the stock.
  const pairOpen = useCallback(async (legs: BundleLeg[], doBuy: boolean) => {
    if (!token || !address || !pair) return;
    const why = pairOpenError(legs.map((l) => l.buyUsdc), bal);
    if (why) { toast({ kind: "err", text: why }); return; }
    const stock = mirrorByAddress(pair.quote);
    const dep = stock ? mirrorDeploymentFor(stock.chainId) : null;
    if (!stock || !dep) { toast({ kind: "err", text: `${pair.symbol} can't be bought instantly here.` }); return; }
    setBusy(true); setLegs([]); setLastRun(null); setLastFund(null);
    try {
      await ensureChain(CHAIN_ID);
      const stockBal = () => readContract(wagmiConfig, { chainId: CHAIN_ID, address: pair.quote, abi: erc20Abi, functionName: "balanceOf", args: [address as Address] }) as Promise<bigint>;
      const res = await fundAndBuyPair({
        token, legs, buy: doBuy, feeBps: feeOf(legs.length), referrer, onLeg: setLegs,
        buyStock: async (usdcTotal) => {
          const before = await stockBal();
          const r = await buyInstant({ dep, stock, usdcIn: usdcTotal });
          if (r.status === "refunded") throw new Error(r.note ?? `The ${pair.symbol} buy didn't go through - your USDC is refunded.`);
          // Delivered, or still on its way (the bridge can take minutes): keep waiting for the stock to land, then go on.
          // Nothing is sent to the wallets before it arrives; leaving the page is safe (the stock lands in your wallet).
          const deadline = Date.now() + (r.status === "delivered" ? 10_000 : 15 * 60_000);
          setLegs(legs.map((l) => ({ address: l.address, phase: "funding" as const, note: `waiting for ${pair.symbol} to arrive` })));
          while (Date.now() < deadline) {
            const now = await stockBal().catch(() => before);
            if (now > before) return now - before;
            await new Promise((x) => setTimeout(x, r.status === "delivered" ? 400 : 4_000));
          }
          throw new Error(`The ${pair.symbol} buy is still on its way - when it lands it's in your wallet; run Fund & buy again to use it.`);
        },
        sendFromDeployer: async (asset, to, amount) => {
          const hash = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address as Address, address: asset, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
          const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 300 });
          if (rc.status !== "success") throw new Error("A funding transfer reverted.");
        },
      });
      if (doBuy) res.states.forEach((st, i) => { if (st.phase === "done") addCost(token, legs[i].address, legs[i].buyUsdc); });
      const known = new Set(positions.map((p) => p.address.toLowerCase()));
      const merged = [...positions, ...legs.filter((l) => !known.has(l.address.toLowerCase())).map((l) => ({ address: l.address, secret: l.secret, usdc: 0n, tokens: 0n }))];
      setPositions(merged); await refresh(merged);
      toast({ kind: (doBuy ? res.filled : res.funded) === legs.length ? "ok" : "err", text: doBuy
        ? `Paid in USDC · bought from ${res.filled}/${legs.length} wallets`
        : `Funded ${res.funded}/${legs.length} wallets in USDC · buy from the desk` });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Bundle failed.") }); }
    finally { setBusy(false); }
  }, [token, address, pair, bal, positions, refresh, toast, referrer]);

  // ── PAIR TOKEN: CASH OUT TO USDC ── every wallet's stock to your wallet, then ONE instant sell for USDC (each instant
  // sell pays a Chainlink fee, so it's never done per wallet). Tokens and the wallets' USDC gas stay put.
  const cashOut = useCallback(async () => {
    if (!token || !address || !pair) return;
    const stock = mirrorByAddress(pair.quote);
    const dep = stock ? mirrorDeploymentFor(stock.chainId) : null;
    if (!stock || !dep) { toast({ kind: "err", text: `${pair.symbol} can't be sold instantly here.` }); return; }
    const ws = positions.filter((p) => (selected.size ? selected.has(p.address.toLowerCase()) : true));
    setBusy(true); setLegs([]);
    try {
      await ensureChain(CHAIN_ID);
      const sw = await sweepQuote({ token, to: address as Address, wallets: ws.map((p) => ({ address: p.address, secret: p.secret })), onLeg: setLegs });
      void refresh(posRef.current);
      if (sw.total <= 0n) { toast({ kind: "info", text: "No proceeds to cash out yet - sell first." }); return; }
      const r = await sellInstant({ dep, stock, amount: sw.total });
      toast({ kind: r.status === "paid" || r.status === "sold" ? "ok" : "info", text: r.status === "paid" ? "Cashed out: the USDC is in your wallet" : r.note ?? "Cashing out: your USDC is on its way" });
    } catch (e: any) { toast({ kind: "err", text: `${(explainTradeError(e) || "Cash out failed")} - the proceeds are in your wallet; sell them on /stocks.` }); }
    finally { setBusy(false); }
  }, [token, address, pair, positions, selected, refresh, toast]);

  // FUND ONLY (same chain, 0.5%): ONE transfer from your wallet into the first wallet (the hub), which pays the 0.5% fee
  // and every other wallet with its own key (lib/client/bundleFund.ts). Nothing is bought.
  const fundOnly = useCallback(async (legs: BundleLeg[]) => {
    if (!token || !address) return;
    const fw = legs.map((l) => ({ address: l.address, secret: l.secret, amount: l.buyUsdc }));
    const need = sameChainPlan(fw).total;
    const short2 = await shortOf(need);
    if (short2 !== null) { toast({ kind: "err", text: `Not enough ${Q}: funding needs ${fmtUsdc(need + E.ownGasReserve)} ${Q} with gas (yours and the wallets') and the 0.5% fee - add ${fmtUsdc(short2)} ${Q} or fund less.` }); return; }
    setBusy(true); setLegs([]); setLastRun(null); setLastFund(null);
    try {
      await E.ensureChain();
      const res = await fundSameChain({ owner: address, wallets: fw, batched: oneTx, referrer, onLeg: setLegs });
      const credit = new Map(fw.map((w, i) => [w.address.toLowerCase(), res.plan.credit[i]]));
      credit.set(BUNDLE_FEE_WALLET.toLowerCase(), res.plan.fee);
      const failed = res.states.slice(1).filter((st) => st.phase === "failed").map((st) => ({ to: st.address, amount: credit.get(st.address.toLowerCase()) ?? 0n, ...(st.address.toLowerCase() === BUNDLE_FEE_WALLET.toLowerCase() ? { note: "platform fee" } : {}) })).filter((x) => x.amount > 0n);
      setLastFund(failed.length ? { hub: fw[0], legs: failed } : null);
      const known = new Set(positions.map((p) => p.address.toLowerCase()));
      const merged = [...positions, ...legs.filter((l) => !known.has(l.address.toLowerCase())).map((l) => ({ address: l.address, secret: l.secret, usdc: 0n, tokens: 0n }))];
      setPositions(merged); void refresh(merged);
      toast({ kind: failed.length ? "err" : "ok", text: failed.length
        ? `${failed.length} payout${failed.length === 1 ? "" : "s"} failed - the ${Q} is still in the first wallet. Retry failed below.`
        : `Funded ${legs.length} wallet${legs.length === 1 ? "" : "s"} with one signature · fee 0.5%` });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Funding failed.") }); }
    finally { setBusy(false); }
  }, [token, address, bal, positions, refresh, toast, oneTx, referrer, E, Q, fmtUsdc]);

  const [fundEach, setFundEach] = useState(E.defaults.fundEach);
  // FUND FROM ANOTHER CHAIN (1%): one bridge (Relay) from your wallet there into the first wallet, which then pays the rest.
  const [xOrigin, setXOrigin] = useState<string>(() => originKey(RELAY_ORIGINS.find((o) => o.chain === "Solana" && o.symbol === "USDC") ?? RELAY_ORIGINS.find((o) => o.chainId !== CHAIN_ID)!));
  const [xQuote, setXQuote] = useState<CrossQuote | null>(null);
  const [xBusy, setXBusy] = useState(false);
  const [fundFrom, setFundFrom] = useState<"arc" | "other">("arc"); // "arc" = this chain
  const [lastFund, setLastFund] = useState<{ hub: FundWallet; legs: { to: Address; amount: bigint; note?: string }[] } | null>(null);
  // Fund amounts: equal / random [min, max] / custom (one per line, or "0xaddress,amount"), over all or the selected wallets
  const [fundMode, setFundMode] = useState<FundMode>("equal");
  const [fundMin, setFundMin] = useState(E.defaults.fundMin);
  const [fundMax, setFundMax] = useState(E.defaults.fundMax);
  const [fundCustom, setFundCustom] = useState("");
  const [fundRoll, setFundRoll] = useState(0);
  const fundTargets = useMemo(() => positions.filter((p) => (selected.size ? selected.has(p.address.toLowerCase()) : true)), [positions, selected]);
  const fundAmts = useMemo(() => {
    const a = fundAmounts(fundMode, fundTargets, { each: fundEach, min: fundMin, max: fundMax, custom: fundCustom });
    // the shared parser reads 6-dp USDC: scaled up to this chain's quote decimals
    return E.decimals > 6 ? a.map((x) => x * 10n ** BigInt(E.decimals - 6)) : a;
  },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fundMode, fundTargets, fundEach, fundMin, fundMax, fundCustom, fundRoll, E]);
  const xPool = useCallback((): FundWallet[] =>
    fundTargets.map((p, i) => ({ address: p.address, secret: p.secret, amount: fundAmts[i] ?? 0n })).filter((w) => w.amount > 0n),
  [fundTargets, fundAmts]);
  const quoteCross = useCallback(async () => {
    const origin = RELAY_ORIGINS.find((o) => originKey(o) === xOrigin);
    if (!origin) return;
    const payer = payerFor(origin);
    if (!payer) { toast({ kind: "err", text: `Connect your ${origin.vm === "svm" ? "Solana" : "EVM"} wallet to pay from ${origin.chain}.` }); return; }
    const pool = xPool();
    if (!pool.length || pool[0].amount <= 0n) { toast({ kind: "err", text: `Enter how much ${Q} each wallet gets.` }); return; }
    setXBusy(true); setXQuote(null);
    try { setXQuote(await quoteCrossFund({ origin, payer, wallets: pool })); }
    catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Couldn't quote that bridge.") }); }
    finally { setXBusy(false); }
  }, [xOrigin, xPool, toast, Q]);
  const fundCross = useCallback(async () => {
    if (!xQuote || !token) return;
    const payer = payerFor(xQuote.quote.origin);
    if (!payer) { toast({ kind: "err", text: "Connect the paying wallet first." }); return; }
    const pool = xPool();
    setBusy(true); setLegs([]); setLastRun(null); setLastFund(null);
    try {
      // a quote older than ~50 s is re-taken (Relay refuses a stale one), never below what was shown
      const cq = Date.now() - xQuote.quote.quotedAt > 50_000 ? await quoteCrossFund({ origin: xQuote.quote.origin, payer, wallets: pool, minDeliver6: (xQuote.deliver6 * 995n) / 1000n }) : xQuote;
      const res = await runCrossFund({ cq, payer, wallets: pool, batched: oneTx, onLeg: setLegs });
      const failed = res.states.slice(1).filter((st) => st.phase === "failed").map((st) => res.legs.find((l) => l.to === st.address)).filter((l): l is { to: Address; amount: bigint } => !!l && l.amount > 0n);
      setLastFund(failed.length ? { hub: pool[0], legs: failed } : null);
      setXQuote(null);
      void refresh(posRef.current);
      toast({ kind: res.refunded || res.ok === 0 || failed.length ? "err" : "ok", text: res.refunded ? "The bridge refunded your deposit - nothing reached the bundle." : res.ok === 0 ? "The bridge didn't deliver - see Results." : failed.length ? `${failed.length} payout${failed.length === 1 ? "" : "s"} failed - the USDC is in the first wallet. Retry failed below.` : `Funded ${pool.length} wallet${pool.length === 1 ? "" : "s"} from ${cq.quote.origin.chain} · fee 1%` });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Cross-chain funding failed.") }); }
    finally { setBusy(false); }
  }, [xQuote, token, xPool, refresh, toast, oneTx]);
  const retryFund = useCallback(async () => {
    if (!lastFund) return;
    setBusy(true);
    try {
      const res = await retryPayouts(lastFund.hub, lastFund.legs, (st) => setLegs((cur) => cur.map((c) => st.find((x) => x.address.toLowerCase() === c.address.toLowerCase()) ?? c)));
      const still = res.states.map((st, i) => (st.phase === "failed" ? lastFund.legs[i] : null)).filter((x): x is NonNullable<typeof x> => !!x);
      setLastFund(still.length ? { ...lastFund, legs: still } : null);
      toast({ kind: still.length ? "err" : "ok", text: still.length ? `${still.length} payout${still.length === 1 ? "" : "s"} still failing` : "Every payout delivered" });
      void refresh(posRef.current);
    } finally { setBusy(false); }
  }, [lastFund, refresh, toast, E]);

  // RESUME A STRANDED FUND (Elysium): a bundle wallet (the hub) holds the deposit but the other wallets are still empty
  // (a lost fan-out, a relay restart, a reload) - one transaction from the hub pays them all, no new deposit.
  const resume = useMemo(() => {
    if (!E.resumeFromHub || positions.length < 2) return null;
    const hub = positions.reduce((a, b) => (b.usdc > a.usdc ? b : a));
    const empty = positions.filter((p) => p.address !== hub.address && p.usdc < E.ownGasReserve);
    if (!empty.length || hub.usdc < E.ownGasReserve * BigInt(empty.length + 1) * 2n) return null;
    return { hub, empty };
  }, [E, positions]);
  const resumeFund = useCallback(async () => {
    if (!resume || !E.resumeFromHub) return;
    setBusy(true); setLegs([]); setLastRun(null); setLastFund(null);
    try {
      const res = await E.resumeFromHub({ address: resume.hub.address, secret: resume.hub.secret, amount: 0n }, positions.filter((p) => p.address !== resume.hub.address).map((p) => ({ address: p.address, balance: p.usdc })), setLegs);
      const bad = res.states.filter((st) => st.phase === "failed").length;
      toast({ kind: bad ? "err" : "ok", text: bad ? `Resume failed - the ${Q} is still in the first wallet. See Results.` : `Funded ${res.ok} wallet${res.ok === 1 ? "" : "s"} with ${E.fmt(res.each)} ${Q} each from the first wallet.` });
      void refresh(posRef.current);
    } catch (e: any) { toast({ kind: "err", text: explainTradeError(e) || "Resume failed." }); }
    finally { setBusy(false); }
  }, [resume, E, positions, refresh, toast, Q]);

  // FUND FROM THE CHAIN THIS ONE BRIDGES FROM (Elysium: HyperEVM, 1%): bridged into your own address, then the fan-out.
  const fundBridged = useCallback(async () => {
    if (!E.cross || !token || !address) return;
    const pool = xPool();
    if (!pool.length) { toast({ kind: "err", text: `Enter how much ${Q} each wallet gets.` }); return; }
    setBusy(true); setLegs([]); setLastRun(null); setLastFund(null);
    try {
      const res = await E.cross.fund({ owner: address, wallets: pool, referrer, onLeg: setLegs });
      void refresh(posRef.current);
      const bad = res.states.filter((st) => st.phase === "failed").length;
      toast({ kind: bad ? "err" : "ok", text: bad ? `${bad} payout${bad === 1 ? "" : "s"} failed - the ${Q} is in the first wallet. See Results.` : `Funded ${pool.length} wallet${pool.length === 1 ? "" : "s"} from ${E.cross.from} · fee 1%` });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Funding failed.") }); }
    finally { setBusy(false); }
  }, [E, token, address, xPool, referrer, refresh, toast, Q]);

  // FUND EXISTING WALLETS any time (ticked ones, else all): one transaction, each gets `each` USDC + gas.
  // Top up gas: only wallets too low to pay for their own sell get the gas allowance.
  const fundExisting = useCallback((gasOnly: boolean) => {
    if (gasOnly) {
      const pool = fundTargets.filter((p) => (p.gasUsdc ?? p.usdc) < LEG_GAS_USDC);
      if (!pool.length) { toast({ kind: "info", text: "Every wallet has enough gas." }); return; }
      void fundOnly(pool.map((p) => ({ address: p.address, secret: p.secret, buyUsdc: E.gasTopUp }))); // + the 0.05 gas each
      return;
    }
    const pool = xPool();
    if (!pool.length) { toast({ kind: "err", text: fundMode === "custom" ? "No amounts matched these wallets: one per line, or 0xaddress,amount." : `Enter how much ${Q} each wallet gets.` }); return; }
    const legs = pool.map((p) => ({ address: p.address, secret: p.secret, buyUsdc: p.amount }));
    void (pair ? pairOpen(legs, false) : fundOnly(legs)); // a pair token's wallets are funded with its stock (bought in USDC)
  }, [fundTargets, xPool, fundMode, fundOnly, toast, pair, pairOpen, LEG_GAS_USDC, E, Q]);
  // The Fund panel's one-line, itemised cost: platform fee, bridge provider (cross chain), gas.
  const fundDisclosure = useMemo(() => {
    const pool = xPool();
    if (fundFrom === "arc") {
      const plan = sameChainPlan(pool);
      return fundFeeLine({ crossChain: false, platformUsd: usdOf(plan.fee), providerUsd: null, gasUsd: usdOf(plan.hubGas) });
    }
    if (E.cross) return E.cross.note;
    if (!xQuote) return "Platform fee 1% · bridge provider fee and gas are quoted before you sign";
    return fundFeeLine({ crossChain: true, platformUsd: xQuote.quote.fees.appUsd, providerUsd: xQuote.quote.fees.relayerUsd, gasUsd: (xQuote.quote.fees.gasUsd ?? 0) + Number(xQuote.hubGas) / 1e6 });
  }, [fundFrom, xPool, xQuote, E, usdOf]);

  const openBundle = useCallback(() => {
    if (!seed) { toast({ kind: "err", text: "Unlock your wallets first." }); return; }
    if (!token || !amounts.some((a) => a > 0n)) { toast({ kind: "err", text: "Set a budget / per-wallet amounts first." }); return; }
    // The active wallets in order, then fresh ones (an archived wallet is never funded again by Build); up to 300 keys,
    // derived in yielding slices so the page stays responsive while they're made.
    const { set, ids } = buildIds(setRef.current, amounts.length, BUNDLE_MAX_WALLETS);
    if (ids.length < amounts.length) toast({ kind: "info", text: `The bundle is at ${BUNDLE_MAX_WALLETS} wallets: using ${ids.length}. Archive some to add new ones.` });
    if (set !== setRef.current) saveSet(set);
    void walletsFor(ids).then((ws) => {
      const legs: BundleLeg[] = ws.map((w, i) => ({ address: getAddress(w.address), secret: w.secret, buyUsdc: amounts[i] })).filter((l) => l.buyUsdc > 0n);
      if (pair) return pairOpen(legs, buildMode !== "fund"); // a Uni-stock pair token: USDC in, the wallets hold the stock
      return buildMode === "fund" ? fundOnly(legs) : buy(legs);
    });
  }, [seed, token, amounts, buy, fundOnly, buildMode, toast, saveSet, walletsFor, pair, pairOpen]);

  // Buys and sells of a PORTION (bulk or slow) run in the trade desk; these keep the cost basis in step.
  const onSold = useCallback((w: Address, sold: bigint, held: bigint) => { if (token) scaleCostBySold(token, w, sold, held); }, [token]);
  const onBought = useCallback((w: Address, usdc: bigint) => { if (token) addCost(token, w, usdc); }, [token]);
  // Latest positions for the desk's refresh (a slow run outlives many renders).
  const posRef = useRef<Wallet[]>(positions);
  posRef.current = positions;
  const refreshNow = useCallback(() => refresh(posRef.current), [refresh]);
  // Wallets holding tokens approve the one-tx trade router once (all at the same moment), so a bulk sell is ONE
  // transaction with no approval step when you click. Once per token per page load; wallets without gas are skipped.
  const primedRef = useRef("");
  useEffect(() => {
    if (!token || busy || !E.caps.approvals) return;
    const holders = positions.filter((w) => w.tokens > 0n);
    const key = `${token}:${holders.map((w) => w.address).join(",")}`;
    if (!holders.length || primedRef.current === key) return;
    primedRef.current = key;
    void primeTraderApprovals(token, holders).catch(() => 0);
  }, [token, positions, busy, E]);

  // ── SWEEP: reclaim every wallet's tokens + USDC to the connected wallet (no fee, own funds) ──
  // the results line says "Swept" for a sweep (its legs read "selling" like a sell's); a desk trade clears it
  const sweptRef = useRef(false);
  const deskLegs = useCallback((l: LegState[]) => { sweptRef.current = false; setLegs(l); }, []);
  const sweep = useCallback(async () => {
    if (!token || !address) return;
    // the selected wallets when any are ticked, else every wallet
    const funded = positions.filter((p) => (selected.size ? selected.has(p.address.toLowerCase()) : true) && (p.tokens > 0n || p.usdc > 0n));
    if (!funded.length) { toast({ kind: "info", text: selected.size ? "The selected wallets hold nothing to sweep." : "Nothing to sweep." }); return; }
    setBusy(true); setLegs([]);
    try {
      const res = await sweepBundle({ token, to: address as Address, wallets: funded.map((p) => ({ address: p.address, secret: p.secret })), onLeg: setLegs });
      res.states.forEach((st, i) => { if (st.phase === "done") scaleCost(token, funded[i].address, 100); }); // swept out → no basis left
      await refresh(positions);
      toast({ kind: res.swept ? "ok" : "info", text: res.swept ? `Swept ${res.swept} wallet${res.swept === 1 ? "" : "s"} to your wallet` : "Nothing swept." });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Sweep failed.") }); }
    finally { setBusy(false); }
  }, [token, address, positions, selected, refresh, toast, E]);

  // ── APPROVE ALL: one max approval per wallet (venue for sells, router for buys) so each trade is one tx ──
  const approveEvery = useCallback(async () => {
    if (!token || !positions.length) return;
    setBusy(true); setLegs([]);
    try {
      const res = await approveAll({ token, wallets: positions.map((p) => ({ address: p.address, secret: p.secret })), onLeg: setLegs });
      await refresh(positions);
      const already = res.states.filter((s) => s.phase === "skipped").length;
      toast({ kind: res.ok || already ? "ok" : "err", text: res.ok ? `Approved ${res.ok} wallet${res.ok === 1 ? "" : "s"}${already ? ` · ${already} already were` : ""}` : already ? "Every wallet is already approved" : "No wallet approved." });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Approve failed.") }); }
    finally { setBusy(false); }
  }, [token, positions, refresh, toast]);

  // ── ONE ROW: buy or sell the row slider's % of that wallet (its tokens, or its USDC above the gas reserve) ──
  const rowTrade = useCallback(async (w: Wallet, side: "buy" | "sell") => {
    if (!token) return;
    const k = w.address.toLowerCase();
    const bp = BigInt(Math.round((rowPct[k] ?? 100) * 100));
    const base = side === "sell" ? w.tokens : w.usdc > OWN_BUY_GAS_RESERVE ? w.usdc - OWN_BUY_GAS_RESERVE : 0n;
    const amount = (base * bp) / 10_000n;
    if (amount <= 0n) { toast({ kind: "info", text: side === "sell" ? "This wallet holds no tokens." : `This wallet has no spendable ${Q}.` }); return; }
    setRowBusy((s) => new Set(s).add(k));
    // this wallet ALONE: its leg is the run the results panel prices (summary) and retries (Retry failed)
    setLastRun({ side, legs: [{ address: w.address, secret: w.secret, amount, held: w.tokens }] }); setLastFund(null);
    try {
      const res = await runLegsBulk({ token, side, legs: [{ address: w.address, secret: w.secret, amount }], feeBps: feeOf(positions.length), onLeg: deskLegs });
      if (res.ok) {
        if (side === "sell") scaleCostBySold(token, w.address, amount, w.tokens); else addCost(token, w.address, amount);
        toast({ kind: "ok", text: `${side === "sell" ? "Sold" : "Bought"} · ${short(w.address)}` });
      } else toast({ kind: "err", text: res.states[0]?.note ?? `${side} failed` });
      await refresh(posRef.current);
    } catch (e: any) { toast({ kind: "err", text: explainTradeError(e) || `${side === "sell" ? "Sell" : "Buy"} failed.` }); }
    finally { setRowBusy((s) => { const n = new Set(s); n.delete(k); return n; }); }
  }, [token, rowPct, positions.length, refresh, toast, deskLegs, E, Q, OWN_BUY_GAS_RESERVE]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── RETRY FAILED: the last run's failed wallets go again (sized to what each holds now), results merged in place ──
  const [lastRun, setLastRun] = useState<DeskRun | null>(null);
  const onRunTrade = useCallback((r: DeskRun) => { setLastRun(r); setLastFund(null); }, []);
  const retryFailed = useCallback(async () => {
    if (!token || !lastRun || busy) return;
    const failed = new Set(legs.filter((l) => l.phase === "failed").map((l) => l.address.toLowerCase()));
    const pick = lastRun.legs.filter((l) => failed.has(l.address.toLowerCase()));
    if (!pick.length) return;
    setBusy(true);
    try {
      const fresh = await readBundlePositions(token, pick.map((l) => l.address));
      const again = pick.map((l, i) => ({ ...l, held: fresh[i]?.ok ? fresh[i].tokens : l.held, amount: fresh[i]?.ok ? clampLeg(lastRun.side, l.amount, fresh[i], OWN_BUY_GAS_RESERVE) : l.amount }));
      const gone = again.filter((l) => l.amount <= 0n);
      const go = again.filter((l) => l.amount > 0n);
      const merge = (st: LegState[]) => setLegs((cur) => cur.map((c) => st.find((x) => x.address.toLowerCase() === c.address.toLowerCase()) ?? c));
      merge(gone.map((l) => ({ address: l.address, phase: "skipped" as const, note: lastRun.side === "sell" ? `no $${symbol} left` : `no spendable ${Q} left` })));
      if (go.length) {
        const res = await runLegsBulk({ token, side: lastRun.side, legs: go, feeBps: feeOf(positions.length), oneTx, referrer, onLeg: merge });
        res.states.forEach((st, i) => { if (st.phase === "done") (lastRun.side === "sell" ? scaleCostBySold(token, go[i].address, go[i].amount, go[i].held) : addCost(token, go[i].address, go[i].amount)); });
        const bad = res.states.filter((st) => st.phase === "failed").length;
        toast({ kind: bad ? "err" : "ok", text: `Retry: ${res.ok}/${go.length} landed${bad ? ` · ${bad} still failing` : ""}` });
      }
      await refresh(posRef.current);
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Retry failed.") }); }
    finally { setBusy(false); }
  }, [token, lastRun, busy, legs, symbol, positions.length, refresh, toast, oneTx, referrer, E, Q, OWN_BUY_GAS_RESERVE]);

  // ── RECOVER: re-derive this wallet's bundle wallets and load any that hold funds ──
  const recover = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    try {
      const s = await getBundleSeed();
      // this launch's set (the default 300 and every index ever handed out) + the legacy shared set (≤100), derived
      // without freezing the page. The launch wallets come first, so position < nScan is a launch index.
      const nScan = scanCount(setRef.current, BUNDLE_MAX_WALLETS);
      const derived = await deriveRecoverySetAsync(s, token, nScan);
      const ids = derived.map((d, i) => (i < nScan ? tid(d.index) : lid(d.index)));
      derived.forEach((d, i) => rememberKey(ids[i], { address: getAddress(d.address), secret: d.secret }));
      const read = await readBundlePositionsAll(token, derived.map((d) => d.address));
      const scanned = new Map(derived.map((d, i) => [d.address.toLowerCase(), read[i]]));
      setArchBal(scanned); setKeysTick((n) => n + 1);
      // every wallet holding funds joins the set (an archived one stays archived and shows its funds there)
      const funded = ids.filter((_, i) => read[i]?.ok && (read[i].usdc > 0n || read[i].tokens > 0n));
      const set = ensure(setRef.current, [...funded, ...importedRef.current.map((w) => xid(w.address))], BUNDLE_MAX_WALLETS);
      if (set !== setRef.current) saveSet(set);
      const act = await walletsFor(set.active, s);
      const prev = new Map(posRef.current.map((p) => [p.address.toLowerCase(), p]));
      // a wallet whose read failed this time keeps its last balances (flagged) instead of vanishing or showing 0
      const list: Wallet[] = act.map((w) => {
        const k = w.address.toLowerCase(), r = scanned.get(k), was = prev.get(k);
        if (r?.ok) return { address: w.address, secret: w.secret, usdc: r.usdc, tokens: r.tokens, gasUsdc: r.gasUsdc };
        if (r && was) return { ...was, unread: true };
        return was ?? { address: w.address, secret: w.secret, usdc: 0n, tokens: 0n, ...(r ? { unread: true } : {}) };
      });
      const unread = read.filter((r) => !r.ok).length;
      setPositions(list);
      void loadApprovals(list);
      if (list.some((w) => !scanned.has(w.address.toLowerCase()))) void refresh(list); // imported wallets: read now
      const n = list.filter((w) => w.unread || w.usdc > 0n || w.tokens > 0n).length;
      toast({ kind: unread ? "err" : n ? "ok" : "info", text: unread
        ? `Recovered ${n} wallet${n === 1 ? "" : "s"} · ${unread} couldn't be read (RPC busy) - press Recover again`
        : n ? `Recovered ${n} wallet${n === 1 ? "" : "s"}` : "No bundle wallets hold a balance for this token." });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Couldn't recover.") }); }
    finally { setBusy(false); }
  }, [token, toast, loadApprovals, saveSet, walletsFor, refresh, E]);

  // Auto-load: once unlocked, pull any wallets already bundled for THIS token into the manage view,
  // so the user picks up where they left off (buy more / sell) instead of funding from scratch. Runs
  // once per token; the seed is cached from unlock, so no second signature.
  useEffect(() => {
    if (!seed || !token || busy) return;
    if (autoLoaded === token) return;
    setAutoLoaded(token);
    void recover();
  }, [seed, token, busy, autoLoaded, recover]);

  const importKeys = useCallback((importText: string) => {
    const found = [...importText.matchAll(/(?:0x)?([0-9a-fA-F]{64})/g)].map((m) => `0x${m[1]}` as Hex);
    if (!found.length) { toast({ kind: "err", text: "Paste one private key per line (64 hex characters)." }); return; }
    const have = new Set(positions.map((p) => p.address.toLowerCase()));
    const added: Wallet[] = [];
    for (const k of found) {
      try {
        const address = getAddress(privateKeyToAccount(k).address);
        if (have.has(address.toLowerCase()) || added.some((w) => w.address === address)) continue;
        added.push({ address, secret: k, usdc: 0n, tokens: 0n });
      } catch { /* not a valid key */ }
    }
    if (!added.length) { toast({ kind: "info", text: "Those wallets are already in the list." }); return; }
    importedRef.current = [...importedRef.current, ...added];
    for (const w of added) rememberKey(xid(w.address), w);
    const set = ensure(setRef.current, added.map((w) => xid(w.address)), BUNDLE_MAX_WALLETS);
    saveSet(set);
    if (rememberKeys) void persistVault(true);
    const merged = [...positions, ...added.filter((w) => set.active.includes(xid(w.address)))];
    setPositions(merged); void refresh(merged);
    toast({ kind: "ok", text: `Added ${added.length} wallet${added.length === 1 ? "" : "s"}${rememberKeys ? " · remembered, encrypted" : " for this tab"}` });
  }, [positions, refresh, toast, saveSet, rememberKeys, persistVault]);
  // Wallets handed over from /tools (a multisend that just funded them): added once the bundle is unlocked.
  const [handoff, setHandoff] = useState<ReturnType<typeof peekHandoff>>(null);
  useEffect(() => { setHandoff(peekHandoff()); }, []); // after mount: see `seed`
  useEffect(() => {
    if (!seed || busy || !peekHandoff()) return;
    const h = takeHandoff();
    if (h?.keys.length) importKeys(h.keys.join("\n"));
  }, [seed, busy, importKeys]);

  const exportCsv = useCallback(() => {
    if (!positions.length) return;
    const body = ["address,privateKey", ...positions.map((p) => `${p.address},${p.secret}`)].join("\n");
    const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `${symbol.toLowerCase()}-bundle-wallets.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [positions, symbol]);

  // ── live totals + P&L ──
  const price = meta?.priceUsd ?? 0;
  /** A wallet's P&L. On-chain when its indexed trades account for what it holds (bought − sold ≈ balance
   *  within 2%); otherwise this browser's cost basis, flagged as an estimate. */
  // per-wallet average-cost ledger over the bundle's own wallets (the selected ones scope the history panel)
  const walletSet = useMemo(() => new Set(positions.map((p) => p.address.toLowerCase())), [positions]);
  const ledger = useMemo(() => walletLedger(trades, walletSet), [trades, walletSet]);
  const realizedAll = useMemo(() => [...ledger.byWallet.values()].reduce((a, w) => a + w.realized, 0), [ledger]);
  const pnlOf = useCallback((p: Wallet) => {
    const lw = ledger.byWallet.get(p.address.toLowerCase());
    const extra = { realized: lw ? lw.realized : null as number | null, avgEntry: lw && lw.held > 0 ? lw.avgEntry : null as number | null, basis: lw ? lw.cost : null as number | null };
    return { ...pnlCore(p), ...extra };
  }, [ledger, book, price, token, usdOf]); // eslint-disable-line react-hooks/exhaustive-deps
  const pnlCore = (p: Wallet) => {
    const held = Number(p.tokens / TOK);
    const b = book.get(p.address.toLowerCase());
    if (b && b.n > 0 && Math.abs(b.buyTok - b.sellTok - held) <= Math.max(1, 0.02 * Math.max(held, b.buyTok))) {
      return { pnl: held * price + b.sellUsd - b.buyUsd, bought: b.buyUsd, sold: b.sellUsd, onchain: true };
    }
    const inv = token ? usdOf(readCost(token, p.address)) : 0;
    // Nothing bought on record: there is no P&L to show (a wallet holding only its gas money is not "up").
    if (inv <= 0) return { pnl: null as number | null, bought: 0, sold: 0, onchain: false };
    return { pnl: held * price + usdOf(p.usdc) - inv as number | null, bought: inv, sold: 0, onchain: false };
  };
  const totals = useMemo(() => {
    let tokens = 0n, usdc = 0n, bought = 0, sold = 0, pnl = 0, est = 0, hasPnl = false;
    for (const p of positions) {
      tokens += p.tokens; usdc += p.usdc;
      const r = pnlOf(p); bought += r.bought; sold += r.sold;
      if (r.pnl != null) { pnl += r.pnl; hasPnl = true; if (!r.onchain) est++; }
    }
    const value = (Number(tokens / TOK) * price) + usdOf(usdc);
    const supplyPct = Number((tokens * 1_000_000n) / SUPPLY) / 10_000;
    const lowGas = positions.filter((p) => p.tokens > 0n && p.usdc < LEG_GAS_USDC).length;
    return { tokens, usdc, invested: bought, sold, value, pnl, est, supplyPct, lowGas, hasPnl };
  }, [positions, price, pnlOf, usdOf, LEG_GAS_USDC]);
  const legOf = useMemo(() => new Map(legs.map((l) => [l.address.toLowerCase(), l])), [legs]);
  // The flow strip: Wallets → Fund → Buy/Sell → Results, from every wallet's stage and the last run.
  const flowSteps = useMemo(() => {
    const c = flowCounts(positions.map((p) => ({ quote: p.usdc, tokens: p.tokens, unread: p.unread })), LEG_GAS_USDC);
    const t = tallyLegs(legs), all = legs.length - t.skipped;
    return [
      { n: 1, label: "Wallets", value: `${positions.length} active`, target: "bundle-step-wallets" },
      { n: 2, label: "Fund", value: c["needs gas"] ? `${c["needs gas"]} need gas` : `${c.funded + c.holding} funded`, tone: c["needs gas"] ? "warn" as const : undefined, target: "bundle-step-fund" },
      // Three steps (owner 2026-11-02): the last run's result shows on Trade once there is one.
      { n: 3, label: "Trade", value: legs.length ? `${t.landed}/${all}${t.failed ? ` · ${t.failed} failed` : t.working ? " …" : ""}` : `${c.holding + c["needs gas"]} holding`, tone: !legs.length || t.working ? undefined : t.failed ? "down" as const : "up" as const, target: legs.length ? "bundle-step-results" : "bundle-step-trade" },
    ];
  }, [positions, legs, LEG_GAS_USDC]);
  const sorted = useMemo(() => {
    const v = (p: Wallet) => sort.k === "tokens" ? Number(p.tokens / TOK) : sort.k === "usdc" ? Number(p.usdc)
      : sort.k === "value" ? Number(p.tokens / TOK) * price + usdOf(p.usdc) : pnlOf(p).pnl ?? -Infinity;
    return [...positions].sort((a, b) => (sort.desc ? v(b) - v(a) : v(a) - v(b)));
  }, [positions, sort, price, pnlOf, usdOf]);
  const sortBy = (k: SortKey) => setSort((s) => ({ k, desc: s.k === k ? !s.desc : true }));
  const pick = (f: (p: Wallet) => boolean) => setSelected(new Set(positions.filter(f).map((p) => p.address.toLowerCase())));

  // Any Arc address people paste: a token loads as is; a POOL (what Dexscreener shows) loads its non-USDC token, said so.
  const loadPasted = async (addr: Address) => {
    const r: Awaited<ReturnType<typeof resolvePastedToken>> = await resolvePastedToken(addr).catch(() => ({ token: addr, symbol: "" }));
    if ("error" in r) { toast({ kind: "err", text: r.error }); return; }
    if (r.pool) toast({ kind: "info", text: `That's the ${r.pool.pair} pool - loaded its token $${r.symbol} (${r.token.slice(0, 6)}…${r.token.slice(-4)}).` });
    setTokenInput(r.token);
    setToken(r.token); setPositions([]); setSeed((s) => s); // keep seed; new token's positions reload on recover/buy
    try { const u = new URL(window.location.href); u.searchParams.set("token", r.token); window.history.replaceState(null, "", u.toString()); } catch { /* not in a browser */ }
  };
  // a ?token= that is really a pool address resolves the same way, once
  const pastedChecked = useRef("");
  useEffect(() => {
    if (!token || pastedChecked.current === token) return;
    pastedChecked.current = token;
    void resolvePastedToken(token).then((r) => { if (!("error" in r) && r.pool) void loadPasted(token); }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  // recent tokens (this browser): the landing state lists them, newest first
  const [recentTokens, setRecentTokens] = useState<{ token: Address; symbol: string }[]>([]);
  // after mount: see `seed` (merged under anything added meanwhile)
  useEffect(() => { try { const saved = JSON.parse(localStorage.getItem(E.chain === "arc-mainnet" ? "bundle:recent" : `bundle:recent:${E.chain}`) || "[]") as { token: Address; symbol: string }[]; if (Array.isArray(saved) && saved.length) setRecentTokens((cur) => (cur.length ? [...cur, ...saved.filter((x) => !cur.some((c) => c.token.toLowerCase() === String(x.token).toLowerCase()))] : saved)); } catch { /* private window */ } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!token || !meta?.symbol) return;
    setRecentTokens((cur) => {
      const next = [{ token, symbol: meta.symbol }, ...cur.filter((x) => x.token.toLowerCase() !== token.toLowerCase())].slice(0, 8);
      try { localStorage.setItem(E.chain === "arc-mainnet" ? "bundle:recent" : `bundle:recent:${E.chain}`, JSON.stringify(next)); } catch { /* private window */ }
      return next;
    });
  }, [token, meta?.symbol, E.chain]);
  const confirmToken = () => {
    const t = tokenInput.trim();
    if (!isEvm(t)) { toast({ kind: "err", text: "Enter a valid 0x token address." }); return; }
    void loadPasted(getAddress(t));
  };

  const holders = positions.filter((p) => p.tokens > 0n);
  // the selected wallets' P&L: cost basis held, unrealized (at today's price) and realized, from the ledger
  const selPnl = useMemo(() => {
    if (!selected.size) return "";
    let basis = 0, unreal = 0, real = 0;
    for (const p of positions) {
      if (!selected.has(p.address.toLowerCase())) continue;
      const lw = ledger.byWallet.get(p.address.toLowerCase());
      if (!lw) continue;
      basis += lw.cost; real += lw.realized; unreal += Number(p.tokens / TOK) * price - lw.cost;
    }
    const f = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
    return ` · cost ${f(basis)} · unrealized ${f(unreal)} · realized ${f(real)}`;
  }, [selected, positions, ledger, price]);
  const visible = sorted.filter((p) => view === "all" || (view === "holding" ? p.tokens > 0n : p.tokens === 0n));
  const allTicked = visible.length > 0 && visible.every((p) => selected.has(p.address.toLowerCase()));
  const needApprove = E.caps.approvals ? positions.filter((p) => { const a = approvals[p.address.toLowerCase()]; return !a || !a.sell || !a.buy; }).length : 0;
  const resetPnl = () => {
    if (!token) return;
    // Re-base every wallet's cost to what it holds now (tokens at today's price + USDC).
    for (const p of positions) {
      const now = (E.decimals === 6 ? BigInt(Math.round((Number(p.tokens / TOK) * price) * 1e6)) : qUsd > 0 ? BigInt(Math.round((Number(p.tokens / TOK) * price) / qUsd * 10 ** E.decimals)) : 0n) + p.usdc;
      try { localStorage.setItem(ckey(token, p.address), now.toString()); } catch { /* private window */ }
    }
    setPositions([...positions]);
    toast({ kind: "ok", text: "P&L reset to current value" });
  };
  // WINDOWED desktop rows: past WINDOW_FROM wallets only the rows in (and near) view are mounted; spacer rows keep the
  // scrollbar honest. Rows are ~ROW_H tall (measured 2026-10-29); the overscan absorbs the ones that wrap taller.
  const tableRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const scrollRaf = useRef(0);
  const onTableScroll = () => { if (scrollRaf.current) return; scrollRaf.current = requestAnimationFrame(() => { scrollRaf.current = 0; setScrollTop(tableRef.current?.scrollTop ?? 0); }); };
  const win = useMemo(() => windowRows(visible.length, scrollTop, 560, ROW_H, 8, WINDOW_FROM), [visible.length, scrollTop]);
  // SHIFT-CLICK: select or clear every row between the last one clicked and this one (in the order shown).
  const anchorRef = useRef<string | null>(null);
  const visibleRef = useRef<Wallet[]>([]);
  visibleRef.current = visible;
  const toggleRange = (a: string, shift: boolean) => {
    const span = shift ? shiftSpan(visibleRef.current.map((w) => w.address.toLowerCase()), anchorRef.current, a) : [a];
    setSelected((cur) => {
      const n = new Set(cur);
      const on = !cur.has(a);
      for (const k of span.length ? span : [a]) { if (on) n.add(k); else n.delete(k); }
      return n;
    });
    anchorRef.current = a;
  };
  // STABLE row callbacks (one set per address, forever): with React.memo + rowEq, a refresh tick re-renders only the rows
  // whose data changed - 300 wallets stay smooth. Each callback reads the latest handlers through a ref.
  const hRef = useRef({ toggle: toggleRange, setPct: (_a: string, _v: number) => {}, trade: (_a: string, _s: "buy" | "sell") => {}, copy: (_a: string) => {} });
  hRef.current = {
    toggle: toggleRange,
    setPct: (a, v) => setRowPct((m) => ({ ...m, [a]: v })),
    trade: (a, side) => { const w = posRef.current.find((x) => x.address.toLowerCase() === a); if (w) void rowTrade(w, side); },
    copy: (a) => { const w = posRef.current.find((x) => x.address.toLowerCase() === a); void navigator.clipboard?.writeText(w?.address ?? a); toast({ kind: "ok", text: "Address copied" }); },
  };
  const fnCache = useRef(new Map<string, Pick<RowProps, "toggle" | "setPct" | "onTrade" | "onCopy">>());
  const fnsFor = (a: string) => {
    let f = fnCache.current.get(a);
    if (!f) {
      f = { toggle: (shift?: boolean) => hRef.current.toggle(a, !!shift), setPct: (v: number) => hRef.current.setPct(a, v), onTrade: (side: "buy" | "sell") => hRef.current.trade(a, side), onCopy: () => hRef.current.copy(a) };
      fnCache.current.set(a, f);
    }
    return f;
  };
  // Row numbers: the wallet's place in the list (#1 first), the numbers the trade desk's wallet range uses.
  const noOf = useMemo(() => new Map(positions.map((w, i) => [w.address.toLowerCase(), i + 1])), [positions]);
  const rowProps = (p: Wallet): RowProps => {
    const a = p.address.toLowerCase();
    return {
      p, r: pnlOf(p), price, totalTokens: totals.tokens, no: noOf.get(a), label: (() => { const id = idOf.current.get(a); return id ? idLabel(id) : ""; })(),
      selected: selected.has(a), approval: approvals[a], leg: legOf.get(a),
      pct: rowPct[a] ?? 100, working: rowBusy.has(a), busy, E, qUsd, ...fnsFor(a),
    };
  };

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-4">
      {/* Header strip: token, price, live position */}
      <div className="glass flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3">
        <div className="min-w-0">
          <h1 className="page-title leading-tight">Bundle dashboard{meta ? <span className="text-mut"> · ${meta.symbol}</span> : null}</h1>
          {E.chain === "elysium-mainnet" && token && <PairRiskFor token={token} className="mt-1" />}
          {E.chain === "elysium-mainnet" && <RelayNotice className="mt-1" />}
          <p className="text-[11px] text-mut">Up to {BUNDLE_MAX_WALLETS} wallets · fee {feePct}% on buys and sells</p>
        </div>
        <div className="flex min-w-[240px] flex-1 items-center gap-2">
          <input value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") confirmToken(); }} data-early={`bundle-token-${E.chain}` /* pasted before hydration: kept (lib/client/earlyInput.ts) */} placeholder="Token address 0x…"
            className="min-w-0 flex-1 text-ellipsis rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-[12px] text-fg outline-none focus:border-acc/50" />
          <button onClick={confirmToken} className="btn btn-primary !min-h-9 shrink-0 px-4 text-[13px]">Load</button>
        </div>
        {token && (
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
            <Stat label="Price" value={price ? `$${fmtPrice(price)}` : "-"} />
            <Stat label="Holding" value={`${fmtTok(totals.tokens)} · ${totals.supplyPct.toFixed(2)}%`} />
            <Stat label="Value" value={fmtUsd(totals.value)} />
            <Stat label="P&L" value={fmtUsd(totals.pnl)} tone={totals.pnl >= 0 ? "up" : "down"} />
            {<Stat label="Realized" value={fmtUsd(realizedAll)} tone={realizedAll >= 0 ? "up" : "down"} />}
          </div>
        )}
        {isConnected && <span className="shrink-0 rounded-lg border border-white/10 px-2.5 py-1 text-[11px] text-mut">Wallet {bal !== null ? fmtUsdc(bal) : "…"} {Q}</span>}
      </div>

      {!token ? (
        <div className="glass mx-auto max-w-2xl space-y-4 p-5 text-[13px]">
          <div>
            <h2 className="font-display text-base font-bold text-fg">{E.chain === "arc-mainnet" ? "Bundle any Arc token" : `Bundle any ${E.label} token`}</h2>
            <p className="mt-1 text-mut">Paste its address above to start.</p>
          </div>
          {/* Elysium: claim holder rewards + creator fees for every wallet of every bundle, in one press */}
          {E.chain === "elysium-mainnet" && address && <BundleCollectAll owner={address as Address} seed={seed} imported={() => importedRef.current} onUnlock={() => void unlock()} referrer={referrer} />}
          {recentTokens.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] text-mut">Recent</div>
              <div className="flex flex-wrap gap-1.5">
                {recentTokens.map((t) => <button key={t.token} onClick={() => void loadPasted(t.token)} className="rounded-lg border border-white/10 px-2.5 py-1 font-mono text-[12px] text-fg hover:border-acc/40">${t.symbol || "?"} <span className="text-mut">{t.token.slice(0, 6)}…{t.token.slice(-4)}</span></button>)}
              </div>
            </div>
          )}
          {/* The flow at a glance (owner 2026-11-02: wallets, then fund, then trade). */}
          <ol className="grid grid-cols-3 gap-2 text-[12px]">
            {[["1", "Wallets", "Create or import"], ["2", "Fund", "One amount, all wallets"], ["3", "Trade", "Buy, sell or sweep"]].map(([n, t, d]) => (
              <li key={n} className="rounded-xl bg-white/[0.03] px-3 py-2.5">
                <div className="font-mono text-[10px] text-acc">{n}</div>
                <div className="font-semibold text-fg">{t}</div>
                <div className="text-[11px] text-mut">{d}</div>
              </li>
            ))}
          </ol>
          <p className="text-[11px] text-mut">Your keys never leave this browser.</p>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
          {/* LEFT: chart, wallets, tape */}
          <div className="min-w-0 space-y-4">
            {meta?.pool ? <BundleMarket chain={E.chain} token={token} pool={meta.pool} wallets={positions.map((p) => p.address)} external={!!meta.external} supply={meta.supply} />
              : <div className="glass grid h-72 place-items-center text-[12px] text-mut">Loading chart…</div>}

            {/* CLAIMS (owner 2026-11-09: "add claim creator fees there, and bundlers wallets as well to claim their
                dividends"; the old "Collect" card sat under the results and wasn't found): this token's creator fees and
                holder dividends for every bundle wallet, then every bundle you ran. Both always show, 0 included. */}
            {E.chain === "elysium-mainnet" && (
              <section id="bundle-claims" className="glass space-y-2.5 p-4 text-[12px]">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="font-display text-[15px] font-bold">Claim creator fees and dividends</h2>
                  <span className="text-[11px] text-mut">Each wallet pays its own claim gas in {Q}</span>
                </div>
                <BundleCreatorFees bare token={token} wallets={positions} />
                {address
                  ? <BundleCollectAll bare owner={address as Address} seed={seed} imported={() => importedRef.current} onUnlock={() => void unlock()} referrer={referrer} />
                  : <p className="rounded-xl border border-white/[0.06] bg-black/20 p-3 text-mut">Connect your wallet to collect from every bundle you ran.</p>}
              </section>
            )}

            {positions.length > 0 && (
              <section className="glass overflow-hidden p-0">
                {/* Title + tools */}
                <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] px-4 py-3">
                  <h2 className="font-display text-[15px] font-bold">Wallets</h2>
                  <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-mut">{positions.length}</span>
                  <div className="ml-auto flex items-center gap-1.5 text-[12px]">
                    {!E.caps.approvals ? null : needApprove > 0 ? (
                      <button onClick={approveEvery} disabled={busy} title="One-time approval per wallet, so every later buy or sell is a single transaction"
                        className="rounded-lg bg-acc px-3 py-1.5 font-semibold text-black hover:brightness-110 disabled:opacity-40">Approve all · {needApprove}</button>
                    ) : (
                      <span className="flex items-center gap-1 rounded-lg border border-up/25 px-2.5 py-1.5 text-up"><Check size={12} /> All approved</span>
                    )}
                    {/* Fund the selected (or all) wallets: random / custom amounts, or from another chain */}
                    <details className="relative">
                      <summary className="flex h-8 cursor-pointer list-none items-center rounded-lg border border-white/10 px-2.5 text-fg hover:border-acc/40">Fund</summary>
                      <div className="fixed inset-x-4 top-20 z-30 max-h-[80vh] space-y-2 overflow-y-auto rounded-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:z-20 sm:mt-1 sm:w-80 border border-white/10 bg-[#120d1a] p-3 text-[12px] shadow-xl">
                        <div className="text-mut">{selected.size ? `${selected.size} selected wallets` : `All ${positions.length} wallets`}, one signature</div>
                        <div className="grid grid-cols-2 gap-1 rounded-lg border border-white/10 p-0.5 text-[11px]">
                          <button onClick={() => { setFundFrom("arc"); setXQuote(null); }} className={`rounded-md py-1 ${fundFrom === "arc" ? "bg-acc/20 text-acc" : "text-mut hover:text-fg"}`}>{E.chain === "arc-mainnet" ? "From Arc · 0.5%" : `From ${E.label} · 0.5%`}</button>
                          {(E.caps.relayFund || E.cross) && <button onClick={() => setFundFrom("other")} className={`rounded-md py-1 ${fundFrom === "other" ? "bg-acc/20 text-acc" : "text-mut hover:text-fg"}`}>{E.cross ? `From ${E.cross.from} · 1%` : "Another chain · 1%"}</button>}
                        </div>
                        {fundFrom === "other" && E.caps.relayFund && (
                          <select value={xOrigin} onChange={(e) => { setXOrigin(e.target.value); setXQuote(null); }} aria-label="Pay from"
                            className="w-full rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-fg outline-none focus:border-acc/50">
                            {RELAY_ORIGINS.filter((o) => o.chainId !== CHAIN_ID).map((o) => <option key={originKey(o)} value={originKey(o)}>{o.symbol} on {o.chain}</option>)}
                          </select>
                        )}
                        <div className="grid grid-cols-3 gap-1 text-[11px]">
                          {(["equal", "random", "custom"] as const).map((m) => <button key={m} onClick={() => { setFundMode(m); setXQuote(null); }} className={`rounded-md border py-1 capitalize ${fundMode === m ? "border-acc/40 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{m}</button>)}
                        </div>
                        {fundMode === "random" && (
                          <div className="flex items-center gap-1.5 text-mut">
                            <input value={fundMin} onChange={(e) => { setFundMin(e.target.value); setXQuote(null); }} inputMode="decimal" aria-label={`Minimum ${Q}`} className="w-16 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
                            to
                            <input value={fundMax} onChange={(e) => { setFundMax(e.target.value); setXQuote(null); }} inputMode="decimal" aria-label={`Maximum ${Q}`} className="w-16 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
                            {Q} each
                            <button onClick={() => { setFundRoll((n) => n + 1); setXQuote(null); }} className="ml-auto text-[11px] text-acc hover:underline">Re-roll</button>
                          </div>
                        )}
                        {fundMode === "custom" && (
                          <textarea value={fundCustom} onChange={(e) => { setFundCustom(e.target.value); setXQuote(null); }} rows={4} aria-label="Custom amounts"
                            placeholder={`One ${Q} amount per line, in list order\nor 0xaddress,amount`} className="w-full rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-[11px] text-fg outline-none focus:border-acc/50" />
                        )}
                        <div className="text-[11px] text-mut">{xPool().length} wallet{xPool().length === 1 ? "" : "s"} · {fmtUsdc(fundAmts.reduce((a, b) => a + b, 0n))} {Q} total</div>
                        <div className="flex items-center gap-2">
                          {fundMode === "equal" ? <>
                            <input value={fundEach} onChange={(e) => { setFundEach(e.target.value); setXQuote(null); }} inputMode="decimal" aria-label={`${Q} per wallet`}
                              className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-right font-mono text-fg outline-none focus:border-acc/50" />
                            <span className="text-mut">{Q} each</span>
                          </> : null}
                          {fundFrom === "arc"
                            ? <button onClick={() => fundExisting(false)} disabled={busy} className="ml-auto rounded-lg bg-acc px-3 py-1.5 font-semibold text-black disabled:opacity-40">Fund</button>
                            : E.cross
                              ? <button onClick={() => void fundBridged()} disabled={busy} className="ml-auto rounded-lg bg-acc px-3 py-1.5 font-semibold text-black disabled:opacity-40">Fund</button>
                            : xQuote
                              ? <button onClick={() => void fundCross()} disabled={busy} className="ml-auto rounded-lg bg-acc px-3 py-1.5 font-semibold text-black disabled:opacity-40">Fund</button>
                              : <button onClick={() => void quoteCross()} disabled={busy || xBusy} className="ml-auto rounded-lg border border-acc/50 px-3 py-1.5 font-semibold text-acc disabled:opacity-40">{xBusy ? "Quoting…" : "Quote"}</button>}
                        </div>
                        {fundFrom === "arc" && <button onClick={() => fundExisting(true)} disabled={busy} className="w-full rounded-lg border border-white/10 py-1.5 text-fg hover:border-acc/40 disabled:opacity-40">Top up gas · low wallets only</button>}
                        {fundFrom === "other" && xQuote && (
                          <div className="space-y-0.5 rounded-lg border border-white/[0.06] bg-black/20 p-2 font-mono text-[10px]">
                            <div className="flex justify-between"><span className="text-mut">You pay</span><span className="text-fg">{fmtUnits(xQuote.quote.in.amount, xQuote.quote.origin.decimals)} {xQuote.quote.origin.symbol}</span></div>
                            <div className="flex justify-between"><span className="text-mut">Arrives</span><span className="text-fg">≈ {fmtUsdc(xQuote.deliver6)} {Q} · ~{Math.max(1, Math.round(xQuote.quote.seconds))} s</span></div>
                          </div>
                        )}
                        <p className="text-[10px] leading-snug text-mut">{fundDisclosure}</p>
                        <p className="text-[10px] leading-snug text-mut">One deposit lands in the first wallet, which pays the others itself. Each wallet also gets {fmtUsdc(E.gasBuffer)} {Q} for gas, kept so it can always sell. The 3% bundle fee applies only when the wallets trade.</p>
                      </div>
                    </details>
                    {refreshedAt > 0 && <span className="hidden text-[10px] text-mut sm:inline" title="Balances refresh every 5 s">{refreshing ? "updating…" : `updated ${Math.max(0, Math.round((Date.now() - refreshedAt) / 1000))}s ago`}</span>}
                    <button onClick={() => void refresh(positions)} disabled={refreshing > 0} aria-label="Refresh balances" title="Refresh balances" className="grid h-8 w-8 place-items-center rounded-lg border border-white/10 text-mut transition hover:text-fg disabled:opacity-70"><Refresh size={13} className={refreshing ? "animate-spin text-acc" : ""} /></button>
                    <details className="relative">
                      <summary className="grid h-8 cursor-pointer list-none place-items-center rounded-lg border border-white/10 px-2.5 text-mut hover:text-fg">More</summary>
                      <div className="absolute right-0 z-20 mt-1 w-48 overflow-hidden rounded-xl border border-white/10 bg-[#120d1a] py-1 text-[12px] shadow-xl">
                        <button onClick={exportCsv} className="block w-full px-3 py-2 text-left text-mut hover:bg-white/[0.05] hover:text-fg">Export keys (CSV)</button>
                        <button onClick={resetPnl} className="block w-full px-3 py-2 text-left text-mut hover:bg-white/[0.05] hover:text-fg" title="Set each wallet's cost basis to its current value">Reset P&amp;L to now</button>
                      </div>
                    </details>
                  </div>
                </div>

                {/* Totals: one bar */}
                <div className="grid grid-cols-2 border-b border-white/[0.06] sm:grid-cols-5 sm:divide-x sm:divide-white/[0.06]">
                  <Cell label="Holding" value={`${fmtTok(totals.tokens)}`} sub={`${totals.supplyPct.toFixed(totals.supplyPct < 1 ? 3 : 2)}% of supply`} />
                  <Cell label="Value" value={fmtUsd(totals.value)} sub={`incl. ${fmtUsdc(totals.usdc)} ${Q}`} />
                  <Cell label="Cost" value={fmtUsd(totals.invested)} sub={totals.sold > 0 ? `sold ${fmtUsd(totals.sold)}` : "bought"} />
                  <Cell label="P&L" value={totals.hasPnl ? fmtUsd(totals.pnl) : "-"} sub={totals.est ? `${totals.est} estimated` : "on-chain"} tone={totals.hasPnl ? (totals.pnl >= 0 ? "up" : "down") : undefined} />
                  <Cell label="Price" value={price ? `$${fmtPrice(price)}` : "-"} sub={`$${symbol}`} />
                </div>

                {resume && (
                  <div className="flex flex-wrap items-center gap-2 border-b border-acc/30 bg-acc/[0.07] px-4 py-2 text-[11px] text-fg">
                    <span>{resume.hub.address.slice(0, 6)}…{resume.hub.address.slice(-4)} holds {E.fmt(resume.hub.usdc)} {Q} that never reached your other {resume.empty.length} wallet{resume.empty.length === 1 ? "" : "s"}. Pay it on in one transaction - no new deposit.</span>
                    <button type="button" onClick={() => void resumeFund()} disabled={busy} className="ml-auto rounded-lg bg-acc px-3 py-1.5 font-semibold text-black disabled:opacity-40">Resume funding ({resume.empty.length} wallets)</button>
                  </div>
                )}
                {totals.lowGas > 0 && (
                  <p className="border-b border-warn/20 bg-warn/[0.06] px-4 py-2 text-[11px] text-warn">{totals.lowGas} wallet{totals.lowGas === 1 ? " holds" : "s hold"} tokens but almost no {Q} for gas, so {totals.lowGas === 1 ? "it" : "they"} can&apos;t sell yet. Fund {totals.lowGas === 1 ? "it" : "them"} in “2 · Fund”.</p>
                )}

                {/* View + selection */}
                <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-[11px]">
                  <div className="flex rounded-lg border border-white/10 p-0.5">
                    {([["all", "All", positions.length], ["holding", "Holding", holders.length], ["empty", "Empty", positions.length - holders.length]] as const).map(([k, l, n]) => (
                      <button key={k} onClick={() => setView(k)} className={`rounded-md px-2.5 py-1 ${view === k ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg"}`}>{l} <span className="font-mono text-mut">{n}</span></button>
                    ))}
                  </div>
                  <span className="ml-1 text-mut">Select</span>
                  {([["All", () => true], ["None", () => false], ["Holding", (p: Wallet) => p.tokens > 0n], ["Empty", (p: Wallet) => p.tokens === 0n], ["In profit", (p: Wallet) => p.tokens > 0n && (pnlOf(p).pnl ?? 0) > 0], ["In loss", (p: Wallet) => p.tokens > 0n && (pnlOf(p).pnl ?? 0) < 0], [`Has ${Q}`, (p: Wallet) => p.usdc > OWN_BUY_GAS_RESERVE]] as const).map(([k, f]) => (
                    <button key={k} onClick={() => pick(f)} className="rounded-md px-1.5 py-0.5 text-mut underline-offset-2 hover:text-fg hover:underline">{k}</button>
                  ))}
                  <form onSubmit={(e) => { e.preventDefault(); const rg = parseRowRange(rangeText, visible.length); if (!rg) { toast({ kind: "err", text: "Type a row range like 1-50." }); return; } setSelected(new Set(visible.slice(rg[0], rg[1]).map((w) => w.address.toLowerCase()))); }} className="flex items-center gap-1">
                    <input value={rangeText} onChange={(e) => setRangeText(e.target.value)} placeholder="rows 1-50" aria-label="Select a range of rows (as shown)" className="w-20 rounded-md border border-white/10 bg-black/30 px-1.5 py-0.5 font-mono text-fg outline-none focus:border-acc/50" />
                  </form>
                  <span className="hidden text-mut lg:inline">shift-click selects a range</span>
                  <span className="ml-auto flex items-center gap-2 text-mut">
                    {selected.size ? <><b className="text-acc">{selected.size} selected</b><span className="font-mono">{selPnl}</span><button onClick={() => setSelected(new Set())} className="hover:text-fg">clear</button></> : "Nothing selected: the trade panel uses every wallet"}
                  </span>
                </div>

                {/* Desktop table */}
                <div ref={tableRef} onScroll={onTableScroll} className="hidden max-h-[560px] overflow-y-auto border-t border-white/[0.06] md:block">
                  <table className="w-full table-fixed text-[12px]">
                    <colgroup><col className="w-10" /><col className="w-[22%]" /><col /><col /><col /><col className="w-[250px]" /></colgroup>
                    <thead className="sticky top-0 z-[1] bg-[rgb(var(--surface-rgb)/0.95)] text-[11px] text-mut backdrop-blur">
                      <tr>
                        <th className="py-2 pl-4 text-left"><input type="checkbox" aria-label="Select all" checked={allTicked} onChange={(e) => setSelected(e.target.checked ? new Set(visible.map((p) => p.address.toLowerCase())) : new Set())} /></th>
                        <th className="px-2 py-2 text-left font-medium">Wallet</th>
                        <SortTh k="tokens" label="Holding" sort={sort} onSort={sortBy} />
                        <SortTh k="value" label="Value" sort={sort} onSort={sortBy} />
                        <SortTh k="pnl" label="P&L" sort={sort} onSort={sortBy} />
                        <th className="py-2 pr-4 text-right font-medium" title="Buy or sell from this one wallet only">Trade this wallet only</th>
                      </tr>
                    </thead>
                    <tbody>
                      {win.top > 0 && <tr aria-hidden style={{ height: win.top }} />}
                      {visible.slice(win.from, win.to).map((p) => <WalletRow key={p.address} {...rowProps(p)} />)}
                      {win.bottom > 0 && <tr aria-hidden style={{ height: win.bottom }} />}
                      {!visible.length && <tr><td colSpan={6} className="py-8 text-center text-mut">No wallets in this view.</td></tr>}
                    </tbody>
                  </table>
                </div>

                {/* Phones: one card per wallet */}
                <div className="space-y-2 border-t border-white/[0.06] p-3 md:hidden">
                  {visible.map((p) => <WalletCard key={p.address} {...rowProps(p)} />)}
                </div>
              </section>
            )}

            {positions.length > 0 && (
              <BundleHistory rows={selected.size ? ledger.rows.filter((x) => selected.has(x.trader.toLowerCase())) : ledger.rows}
                symbol={symbol} feePct={feeOf(positions.length) / 100} scope={selected.size ? `${selected.size} selected wallets` : "every wallet of this bundle"}
                txBase={E.explorerTx("")} valueLabel={E.quote === "USDC" ? "USDC" : "USD"} />
            )}
          </div>

          {/* RIGHT: controls */}
          {/* phones: the controls come first (they were under the chart, the tape and every wallet) */}
          <div className="order-first space-y-4 lg:order-none lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto">
            {!seed ? (
              <div className="glass space-y-2 p-4 text-[12px] leading-relaxed text-mut">
                {handoff && <span className="mb-2 block rounded-lg border border-acc/30 bg-acc/10 px-3 py-2 text-acc">{handoff.note} Unlock below and they are added to your bundle.</span>}
                <b className="text-fg">1 · Wallets.</b> Sign once (free) to create your bundle wallets. Signing again always brings back the same wallets.
                {!isConnected ? <div className="mt-2"><ConnectWallet fullWidth /></div>
                  : <button onClick={unlock} disabled={unlocking} className="btn btn-primary mt-1 w-full disabled:opacity-50">{unlocking ? "Signing…" : "Unlock bundle wallets"}</button>}
              </div>
            ) : (
              <>
                <BundleSteps steps={flowSteps} />
                <BundleWalletManager
                  activeCount={positions.length} max={BUNDLE_MAX_WALLETS} selectedCount={selected.size} busy={busy}
                  archived={archivedRows} missingKeys={missingKeys}
                  onAdd={addWallets} onArchiveSelected={archiveSelected} onRestore={restoreIds} onRestoreNumber={(k) => restoreIds([tid(k - 1)])}
                  onDefaults={pickDefaults} onRecover={() => void recover()} onRefreshArchived={() => void refreshArchived()}
                  onSweepArchived={(ids) => void sweepArchived(ids)} onCopyKey={copyKey} quoteSymbol={Q} tokenSymbol={symbol}
                  importer={{ onImport: importKeys, remember: rememberKeys, setRemember: setRememberKeys }}
                />
                {/* Build: fund the wallets from your wallet (open until a wallet holds anything) */}
                <details id="bundle-step-fund" open={!positions.some((p) => p.tokens > 0n || p.usdc > E.ownGasReserve)} className="glass group p-4">
                  <summary className="flex cursor-pointer list-none items-center justify-between">
                    <span className="font-display text-sm font-bold">{buildMode === "fund" ? "2 · Fund wallets" : "2 · Fund & buy"}</span>
                    <span className="text-[11px] text-mut group-open:hidden">open</span>
                  </summary>
                  <div className="mt-3 space-y-3">
                    {/* Options: fund & buy, how many wallets, and the uneven sizings (collapsed; the default is one total split evenly) */}
                    <details className="group/opt text-[12px]">
                      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-mut hover:text-fg [&::-webkit-details-marker]:hidden">
                        Options · <span className="text-fg">{buildMode === "fund" ? "fund only" : "fund & buy"} · {sizing}</span>
                        <span aria-hidden="true" className="transition group-open/opt:rotate-90">›</span>
                      </summary>
                      <div className="mt-2 space-y-2">
                    <div className="grid grid-cols-2 rounded-lg border border-white/10 p-0.5 text-[12px]">
                      {([["fundbuy", "Fund & buy", "each wallet buys"], ["fund", "Fund only", "buy later"]] as const).map(([k, l, d]) => (
                        <button key={k} onClick={() => setBuildMode(k)} className={`rounded-md px-2 py-1.5 text-left ${buildMode === k ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg"}`}>
                          <div className="font-semibold">{l}</div><div className="text-[10px] text-mut">{d}</div>
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-3">
                      <label className="text-[12px] text-mut">Wallets</label>
                      <input type="range" min={1} max={BUNDLE_MAX_WALLETS} value={count} onChange={(e) => setCount(+e.target.value)} className="flex-1 accent-[#acc6e9]" />
                      <input type="number" min={1} max={BUNDLE_MAX_WALLETS} value={count} onChange={(e) => setCount(Math.max(1, Math.min(BUNDLE_MAX_WALLETS, +e.target.value || 1)))} className="w-16 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-center text-[13px] text-fg outline-none" />
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(["equal", "random", "range", "manual"] as Sizing[]).map((s) => (
                        <button key={s} onClick={() => setSizing(s)} className={`rounded-lg px-3 py-1 text-[12px] capitalize ${sizing === s ? "bg-acc/20 text-acc" : "border border-white/10 text-mut hover:text-fg"}`}>{s}</button>
                      ))}
                    </div>
                      </div>
                    </details>
                    {sizing === "range" ? (
                      <div className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="text-mut">Each wallet gets</span>
                        <input value={rangeMin} onChange={(e) => setRangeMin(e.target.value)} inputMode="decimal" aria-label={`Minimum ${Q} per wallet`} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-[13px] text-fg outline-none" />
                        <span className="text-mut">to</span>
                        <input value={rangeMax} onChange={(e) => setRangeMax(e.target.value)} inputMode="decimal" aria-label={`Maximum ${Q} per wallet`} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-[13px] text-fg outline-none" />
                        <span className="text-mut">{Q}, at random</span>
                      </div>
                    ) : sizing !== "manual" ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <label className="text-[12px] text-mut">Total budget</label>
                        <div className="flex items-center gap-1"><input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" className="w-28 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-[13px] text-fg outline-none" /><span className="text-[12px] text-mut">{Q}</span></div>
                        {bal !== null && bal > 0n && (
                          <div className="flex gap-1 text-[11px]">
                            {[25, 50, 100].map((pc) => (
                              <button key={pc} onClick={() => {
                                // Budget that, with gas and the fee, fits this share of your wallet.
                                const n = BigInt(Math.max(1, liveCount || count));
                                const room = (bal * BigInt(pc)) / 100n - E.gasBuffer * n - E.budgetSlack;
                                const feeX = 10_000n + BigInt(feeOf(Number(n)));
                                const b = room > 0n ? (room * 10_000n) / feeX : 0n;
                                setBudget(E.budgetText(b));
                              }} className="rounded-md border border-white/10 px-1.5 py-0.5 text-mut hover:border-acc/40 hover:text-fg">{pc === 100 ? "Max" : `${pc}%`}</button>
                            ))}
                          </div>
                        )}
                        {E.ownerOneTxBuy && ownerOneTxOk && buildMode === "fundbuy" && (
                          <label className="flex w-full items-center gap-1.5 text-[11px] text-mut" title="Your wallet pays every wallet's buy in ONE transaction (the LaunchBundler), each floored at its simulated fill; then each wallet gets its gas">
                            <input type="checkbox" checked={ownerOneTx} onChange={(e) => setOwnerOneTx(e.target.checked)} /> One transaction, paid from your wallet
                          </label>
                        )}
                        {sizing === "random" && <label className="flex items-center gap-2 text-[12px] text-mut">± {variancePct}%<input type="range" min={0} max={90} value={variancePct} onChange={(e) => setVariancePct(+e.target.value)} className="w-24 accent-[#acc6e9]" /></label>}
                      </div>
                    ) : (
                      <div className="grid max-h-40 grid-cols-3 gap-1.5 overflow-y-auto">
                        {Array.from({ length: Math.min(count, BUNDLE_MAX_WALLETS) }, (_, i) => (
                          <input key={i} value={manual[i] ?? ""} onChange={(e) => setManual((m) => ({ ...m, [i]: e.target.value }))} placeholder={`#${i + 1} ${Q}`}
                            className="rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-[12px] text-fg outline-none" />
                        ))}
                      </div>
                    )}
                    {liveCount > 0 && (
                      <div className="flex flex-wrap gap-1 text-[10px] text-mut" title={`What each wallet gets (plus ${fmtUsdc(E.gasBuffer)} ${Q} it keeps for gas)`}>
                        {liveAmounts.slice(0, 8).map((a, i) => <span key={i} className="rounded bg-white/[0.05] px-1.5 py-0.5 font-mono">#{i + 1} {fmtUsdc(a)}</span>)}
                        {liveCount > 8 && <span className="px-1 py-0.5">+{liveCount - 8} more</span>}
                      </div>
                    )}
                    <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-2.5 text-[12px]">
                      <div className="flex justify-between"><span className="text-mut">Your wallet</span><span className={`font-mono ${bal !== null && bal < cost.total + E.ownGasReserve ? "text-down" : "text-fg"}`}>{bal !== null ? `${fmtUsdc(bal)} ${Q}` : "…"}</span></div>
                      <div className="flex justify-between"><span className="text-mut">{liveCount} wallet{liveCount === 1 ? "" : "s"}&apos; {buildMode === "fund" ? "funding" : "buys"} + gas</span><span className="font-mono text-fg">{fmtUsdc(cost.funding)} {Q}</span></div>
                      <div className="flex justify-between"><span className="text-mut">Bundle fee · {feePct}%</span><span className="font-mono text-fg">{pair || !E.caps.pair ? "from each buy" : `${fmtUsdc(cost.fee)} ${Q}`}</span></div>
                      <div className="flex justify-between border-t border-white/[0.07] pt-1 font-semibold"><span className="text-mut">You pay</span><span className="font-mono text-fg">{fmtUsdc(cost.total)} {Q}</span></div>
                      <p className="pt-0.5 text-[10px] text-mut">{pair ? `Paid in USDC. Minimum 5 USDC in total.${buildMode === "fund" ? " Buy in step 3." : ""}` : buildMode === "fund" ? `${Q} only. Buy in step 3.` : "Each buy also pays the token's trade fee."}</p>
                    </div>
                    {bal !== null && liveCount > 0 && bal < cost.total + E.ownGasReserve && (
                      <p className="rounded-lg border border-down/30 bg-down/[0.07] px-3 py-2 text-[11px] text-down">You need {fmtUsdc(cost.total + E.ownGasReserve)} {Q} ({fmtUsdc(E.ownGasReserve)} of it for your own transaction&rsquo;s gas) and your wallet has {fmtUsdc(bal)}. Lower the budget or the number of wallets.</p>
                    )}
                    <button onClick={openBundle} disabled={busy || !liveCount || (bal !== null && bal < cost.total + E.ownGasReserve)} className="btn btn-primary w-full disabled:opacity-50">{busy ? "Working…" : pair ? `${buildMode === "fund" ? "Fund" : "Fund & buy"} · ${liveCount} wallet${liveCount === 1 ? "" : "s"} in USDC` : buildMode === "fund" ? `Fund ${liveCount} wallet${liveCount === 1 ? "" : "s"} in one tx` : ownerOneTx && ownerOneTxOk && E.ownerOneTxBuy ? `Buy for ${liveCount} wallet${liveCount === 1 ? "" : "s"} in one tx` : funder && liveCount <= FUNDER_MAX_WALLETS ? `Fund ${liveCount} wallet${liveCount === 1 ? "" : "s"} in one tx · each buys` : `Fund & buy · ${liveCount} wallet${liveCount === 1 ? "" : "s"} (parallel)`}</button>
                    {funder && !pair && <p className="-mt-1 text-center text-[10px] text-mut">One transaction funds every wallet.</p>}
                  </div>
                </details>

                <div id="bundle-step-trade" className="space-y-4">
                {positions.length > 0 && (
                  <BundleTradeDesk
                    token={token} symbol={symbol} priceUsd={price} positions={positions} selected={selected}
                    feeBps={feeOf(positions.length)} busy={busy} setBusy={setBusy} onLegs={deskLegs}
                    refresh={refreshNow} onSold={onSold} onBought={onBought} onRun={onRunTrade}
                    txMode={txMode} setTxMode={E.caps.oneTxTrade ? setTxMode : undefined} referrer={referrer} onSelect={(a) => setSelected(new Set(a))}
                    engine={E} quoteUsd={qUsdKnown}
                    footer={
                      // one Trade card: buy, sell, and take everything back
                      <div className="flex flex-wrap gap-2 border-t border-white/[0.06] pt-3">
                        <button onClick={() => { sweptRef.current = true; void sweep(); }} disabled={busy || !positions.length} className="btn-ghost !min-h-10 flex-1 px-3 text-[13px] text-acc disabled:opacity-40" title={`Every wallet's tokens and ${Q} back to your wallet (no fee)`}>{selected.size ? `Sweep ${selected.size} selected to my wallet` : "Sweep all to my wallet"}</button>
                        {pair && <button onClick={() => void cashOut()} disabled={busy || !positions.length} className="btn-ghost !min-h-10 flex-1 px-3 text-[13px] text-acc disabled:opacity-40" title="Move the wallets' sale proceeds to your wallet and sell them for USDC in one go">{selected.size ? `Cash out ${selected.size} selected to USDC` : "Cash out to USDC"}</button>}
                      </div>
                    }
                  />
                )}

                {positions.length > 0 && (
                  <BundleAutoOrders token={token} symbol={symbol} positions={positions} selected={selected}
                    feeBps={feeOf(positions.length)} busy={busy} onLegs={deskLegs} refresh={refreshNow} onRun={onRunTrade} oneTx={oneTx} referrer={referrer} engine={E} />
                )}

                </div>

                <div id="bundle-step-results">
                  <BundleResults explorerTx={E.explorerTx} legs={legs} busy={busy} sweep={sweptRef.current} onRetry={lastFund ? () => void retryFund() : lastRun ? () => void retryFailed() : undefined} onClear={() => { setLegs([]); setLastFund(null); }}
                    money={{ quote: Q, decimals: E.decimals, quoteUsd: qUsdKnown, priceUsd: price, feeBps: feeOf(positions.length), symbol, plan: lastRun }} />
                </div>

                {/* Arc: the token vault's dividends, hidden at 0 (Elysium's claims card sits above the wallet list) */}
                {E.chain !== "elysium-mainnet" && token ? <BundleDividends token={token} symbol={symbol} wallets={positions} /> : null}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const WINDOW_FROM = 60;
const ROW_H = 78;

type RowProps = {
  p: Wallet; no?: number; label?: string; r: { pnl: number | null; bought: number; sold: number; onchain: boolean; realized?: number | null; avgEntry?: number | null; basis?: number | null }; price: number; totalTokens: bigint;
  selected: boolean; toggle: (shift?: boolean) => void; approval?: { sell: boolean; buy: boolean }; leg?: LegState;
  pct: number; setPct: (v: number) => void; working: boolean; busy: boolean;
  onTrade: (side: "buy" | "sell") => void; onCopy: () => void;
  /** the chain's engine (gas floors, quote coin, explorer) and the quote's USD price */
  E: BundleEngine; qUsd: number;
};

/** What a row shows, shared by the desktop row and the phone card. */
function rowView(x: RowProps) {
  const { p, r, price, totalTokens } = x;
  const tokens = Number(p.tokens / TOK);
  const value = tokens * price + Number(p.usdc) / 10 ** x.E.decimals * x.qUsd;
  const share = totalTokens > 0n ? Number((p.tokens * 10_000n) / totalTokens) / 100 : 0;
  const sup = Number((p.tokens * 1_000_000n) / SUPPLY) / 10_000;
  const lowGas = p.tokens > 0n && p.usdc < x.E.legGas;
  const canBuy = p.usdc > x.E.ownGasReserve, canSell = p.tokens > 0n && !lowGas;
  return { tokens, value, share, sup, lowGas, canBuy, canSell };
}

/** Where this wallet is in the flow (empty → funded → holding; needs gas; unread), always shown. */
const STAGE_TONE: Record<string, string> = { empty: "bg-white/[0.06] text-mut", funded: "bg-acc/10 text-acc", holding: "bg-up/10 text-up", "needs gas": "bg-warn/10 text-warn", unread: "bg-down/10 text-down" };
function StageChip({ p, E }: { p: Wallet; E: BundleEngine }) {
  const st = walletStage({ quote: p.usdc, tokens: p.tokens, unread: p.unread }, E.legGas);
  return <span className={`rounded px-1.5 py-[3px] ${STAGE_TONE[st]}`} title={st === "needs gas" ? `Not enough ${E.quote} left to pay gas for a sell` : st === "unread" ? "The last balance read failed: showing the last good numbers" : undefined}>{st}</span>;
}

function Chips({ x }: { x: RowProps }) {
  const { approval: a, leg } = x;
  return (
    <div className="mt-1 flex flex-wrap gap-1 text-[10px] leading-none">
      <StageChip p={x.p} E={x.E} />
      {a ? (a.sell && a.buy
        ? <span className="flex items-center gap-0.5 rounded bg-up/10 px-1.5 py-[3px] text-up"><Check size={9} /> approved</span>
        : <span className="rounded bg-acc/10 px-1.5 py-[3px] text-acc" title="Approve once so each trade is a single transaction (Approve all)">needs approval</span>)
        : null}
      {leg && <span className={`rounded px-1.5 py-[3px] ${leg.phase === "done" ? "bg-up/15 text-up" : leg.phase === "failed" ? "bg-down/15 text-down" : "bg-white/[0.08] text-fg"}`} title={leg.note}>{leg.phase}</span>}
    </div>
  );
}

/** Portion picker + Buy / Sell for ONE wallet: quick 25 / 50 / 100 %, or type any %. */
function RowTrade({ x }: { x: RowProps }) {
  const v = rowView(x);
  const off = x.busy || x.working;
  return (
    <div className="space-y-1.5">
    <div className="flex items-center justify-end gap-1.5">
      <div className="flex items-center rounded-lg border border-white/10 bg-black/20 p-0.5">
        {[25, 50, 100].map((n) => (
          <button key={n} onClick={() => x.setPct(n)} className={`rounded-md px-1.5 py-1 font-mono text-[11px] ${x.pct === n ? "bg-white/[0.12] text-fg" : "text-mut hover:text-fg"}`}>{n === 100 ? "Max" : `${n}%`}</button>
        ))}
        <label className={`flex items-center rounded-md px-1 ${[25, 50, 100].includes(x.pct) ? "" : "bg-white/[0.12]"}`}>
          <input value={[25, 50, 100].includes(x.pct) ? "" : String(x.pct)} placeholder="%" inputMode="numeric" aria-label="Custom percent"
            onChange={(e) => { const n = Math.round(Number(e.target.value.replace(/[^0-9]/g, ""))); if (n >= 1 && n <= 100) x.setPct(n); }}
            className="w-7 bg-transparent py-1 text-center font-mono text-[11px] text-fg outline-none placeholder:text-mut" />
        </label>
      </div>
      <button onClick={() => x.onTrade("buy")} disabled={off || !v.canBuy} title={v.canBuy ? `Buy with ${x.pct}% of this wallet's ${x.E.quote}` : `No spendable ${x.E.quote} in this wallet`}
        className="rounded-lg bg-up/15 px-2.5 py-1.5 text-[12px] font-semibold text-up hover:bg-up/25 disabled:cursor-not-allowed disabled:opacity-25">Buy</button>
      <button onClick={() => x.onTrade("sell")} disabled={off || !v.canSell} title={v.canSell ? `Sell ${x.pct}% of this wallet's tokens, from this wallet only` : v.lowGas ? "Needs gas first" : "Holds no tokens"}
        className="min-w-[44px] rounded-lg bg-down px-2.5 py-1.5 text-[12px] font-semibold text-white hover:brightness-110 disabled:cursor-not-allowed disabled:bg-down/15 disabled:text-down disabled:opacity-40">{x.working ? "…" : "Sell"}</button>
    </div>
    {/* Fine-tune: drag to any % (the buttons above set it in one tap). */}
    <label className="flex items-center gap-2 pl-1">
      <input type="range" min={1} max={100} value={x.pct} onChange={(e) => x.setPct(+e.target.value)} aria-label="Portion of this wallet"
        className="h-1 min-w-0 flex-1 cursor-pointer accent-[#ff4fa3]" />
      <span className="shrink-0 text-right font-mono text-[10px] text-mut" title="What Sell sends from this wallet">{x.pct}%{x.p.tokens > 0n ? ` · ${fmtTokShort((x.p.tokens * BigInt(x.pct)) / 100n)}` : ""}</span>
    </label>
    </div>
  );
}

const fmtTokShort = (t: bigint) => { const n = Number(t / TOK); return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}K` : String(n); };

/** Rows re-render only when what they show changed (callbacks are stable per address). */
function rowEq(a: RowProps, b: RowProps): boolean {
  return a.p === b.p && a.no === b.no && a.selected === b.selected && a.price === b.price && a.totalTokens === b.totalTokens && a.pct === b.pct
    && a.working === b.working && a.busy === b.busy && a.r.pnl === b.r.pnl && a.r.bought === b.r.bought && a.r.onchain === b.r.onchain
    && a.r.realized === b.r.realized && a.r.avgEntry === b.r.avgEntry
    && a.approval?.sell === b.approval?.sell && a.approval?.buy === b.approval?.buy && !a.approval === !b.approval
    && a.leg?.phase === b.leg?.phase && a.leg?.note === b.leg?.note && a.leg?.hash === b.leg?.hash && a.toggle === b.toggle
    && a.E === b.E && a.qUsd === b.qUsd;
}
const WalletRow = memo(function WalletRow({ ...x }: RowProps) {
  const v = rowView(x);
  const { p, r } = x;
  return (
    <tr onClick={(e) => x.toggle(e.shiftKey)} className={`cursor-pointer border-t border-white/[0.04] align-middle transition-colors hover:bg-white/[0.025] ${x.selected ? "bg-acc/[0.07]" : ""} ${p.tokens === 0n ? "text-mut" : ""}`}>
      <td className="py-2.5 pl-4"><input type="checkbox" checked={x.selected} onChange={() => {}} onClick={(e) => { e.stopPropagation(); x.toggle(e.shiftKey); }} aria-label={`Select ${p.address}`} /></td>
      <td className="px-2 py-2.5" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-1.5 font-mono text-[12px]">
          {x.no != null && <span className="w-7 shrink-0 text-right text-[10px] text-mut">#{x.no}</span>}
          {x.label && !(x.no != null && x.label.startsWith("#")) && <span className="shrink-0 text-[10px] text-mut">{x.label}</span>}
          <span className="truncate text-fg">{short(p.address)}</span>
          <button onClick={x.onCopy} aria-label="Copy address" className="text-mut hover:text-fg"><Copy size={11} /></button>
          <a href={x.E.explorerAddress(p.address)} target="_blank" rel="noreferrer" aria-label="Open in explorer" className="text-mut hover:text-acc"><ExternalLink size={11} /></a>
        </div>
        <Chips x={x} />
      </td>
      <td className="px-2 py-2.5 text-right">
        <div className="font-mono text-fg">{p.tokens > 0n ? fmtTok(p.tokens) : "-"}</div>
        {p.tokens > 0n && (
          <div className="mt-1 ml-auto flex w-full max-w-[110px] items-center gap-1.5">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full rounded-full bg-acc/70" style={{ width: `${v.share}%` }} /></div>
            <span className="font-mono text-[10px] text-mut">{v.sup.toFixed(v.sup < 0.1 ? 3 : 2)}%</span>
          </div>
        )}
      </td>
      <td className="px-2 py-2.5 text-right">
        <div className="font-mono text-fg">{fmtUsd(v.value)}</div>
        <div className="font-mono text-[10px] text-mut">{x.E.fmt(p.usdc)} {x.E.quote}</div>
      </td>
      <td className="px-2 py-2.5 text-right" title={r.pnl == null ? "Nothing bought on record" : r.onchain ? "From this wallet's on-chain trades" : "Estimate from this browser's record"}>
        {r.pnl == null ? <div className="font-mono text-mut">-</div> : <div className={`font-mono ${r.pnl >= 0 ? "text-up" : "text-down"}`}>{fmtUsd(r.pnl)}{!r.onchain && <span className="ml-0.5 text-[9px] text-mut">est</span>}</div>}
        {r.bought > 0 && <div className="font-mono text-[10px] text-mut">cost {fmtUsd(r.bought)}</div>}
        {(r.realized != null || r.avgEntry != null) && <div className="font-mono text-[10px] text-mut" title="Realized at average cost · average entry price of what this wallet holds">{r.realized != null ? <span className={r.realized >= 0 ? "text-up" : "text-down"}>real. {fmtUsd(r.realized)}</span> : null}{r.avgEntry != null ? ` · avg $${r.avgEntry.toPrecision(3)}` : ""}</div>}
      </td>
      <td className="py-2.5 pr-4" onClick={(e) => e.stopPropagation()}><RowTrade x={x} /></td>
    </tr>
  );
}, rowEq);

const WalletCard = memo(function WalletCard({ ...x }: RowProps) {
  const v = rowView(x);
  const { p, r } = x;
  return (
    // content-visibility: a card off screen isn't laid out or painted (300 cards on a phone)
    <div style={{ contentVisibility: "auto", containIntrinsicSize: "auto 170px" }} className={`rounded-xl border p-3 ${x.selected ? "border-acc/40 bg-acc/[0.06]" : "border-white/[0.06] bg-black/20"}`}>
      <div className="flex items-start gap-2">
        <input type="checkbox" checked={x.selected} onChange={() => {}} onClick={(e) => x.toggle(e.shiftKey)} aria-label={`Select ${p.address}`} className="mt-1" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-mono text-[12px]">
            {x.label && <span className="text-[10px] text-mut">{x.label}</span>}
            <span className="text-fg">{short(p.address)}</span>
            <button onClick={x.onCopy} aria-label="Copy address" className="text-mut"><Copy size={11} /></button>
          </div>
          <Chips x={x} />
        </div>
        <div className="text-right">
          <div className="font-mono text-[13px] text-fg">{fmtUsd(v.value)}</div>
          {r.pnl != null && <div className={`font-mono text-[11px] ${r.pnl >= 0 ? "text-up" : "text-down"}`}>{fmtUsd(r.pnl)}</div>}
        </div>
      </div>
      <div className="mt-2 flex justify-between font-mono text-[11px] text-mut">
        <span>{p.tokens > 0n ? `${fmtTok(p.tokens)} · ${v.sup.toFixed(2)}%` : "no tokens"}</span><span>{x.E.fmt(p.usdc)} {x.E.quote}</span>
      </div>
      <div className="mt-2.5"><RowTrade x={x} /></div>
    </div>
  );
}, rowEq);

function Cell({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "up" | "down" }) {
  return (
    <div className="px-4 py-2.5">
      <div className="text-[10px] uppercase tracking-wide text-mut">{label}</div>
      <div className={`font-mono text-[15px] font-semibold ${tone === "up" ? "text-up" : tone === "down" ? "text-down" : "text-fg"}`}>{value}</div>
      {sub && <div className="truncate text-[10px] text-mut">{sub}</div>}
    </div>
  );
}

function SortTh({ k, label, sort, onSort }: { k: SortKey; label: string; sort: { k: SortKey; desc: boolean }; onSort: (k: SortKey) => void }) {
  return (
    <th className="px-2 py-2 text-right font-medium">
      <button onClick={() => onSort(k)} className={`hover:text-fg ${sort.k === k ? "text-fg" : ""}`}>{label}{sort.k === k ? (sort.desc ? " ↓" : " ↑") : ""}</button>
    </th>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "up" | "down" }) {
  return (
    <div className="rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2">
      <div className="text-[10px] uppercase tracking-wide text-mut">{label}</div>
      <div className={`font-mono text-[13px] ${tone === "up" ? "text-up" : tone === "down" ? "text-down" : "text-fg"}`}>{value}</div>
    </div>
  );
}
