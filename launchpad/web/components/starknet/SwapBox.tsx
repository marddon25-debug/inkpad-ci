"use client";
import { T, useT } from "@/lib/i18n/client";
import { Sliders } from "@/components/icons";
import { walletError } from "@/lib/client/walletError";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { afterTx, snHolding, snKey, useStarknetBalances } from "@/lib/client/liveBalance";
import { useSnFastBalances } from "@/lib/client/snFastBalance";
import { fastLeads, overlayHoldings, sizingReady } from "@/lib/client/snFastCore";
import { rawFor, rawMap } from "@/lib/client/snRaw";
import { feeWarning, gasShort as gasShortFor, maxSpend, starknetGasNeed, starknetReserve, STRK_FEE_SWAP, fmtReserve } from "@/lib/client/gasReserve";
import { LiveMark } from "@/components/LiveMark";
import { CORE_TOKENS, ETH, STRK, USDC, USDT, voyager, type SnToken } from "@/lib/starknet/constants";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useAccount } from "wagmi";
import { defaultPaySource, paySource, payReceiver, receiveRoute, reserveLabel, reserveSplit, reserveTopUp, snTokenOf, STRK_RESERVE_RAW } from "@/lib/starknet/payWith";
import { PayPicker } from "./PayPicker";
import { UnfinishedBuy } from "./UnfinishedBuy";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, fmtUnits, postJson, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { QUOTE_SLOW_MSG, quoteFailure, quoteWithOneRetry } from "@/lib/starknet/quoteRetry";
import { rememberStarknetToken } from "@/lib/client/starknetHeld";
import { fmtAmount, fmtPct, fmtPrice, fmtUsd } from "@/lib/format";
import { reportSnTrade } from "@/lib/client/starknetReferral";
import { kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";
import { bpsLabel } from "@/lib/appFee";
import { StarknetConnect } from "./StarknetConnect";
import { TokenLogo, TokenPicker, type PickTok } from "./TokenPicker";
import { CoinLogo } from "@/components/CoinLogo";
import { NetPicker, STARKNET_OPT } from "./NetPicker";
import { TradeSummary, type FeeExtra, type FeePart } from "@/components/TradeSummary";
import { CostNote, type FeeLine } from "./FeeBreakdown";
import { OutJobView } from "./BridgeOut";
import { SnipeQuoteNote, type PlanSnipe } from "./SnipeTax";
import { fmt as fmtOut, fmtT, maxOf, rank, useBridgeOut, type OutNet, type OutTok } from "./bridgeOutEngine";

// "Pay from another chain" on a token page: the bridge-in widget with the page's token fixed as
// what arrives (loaded only when opened: it brings the EVM / Solana wallet code).
const BridgeAny = dynamic(() => import("./BridgeAny").then((m) => m.BridgeAny), { ssr: false, loading: () => <p className="py-8 text-center text-xs text-mut">Loading…</p> });

interface Plan {
  route: "avnu" | "ekubo" | "router" | "ekubo-split";
  routeLabel?: string;
  calls: { contract_address: string; entry_point: string; calldata: string[] }[];
  sell: { address: string; symbol: string; decimals: number; amount: string };
  /** expected / minimum: what the buyer keeps (net of a v7 anti-snipe tax); gross*: what the pool path pays. */
  buy: { address: string; symbol: string; decimals: number; expected: string; minimum: string; grossExpected?: string; grossMinimum?: string };
  /** A STARKPad v7 token's anti-snipe buy tax on this buy (null / absent: none can apply). */
  snipeTax?: PlanSnipe | null;
  /** When this tab received the quote (ms): the tax countdown runs from it. */
  seenAt?: number;
  slippageBps: number;
  /** The server picked the slippage (the request said "auto"). */
  slippageAuto?: boolean;
  feeStrk: number;
  simulated: boolean;
  sellUsd?: number;
  buyUsd?: number;
  priceImpactPct?: number | null;
  /** The STARKPad swap fee (1%; `kind: "bridge"` on a bridge's arrival swap). amount: the raw fee this swap
   *  pays, in the sell token ("input") or the buy token ("output"). */
  platformFee?: { bps: number; on: "output" | "input"; amount?: string; kind?: "app" | "bridge"; holder?: boolean } | null;
  poolFee?: { pct: number; taxPct: number; platformPct?: number } | null;
  /** The token's own platform fee, charged ON CHAIN in its pool on every app (bps). */
  onchainPlatformBps?: number | null;
  /** Every pool fee along the pair's Ekubo path, % (creator tax and on-chain token fee included). */
  poolFeesPct?: number | null;
}
interface Holding { address: string; symbol: string; decimals: number; raw: string; amount: number; usd?: number }

/** Price impact shown in the warning colour above this, in red above HIGH_IMPACT (never a block). */
const WARN_IMPACT = 3;
const HIGH_IMPACT = 15;
type Slip = "auto" | number;
/** Auto slippage on a server that does not pick one yet: this, in bps. */
const AUTO_FALLBACK_BPS = 100;
const SLIPS = [50, 100, 300];
/** One decimal point at most ("1.2.3" used to pass as text and quote nothing). */
const decimal = (v: string) => {
  const c = v.replace(/[^\d.]/g, "");
  const i = c.indexOf(".");
  return i < 0 ? c : c.slice(0, i + 1) + c.slice(i + 1).replace(/\./g, "");
};
const same = (a?: string, b?: string) => {
  try {
    return !!a && !!b && BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};
const QUICK = ["STRK", "ETH", "USDC", "USDT", "WBTC"];
/** What a token page buys with and sells back into, whatever the token's own pair (STRK, ZEC,
 *  strkBTC...): routed through the hubs in the same single transaction. */
const PAY_WITH = [STRK, ETH, USDT, USDC];
/** Raw node text (traces, class hashes, pc offsets) never reaches a user: one translated sentence. */
const RAW_RPC = /Transaction execution has failed|Error in the called contract|Error in a library call|Cairo traceback|Error at pc=|class hash: 0x/i;
export function userError(msg: string, t: (en: string) => string): string {
  if (msg.includes("account version can't be checked here yet")) return t("Your wallet's account version can't be checked here yet. Update or upgrade the account in your wallet app, then try again.");
  return RAW_RPC.test(msg) || msg.includes("This trade would fail on chain right now") ? t("This trade would fail on chain right now. Try a smaller amount or another token.") : msg;
}
const lc = (a: string) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const asPick = (t: SnToken): PickTok => ({ ...t, logo: "" });

/**
 * Uniswap-style swap on Starknet from the user's own wallet: one card, "You pay" / "You
 * receive", balances with Max, a flip button, live price, and the details folded away. Every
 * quote is a dry run of the exact transaction; the minimum it shows is enforced on chain.
 */
/** Price quotes before a wallet is connected are made for this stand-in (never signed). */
const QUOTE_TAKER = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
/** Quotes answered in this tab, per account + pair + amount + slippage, reused for 15 s (a chip tapped
 *  twice, a flip back, the prefetched chip sizes); and each pair's last rate, for the instant estimate. */
const QUOTE_TTL_MS = 15_000;
const QUOTE_TIMEOUT_MS = 8_000;
const quoteCache = new Map<string, { at: number; plan: Plan; full: boolean }>();
const rateCache = new Map<string, number>();
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(QUOTE_SLOW_MSG)), ms))]);
}
const humanOut = (p: Plan) => Number(p.buy.expected) / 10 ** p.buy.decimals / (Number(p.sell.amount) / 10 ** p.sell.decimals);
const normA = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return String(a).toLowerCase(); } };
/** One cache key per (account, pair, amount, slippage), whatever padding an address arrives with (the token list, the
 *  page's own token, a terminal link): a quote prefetched anywhere is found here. */
const ckOf = (taker: string, sell: string, buy: string, amount: string, slip: Slip) => `${normA(taker)}|${normA(sell)}|${normA(buy)}|${amount}|${slip}`;
/** Dry runs in flight, per key: a hover prefetch and the click that follows share ONE server dry run. */
const inflight = new Map<string, Promise<Plan>>();
function askPlan(taker: string, sell: string, buy: string, amount: string, slip: Slip, quoteOnly: boolean): Promise<Plan> {
  const k = ckOf(taker, sell, buy, amount, slip) + (quoteOnly ? "|q" : "|f");
  let p = inflight.get(k);
  if (!p) {
    p = withTimeout(quoteWithOneRetry(() => postJson<Plan>("/api/starknet/swap", { taker, sell, buy, amount, quoteOnly, slippageBps: slip === "auto" ? "auto" : slip })), QUOTE_TIMEOUT_MS)
      // (a buy under an anti-snipe tax is never reused: its rate moves every second)
      .then((x) => { x.seenAt = Date.now(); if (!x.snipeTax) quoteCache.set(ckOf(taker, sell, buy, amount, slip), { at: Date.now(), plan: x, full: !quoteOnly }); if (quoteCache.size > 200) quoteCache.delete(quoteCache.keys().next().value!); rateCache.set(`${normA(sell)}|${normA(buy)}`, humanOut(x)); return x; })
      .finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}
/** Warm the buy a link is about to open (the terminal's quick-buy, on hover / touch): the exact dry run for that wallet
 *  (or the price quote with no wallet), so the token page shows a signable price the moment it mounts. Never signs. */
export function prewarmSnBuy(token: string, amount: string, taker?: string): void {
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(amount) || !(Number(amount) > 0)) return;
  const hit = quoteCache.get(ckOf(taker || QUOTE_TAKER, STRK.address, token, amount, "auto"));
  if (hit && Date.now() - hit.at < QUOTE_TTL_MS && (hit.full || !taker)) return;
  void askPlan(taker || QUOTE_TAKER, STRK.address, token, amount, "auto", !taker).catch(() => {});
}

/** `optimistic`: show this swap of `token` on the page's USD tape/chart at broadcast (the terminal page). */
export function SwapBox({ token, onDone, side, sideKey = 0, optimistic = false, prefill, spot }: { token?: SnToken; onDone?: () => void; side?: "buy" | "sell"; sideKey?: number; optimistic?: boolean; /** a buy amount in the pay asset (the board's quick buy): filled once, never sent */ prefill?: string; /** the page's last price (quote token per token): the instant estimate before the first quote */ spot?: { quote: string; perToken: number } }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const { t } = useT();
  const listQ = usePoll<{ tokens: PickTok[] }>(withBase("/api/starknet/route?starknet=1"), { every: 1_800_000, persist: true });
  const list = useMemo(() => {
    const l = listQ.data?.tokens?.length ? listQ.data.tokens : CORE_TOKENS.map(asPick);
    return token && !l.some((t) => BigInt(t.address) === BigInt(token.address)) ? [{ ...asPick(token) }, ...l] : l;
  }, [listQ.data, token]);
  const find = (a: string) => list.find((t) => BigInt(t.address) === BigInt(a));
  const [sell, setSell] = useState<PickTok | null>(null);
  const [buy, setBuy] = useState<PickTok | null>(null);
  useEffect(() => {
    // Upgrade the defaults to the logo'd entries once the list arrives.
    setSell((s) => (s ? find(s.address) ?? s : find(STRK.address) ?? asPick(STRK)));
    setBuy((b) => (b ? find(b.address) ?? b : token ? find(token.address) ?? asPick(token) : find(USDC.address) ?? asPick(USDC)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list]);
  const [amount, setAmount] = useState("");
  // The asset a token page pays with / sells into (the "Pay with" row), kept across Buy / Sell.
  const payRef = useRef<PickTok>(asPick(STRK));
  const prefilled = useRef(false);
  // The page's Buy / Sell buttons set the direction (token page): that asset -> token, or back.
  useEffect(() => {
    if (!token || !side) return;
    const t = find(token.address) ?? asPick(token);
    const q = find(payRef.current.address) ?? asPick(payRef.current);
    setSell(side === "sell" ? t : q);
    setBuy(side === "sell" ? q : t);
    setAmount(side === "buy" && prefill && !prefilled.current ? ((prefilled.current = true), prefill) : "");
    setPlan(null);
    if (side === "buy") setRecvNet(STARKNET_OPT.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side, sideKey, token?.address]);
  const [slip, setSlip] = useState<Slip>("auto");
  const [customSlip, setCustomSlip] = useState("");
  // The server refused "auto" (not deployed yet): quote with AUTO_FALLBACK_BPS from then on.
  const autoOff = useRef(false);
  const [settings, setSettings] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!settings) return;
    const down = (e: MouseEvent) => { if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) setSettings(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setSettings(false); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [settings]);
  // Token page, selling: where the proceeds arrive (Starknet, or another network in one signature).
  const [recvNet, setRecvNet] = useState(STARKNET_OPT.key);
  // "Receive on" another chain: hidden until asked for (owner: chain picker clutter)
  const [crossOpen, setCrossOpen] = useState(false);
  // Pay with (token page, buying): a Starknet token, or another chain ("x:CHAIN:TOKEN", a bridge that lands the token
  // in the user's Starknet wallet, their STARKPad account included). Always starts on STRK; a pick stays.
  const [src, setSrc] = useState(defaultPaySource());
  const evmAcct = useAccount();
  // STRK for future fees (owner: on by default): 2 STRK stay in, or are added to, the Starknet wallet.
  const [reserveOn, setReserveOn] = useState(true);
  const reserveRaw = reserveOn ? STRK_RESERVE_RAW : 0n;
  // Receive in (selling) another network: the token it arrives as there
  const [recvDest, setRecvDest] = useState("ETH");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planFor, setPlanFor] = useState(""); // the account the plan was built for
  const [planAt, setPlanAt] = useState(0);
  // the plan on screen came from the dry run (signable as is); a quick quote shows first, the dry run replaces it
  const [planFull, setPlanFull] = useState(false);
  const fullRun = useRef<{ key: string; p: Promise<Plan | null> } | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<"" | "quote" | "send">("");
  // the status line while a swap is out ("Sent · landing…"), and the last one's measured times (click -> receipt)
  const [sendNote, setSendNote] = useState("");
  const [lastLanded, setLastLanded] = useState<{ sentMs: number; landedMs: number; hash: string } | null>(null);
  // One-tap presets (opt-in, remembered per browser): a size chip buys as soon as its signable dry run is ready.
  const [oneTap, setOneTap] = useState(false);
  useEffect(() => { try { setOneTap(localStorage.getItem("starkpad:onetap") === "1"); } catch { /* storage off */ } }, []);
  const oneTapFor = useRef("");
  const [bump, setBump] = useState(0);
  const seq = useRef(0);
  // What the inputs are right now: a quote is only kept, and only ever signed, for these.
  const inputKey = `${address}|${sell?.address}|${buy?.address}|${amount}|${slip}`;
  const keyRef = useRef(inputKey);
  keyRef.current = inputKey;
  const [planKey, setPlanKey] = useState("");
  const pending = !!amount && Number(amount) > 0 && planKey !== inputKey; // a quote for these inputs is due
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceMs = useRef(200);
  const lastErr = useRef("");
  // A slow price (lib/starknet/quoteRetry.ts quoteFailure): no error text, the last price stays on screen (a plan for these
  // inputs, else the "≈" estimate), the button says "Getting the price…", and the quote is asked again with backoff.
  const slowTries = useRef(0);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(slowTimer.current), []);

  // Live and shared with every Starknet panel on the page (one read per refresh): wallet/account
  // switch, token change, focus, visibility, every 10 s while visible, after each swap.
  const balLive = useStarknetBalances(address || null, [sell?.address, buy?.address, token?.address]); // the page token always: Sell chips need it before the side switch
  // A page token this wallet holds joins its portfolio list, however it was bought (owner 2026-12-15: a token bought
  // elsewhere showed on its page but not among his tokens).
  const pageHeldRaw = token?.address ? snHolding(balLive.value, token.address)?.raw : undefined;
  useEffect(() => { try { if (address && token?.address && pageHeldRaw && BigInt(pageHeldRaw) > 0n) rememberStarknetToken(address, token.address); } catch { /* unreadable amount: nothing remembered */ } }, [address, token?.address, pageHeldRaw]);
  // The pay-with balances also come on their own small read (lib/client/snFastCore.ts): the wallet's last known
  // numbers at once, one read made now behind them, a re-read the moment a swap's receipt is in. Laid over the
  // whole-wallet read above (USD values, every other holding); the later block wins.
  const fastLive = useSnFastBalances(address || null, [sell?.address, buy?.address, token?.address]);
  const holdingsLive = useMemo(
    () => overlayHoldings(balLive.value, fastLive.value, [...CORE_TOKENS, ...(token ? [token] : []), ...(sell ? [sell] : []), ...(buy ? [buy] : [])]),
    [balLive.value, fastLive.value, token?.address, sell?.address, buy?.address], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const balQ = { data: holdingsLive ? { holdings: holdingsLive as Holding[] } : null };
  /** The mark beside the balance, from the read the number came from: it pulses while a remembered number, or one a
   *  swap of ours is about to change, is being re-read. */
  const balMark = fastLeads(balLive.value, fastLive.value)
    ? { refreshing: fastLive.refreshing || !!fastLive.cached || !!fastLive.settling, stale: fastLive.stale, error: fastLive.error }
    : { refreshing: balLive.refreshing, stale: balLive.stale, error: balLive.error };
  // Max and the % sizes: only from a balance a read has confirmed (never the remembered copy, never one the last read
  // failed to refresh, never while a swap of ours is still settling). Checked when drawn and again at the click.
  const liveRef = useRef({ fast: fastLive, base: balLive });
  liveRef.current = { fast: fastLive, base: balLive };
  const sized = sizingReady(fastLive, balLive);
  /** At the click: still confirmed and at most 12 s old? If not, nothing is sized: the balance is read again. */
  const sizedNow = () => {
    if (sizingReady(liveRef.current.fast, liveRef.current.base, Date.now())) return true;
    void liveRef.current.fast.refresh();
    return false;
  };
  const sizeWait = "Reading your balance";
  useEffect(() => { if (bump) afterTx(snKey(address)); }, [bump, address]);
  const balances = useMemo(() => Object.fromEntries((balQ.data?.holdings ?? []).map((h) => [lc(h.address).toLowerCase(), h.amount])), [holdingsLive]); // eslint-disable-line react-hooks/exhaustive-deps
  const rawByNum = useMemo(() => rawMap(balQ.data?.holdings), [holdingsLive]); // eslint-disable-line react-hooks/exhaustive-deps
  const rawBalances = useMemo(() => Object.fromEntries(Object.entries(rawByNum).map(([k, v]) => [lc(k), v])), [rawByNum]);
  const balOf = (t: PickTok | null) => (t ? balances[lc(t.address).toLowerCase()] : undefined);
  const sellBal = balOf(sell);
  const buyBal = balOf(buy);
  const sellRaw = sell ? rawFor(rawByNum, sell.address) : undefined;
  // STRK is the pay token on every Starknet token page and buy box (owner 2026-12-08): nothing here switches it to
  // another token or chain from the balances; "Pay with" is the user's own pick (lib/starknet/payWith.ts DEFAULT_PAY_KEY).
  const sellsStrk = !!sell && BigInt(sell.address) === BigInt(STRK.address);
  // STRK also pays the gas: keep 2x the dry-run fee, the server's own rule (about 0.2 STRK
  // before the quote that measures it arrives).
  const feeFri = plan?.feeStrk && planKey === inputKey ? BigInt(Math.ceil(plan.feeStrk * 1e6)) * 10n ** 12n : null;
  const gasReserve = sellsStrk ? (feeFri ? feeFri * 2n : 2n * 10n ** 17n) : 0n;
  /** What Max keeps back when STRK is sold: max(0.5 STRK, 2x the measured fee), the same rule as
   *  the bridge out (lib/client/gasReserve.ts starknetReserve). */
  const maxReserve = sellsStrk ? (reserveRaw > starknetReserve(feeFri) ? reserveRaw : starknetReserve(feeFri)) : 0n;
  const strkRaw = rawBalances[lc(STRK.address).toLowerCase()];
  const amountRaw = sell ? decimalToRawExact(amount, sell.decimals) : null;
  /** An exact share of the balance (Max = all of it, less the gas reserve when it is STRK). */
  const share = (pc: bigint) => {
    if (sellRaw === undefined || !sell) return "";
    // (0.5 STRK, or the server's own rule - 2x the measured fee - when a route costs more gas, so
    // Max is never refused as "leave STRK for gas")
    const spendable = maxSpend({ balance: sellRaw, gasCoin: sellsStrk, reserve: maxReserve });
    return spendable > 0n ? rawToDecimal((spendable * pc) / 100n, sell.decimals) : "0";
  };

  /** `background`: the standing refresh. It keeps the Buy button live (no busy state), never shows the quick quote over a
   *  signable plan, keeps the plan on a failure (send() re-quotes a plan past 20 s anyway), and yields to any quote the
   *  user starts meanwhile. */
  async function quote(opts: { background?: boolean } = {}): Promise<Plan | null> {
    const bg = !!opts.background;
    if (!sell || !buy || !(Number(amount) > 0)) {
      if (!bg) setPlan(null);
      return null;
    }
    const my = bg ? seq.current : ++seq.current;
    const key = keyRef.current;
    if (!bg) {
      setBusy("quote");
      setErr("");
    }
    lastErr.current = "";
    // No wallet yet: a price quote for a stand-in account, so the visitor sees what they'd get.
    const taker = address || QUOTE_TAKER;
    const ck = ckOf(taker, sell.address, buy.address, amount, slip);
    const pair = `${normA(sell.address)}|${normA(buy.address)}`;
    const live = () => my === seq.current && key === keyRef.current;
    // `at`: when the plan was made (a cached one keeps its own age, so the 20 s signing rule counts from the dry run)
    const apply = (p: Plan, full: boolean, at = Date.now()) => {
      quoteCache.set(ck, { at, plan: p, full });
      if (quoteCache.size > 200) quoteCache.delete(quoteCache.keys().next().value!);
      rateCache.set(pair, humanOut(p));
      if (!live()) return;
      slowTries.current = 0;
      clearTimeout(slowTimer.current);
      setPlan(p);
      setPlanKey(key);
      setPlanFor(taker);
      setPlanAt(at);
      setPlanFull(full);
    };
    const ask = async (quoteOnly: boolean): Promise<Plan> => {
      const body = { taker, sell: sell.address, buy: buy.address, amount, quoteOnly };
      const auto = slip === "auto" && !autoOff.current;
      try {
        // (shared with a hover prefetch of the same key: one server dry run)
        if (slip !== "auto" || auto) return await askPlan(taker, sell.address, buy.address, amount, slip, quoteOnly);
        return await withTimeout(quoteWithOneRetry(() => postJson<Plan>("/api/starknet/swap", { ...body, slippageBps: AUTO_FALLBACK_BPS })), QUOTE_TIMEOUT_MS);
      } catch (e) {
        if (!auto || !/slippage/i.test((e as Error).message)) throw e;
        autoOff.current = true;
        return await withTimeout(quoteWithOneRetry(() => postJson<Plan>("/api/starknet/swap", { ...body, slippageBps: AUTO_FALLBACK_BPS })), QUOTE_TIMEOUT_MS);
      }
    };
    const fail = (e: unknown) => {
      if (bg) return null;
      lastErr.current = (e as Error).message;
      if (!live()) return null;
      const f = quoteFailure(lastErr.current, slowTries.current);
      if (f.kind === "slow") {
        // never "no answer": keep what is on screen (send() still re-quotes anything past 20 s before signing)
        slowTries.current++;
        clearTimeout(slowTimer.current);
        slowTimer.current = setTimeout(() => { if (key === keyRef.current) void quote(); }, f.retryInMs);
        return null;
      }
      slowTries.current = 0;
      setPlan(null);
      setErr(userError(lastErr.current, t));
      return null;
    };
    try {
      if (bg) quoteCache.delete(ck); // a refresh is a NEW dry run
      const hit = quoteCache.get(ck);
      if (hit && Date.now() - hit.at < QUOTE_TTL_MS) {
        apply(hit.plan, hit.full, hit.at);
        if (hit.full || !address) return hit.plan;
      }
      // Two at once: the venues' own quote (fast, shown first) and, with a wallet, the dry run of
      // the best route for this account (exact, signable), which replaces it when it lands.
      let fullDone = false;
      const fast = !address || (!hit && !bg) ? ask(true).then((p) => (!fullDone && apply(p, !address), p)) : null;
      const full = address
        ? (fullRun.current?.key === ck ? fullRun.current.p : (() => {
            const p = ask(false).then((x) => ((fullDone = true), apply(x, true), x)).finally(() => { if (fullRun.current?.key === ck) fullRun.current = null; });
            fullRun.current = { key: ck, p };
            return p;
          })())
        : null;
      if (!full) return await fast!.catch(fail);
      fast?.catch(() => {}); // (its failure is moot once the dry run answers)
      return await full.catch((e) => fail(e));
    } finally {
      if (!bg && my === seq.current) setBusy("");
    }
  }
  useEffect(() => {
    // A quote for other inputs must never stay on screen (or be signed) while the new one loads.
    setPlan((p) => (p && planKey !== inputKey ? null : p));
    slowTries.current = 0;
    clearTimeout(slowTimer.current);
    // a size chip quotes at once (typing waits 200 ms for the next keystroke)
    debounce.current = setTimeout(quote, debounceMs.current);
    debounceMs.current = 200;
    return () => clearTimeout(debounce.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, sell?.address, buy?.address, amount, slip]);
  // Refresh a standing quote in the background every 12 s, so what's shown is what fills AND the plan on screen is always
  // young enough to sign at once (send()'s rule is 20 s): a click never waits for a re-quote. The Buy button stays live.
  useEffect(() => {
    if (!plan) return;
    const t = setInterval(() => {
      // (a hidden tab re-quotes when it is looked at again, through send()'s 20 s rule)
      if (!busy && !document.hidden) void quote({ background: true });
    }, 12_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, busy]);
  // The in-tab STARKPad account: the signable plan's fee and nonce are prepared as soon as it lands, so Buy only signs and
  // sends (one request). Extension wallets estimate in their own popup.
  useEffect(() => {
    if (!conn?.wallet.local || !plan || !planFull || planKey !== inputKey) return;
    void import("@/lib/client/virtualStarknet").then((m) => m.prepareVirtual(plan.calls)).catch(() => { /* the click estimates itself */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, planFull, planKey, conn]);
  // One-tap: the chip that was tapped buys once ITS signable plan is on screen (never another amount's, never a stale one).
  useEffect(() => {
    const want = oneTapFor.current;
    if (!want || want !== amount || busy || !plan || !planFull || planKey !== inputKey || planFor !== address) return;
    oneTapFor.current = "";
    if (insufficient || gasShort) return;
    void send();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, planFull, planKey, busy, amount]);

  /** The buy split into [input -> STRK top-up] + [the rest -> token]; the plan's own calls when the split would cost the
   *  buy more than 1% of its pro-rata minimum, or the input is too small to spare any (lib/starknet/payWith.ts). */
  async function withStrkReserve(p: Plan, need: bigint): Promise<Plan["calls"]> {
    // (the pool's rate: before any anti-snipe tax on buying the pay token)
    const cq = (await askPlan(address!, STRK.address, p.sell.address, rawToDecimal(need, 18), "auto", true)).buy;
    const cost = BigInt(cq.grossExpected ?? cq.expected);
    const input = BigInt(p.sell.amount);
    const sp = reserveSplit(input, need, cost);
    if (sp.reserve <= 0n) return p.calls;
    const [gas, rest] = await Promise.all([
      askPlan(address!, p.sell.address, STRK.address, rawToDecimal(sp.reserve, p.sell.decimals), "auto", false),
      askPlan(address!, p.sell.address, p.buy.address, rawToDecimal(sp.rest, p.sell.decimals), slip, false),
    ]);
    const fair = (BigInt(p.buy.minimum) * sp.rest * 99n) / (input * 100n);
    return gas.calls?.length && rest.calls?.length && BigInt(rest.buy.minimum) >= fair ? [...gas.calls, ...rest.calls] : p.calls;
  }
  async function send() {
    if (!conn || busy) return;
    const t0 = performance.now();
    setBusy("send");
    try {
      // Never sign a plan built for someone else (the stand-in), for other inputs (the amount,
      // tokens or slippage changed since) or older than 20 s: quote again first.
      // (planKey carries the slippage setting, "auto" included: the plan's own figure is the pick)
      const current = !!plan && planFull && planFor === address && planKey === inputKey && Date.now() - planAt <= 20_000 && plan.sell.amount === String(amountRaw) && BigInt(plan.sell.address) === BigInt(sell!.address) && BigInt(plan.buy.address) === BigInt(buy!.address);
      // Quoting now: the pending debounced quote must not replace (and drop) this one.
      if (!current) clearTimeout(debounce.current);
      const p = current ? plan : await quote();
      if (!p) throw new Error(lastErr.current || "the price changed: check the new quote and try again");
      // One click, whatever the price impact (the owner's rule): the minimum is still enforced on chain.
      setBusy("send");
      if (conn.wallet.local && !current) setSendNote(t("Checking the trade…"));
      // STRK for future fees: a buy paid with another token while the wallet holds under 2 STRK turns a small part of
      // the input into STRK, in the SAME transaction (one signature; the wallet / the account's dry run simulates both).
      const buyingNow = !!token && BigInt(p.buy.address) === BigInt(token.address);
      const need = reserveOn && buyingNow && !sellsStrk && address ? reserveTopUp(strkRaw ?? null, STRK_RESERVE_RAW) : 0n;
      const calls = need > 0n ? await withStrkReserve(p, need).catch(() => p.calls) : p.calls;
      const hash = await executeStarknet(conn, calls);
      const sentMs = performance.now() - t0;
      // A status only ("sent, landing"), never a trade row or a balance change: those wait for the success receipt.
      setSendNote(t("Sent · landing…"));
      const isBuy = !!token && BigInt(p.buy.address) === BigInt(token.address), isSell = !!token && BigInt(p.sell.address) === BigInt(token.address);
      const landed = waitStarknetTx(hash, undefined, address ? { token: p.buy.address, owner: address } : undefined);
      afterTx(snKey(address), landed);
      const r = await landed;
      const landedMs = performance.now() - t0;
      setSendNote("");
      if (r.state === "succeeded") {
        // On the chart and the tape only now, from the receipt's REAL fill (owner rule: nothing shows before it landed).
        const usd = (isBuy ? p.sellUsd : p.buyUsd) ?? 0;
        const got = r.received ?? p.buy.expected;
        const toks = isBuy ? Number(got) / 10 ** p.buy.decimals : Number(p.sell.amount) / 10 ** p.sell.decimals;
        if (optimistic && token && (isBuy || isSell) && usd > 0 && toks > 0) postOptimisticTrades(token.address, [{ time: Math.floor(Date.now() / 1000), side: isBuy ? "buy" : "sell", priceBase: usd / toks, baseAmount: usd, tokenAmount: toks, trader: address ?? "", txHash: hash, venue: "pool" }]);
        kickTrades();
        reportSnTrade(conn, address, hash);
      }
      if (r.state === "succeeded") {
        // The REAL fill from the receipt (the quote was a dry run; the chain may differ within slippage).
        rememberStarknetToken(address, p.buy.address);
        setLastLanded({ sentMs, landedMs, hash });
        toast({ kind: "ok", text: `Swapped ${fmtUnits(p.sell.amount, p.sell.decimals)} ${p.sell.symbol} for ${fmtUnits(r.received ?? p.buy.expected, p.buy.decimals)} ${p.buy.symbol} · landed in ${(landedMs / 1000).toFixed(1)} s`, coin: { src: find(p.buy.address)?.logo, address: p.buy.address, symbol: p.buy.symbol } });
        setAmount("");
        setPlan(null);
        setBump((b) => b + 1);
        onDone?.();
      } else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""} - nothing was traded` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Swap cancelled." : m || "Couldn't send the swap." });
    } finally {
      setBusy("");
      setSendNote("");
      oneTapFor.current = "";
    }
  }

  // Chip sizes quoted ahead (token page, paying STRK): tapping 10 / 50 / 100 STRK shows a price at once.
  useEffect(() => {
    if (!token || !sell || !buy || !same(sell.address, STRK.address) || !same(buy.address, token.address)) return;
    const taker = address || QUOTE_TAKER;
    let stop = false;
    const t = setTimeout(async () => {
      for (const v of ["10", "50", "100"]) {
        if (stop || document.hidden) return;
        const hit = quoteCache.get(ckOf(taker, sell.address, buy.address, v, slip));
        if (hit && Date.now() - hit.at < QUOTE_TTL_MS) continue;
        // (with a wallet these are price quotes: the exact dry run is fetched when the pointer reaches the chip)
        await askPlan(taker, sell.address, buy.address, v, slip, true).catch(() => null);
      }
    }, 1_200);
    return () => { stop = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token?.address, sell?.address, buy?.address, address, slip, planAt]);
  // Sell sizes quoted ahead (token page, 2026-12-07 "when I switch to sells it goes very slow"): 25 / 50 / 75 % and Max
  // of the wallet's token balance, in parallel, once the balance is known (after the page settles) and again the moment
  // the box turns to Sell, so a sell chip shows a price at once while the exact dry run follows. Quote-only, never signed.
  const tokRaw = token ? rawBalances[lc(token.address).toLowerCase()] : undefined;
  const onSell = !!token && !!sell && same(sell.address, token.address);
  useEffect(() => {
    if (!token || !address || !tokRaw || tokRaw <= 0n || same(token.address, STRK.address)) return;
    // the same picks the Buy / Sell toggle sets (setDir), so these keys are the ones quote() looks up
    const tokA = (find(token.address) ?? asPick(token)).address;
    const pay = (find(payRef.current.address) ?? asPick(payRef.current)).address;
    let stop = false;
    const t = setTimeout(() => {
      if (stop || document.hidden) return;
      const amounts = [...new Set([25n, 50n, 75n, 100n].map((pc) => rawToDecimal((tokRaw * pc) / 100n, token.decimals)))].filter((v) => Number(v) > 0);
      for (const v of amounts) {
        const hit = quoteCache.get(ckOf(address, tokA, pay, v, slip));
        if (hit && Date.now() - hit.at < QUOTE_TTL_MS) continue;
        void askPlan(address, tokA, pay, v, slip, true).catch(() => {}); // kept even after a switch: the next tap uses it
      }
    }, onSell ? 0 : 2_500);
    return () => { stop = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token?.address, address, tokRaw, slip, onSell]);
  /** Before the quote lands: the pair's last rate in this tab, else the page's own price less ~1.3%
   *  of fees. Shown as an estimate ("≈"), never signed. */
  const estimate = (() => {
    if (!sell || !buy || !(Number(amount) > 0) || (plan && planKey === inputKey)) return null;
    let r = rateCache.get(`${normA(sell.address)}|${normA(buy.address)}`) ?? 0;
    if (!r && spot && spot.perToken > 0 && token) {
      if (same(sell.address, spot.quote) && same(buy.address, token.address)) r = (1 / spot.perToken) * 0.987;
      else if (same(sell.address, token.address) && same(buy.address, spot.quote)) r = spot.perToken * 0.987;
    }
    return r > 0 ? Number(amount) * r : null;
  })();
  /** The page's Buy / Sell toggle: the token against the pay asset, either way. */
  const setDir = (d: "buy" | "sell") => {
    if (!token) return;
    const t = find(token.address) ?? asPick(token);
    const q = find(payRef.current.address) ?? asPick(payRef.current);
    setSell(d === "sell" ? t : q);
    setBuy(d === "sell" ? q : t);
    setAmount("");
    setPlan(null);
    setRecvNet(STARKNET_OPT.key);
    setCrossOpen(false);
  };
  /** An unfinished cross-chain buy (UnfinishedBuy): pay with the coin that arrived and wasn't swapped, that amount. The
   *  user still sees the quote and presses Buy (one signature, in the tab for a STARKPad account). */
  const buyWith = (coin: string, amt: string) => {
    if (!token) return;
    const known = find(coin) ?? (() => { const c = PAY_WITH.find((x) => same(x.address, coin)); return c ? asPick(c) : undefined; })();
    if (!known) return;
    payRef.current = known;
    setSrc(["STRK", "ETH", "USDC"].includes(known.symbol) && PAY_WITH.some((c) => same(c.address, known.address)) ? `sn:${known.symbol}` : `sn:${lc(known.address)}`);
    setSell(known);
    setBuy(find(token.address) ?? asPick(token));
    setRecvNet(STARKNET_OPT.key);
    setCrossOpen(false);
    setPlan(null);
    setAmount(amt);
  };
  const flip = () => {
    setSell(buy);
    setBuy(sell);
    // A plain decimal (toPrecision gave "6.75383e+6", which the server rightly refuses).
    setAmount(plan ? rawToDecimal(plan.buy.expected, plan.buy.decimals).replace(/(\.\d{6})\d+$/, "$1").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") : "");
    setPlan(null);
  };
  const searchTok = (q: string) => fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => j.tokens as PickTok[]);
  const rate = plan ? Number(plan.buy.expected) / 10 ** plan.buy.decimals / (Number(plan.sell.amount) / 10 ** plan.sell.decimals) : 0;
  const impact = plan ? plan.priceImpactPct ?? null : null;
  // Every fee on this swap, from the quote: creator tax and the on-chain token fee (both inside
  // the pool fee, listed on their own), the app fee (or a bridge's fee), and the rest of the pool
  // fees along the path where the quote knows them.
  const fees: FeePart[] | null = (() => {
    if (!plan) return null;
    const pf = plan.poolFee;
    const taxBps = pf ? Math.round(pf.taxPct * 100) : 0;
    const platBps = pf?.platformPct !== undefined ? Math.round(pf.platformPct * 100) : (plan.onchainPlatformBps ?? 0);
    const poolBps = typeof plan.poolFeesPct === "number" ? Math.round(plan.poolFeesPct * 100) : pf ? Math.round(pf.pct * 100) : null;
    const parts: FeePart[] = [];
    if (taxBps > 0) parts.push({ label: "Creator tax", bps: taxBps });
    if (platBps > 0) parts.push({ label: "On-chain token fee", bps: platBps });
    if (plan.platformFee) parts.push({ label: plan.platformFee.kind === "bridge" ? "Bridge fee" : plan.platformFee.holder ? "App fee (Holder rate)" : "App fee", bps: plan.platformFee.bps, amount: feeAmount(plan.platformFee, plan.platformFee.on === "input" ? plan.sell : plan.buy) });
    if (poolBps !== null) parts.push({ label: "Pool fee", bps: Math.max(0, poolBps - taxBps - platBps) });
    // a v7 token's anti-snipe buy tax (burned): the planner's rate, never a later lower one; unread = "-"
    const st = plan.snipeTax;
    if (st && !st.taxFree && st.bps !== 0) parts.push({ label: "Anti-snipe tax (burned)", bps: st.bps, ...(st.bps ? { amount: feeAmount({ bps: st.bps, amount: st.tax }, plan.buy) } : {}) });
    return parts;
  })();
  const via = plan ? (plan.route === "avnu" ? "AVNU" : plan.route === "router" ? "STARKPad Router" : "Ekubo") : undefined;
  const slipText = slip === "auto" ? (plan && planKey === inputKey ? `Auto ${bpsLabel(plan.slippageBps)}` : "Auto") : bpsLabel(slip);
  // Token page: which side is the page's token, and whether the proceeds leave Starknet.
  const buying = !!token && !!buy && same(buy.address, token.address);
  const selling = !!token && !!sell && same(sell.address, token.address);
  const cross = selling && recvNet !== STARKNET_OPT.key;
  // The side the "Pay with" pill picks: the token page's Buy, or the Trade tab's "You pay" (no page token).
  const payable = !!buy && (buying || !token);
  const payX = payable && src.startsWith("x:");
  const xs = payX ? paySource(src) : undefined;
  const xsrc = xs && xs.where === "chain" ? xs : undefined;
  // Paying on Starknet with another token while the wallet holds under 2 STRK: part of it becomes STRK (send()).
  const strkLow = !!address && !sellsStrk && strkRaw !== undefined && reserveTopUp(strkRaw, STRK_RESERVE_RAW) > 0n;
  // what a payment from another chain lands as: the page's token, or on the Trade tab the token being bought
  const lockTo = useMemo(() => (token ? { address: token.address, symbol: token.symbol, name: token.name ?? token.symbol, decimals: token.decimals, logo: find(token.address)?.logo ?? "", priceUsd: 0 } : buy ? { address: buy.address, symbol: buy.symbol, name: buy.name ?? buy.symbol, decimals: buy.decimals, logo: find(buy.address)?.logo ?? buy.logo ?? "", priceUsd: 0 } : undefined), [token?.address, buy?.address, list]); // eslint-disable-line react-hooks/exhaustive-deps
  const netsQ = usePoll<{ networks: OutNet[] }>(selling && crossOpen ? withBase("/api/starknet/bridge?out=1") : null, { every: 600_000, persist: true });
  const nets = useMemo(() => [...(netsQ.data?.networks ?? [])].sort((a, b) => rank(a.name) - rank(b.name) || a.display.localeCompare(b.display)), [netsQ.data]);
  const insufficient = sellRaw !== undefined && amountRaw !== null && amountRaw > sellRaw;
  const gasShort = !insufficient && sellsStrk && sellRaw !== undefined && amountRaw !== null && amountRaw > 0n && sellRaw - amountRaw < gasReserve;
  // Paying with another token: STRK pays this swap's gas. A warning only (a paymaster may pay it).
  const gasNeed = starknetGasNeed(feeFri ?? STRK_FEE_SWAP);
  const strkShort = !!address && !sellsStrk && !insufficient && !!balLive.value && amountRaw !== null && amountRaw > 0n && gasShortFor({ gasBalance: strkRaw ?? null, reserve: gasNeed });
  // (floored, never rounded up: a balance must never read more than the wallet holds)
  // (a connected wallet whose balance is not read yet shows "-", never a blank and never 0)
  const fmtBal = (n?: number) => (n === undefined ? "-" : fmtAmount(n));

  /** The asset a token page pays with / sells into (a chip, or any token from the picker). */
  const pickOther = (t: PickTok) => {
    if (token && same(t.address, token.address)) return;
    payRef.current = t;
    if (buying) setSell(t);
    else setBuy(t);
    setAmount("");
    setPlan(null);
  };

  return (
    <div className="space-y-2 leading-relaxed">
      <div className="mb-3 flex items-center justify-between gap-2">
        {token ? (
          <div role="tablist" aria-label="Buy or sell" className="grid flex-1 grid-cols-2 rounded-xl bg-white/[0.05] p-1 text-base font-bold" data-swap-toggle>
            <button type="button" role="tab" aria-selected={buying} onClick={() => setDir("buy")} className={clsx("rounded-lg py-2 transition", buying ? "bg-up/20 text-up" : "text-mut hover:text-fg")}>{t("Buy")}</button>
            <button type="button" role="tab" aria-selected={selling} onClick={() => setDir("sell")} className={clsx("rounded-lg py-2 transition", selling ? "bg-down/20 text-down" : "text-mut hover:text-fg")}>{t("Sell")}</button>
          </div>
        ) : <span className="text-sm font-semibold">{t("Swap")}</span>}
        <div className="relative" ref={settingsRef}>
          <button type="button" onClick={() => setSettings((x) => !x)} className="rounded-lg px-2 py-1 text-mut hover:bg-white/[0.06] hover:text-fg" aria-label={`Max slippage: ${slipText}. Change`} aria-expanded={settings}>
            <span className="inline-flex items-center gap-1.5"><Sliders size={15} /></span>
          </button>
          {settings && (
            <div className="absolute right-0 top-full z-20 mt-1 w-60 rounded-2xl border border-white/10 bg-[#0d0d48] p-3 shadow-2xl">
              <p className="mb-2 text-xs text-mut">{t("Max slippage")}</p>
              <div className="flex gap-1.5">
                {(["auto", ...SLIPS] as Slip[]).map((b) => (
                  <button key={b} type="button" aria-pressed={slip === b} onClick={() => { setSlip(b); setCustomSlip(""); }} className={clsx("flex-1 rounded-lg border py-1 text-xs", slip === b ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.1]")}>{b === "auto" ? "Auto" : `${b / 100}%`}</button>
                ))}
              </div>
              <label className="mt-2 flex items-center gap-1.5 text-xs text-mut">
                Custom
                <input className="input w-full py-1 text-right font-mono text-xs" inputMode="decimal" placeholder="0.5" value={customSlip} aria-label="Custom max slippage, percent"
                  onChange={(e) => { const v = decimal(e.target.value); setCustomSlip(v); const bps = Math.round(Number(v) * 100); if (bps >= 10 && bps <= 2000) setSlip(bps); }} />
                %
              </label>
              {customSlip && !(Number(customSlip) >= 0.1 && Number(customSlip) <= 20) && <p className="mt-1 text-[10.5px] text-warn">0.1% to 20%</p>}
            </div>
          )}
        </div>
      </div>

      {token && <UnfinishedBuy onBuyWith={buyWith} tokenAddress={token.address} />}
      {token && conn?.wallet.local && (() => {
        // The user's own STARKPad account (from their EVM / Solana wallet): what it holds, and Sell from it.
        const strkBal = balances[lc(STRK.address).toLowerCase()];
        const tokBal = balances[lc(token.address).toLowerCase()];
        return (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-white/[0.08] px-2.5 py-1.5 text-[11px]" data-virtual-balance>
            <span className="text-mut">{conn.wallet.id.startsWith("linked:") ? "Linked account" : "STARKPad account"}</span>
            <span className="num">{strkBal === undefined ? "-" : fmtAmount(strkBal)} STRK</span>
            <span className="num">{tokBal === undefined ? "-" : fmtAmount(tokBal)} {token.symbol}</span>
            <span className="flex-1" />
            {!!tokBal && !selling && <button type="button" onClick={() => setDir("sell")} className="font-semibold text-down hover:underline" data-virtual-sell>{t("Sell")}</button>}
          </div>
        );
      })()}

      {sell && buy && (
        <div className="mb-2 space-y-1">
          {selling && crossOpen && (
            <div className="flex items-center gap-1.5">
              <span className="w-[3.6rem] shrink-0 text-[11px] leading-tight text-mut sm:w-[4.5rem]">Receive on</span>
              <span className="flex-1" />
              <NetPicker options={[STARKNET_OPT, ...nets.map((n) => ({ key: n.name, name: n.display, logo: n.logo }))]} value={recvNet} onChange={(k) => { setRecvNet(k); setPlan(null); }} count={nets.length + 1} />
              <button type="button" onClick={() => { setCrossOpen(false); setRecvNet(STARKNET_OPT.key); setPlan(null); }} className="text-[11px] text-mut hover:text-fg" aria-label="Back to Starknet">✕</button>
            </div>
          )}
          {(payable || selling) && (() => {
            // ONE pill ("Pay with" / "Receive in"): the picker opens only when tapped (owner: other chains only for those
            // who look for them). Starknet tokens swap; another chain's coin bridges into the token (compact form below).
            const snKeyOf = (t: PickTok) => (["STRK", "ETH", "USDC"].includes(t.symbol) && PAY_WITH.some((c) => same(c.address, t.address)) ? `sn:${t.symbol}` : `sn:${lc(t.address)}`);
            const value = payable ? (payX ? src : snKeyOf(sell)) : cross ? `x:${recvNet}:${recvDest}` : snKeyOf(buy);
            const toSn = (a: string) => find(a) ?? asPick(PAY_WITH.find((c) => same(c.address, a)) ?? STRK);
            const pick = (k: string) => {
              if (payable) {
                setSrc(k);
                const a = snTokenOf(k);
                if (!a) return;
                if (token) pickOther(toSn(a));
                else if (same(a, buy.address)) flip();
                else { setSell(toSn(a)); setAmount(""); setPlan(null); }
                return;
              }
              const r = receiveRoute(k);
              if (r.kind === "swap") { setCrossOpen(false); setRecvNet(STARKNET_OPT.key); pickOther(toSn(r.buy)); }
              else { setRecvNet(r.network); setRecvDest(r.destToken); setPlan(null); }
            };
            return (
              <div className="flex items-center justify-between gap-2" data-pay-row>
                <span className="text-[11px] text-mut">{payable ? "Pay with" : "Receive in"}</span>
                <PayPicker mode={payable ? "pay" : "receive"} value={value} onPick={pick} snList={list} snHoldings={balQ.data?.holdings ?? []} evm={evmAcct.address} receiveTo={payReceiver({ connected: address })} to={lockTo?.address} />
              </div>
            );
          })()}
          {payable && reserveOn && (payX || sellsStrk || strkLow) && (
            <p className="flex items-center justify-end gap-1.5 text-[10.5px] text-mut" data-strk-reserve>
              {sellsStrk ? `Keeps ${reserveLabel(STRK_RESERVE_RAW)} for future fees` : `Includes ${reserveLabel(STRK_RESERVE_RAW)} for future fees`}
              <button type="button" onClick={() => setReserveOn(false)} className="-my-3 inline-flex min-h-10 min-w-10 items-center justify-center underline-offset-2 hover:text-fg hover:underline" aria-label="Don't keep STRK for future fees">off</button>
            </p>
          )}
          {payable && !reserveOn && <p className="text-right text-[10.5px] text-mut"><button type="button" onClick={() => setReserveOn(true)} className="hover:text-fg hover:underline" data-strk-reserve-on>Keep {reserveLabel(STRK_RESERVE_RAW)} for future fees</button></p>}
        </div>
      )}

      {cross && token ? (
        <CrossSell key={`${recvNet}:${recvDest}`} token={asPick(token)} logo={find(token.address)?.logo} netName={recvNet} dest0={recvDest} amount0={amount} onDone={onDone} />
      ) : payX && lockTo ? (
        <div data-pay-cross>
          <BridgeAny compact key={`${lockTo.address}:${src}`} lockTo={lockTo} onDone={onDone} initialChain={xsrc?.chain} initialTokenSymbol={xsrc?.tokenSymbol} initialToken={xsrc ? { address: xsrc.address, symbol: xsrc.symbol, name: xsrc.symbol, decimals: xsrc.decimals, logo: xsrc.logo, priceUsd: 0 } : undefined} strkReserve={reserveRaw} />
        </div>
      ) : (<>
      <Panel label="You pay" usd={plan?.sellUsd} bal={address ? fmtBal(sellBal) : ""} live={address && sellBal !== undefined ? <LiveMark refreshing={balMark.refreshing} stale={balMark.stale} error={balMark.error} /> : null} onMax={sellRaw ? () => { if (sizedNow()) setAmount(share(100n)); } : undefined} maxWait={sized ? undefined : sizeWait}>
        <input className="min-h-10 w-full min-w-0 bg-transparent font-display text-3xl font-semibold outline-none placeholder:text-white/25" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(decimal(e.target.value))} aria-label="Amount to pay" />
        <Fixed t={sell} />
      </Panel>

      {sell && (() => {
        // One tap: fixed STRK sizes on a token page, shares of the balance elsewhere, and Max
        // everywhere a balance is known (exact; STRK keeps 0.5 for gas).
        const strkOnPage = !!token && sellsStrk;
        // (`bal`: sized from the balance, so usable only while it is confirmed)
        const chips: { k: string; v: string; title?: string; bal?: boolean }[] = [
          ...(strkOnPage ? ["10", "50", "100"].map((v) => ({ k: `${v} STRK`, v })) : sellRaw ? [25n, 50n, 75n].map((pc) => ({ k: `${pc}%`, v: share(pc), bal: true })) : []),
          ...(sellRaw && sellRaw > 0n ? [{ k: "Max", v: share(100n), bal: true, title: sellsStrk ? `Your whole balance, less ${fmtReserve(maxReserve, 18)} STRK kept for network fees` : "Your whole balance" }] : strkOnPage ? [{ k: "500 STRK", v: "500" }] : []),
        ];
        // Wallet connected, balance not read yet (or empty): the same chips, disabled, never hidden.
        if (!strkOnPage && address && !(sellRaw !== undefined && sellRaw > 0n)) {
          const why = sellRaw === undefined ? "Reading your balance" : `No ${sell.symbol} to sell`;
          return (
            <div className="flex gap-1.5 pb-1 pt-1.5" data-swap-chips-wait>
              {["25%", "50%", "75%", "Max"].map((k) => (
                <button key={k} type="button" disabled title={why} className="flex-1 cursor-not-allowed rounded-lg border border-white/[0.06] py-1 text-[11px] font-semibold text-white/30">{k} <span aria-label={why}>{sellRaw === undefined ? "-" : "0"}</span></button>
              ))}
            </div>
          );
        }
        if (!chips.length) return null;
        // The pointer reaching a chip (or a finger touching it) fetches that size's exact dry run for this wallet, so the
        // tap shows a signable price at once. A tap quotes immediately (no typing debounce); with one-tap on it buys.
        const warm = (v: string) => {
          if (!address || !(Number(v) > 0) || (slip === "auto" && autoOff.current)) return;
          const hit = quoteCache.get(ckOf(address, sell.address, buy?.address ?? "", v, slip));
          if (!buy || (hit?.full && Date.now() - hit.at < QUOTE_TTL_MS)) return;
          void askPlan(address, sell.address, buy.address, v, slip, false).catch(() => {});
        };
        const tap = (v: string, bal?: boolean) => {
          if (bal && !sizedNow()) return;
          if (oneTap && conn && amount === v) return void send();
          debounceMs.current = 0;
          if (oneTap && conn) oneTapFor.current = v;
          setAmount(v);
        };
        return (
          <div className="flex gap-1.5 pb-1 pt-1.5">
            {chips.map((x) => (
              <button key={x.k} type="button" disabled={x.bal && !sized} data-size-wait={x.bal && !sized ? "" : undefined} title={x.bal && !sized ? sizeWait : x.title} onPointerEnter={() => warm(x.v)} onFocus={() => warm(x.v)} onTouchStart={() => warm(x.v)} onClick={() => tap(x.v, x.bal)} className={clsx("flex-1 rounded-lg border py-1 text-[11px] font-semibold transition disabled:cursor-wait disabled:opacity-40", amount === x.v ? "border-[#EC796B]/60 text-[#EC796B]" : x.k === "Max" ? "border-[#EC796B]/30 text-[#EC796B] hover:border-[#EC796B]/60" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-fg")}>{x.k}</button>
            ))}
          </div>
        );
      })()}
      {!token && sell && sellRaw !== undefined && sellRaw > 0n && (() => {
        // % of the balance, both ways with the amount box (Max keeps the gas reserve when paying STRK).
        const spendable = maxSpend({ balance: sellRaw, gasCoin: sellsStrk, reserve: maxReserve });
        const pct = spendable > 0n && amountRaw !== null && amountRaw > 0n ? Math.min(100, Number((amountRaw * 100n) / spendable)) : 0;
        return (
          <div className="px-0.5 pb-2 pt-1" data-swap-slider>
            <input type="range" min={0} max={100} step={1} value={pct} list="sn-swap-snaps" aria-label={`Share of your ${sell.symbol} balance`} aria-valuetext={`${pct}%`} disabled={!sized} title={sized ? undefined : sizeWait}
              onChange={(e) => { if (!sizedNow()) return; const v = Number(e.target.value); const snap = [0, 25, 50, 75, 100].find((x) => Math.abs(x - v) <= 2) ?? v; setAmount(snap === 0 ? "" : share(BigInt(snap))); }}
              className="w-full accent-[#EC796B]" />
            <datalist id="sn-swap-snaps"><option value="0" /><option value="25" /><option value="50" /><option value="75" /><option value="100" /></datalist>
            <div className="flex justify-between text-[10px] text-mut"><span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>Max</span></div>
          </div>
        );
      })()}
      {!token && sell && address && !(sellRaw !== undefined && sellRaw > 0n) && (
        <div className="px-0.5 pb-2 pt-1 opacity-40" data-swap-slider data-swap-slider-wait>
          <input type="range" min={0} max={100} value={0} disabled readOnly aria-label={`Share of your ${sell.symbol} balance`} aria-valuetext="-" className="w-full cursor-not-allowed accent-[#EC796B]" />
          <div className="flex justify-between text-[10px] text-mut"><span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>Max</span></div>
        </div>
      )}
      {/* A token page (pump.fun style): Buy / Sell tabs set the direction and the "Pay with" row the asset, so the two
          token pickers and the flip arrow are not shown there (owner 2026-12-07: simple, like pump.fun). */}
      {!token && <div className="relative z-10 -my-3 flex justify-center">
        <button type="button" onClick={flip} className="grid h-10 w-10 place-items-center rounded-xl border-4 border-[#0c0c4f] bg-[#1a1a6e] text-lg transition hover:rotate-180 hover:bg-[#23237e]" aria-label="Flip direction">↓</button>
      </div>}

      {token ? (
        // A token page: one short "You receive" line (pump.fun style), same figures as the panel below.
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-sm" data-swap-receive>
          <span className="text-mut">{t("You receive")}</span>
          <span className={clsx("num min-w-0 truncate font-semibold", busy === "quote" && estimate === null && "animate-pulse text-white/40")} aria-live="polite" title={plan?.buyUsd ? fmtUsd(plan.buyUsd) : undefined}>
            {plan && planKey === inputKey ? fmtUnits(plan.buy.expected, plan.buy.decimals, 6) : estimate !== null ? <span className="text-white/60" title="Estimate from the last price: the exact quote follows">≈ {fmtAmount(estimate)}</span> : busy === "quote" ? "…" : "-"} {buy?.symbol ?? ""}
          </span>
        </div>
      ) : (
        <Panel label="You receive" usd={plan?.buyUsd} bal={address ? fmtBal(buyBal) : ""}>
          <div className={clsx("w-full min-w-0 truncate font-display text-3xl font-semibold", busy === "quote" && estimate === null ? "animate-pulse text-white/40" : plan ? "" : "text-white/25")} aria-live="polite">
            {plan && planKey === inputKey ? fmtUnits(plan.buy.expected, plan.buy.decimals, 6) : estimate !== null ? <span className="text-white/45" title="Estimate from the last price: the exact quote follows">≈ {fmtAmount(estimate)}</span> : busy === "quote" ? "…" : "0"}
          </div>
          {token ? <Fixed t={buy} /> : <TokenPicker list={list} value={buy} onChange={(t) => (sell && t.address === sell.address ? flip() : (setBuy(t), setPlan(null)))} search={searchTok} quick={QUICK} balances={balances} />}
        </Panel>
      )}

      <TradeSummary
        receive={plan ? `${fmtUnits(plan.buy.expected, plan.buy.decimals, 6)} ${plan.buy.symbol}` : null}
        loading={busy === "quote"}
        fees={fees}
        minReceived={plan ? `${fmtUnits(plan.buy.minimum, plan.buy.decimals)} ${plan.buy.symbol}` : null}
        details={plan ? [
          { label: "Rate", value: `1 ${plan.sell.symbol} = ${fmtPrice(rate)} ${plan.buy.symbol}` },
          { label: "Price impact", value: impact === null ? "Not measured" : fmtPct(impact), warn: impact === null || impact > WARN_IMPACT },
          { label: "Network fee", value: plan.simulated ? `≈ ${fmtAmount(plan.feeStrk)} STRK` : "set by your wallet" },
        ] : []}
        slippage={plan ? { bps: plan.slippageBps } : undefined}
        via={via}>
        {plan?.snipeTax && <SnipeQuoteNote tax={plan.snipeTax} seenAt={plan.seenAt} />}
        {impact !== null && impact > WARN_IMPACT && <p className={clsx("text-[12px] font-semibold", impact > HIGH_IMPACT ? "text-danger" : "text-warn")} role="status">Price impact {fmtPct(impact)}</p>}
      </TradeSummary>
      {strkShort && <p className="pt-1 text-center text-xs text-warn" role="status">{feeWarning(fmtReserve(gasNeed, 18), "STRK", true)} · <Link href="/starknet#bridge" className="underline hover:text-fg">top up STRK</Link></p>}
      {gasShort && <p className="pt-1 text-center text-xs text-warn">Leave some STRK for gas: at most {rawToDecimal(sellRaw! - gasReserve > 0n ? sellRaw! - gasReserve : 0n, 18).replace(/(\.\d{4})\d+/, "$1")} STRK.</p>}
      {err && <p role="alert" className="pt-1 text-center text-xs text-danger">{err} <button type="button" onClick={() => void quote()} className="ms-1 font-semibold underline hover:text-fg">{t("Retry")}</button></p>}
      {selling && !crossOpen && !cross && <p className="pt-1 text-center"><button type="button" onClick={() => setCrossOpen(true)} className="tap text-[11px] text-mut underline-offset-2 hover:text-fg hover:underline">Other networks…</button></p>}

      {conn && token && buying && (
        <label className="flex items-center justify-end gap-1.5 pt-1 text-[11px] text-mut" title={conn.wallet.local ? "A size chip buys at once, signed in this tab" : "A size chip opens your wallet at once"}>
          <input type="checkbox" checked={oneTap} onChange={(e) => { setOneTap(e.target.checked); try { localStorage.setItem("starkpad:onetap", e.target.checked ? "1" : "0"); } catch { /* storage off */ } }} />
          {t("One-tap buy")}
        </label>
      )}
      {sendNote && <p className="pt-1 text-center text-xs text-mut" role="status" data-swap-status>{sendNote}</p>}
      {!sendNote && lastLanded && <p className="pt-1 text-center text-[11px] text-mut" data-swap-landed title="Your last trade: time to send, time to land">Landed in {(lastLanded.landedMs / 1000).toFixed(1)} s · <a href={voyager("tx", lastLanded.hash)} target="_blank" rel="noreferrer" className="underline hover:text-fg">receipt</a></p>}
      <div className="pt-2">
        {!conn ? (
          <StarknetConnect />
        ) : (
          <button type="button" disabled={!plan || !!busy || insufficient || gasShort} onClick={send}
            className="w-full rounded-2xl py-3.5 text-base font-bold text-[#1a0b08] transition enabled:hover:brightness-110 disabled:bg-white/[0.06] disabled:text-white/40" style={plan && !insufficient && !gasShort ? { background: "linear-gradient(90deg,#EC796B,#FE4A3C)" } : undefined}>
            {busy === "send" ? (conn.wallet.local && !conn.wallet.id.startsWith("linked:") ? t("Sending…") : t("Confirm in your wallet…")) : insufficient ? t("Not enough {symbol}", { symbol: sell?.symbol ?? "" }) : gasShort ? t("Leave STRK for gas") : !(Number(amount) > 0) ? t("Enter an amount") : plan ? (buying && token ? t("Buy {symbol}", { symbol: token.symbol }) : selling && token ? t("Sell {symbol}", { symbol: token.symbol }) : t("Swap")) : busy === "quote" || (pending && !err) ? t("Getting the price…") : err ? t("No quote: retry above") : t("No route")}
          </button>
        )}
      </div>
      </>)}
      <Risk />
    </div>
  );
}

/** A token page's side of the trade, fixed (the Buy / Sell tabs and the "Pay with" row change it). */
function Fixed({ t }: { t: PickTok | null }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.06] py-1.5 pl-1.5 pr-3 text-sm font-semibold" data-swap-fixed>
      <TokenLogo src={t?.logo} symbol={t?.symbol ?? ""} address={t?.address} size={24} /> {t?.symbol || "-"}
    </span>
  );
}

/** The one line of risk wording under every swap (the owner prefers it short). */
function Risk() {
  return (
    <p className="pt-2 text-center text-[10.5px] text-mut" title="Tokens can lose all their value. Trade only what you can afford to lose.">
      <Link href="/starknet/terms" className="underline decoration-dotted hover:text-fg">Terms and risks</Link>
    </p>
  );
}

/**
 * A token page's sell to another network, in ONE signature: the token is swapped on AVNU and
 * bridged by Layerswap in the same Starknet transaction (the Bridge tab's out engine, with the
 * page's token as what is sent).
 */
function CrossSell({ token, logo, netName, dest0, amount0, onDone }: { token: PickTok; logo?: string; netName: string; dest0?: string; amount0: string; onDone?: () => void }) {
  const e = useBridgeOut({ onDone, initialNet: netName });
  const { setTok, setNetName, setAmount, net, route, routes, loading, err, amount, dest, setDest, evm, conn, bal, balRaw, tooMuch, sending, send, job, setJob, destSym, setDestSym, destExtra, setDestExtra, maxAmount, gasShortNow, gasNeedRaw, balQ: liveQ } = e;
  // The page's token is what is sent (the engine starts on USDC), whatever the board listed.
  useEffect(() => setTok(token), [token.address]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setNetName(netName), [netName, setNetName]);
  // the token picked in "Receive in" (ETH on Ethereum / Base / Arbitrum), once that network's list is in
  useEffect(() => { if (dest0 && net?.tokens.some((t) => t.symbol === dest0)) setDestSym(dest0); }, [dest0, net?.name]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (amount0) setAmount(amount0); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (job) return <OutJobView job={job} onReset={() => { setJob(null); setAmount(""); }} />;
  const sym = token.symbol;
  const ready = !!e.tok && same(e.tok.address, token.address);
  // Up to 6 quick chips (native, USDC, USDT, majors); every other coin on that chain through the searchable picker.
  const chips = (net?.tokens ?? []).slice(0, 6);
  const extra = destExtra && destExtra.net === net?.name ? destExtra.tok : null;
  const destTok = net?.tokens.find((t) => t.symbol === destSym);
  const toPick = (t: OutTok): PickTok => ({ address: t.chained && t.contract ? t.contract : t.symbol, symbol: t.symbol, name: `${t.symbol} on ${net?.display ?? ""}${t.chained ? " · 2 signatures" : ""}`, decimals: t.decimals, logo: t.logo, priceUsd: t.priceUsd });
  const moreList = (net?.tokens ?? []).map(toPick);
  const searchMore = net ? (q: string) => fetch(withBase(`/api/starknet/bridge?outTokens=${encodeURIComponent(net.name)}&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => ((j.tokens ?? []) as OutTok[]).map(toPick)) : undefined;
  return (
    <div className="space-y-1">
      <div className="mb-2 flex items-center gap-1.5">
        <span className="w-[3.6rem] shrink-0 text-[11px] leading-tight text-mut sm:w-[4.5rem]">Receive in</span>
        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
          {chips.map((t) => (
            <button key={t.symbol} type="button" aria-pressed={destSym === t.symbol} onClick={() => setDestSym(t.symbol)}
              className={clsx("min-w-[3.25rem] flex-1 rounded-lg border px-1 py-1 text-[11px] font-semibold transition", destSym === t.symbol ? "border-[#EC796B]/60 bg-[#EC796B]/10 text-[#EC796B]" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-fg")}>{t.symbol}</button>
          ))}
          {net && (
            <TokenPicker list={moreList} value={null} search={searchMore} title={`Any coin on ${net.display}`}
              label={<span className={clsx("min-w-[3.25rem] rounded-lg border px-2 py-1 text-[11px] font-semibold", chips.some((t) => t.symbol === destSym) ? "border-white/[0.08] text-mut" : "border-[#EC796B]/60 bg-[#EC796B]/10 text-[#EC796B]")}>{chips.some((t) => t.symbol === destSym) ? "More" : (extra?.symbol ?? destTok?.symbol ?? "More")}</span>}
              onChange={(t) => { if (!moreList.some((x) => x.address === t.address)) setDestExtra({ net: net.name, tok: t }); setDestSym(t.address); }} />
          )}
          {!net && <span className="text-[11px] text-mut">Loading networks…</span>}
        </div>
      </div>
      <Panel label="You sell" usd={route && route.inputUsd > 0 ? route.inputUsd : undefined} bal={conn && bal !== undefined ? fmtOut(bal) : ""} live={conn && bal !== undefined ? <LiveMark refreshing={liveQ.refreshing} stale={liveQ.stale} error={liveQ.error} /> : null} onMax={balRaw && BigInt(balRaw) > 0n && maxAmount ? () => setAmount(maxAmount) : undefined}>
        <input className="w-full min-w-0 bg-transparent font-display text-3xl font-semibold outline-none placeholder:text-white/25" inputMode="decimal" placeholder="0" value={amount} onChange={(ev) => setAmount(decimal(ev.target.value))} aria-label={`Amount of ${sym} to sell`} />
        <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.06] py-1.5 pl-1.5 pr-3 text-sm font-semibold"><CoinLogo src={logo} address={token.address} symbol={sym} chain="STARKNET" size={24} /> {sym}</span>
      </Panel>
      <Panel label={`You receive on ${net?.display ?? "…"}`} usd={route && route.outputUsd > 0 ? route.outputUsd : undefined} bal="">
        <div className={clsx("w-full min-w-0 truncate font-display text-3xl font-semibold", loading ? "animate-pulse text-white/40" : route ? "" : "text-white/25")} aria-live="polite">{loading ? "…" : route ? fmtOut(route.receive) : "0"}</div>
        <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.06] py-1.5 pl-1.5 pr-3 text-sm font-semibold">
          <CoinLogo src={destTok?.logo ?? extra?.logo} address={destTok ? destTok.contract ?? "native" : extra?.address} symbol={destTok?.symbol ?? extra?.symbol ?? destSym} chain={net?.name} chainLogo={net?.logo} size={24} /> {destTok?.symbol ?? extra?.symbol ?? (destSym || "…")}
        </span>
      </Panel>
      <div className="flex gap-2 pt-1.5">
        <input className="input min-w-0 flex-1 py-2 font-mono text-xs" placeholder={`${net?.display ?? ""} address to receive`} aria-label={`${net?.display ?? "Destination"} address to receive`} value={dest} onChange={(ev) => setDest(ev.target.value.trim())} />
        {net?.type === "evm" && evm.address && dest !== evm.address && <button type="button" className="btn-ghost btn-sm shrink-0" onClick={() => setDest(evm.address!)}>My wallet</button>}
      </div>
      <TradeSummary
        receive={route ? `${fmtOut(route.receive)} ${route.receiveSymbol}` : null}
        loading={loading}
        fees={route ? crossFees(route.platformFee) : null}
        extras={route ? crossExtras(route.breakdown) : []}
        minReceived={route ? `${fmtOut(route.minReceive ?? route.receive)} ${route.receiveSymbol}` : null}
        details={route ? [{ label: "Time", value: fmtT(route.seconds) }] : []}
        via={route?.via} />
      {route && <CostNote inputUsd={route.inputUsd} lines={route.breakdown} className="pt-1 text-center" />}
      {route?.signatures === 2 && route.note && <p className="mt-1 rounded-lg border border-warn/30 bg-warn/[0.06] px-3 py-2 text-center text-[11px] text-warn" role="note" data-second-sign>{route.note}</p>}
      {err && <p role="alert" className="pt-1 text-center text-xs text-danger">{err}</p>}
      {routes && !routes.length && !loading && <p className="pt-1 text-center text-xs text-danger">No route for this amount to {net?.display}. Try another token or network.</p>}
      {gasShortNow && <p className="pt-1 text-center text-xs text-warn" role="status">{feeWarning(fmtReserve(gasNeedRaw, 18), "STRK", true)} · <Link href="/starknet#bridge" className="underline hover:text-fg">top up STRK</Link></p>}
      <div className="pt-2">
        {!conn ? <StarknetConnect /> : (
          <button type="button" disabled={!ready || !route || sending || tooMuch || !dest} onClick={send}
            className="w-full rounded-2xl py-3.5 text-base font-bold text-[#1a0b08] transition enabled:hover:brightness-110 disabled:bg-white/[0.06] disabled:text-white/40" style={route && !tooMuch && dest ? { background: "linear-gradient(90deg,#EC796B,#FE4A3C)" } : undefined}>
            {sending ? "Confirm in your wallet…" : tooMuch ? `Not enough ${sym}` : !(Number(amount) > 0) ? "Enter an amount" : !route ? (loading ? "Finding the best route…" : "No route") : !dest ? `Add a ${net?.display ?? ""} address` : `Sell ${sym} → ${route.receiveSymbol} on ${net?.display}`}
          </button>
        )}
      </div>
    </div>
  );
}

/** "10 STRK": what this swap actually pays in app fee (a dust trade's fee rounds to 0). */
function feeAmount(f: { bps: number; amount?: string }, t: { symbol: string; decimals: number }): string | undefined {
  if (f.amount === undefined) return undefined;
  const raw = BigInt(f.amount);
  const shown = fmtUnits(raw, t.decimals, 8);
  return `${shown === "0" && raw > 0n ? "< 0.00000001" : shown} ${t.symbol}`;
}

/** A sell to another network: its platform fee, from the route's own "1% (0.01 TOK)" text
 *  (unparseable = Unread, never dropped). */
function crossFees(platformFee: string | null): FeePart[] {
  if (!platformFee) return [];
  const m = /^\s*([\d.]+)%\s*(?:\((.+)\))?/.exec(platformFee);
  const pct = m ? Number(m[1]) : NaN;
  return [{ label: "Platform fee", bps: Number.isFinite(pct) ? Math.round(pct * 100) : null, ...(m?.[2] ? { amount: m[2] } : {}) }];
}

const usdText = (n: number) => (n > 0 && n < 0.01 ? "<$0.01" : fmtUsd(n));
/** The route's fixed costs in USD (the bridge's fee, network gas): appended to the fee line,
 *  never folded into the percentage. No itemised costs = Unread. */
function crossExtras(lines: FeeLine[] | undefined): FeeExtra[] {
  if (!lines) return [{ label: "Bridge fee", text: null }];
  const sum = (f: (l: FeeLine) => boolean) => lines.filter(f).reduce((a, l) => a + l.usd, 0);
  const bridge = sum((l) => l.kind === "fee" && !/^Platform fee/.test(l.label));
  const gas = sum((l) => l.kind === "gas");
  return [
    ...(bridge > 0 ? [{ label: "Bridge fee", text: usdText(bridge) }] : []),
    ...(gas > 0 ? [{ label: "Network fee", text: usdText(gas) }] : []),
  ];
}

function Panel({ label, usd, bal, live, onMax, maxWait, children }: { label: string; usd?: number; bal: string; live?: React.ReactNode; onMax?: () => void; /** why Max cannot be used yet */ maxWait?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.035] p-4 transition focus-within:border-[#EC796B]/50">
      <span className="text-xs text-mut"><T>{label}</T></span>
      <div className="mt-1.5 flex items-center gap-2">{children}</div>
      <div className="mt-1.5 flex justify-between text-[11px] text-mut">
        <span className="num">{usd ? fmtUsd(usd) : " "}</span>
        {bal !== "" && (
          <span className="num">
            Balance {bal}{live}
            {onMax && <button type="button" onClick={onMax} disabled={!!maxWait} title={maxWait} className="ml-1.5 font-semibold text-[#EC796B] hover:underline disabled:cursor-wait disabled:no-underline disabled:opacity-40">Max</button>}
          </span>
        )}
      </div>
    </div>
  );
}
