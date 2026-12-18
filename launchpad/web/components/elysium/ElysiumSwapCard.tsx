"use client";
// /swap/elysium: UniPad's swap on Elysium, built from the Arc swap's own parts (TokenSelectModal, TradeSummary, Avatar,
// the Sell/Buy panels, toasts) so it looks and behaves the same. Any Elysium token ⇄ HYPE in one router call; token →
// token is two (sell into HYPE, then buy with exactly what the sell delivered). Quotes are EXACT where the router call
// can be simulated (every buy; a sell once the router is approved), else the pool's spot price after fees, labelled so.
// History: the wallet's swaps from UniElysiumRouter's own Swap events (ElysPad indexer) + this tab's pending ones.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { decodeFunctionResult, erc20Abi, formatUnits, getAddress, parseUnits, type Address, type Hex } from "viem";
import { call, getAccount, getBalance, getPublicClient, readContract, sendTransaction } from "wagmi/actions";
import { useAccount, useChainId } from "wagmi";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { ConnectWallet } from "@/components/ConnectWallet";
import { TokenSelectModal, type PickerToken } from "@/components/swap/TokenSelectModal";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { Avatar } from "@/components/ui";
import { ArrowUpDown, CaretDown, ExternalLink } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { fmtPrice, fmtWei, shortAddr, timeAgo, unitsToInput } from "@/lib/format";
import { runConnectedSwap, routerFloor, wrapperOf } from "@/lib/elysium/connectedSwap";
import { cleanAmountInput, explainElysiumTradeError } from "@/lib/elysium/tradeBox";
import { ELYSIUM_ID, NATIVE, ROUTER_ABI, appFeeBps, loadRouterPlan, routerAddress, localQuote, routesOf, poolFeeOf, LAUNCHPAD_RISK, market, swapCall, tokenLogo, type ElysiumDetail, type ElysiumList } from "@/lib/elysium/market";
import { ELYSPAD_VIEW } from "@/lib/bundle/specs/elysium";
import { NO_SELL_ROUTE, sellPreflight } from "@/lib/elysium/sellPreflight";
import { PairRiskNote } from "@/components/elysium/PairRiskNote";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { closeExecuted, useConditions, isExecutable, EXECUTE_EVENT, type ExecuteRequest } from "@/lib/client/conditions";
import { SwapOrders, SwapTwap, orderTokenOf } from "@/components/swap/SwapOrders";
import { prepareElysiumConfirm, waitElysiumLanded } from "@/lib/client/elysiumConfirm";
import { autoSlippage, quoteMoveBps, SWAP_DEADLINE_S } from "@/lib/autoSlippage";
import { mevRouteFor } from "@/lib/mevRoute";
import { withBase } from "@/lib/basePath";
import { mergeHeld, heldFromWallet } from "@/lib/elysium/heldTokens";
const ORDER_CHAIN = "elysium-mainnet";

const CID = ELYSIUM_ID as number;
const SIM_FROM = "0x000000000000000000000000000000000000e1e5" as Address; // lowercase: no checksum to get wrong
const GAS_KEEP = 10n ** 15n; // HYPE "Max" leaves 0.001 for gas
const QUOTE_EVERY_MS = 12_000;
const DEBOUNCE_MS = 150;
const STATE_EVERY_MS = 4_000; // pool state (sqrtP/liquidity) refresh for the instant local quote
const PENDING_KEY = "elysium:swap:pending";

type Asset = { address: Address; symbol: string; decimals: number; logo?: string; t?: ElysiumDetail };
const HYPE: Asset = { address: NATIVE, symbol: "HYPE", decimals: 18, logo: tokenLogo(NATIVE) };
const isHype = (a: Asset | null) => !!a && a.address === NATIVE;
const txUrl = (h: string) => `${ELYSPAD_VIEW}/tx/${h}`;
const pretty = (v: bigint, d: number) => fmtWei(v, d);

type Quote = { key: string; out: bigint; exact: boolean; impactBps: number | null; mid?: bigint; /** the token on the pool this quote routes through */ route?: ElysiumDetail };
type HistSide = { address: string; symbol: string; decimals: number };
type HistRow = { ts: number; tokenIn: HistSide; tokenOut: HistSide; amountIn: string; amountOut: string; tx: string; pending?: boolean };

async function detail(a: string): Promise<ElysiumDetail> { return market<ElysiumDetail>(`token/${a.toLowerCase()}`); }
// Every coin has an image: the launchpad's logo, the contract's own, or ElysPad's generated ticker mark (never blank).
const toAsset = (t: ElysiumDetail): Asset => ({ address: getAddress(t.address), symbol: t.symbol, decimals: t.decimals, logo: tokenLogo(t.address), t });
// the router's own reverts (slippage, expiry), Elysium's busy / retryable refusals and a wallet cancel in plain words
const errText = (e: unknown) => explainElysiumTradeError(e).replace(/\s+/g, " ").slice(0, 200);
const spotOut = (t: ElysiumDetail, buy: boolean, amountIn: number) => {
  const after = amountIn * (1 - appFeeBps() / 10_000);
  return t.priceHype > 0 ? (buy ? after / t.priceHype : after * t.priceHype) : 0;
};
/** A pool's fee in bps; a hooked v4 pool reporting 0 is charged 1% by its hook (measured: local = exact with it). */
const poolFeeBps = (t: ElysiumDetail) => poolFeeOf(t.pool); // measured hook fees included (ELYSPAD's Boxa hook: 5%)
const units = (v: number, d: number) => parseUnits(Math.max(0, v).toFixed(Math.min(d, 12)), d);

function Panel({ label, asset, onPick, balance, onPart, children }: { label: string; asset: Asset | null; onPick: () => void; balance: bigint | null; onPart?: (pct: bigint) => void; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-4 transition-[border-color,box-shadow] focus-within:border-acc/40 focus-within:shadow-[0_0_0_3px_rgb(var(--ui-rgb)/0.08)] hover:border-white/[0.12]">
      <div className="mb-2 text-[13px] font-medium text-mut">{label}</div>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">{children}</div>
        <button type="button" onClick={onPick} data-early-click={`elys-swap-pick-${String(label).toLowerCase()}` /* lib/client/earlyInput.ts */}
          className={clsx("flex min-h-[40px] shrink-0 items-center gap-2 rounded-full border py-1.5 pl-1.5 pr-3 text-[14px] font-bold transition",
            asset ? "border-white/[0.09] bg-white/[0.05] text-white hover:bg-white/[0.08]" : "border-acc/50 bg-acc/15 pl-3 text-acc hover:bg-acc/25")}>
          {asset && <Avatar address={asset.address} symbol={asset.symbol} size={22} logo={asset.logo} />}
          {asset ? asset.symbol : "Select token"}
          <CaretDown size={11} className="opacity-60" />
        </button>
      </div>
      <div className="mt-2 flex h-5 items-center justify-end gap-2 text-[12px] text-mut">
        {balance !== null && asset && (
          <>
            <span>{pretty(balance, asset.decimals)} {asset.symbol}</span>
            {onPart && balance > 0n && ([[25n, "25%"], [50n, "50%"], [100n, "Max"]] as const).map(([pct, text]) => (
              <button key={text} type="button" onClick={() => onPart(pct)} className="rounded-md bg-acc/10 px-1.5 py-0.5 font-semibold text-acc transition hover:bg-acc/20">{text}</button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

export function ElysiumSwapCard({ initialToken }: { initialToken?: string }) {
  const toast = useToast();
  const { address: account, isConnected } = useAccount();
  const walletChain = useChainId();
  const [sell, setSell] = useState<Asset | null>(HYPE);
  const [buy, setBuy] = useState<Asset | null>(null);
  const [amount, setAmount] = useState("");
  // Swap | Orders (limit / stop / TP-SL / trailing on the pair's token), as on /swap. A fired order comes back here as a
  // filled-in swap the user signs; a successful swap closes it.
  const [mode, setMode] = useState<"swap" | "orders" | "twap">("swap");
  const [pendingCond, setPendingCond] = useState<{ id: string; chain: string } | null>(null);
  const conds = useConditions(LIVE_ORDERS_ENABLED && account ? account : undefined, 15000);
  const attention = (conds.data?.open || []).filter((o) => o.chain === ORDER_CHAIN && isExecutable(o)).length;
  // A filled order closes; a TWAP slice is recorded by its hash (the server reads the receipt first).
  const closeCond = (hash?: string) => {
    if (pendingCond && account) void closeExecuted(account, pendingCond.chain, pendingCond.id, hash).catch(() => {});
    setPendingCond(null);
  };
  // A 25% / 50% / Max press's EXACT amount: the box shows it rounded down to 8 digits, which on a sell-all left dust
  // (e.g. Max on 7,588,519.236… ELYSPAD, about what 0.5 HYPE buys, typed 7588519.2 and sold all but 0.036).
  const [pick, setPick] = useState<{ text: string; wei: bigint } | null>(null);
  // null = Auto (the default, lib/autoSlippage.ts); a number = the user's own choice from the gear
  const [slipManual, setSlipManual] = useState<number | null>(null);
  const [picking, setPicking] = useState<"sell" | "buy" | null>(null);
  const [sellBal, setSellBal] = useState<bigint | null>(null);
  const [buyBal, setBuyBal] = useState<bigint | null>(null);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [feed, setFeed] = useState<PickerToken[]>([]);
  const [hist, setHist] = useState<HistRow[] | null>(null);
  const [pending, setPending] = useState<HistRow[]>([]);

  // The router + app fee to use (V2 at UniPad's live app fee once published, else V1). Re-render when it lands.
  const [, setPlanTick] = useState(0);
  useEffect(() => { loadRouterPlan().then(() => setPlanTick((n) => n + 1)); }, []);

  // ── picker feed: HYPE + the most traded Elysium tokens, with logos and prices ──
  useEffect(() => {
    market<ElysiumList>("tokens?sort=volume&tf=24h&limit=60").then((d) => setFeed([
      { ...HYPE, name: "HYPE (Elysium gas)" },
      ...d.tokens.map((t) => ({ address: getAddress(t.address), symbol: t.symbol, decimals: t.decimals, name: t.name, logo: tokenLogo(t.address), price: `$${fmtPrice(t.priceUsd)}` })),
    ])).catch(() => setFeed([{ ...HYPE, name: "HYPE (Elysium gas)" }]));
  }, []);
  // ── and every token the wallet HOLDS, from any launchpad (2026-11-11 owner: "what's in the wallet doesn't reflect on the
  // dapp": the feed is the 60 most traded, so a wallet's 160,823 Volta UNIPAD never showed). Portfolio's wallet walk
  // (/api/wallet, every ERC-20 the wallet received) adds them; the picker reads their balances and puts held ones first.
  // Read when the picker first opens (not on page load), again while that walk is still reaching back (`unread`).
  const [held, setHeld] = useState<{ owner: string; tokens: PickerToken[] }>({ owner: "", tokens: [] });
  const heldFor = useRef("");
  useEffect(() => {
    if (picking === null || !account || heldFor.current === account.toLowerCase()) return;
    heldFor.current = account.toLowerCase();
    const who = account.toLowerCase();
    let tries = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => fetch(withBase(`/api/wallet?chain=elysium-mainnet&address=${account}`), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (heldFor.current !== who || !d) return;
        setHeld({ owner: who, tokens: heldFromWallet<PickerToken>(d, tokenLogo) });
        if (Array.isArray(d.unread) && d.unread.includes("holdings") && ++tries < 8) timer = setTimeout(load, 15_000);
      })
      .catch(() => {});
    load();
    return () => clearTimeout(timer);
  }, [picking, account]);
  useEffect(() => { if (!account) heldFor.current = ""; }, [account]);
  const pickerTokens = useMemo(() => mergeHeld(feed, held.owner && held.owner === account?.toLowerCase() ? held.tokens : []), [feed, held, account]);
  useEffect(() => {
    if (initialToken && /^0x[0-9a-fA-F]{40}$/.test(initialToken)) detail(initialToken).then((t) => setBuy(toAsset(t))).catch(() => {});
  }, [initialToken]);
  // Picked tokens' pool state, refreshed so the instant local quote tracks the market.
  useEffect(() => {
    const iv = setInterval(() => {
      for (const [side, set] of [[sell, setSell], [buy, setBuy]] as const) {
        if (side?.t) detail(side.address).then((t) => set((cur) => (cur && cur.address === side.address ? { ...cur, t } : cur))).catch(() => {});
      }
    }, STATE_EVERY_MS);
    return () => clearInterval(iv);
  }, [sell, buy]);
  // A new amount refetches the pair's pool state (≤ 3 s cached upstream): a trade since page load moves the price.
  const lastFresh = useRef(0);
  useEffect(() => {
    if (!amount || Date.now() - lastFresh.current < 3_000) return;
    lastFresh.current = Date.now();
    for (const [side, set] of [[sell, setSell], [buy, setBuy]] as const) {
      if (side?.t) detail(side.address).then((t) => set((cur) => (cur && cur.address === side.address && cur.t?.pool.sqrtP !== t.pool.sqrtP ? { ...cur, t } : cur))).catch(() => {});
    }
  }, [amount]); // eslint-disable-line react-hooks/exhaustive-deps
  const resolveUnknown = useCallback(async (a: string) => { try { return toAsset(await detail(a)); } catch { return null; } }, []);

  // ── balances + allowance ──
  const readBal = useCallback(async (a: Asset | null): Promise<bigint | null> => {
    if (!account || !a) return null;
    try {
      return isHype(a) ? (await getBalance(wagmiConfig, { address: account, chainId: CID })).value
        : await readContract(wagmiConfig, { address: a.address, abi: erc20Abi, functionName: "balanceOf", args: [account], chainId: CID });
    } catch { return null; }
  }, [account]);
  const refreshBalances = useCallback(async () => {
    const [s, b] = await Promise.all([readBal(sell), readBal(buy)]);
    setSellBal(s); setBuyBal(b);
    if (account && sell && !isHype(sell)) {
      try { setAllowance(await readContract(wagmiConfig, { address: sell.address, abi: erc20Abi, functionName: "allowance", args: [account, routerAddress()], chainId: CID })); } catch { setAllowance(null); }
    } else setAllowance(null);
  }, [readBal, sell, buy, account]);
  useEffect(() => { refreshBalances(); }, [refreshBalances]);

  // ── history ──
  const loadHistory = useCallback(async () => {
    if (!account) return setHist(null);
    try {
      const d = await market<{ swaps: HistRow[] }>(`history/${account}`);
      setHist(d.swaps);
      setPending((p) => p.filter((x) => !d.swaps.some((s) => s.tx.toLowerCase() === x.tx.toLowerCase())));
    } catch { setHist((h) => h ?? []); }
  }, [account]);
  useEffect(() => {
    try { setPending(JSON.parse(localStorage.getItem(PENDING_KEY) || "[]").filter((r: HistRow) => Date.now() / 1000 - r.ts < 3600)); } catch { /* none */ }
  }, []);
  useEffect(() => { try { localStorage.setItem(PENDING_KEY, JSON.stringify(pending)); } catch { /* private mode */ } }, [pending]);
  useEffect(() => { loadHistory(); const iv = setInterval(loadHistory, 15_000); return () => clearInterval(iv); }, [loadHistory]);

  // ── quote ──
  const decIn = sell?.decimals ?? 18;
  const amountIn = useMemo(() => {
    if (pick && pick.text === amount) return pick.wei;
    try { return amount && Number(amount) > 0 ? parseUnits(amount, decIn) : 0n; } catch { return 0n; }
  }, [amount, decIn, pick]);
  const pairOk = !!sell && !!buy && sell.address !== buy.address && !(isHype(sell) && isHype(buy));
  const kind = !pairOk ? null : isHype(sell) ? "buy" : isHype(buy) ? "sell" : "both";
  const qKey = `${sell?.address}>${buy?.address}:${amountIn}:${account ?? ""}:${allowance ?? ""}`;
  const seq = useRef(0);
  /** exact ÷ local, learned per token + side from each confirmed simulation (hooks and dynamic fees the state can't show) */
  const calib = useRef(new Map<string, number>());
  const instant = (t: ElysiumDetail, isBuy: boolean, amt: bigint): bigint | null => {
    const q = localQuote(t, isBuy, amt);
    const k = calib.current.get(`${t.pool.key}:${isBuy}`);
    return q === null ? null : k ? BigInt(Math.floor(Number(q) * k)) : q;
  };
  const learn = (t: ElysiumDetail, isBuy: boolean, amt: bigint, exact: bigint) => {
    const q = localQuote(t, isBuy, amt);
    if (q && exact > 0n) { const r = Number(exact) / Number(q); if (r > 0.5 && r < 1.5) calib.current.set(`${t.pool.key}:${isBuy}`, r); }
  };
  /** The pool paying the most for this trade, by instant quote (a token can trade in several HYPE pools, e.g.
   *  ELYSPAD in Boxa's 5%-hook pool and in a hookless one of ours). */
  const bestInstant = (t: ElysiumDetail, isBuy: boolean, amt: bigint): { t: ElysiumDetail; out: bigint } | null => {
    let best: { t: ElysiumDetail; out: bigint } | null = null;
    for (const r of routesOf(t)) { const o = instant(r, isBuy, amt); if (o !== null && (!best || o > best.out)) best = { t: r, out: o }; }
    return best;
  };
  const runQuote = useCallback(async () => {
    if (!kind || amountIn <= 0n || !sell || !buy) { setQuote(null); return; }
    const my = ++seq.current;
    setQuoting(true);
    try {
      const sT = sell.t ?? (isHype(sell) ? undefined : await detail(sell.address));
      const bT = buy.t ?? (isHype(buy) ? undefined : await detail(buy.address));
      const nIn = Number(formatUnits(amountIn, decIn));
      const sim = async (t: ElysiumDetail, isBuy: boolean, amt: bigint, from: Address, override: boolean) => {
        // a wrapped-HYPE v4 pool: a sell simulates the router's ERC-20 path (the wrapper out, unwrapped after); its buy
        // can't be simulated before the wrap, so it shows the instant quote and takes its floor at swap time
        const wrapped = !!wrapperOf(t);
        if (wrapped && isBuy) throw new Error("wrapped: quoted at swap time");
        const r = await call(wagmiConfig, { chainId: CID, account: from, to: routerAddress(), value: isBuy ? amt : 0n, data: swapCall(t, isBuy, amt, 0n, from, undefined, undefined, wrapped),
          ...(override ? { stateOverride: [{ address: from, balance: amt * 2n + 10n ** 18n }] } : {}) });
        return decodeFunctionResult({ abi: ROUTER_ABI, functionName: "swapV4", data: r.data! }) as bigint;
      };
      const impact = (exactOut: bigint, spot: number, d: number) => (spot > 0 ? Math.max(0, Math.round((1 - Number(formatUnits(exactOut, d)) / spot) * 10_000)) : null);
      let q: Quote;
      if (kind === "buy" && bT) {
        const spot = spotOut(bT, true, nIn);
        const fastB = bestInstant(bT, true, amountIn), fast = fastB?.out ?? null;
        if (fast !== null && my === seq.current) setQuote({ key: qKey, out: fast, exact: false, impactBps: impact(fast, spot, bT.decimals), route: fastB!.t });
        // Exact: simulate every pool, keep the one paying the most.
        const sims = await Promise.allSettled(routesOf(bT).map(async (r) => ({ t: r, out: await sim(r, true, amountIn, account ?? SIM_FROM, !account || (sellBal !== null && sellBal < amountIn)) })));
        const won = sims.flatMap((x) => (x.status === "fulfilled" ? [x.value] : [])).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0];
        if (won) {
          learn(won.t, true, amountIn, won.out);
          q = { key: qKey, out: won.out, exact: true, impactBps: impact(won.out, spot, bT.decimals), route: won.t };
        } else {
          if (fast === null && !(bT.priceHype > 0)) throw new Error("No liquidity for this pair.");
          q = { key: qKey, out: fast ?? units(spot, bT.decimals), exact: false, impactBps: fast !== null ? impact(fast, spot, bT.decimals) : null, route: fastB?.t };
        }
      } else if (kind === "sell" && sT) {
        const spot = spotOut(sT, false, nIn);
        const fastB = bestInstant(sT, false, amountIn), fast = fastB?.out ?? null;
        if (fast !== null && my === seq.current) setQuote({ key: qKey, out: fast, exact: false, impactBps: impact(fast, spot, 18), route: fastB!.t });
        const canSim = !!account && allowance !== null && allowance >= amountIn && sellBal !== null && sellBal >= amountIn;
        let won: { t: ElysiumDetail; out: bigint } | undefined;
        if (canSim) {
          const sims = await Promise.allSettled(routesOf(sT).map(async (r) => ({ t: r, out: await sim(r, false, amountIn, account!, false) })));
          won = sims.flatMap((x) => (x.status === "fulfilled" ? [x.value] : [])).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0];
          if (won) learn(won.t, false, amountIn, won.out);
        }
        if (!won && fast === null && !(sT.priceHype > 0)) throw new Error("No liquidity for this pair.");
        q = won ? { key: qKey, out: won.out, exact: true, impactBps: impact(won.out, spot, 18), route: won.t } : { key: qKey, out: fast ?? units(spot, 18), exact: false, impactBps: fast !== null ? impact(fast, spot, 18) : null, route: fastB?.t };
      } else if (sT && bT) {
        if (!(sT.priceHype > 0) || !(bT.priceHype > 0)) throw new Error("No liquidity for this pair.");
        const midQ = instant(sT, false, amountIn) ?? units(spotOut(sT, false, nIn), 18);
        const fast = instant(bT, true, midQ);
        if (fast !== null && my === seq.current) setQuote({ key: qKey, out: fast, exact: false, impactBps: null, mid: midQ });
        let out: bigint;
        try { out = await sim(bT, true, midQ, account ?? SIM_FROM, true); } catch { out = fast ?? units(spotOut(bT, true, Number(formatUnits(midQ, 18))), bT.decimals); }
        q = { key: qKey, out, exact: false, impactBps: null, mid: midQ };
      } else throw new Error("Pick two different assets.");
      if (my === seq.current) { setQuote(q); setErr(null); }
    } catch (e) { if (my === seq.current) { setQuote(null); setErr(errText(e)); } } finally { if (my === seq.current) setQuoting(false); }
  }, [kind, amountIn, sell, buy, decIn, account, sellBal, allowance, qKey]);
  useEffect(() => {
    setErr(null);
    const t = setTimeout(runQuote, DEBOUNCE_MS);
    const iv = setInterval(runQuote, QUOTE_EVERY_MS); // keep a shown quote fresh
    return () => { clearTimeout(t); clearInterval(iv); };
  }, [runQuote]);
  const live = quote && quote.key === qKey ? quote : null;
  // AUTO SLIPPAGE (owner 2026-11-09, anti-MEV pass): as tight as the trade can land with, from the quote itself - its
  // price impact and how far the SAME input's exact quote moved between re-quotes (every 12 s). Elysium's quotes are the
  // router's own simulation, hook taxes included, so no tax is added on top. The token-to-token route is two trades, the
  // second signed after the first landed: at least 1% there. A refusal re-quotes; nothing ever widens by itself.
  const lastExact = useRef<{ key: string; out: bigint } | null>(null);
  const [volBps, setVolBps] = useState(0);
  useEffect(() => {
    if (!quote?.exact) return;
    const prev = lastExact.current;
    if (prev && prev.key === quote.key) { if (prev.out !== quote.out) setVolBps(quoteMoveBps(prev.out, quote.out)); }
    else setVolBps(0);
    lastExact.current = { key: quote.key, out: quote.out };
  }, [quote]);
  const autoBase = autoSlippage({ impactBps: live?.impactBps ?? null, volatilityBps: volBps, taxInQuote: true });
  const twoLegs = kind === "both";
  const auto = twoLegs && autoBase.bps < 100
    ? { ...autoBase, bps: 100, label: "Auto 1%", reason: `${autoBase.reason} Two trades here (the second after the first lands): at least 1%.` }
    : autoBase;
  const slipBps = slipManual ?? auto.bps;
  const mev = mevRouteFor(CID);
  const minOut = live ? (live.out * BigInt(10_000 - slipBps)) / 10_000n : 0n;

  // ── actions ──
  async function send(me: Address, tx: { to: Address; data: Hex; value: bigint }, label: string, onHash?: (h: Hex) => void) {
    setBusy(`Confirm ${label} in your wallet…`);
    prepareElysiumConfirm();
    const hash = await sendTransaction(wagmiConfig, { account: me, chainId: CID, ...tx });
    onHash?.(hash);
    setBusy(`${label}: landing on Elysium…`);
    // the relay's landing push / its own receipts (lib/client/elysiumConfirm.ts): ~1 s, not a lagging read node's poll
    const r = await waitElysiumLanded(hash);
    if (r.status !== "success") throw new Error(`${label} reverted on Elysium (${shortAddr(hash)}).`);
    return hash;
  }
  const needsApprove = kind !== "buy" && !!sell && !isHype(sell) && (allowance === null || allowance < amountIn);
  const approve = async () => {
    const me = getAccount(wagmiConfig).address;
    if (!me || !sell) return;
    try {
      if (walletChain !== CID) await ensureElysiumNetwork();
      await send(me, { to: sell.address, data: ("0x095ea7b3" + routerAddress().slice(2).toLowerCase().padStart(64, "0") + amountIn.toString(16).padStart(64, "0")) as Hex /* exact, not unlimited */, value: 0n }, `Approve ${sell.symbol}`);
      toast({ kind: "ok", text: `${sell.symbol} approved for swapping.` });
      await refreshBalances();
    } catch (e) { toast({ kind: "err", text: errText(e) }); } finally { setBusy(null); }
  };
  /** Before a buy: a test sale of what it buys, inside one simulation (lib/elysium/pairRisk.ts). Stops on a failed sell leg;
   *  a simulation that can't run at all never blocks. */
  const sellableOrStop = async (t: ElysiumDetail, amt: bigint) => {
    const pub = getPublicClient(wagmiConfig, { chainId: CID });
    if (!pub) return;
    const r = await sellPreflight(pub as never, {
      router: routerAddress(), token: getAddress(t.address), amountIn: amt,
      buyCall: (rcp) => swapCall(t, true, amt, 0n, rcp), sellCall: (a, rcp) => swapCall(t, false, a, 0n, rcp),
    });
    if (!r.ok && r.leg === "sell") throw new Error(NO_SELL_ROUTE);
  };
  const swap = async () => {
    const me = getAccount(wagmiConfig).address;
    if (!me || !sell || !buy || !live) return;
    // Optimistic: the history row and the balance move the moment the final tx is signed, not when it lands.
    // No history row or balance change before the success receipt (owner rule 2026-11-08): the row is added below once
    // `send` has seen the swap land, and a revert leaves nothing to take back.
    const row: HistRow = { ts: Math.floor(Date.now() / 1000), tokenIn: { address: sell.address, symbol: sell.symbol, decimals: sell.decimals }, tokenOut: { address: buy.address, symbol: buy.symbol, decimals: buy.decimals }, amountIn: amountIn.toString(), amountOut: live.out.toString(), tx: "", pending: true };
    try {
      if (walletChain !== CID) await ensureElysiumNetwork();
      let last: Hex;
      const wrappedRun = async (t: ElysiumDetail, isBuy: boolean, symbol: string) => {
        const pub = getPublicClient(wagmiConfig, { chainId: CID });
        if (!pub) throw new Error("Elysium is unreachable right now. Try again shortly.");
        return runConnectedSwap(pub as never, t, isBuy, amountIn, me, slipBps, symbol, (st) => send(me, { to: st.to, data: st.data, value: st.value }, st.label), SWAP_DEADLINE_S);
      };
      if (kind === "buy") {
        const t = live.route ?? buy.t ?? await detail(buy.address); // the pool the quote chose
        // a wrapped-HYPE v4 pool: wrap + approve, the router's own floor, swap (lib/elysium/connectedSwap.ts)
        if (wrapperOf(t)) last = await wrappedRun(t, true, buy.symbol);
        else {
          await sellableOrStop(t, amountIn);
          // an estimated quote is floored on the router's own simulation now (the estimate can miss a hook's tax)
          const pub = getPublicClient(wagmiConfig, { chainId: CID });
          const floor = live.exact || !pub ? minOut : await routerFloor(pub as never, t, true, amountIn, me, slipBps);
          last = await send(me, { to: routerAddress(), data: swapCall(t, true, amountIn, floor, me, undefined, undefined, false, SWAP_DEADLINE_S), value: amountIn }, `Buy ${buy.symbol}`);
        }
      } else if (kind === "sell") {
        const t = live.route ?? sell.t ?? await detail(sell.address);
        // the floor is the router's own simulation for this wallet when the quote was exact; else (estimate) simulated now
        if (wrapperOf(t)) last = await wrappedRun(t, false, sell.symbol);
        else {
          const pub = getPublicClient(wagmiConfig, { chainId: CID });
          const floor = live.exact || !pub ? minOut : await routerFloor(pub as never, t, false, amountIn, me, slipBps);
          last = await send(me, { to: routerAddress(), data: swapCall(t, false, amountIn, floor, me, undefined, undefined, false, SWAP_DEADLINE_S), value: 0n }, `Sell ${sell.symbol}`);
        }
      } else {
        const sT = sell.t ?? await detail(sell.address), bT = buy.t ?? await detail(buy.address);
        await sellableOrStop(bT, 10n ** 16n);
        const before = (await getBalance(wagmiConfig, { address: me, chainId: CID })).value;
        // each leg floored on the router's own simulation when it is signed (the shown quote is an estimate)
        const pub = getPublicClient(wagmiConfig, { chainId: CID });
        const midMin = pub ? await routerFloor(pub as never, sT, false, amountIn, me, slipBps) : ((live.mid ?? 0n) * BigInt(10_000 - slipBps)) / 10_000n;
        await send(me, { to: routerAddress(), data: swapCall(sT, false, amountIn, midMin, me, undefined, undefined, false, SWAP_DEADLINE_S), value: 0n }, `1/2 ${sell.symbol} → HYPE`);
        const got = (await getBalance(wagmiConfig, { address: me, chainId: CID })).value - before - 3n * 10n ** 14n;
        if (got <= 0n) throw new Error("The first leg delivered too little HYPE to buy with.");
        const out2 = pub ? await routerFloor(pub as never, bT, true, got, me, slipBps) : units(spotOut(bT, true, Number(formatUnits(got, 18))) * (1 - slipBps / 10_000), bT.decimals);
        last = await send(me, { to: routerAddress(), data: swapCall(bT, true, got, out2, me, undefined, undefined, false, SWAP_DEADLINE_S), value: got }, `2/2 HYPE → ${buy.symbol}`);
      }
      setPending((p) => (p.some((x) => x.tx === last) ? p : [{ ...row, tx: last }, ...p]));
      toast({ kind: "ok", text: `Swapped ${pretty(amountIn, sell.decimals)} ${sell.symbol} for ${buy.symbol}. Tx ${shortAddr(last)}.` });
      closeCond(last);
      setAmount("");
      await refreshBalances();
      setTimeout(loadHistory, 2500);
    } catch (e) {
      toast({ kind: "err", text: errText(e) });
    } finally { setBusy(null); }
  };

  const flip = () => { setSell(buy); setBuy(sell); setAmount(""); setQuote(null); };
  useEffect(() => {
    if (!LIVE_ORDERS_ENABLED) return;
    const on = async (e: Event) => {
      const d = (e as CustomEvent<ExecuteRequest>).detail;
      if (!d || d.chain !== ORDER_CHAIN) return;
      let tok: Asset | null = [sell, buy].find((a) => a?.address.toLowerCase() === d.token.toLowerCase()) ?? null;
      if (!tok) { try { tok = toAsset(await detail(d.token)); } catch { toast({ kind: "err", text: "That token has no HYPE pool on Elysium." }); return; } }
      if (d.side === "sell") { setSell(tok); setBuy(HYPE); } else { setSell(HYPE); setBuy(tok); }
      setAmount(d.amount); setPick(null); setQuote(null);
      setPendingCond({ id: d.id, chain: d.chain });
      setMode("swap");
    };
    window.addEventListener(EXECUTE_EVENT, on);
    return () => window.removeEventListener(EXECUTE_EVENT, on);
  }, [sell, buy, toast]);
  const isQuoteAsset = (a: string) => a.toLowerCase() === NATIVE.toLowerCase();
  const insufficient = sellBal !== null && amountIn > sellBal;
  const action: { label: string; disabled: boolean; onClick?: () => void } =
    busy ? { label: busy, disabled: true }
    : !buy || !sell ? { label: "Select a token", disabled: true }
    : !pairOk ? { label: "Pick two different assets", disabled: true }
    : amountIn <= 0n ? { label: "Enter an amount", disabled: true }
    : insufficient ? { label: `Not enough ${sell.symbol}`, disabled: true }
    : err && !live ? { label: err.startsWith("No liquidity") ? "No liquidity for this pair" : "Quote unavailable", disabled: true }
    : walletChain !== CID ? { label: "Switch to Elysium", disabled: false, onClick: () => { ensureElysiumNetwork().catch((e) => toast({ kind: "err", text: errText(e) })); } }
    : needsApprove ? { label: `Approve ${sell.symbol}`, disabled: false, onClick: approve }
    : !live ? { label: quoting ? "Getting the best price…" : "Quote unavailable", disabled: true }
    : { label: kind === "both" ? "Swap (2 transactions)" : "Swap", disabled: false, onClick: swap };

  const poolT = live?.route ?? (kind === "buy" ? buy?.t : kind === "sell" ? sell?.t : undefined); // the pool this quote routes through
  const fees: FeePart[] | null = !kind ? null : kind === "both"
    ? [{ label: "App fee (each leg)", bps: appFeeBps() * 2 }, { label: "Pool fees", bps: sell?.t && buy?.t ? poolFeeBps(sell.t) + poolFeeBps(buy.t) : null }]
    : [{ label: "App fee", bps: appFeeBps() }, { label: poolT && poolFeeBps(poolT) !== Math.round(poolT.pool.fee / 100) ? "Pool fee (hook)" : "Pool fee", bps: poolT ? poolFeeBps(poolT) : null }];
  const rate = live && amountIn > 0n && buy && sell ? `1 ${sell.symbol} = ${fmtPrice(Number(formatUnits(live.out, buy.decimals)) / Number(formatUnits(amountIn, sell.decimals)))} ${buy.symbol}` : null;
  const rows = [...pending.filter((p) => !(hist ?? []).some((h) => h.tx.toLowerCase() === p.tx.toLowerCase())), ...(hist ?? [])];

  return (
    <div className="mx-auto w-full max-w-[480px]">
      {LIVE_ORDERS_ENABLED && (
        <div className="mb-3 flex rounded-xl border border-white/[0.06] bg-black/25 p-1 text-[13px]" role="group" aria-label="Swap or order">
          {(["swap", "orders", "twap"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
              className={clsx("relative min-h-[34px] flex-1 rounded-lg py-1.5 font-semibold transition", mode === m ? "bg-white/[0.08] text-white" : "text-mut hover:text-white")}>
              {m === "swap" ? "Swap" : m === "orders" ? "Limit · Stop · TP/SL" : "TWAP"}
              {m === "orders" && attention > 0 && <span className="absolute right-1.5 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-acc px-1 text-[10px] font-bold text-ink" aria-label={`${attention} need action`}>{attention}</span>}
            </button>
          ))}
        </div>
      )}
      {pendingCond && mode === "swap" && (
        <div className="glass mb-3 flex items-center justify-between gap-3 border-acc/40 p-3 text-[12px]">
          <span className="text-white">Your order hit. Review and tap Swap to fill it.</span>
          <button type="button" onClick={() => setPendingCond(null)} className="shrink-0 text-mut hover:text-white">Dismiss</button>
        </div>
      )}
      {mode === "twap" && LIVE_ORDERS_ENABLED ? (
        <SwapTwap chain={ORDER_CHAIN} sell={sell} buy={buy} isQuote={isQuoteAsset} onPickToken={() => setPicking(orderTokenOf(sell, buy, isQuoteAsset)?.side === "sell" ? "sell" : "buy")} />
      ) : mode === "orders" && LIVE_ORDERS_ENABLED ? (
        <SwapOrders chain={ORDER_CHAIN} sell={sell} buy={buy} isQuote={isQuoteAsset} onPickToken={() => setPicking(orderTokenOf(sell, buy, isQuoteAsset)?.side === "sell" ? "sell" : "buy")} />
      ) : (<>
      <div className="glass relative rounded-[22px] p-2">
        <Panel label="Sell" asset={sell} onPick={() => setPicking("sell")} balance={sellBal}
          onPart={(pct) => {
            if (!sell || sellBal === null) return;
            const wei = isHype(sell) && pct === 100n ? (sellBal > GAS_KEEP ? sellBal - GAS_KEEP : 0n) : (sellBal * pct) / 100n;
            const text = unitsToInput(wei, sell.decimals);
            setAmount(text); setPick({ text, wei });
          }}>
          <input className="min-h-11 w-full bg-transparent font-mono text-[30px] font-medium leading-none text-white outline-none placeholder:text-white/20"
            inputMode="decimal" data-early="elys-swap-amount" aria-label="Amount to sell" placeholder="0" maxLength={64} disabled={!!busy} value={amount}
            onChange={(e) => setAmount(cleanAmountInput(e.target.value, sell?.decimals ?? 18))} />
        </Panel>
        <div className="relative z-10 -my-3 flex justify-center">
          <button type="button" onClick={flip} aria-label="Switch direction"
            className="group grid h-11 w-11 place-items-center rounded-2xl border-4 border-[rgb(var(--surface-rgb))] bg-[rgb(var(--surface-strong-rgb))] text-white shadow-lg transition hover:text-acc active:scale-95">
            <ArrowUpDown size={16} className="transition-transform duration-300 group-hover:rotate-180" />
          </button>
        </div>
        <Panel label="Buy" asset={buy} onPick={() => setPicking("buy")} balance={buyBal}>
          <div className="font-mono text-[30px] font-medium leading-none">
            {live && buy ? <span className={live.exact ? "text-white" : "text-white/70"} title={live.exact ? "Exact: the router call simulated on Elysium" : "Estimated from the pool price"}>{live.exact ? "" : "≈ "}{pretty(live.out, buy.decimals)}</span>
              : quoting ? <span className="inline-block h-[30px] w-32 animate-pulse rounded-lg bg-white/10 align-middle" aria-label="Getting a quote" /> : <span className="text-white/20">0</span>}
          </div>
        </Panel>
      </div>

      {insufficient && sell && <p role="alert" className="mt-3 px-1 text-[12px] text-warn">You have {pretty(sellBal!, sell.decimals)} {sell.symbol}.</p>}
      {buy?.t && <PairRiskNote token={buy.address} pool={buy.t.pool} />}

      <TradeSummary
        receive={live && buy ? `${live.exact ? "" : "≈ "}${pretty(live.out, buy.decimals)} ${buy.symbol}` : null}
        via={kind === "both" ? `${sell?.symbol} → HYPE → ${buy?.symbol}` : poolT ? `${poolT.launchpadName} · ${poolT.pool.v} pool` : undefined}
        loading={quoting && !live}
        fees={fees}
        minReceived={live && buy ? `${pretty(minOut, buy.decimals)} ${buy.symbol}` : null}
        details={[
          ...(live ? [{ label: "Price impact", value: live.impactBps === null ? "Estimated quote" : `${(live.impactBps / 100).toFixed(2)}%`, warn: live.impactBps !== null && live.impactBps >= 100 }] : []),
          ...(rate ? [{ label: "Rate", value: rate }] : []),
          ...(live ? [{ label: "Quote", value: live.exact ? "Exact (simulated on Elysium)" : kind === "sell" ? "Estimated until the token is approved" : "Estimated" }] : []),
          // Elysium has no public mempool (Conduit's sequencer, first come first served): said as the chain's property
          { label: "Order flow", value: mev.label },
        ]}
        slippage={{ bps: slipBps, onChange: (b) => setSlipManual(Math.min(2000, Math.max(10, Math.round(b)))), presets: [100, 200, 500, 1000], auto: { active: slipManual === null, label: auto.label, reason: `${auto.reason} ${mev.note}`, onAuto: () => setSlipManual(null) } }}
        error={err && !live ? err : null}
      >
        {live && live.impactBps !== null && live.impactBps >= 100 && (
          <p role="alert" className={clsx("text-[12px] font-semibold", live.impactBps >= 500 ? "text-danger" : "text-warn")}>{live.impactBps >= 500 ? "High price impact" : "Price impact"}: {(live.impactBps / 100).toFixed(2)}%</p>
        )}
      </TradeSummary>

      {[sell, buy].map((a) => a?.t && LAUNCHPAD_RISK[a.t.launchpad] && (
        <p key={a.address} role="alert" className="mt-3 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn">{a.symbol}: {LAUNCHPAD_RISK[a.t.launchpad]}</p>
      ))}
      {!isConnected ? <div className="mt-3"><ConnectWallet fullWidth /></div> : (
        <button type="button" disabled={action.disabled} onClick={action.onClick} className="btn-primary btn-lg mt-3 w-full">{action.label}</button>
      )}
      </>)}

      <p className="mt-2 px-1 text-[11px] leading-relaxed text-mut">
        Any Elysium launchpad&rsquo;s pools (Boxa, Kleos, Montra, Elys Pump, RonsPad, Stockium, Uniswap) through the platform router. Elysium has no public sequencer: your signed transaction is delivered through its HyperEVM inbox and usually lands in 5 to 20 s. Never send tokens or HYPE to the router contract directly: anything sent there outside a swap can't be recovered.
      </p>

      {isConnected && (
        <section className="glass mt-4 rounded-[22px] p-3">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 className="text-[13px] font-semibold text-white">Your Elysium swaps</h2>
            <button type="button" onClick={loadHistory} className="text-[11px] text-mut hover:text-white">Refresh</button>
          </div>
          {hist === null && !pending.length ? <p className="px-1 py-3 text-[12px] text-mut">Loading…</p>
            : !rows.length ? <p className="px-1 py-3 text-[12px] text-mut">No swaps yet from this wallet.</p> : (
            <ul className="divide-y divide-white/[0.05]">
              {rows.slice(0, 30).map((r) => {
                const inA = BigInt(r.amountIn), outA = BigInt(r.amountOut);
                const px = Number(formatUnits(inA, r.tokenIn.decimals)) / (Number(formatUnits(outA, r.tokenOut.decimals)) || 1);
                return (
                  <li key={r.tx || `${r.ts}`} className="flex items-center gap-2.5 px-1 py-2 text-[12px]">
                    <div className="flex -space-x-2">
                      <Avatar address={r.tokenIn.address} symbol={r.tokenIn.symbol} size={22} logo={tokenLogo(r.tokenIn.address)} />
                      <Avatar address={r.tokenOut.address} symbol={r.tokenOut.symbol} size={22} logo={tokenLogo(r.tokenOut.address)} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-white">{pretty(inA, r.tokenIn.decimals)} {r.tokenIn.symbol} → {pretty(outA, r.tokenOut.decimals)} {r.tokenOut.symbol}</div>
                      <div className="text-[11px] text-mut">{timeAgo(r.ts)} · 1 {r.tokenOut.symbol} = {fmtPrice(px)} {r.tokenIn.symbol}</div>
                    </div>
                    <span className={clsx("rounded-md px-1.5 py-0.5 text-[10px] font-semibold", r.pending ? "bg-warn/15 text-warn" : "bg-up/15 text-up")}>{r.pending ? "Indexing" : "Done"}</span>
                    {r.tx && <a href={txUrl(r.tx)} target="_blank" rel="noreferrer" className="text-mut hover:text-white" aria-label="View transaction"><ExternalLink size={13} /></a>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      <TokenSelectModal
        open={picking !== null}
        onClose={() => setPicking(null)}
        onPick={async (p) => {
          const side = picking;
          setPicking(null);
          let a: Asset = p.address === NATIVE ? HYPE : { address: p.address, symbol: p.symbol, decimals: p.decimals, logo: p.logo };
          const other = side === "sell" ? buy : sell;
          if (other && other.address.toLowerCase() === a.address.toLowerCase()) { flip(); return; }
          if (!isHype(a)) { try { a = toAsset(await detail(a.address)); } catch { toast({ kind: "err", text: "That token has no HYPE pool on Elysium." }); return; } }
          if (side === "sell") setSell(a); else setBuy(a);
          setQuote(null);
        }}
        tokens={pickerTokens}
        chainId={CID}
        owner={account}
        resolveUnknown={resolveUnknown}
      />
    </div>
  );
}
