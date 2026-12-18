"use client";
// Starknet advanced orders on a token page: limit, stop, take-profit + stop-loss (OCO, with partial take-profits),
// trailing stop, % move, recurring (DCA) and TWAP. Watched by the server every 250 ms and by this page every 0.5 s;
// when one fires, "Execute now" re-checks the size against the live balance (never more than held, the gas reserve
// kept), quotes fresh and opens the wallet (one tap). Nothing is signed or sent for you: the wallet signs each trade.
//
// Every order has an explicit size: a sell is a % of the position (read again at fire time) or an exact token amount;
// a buy an exact STRK amount (chips fill a % of the spendable STRK). The resulting amount and its USD value are shown.
import { T, useT } from "@/lib/i18n/client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { maxWalletRevertText } from "@/lib/starknet/maxWallet";
import clsx from "clsx";
import { useSearchParams } from "next/navigation";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { postJson, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtAmount, fmtPrice, fmtUsd, fmtUsdCompact, toInputDecimal } from "@/lib/format";
import { kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";
import { failSnOrder, placeSnGroup, placeSnOrder, replaceSnOrder, sendSnOrder, updateSnOrder, useSnOrders, twapSnOrder, isSnTwap, type SnOrder } from "@/lib/client/starknetConditions";
import { sliceDecision, twapPlan, validateTwap } from "@/lib/live/twap";
import { DCA_INTERVALS, DCA_INTERVAL_LABEL, ORDER_EXPIRIES, orderKindLabel } from "@/lib/live/orders";
import type { ConditionKind } from "@/lib/live/conditionTypes";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { STRK } from "@/lib/starknet/constants";
import { snKey } from "@/lib/starknet/conditions";
import { snAddShare, snFitShares, snSetShare, snShareLeftIfReplaced, snBasisFor, addExecMark, dropExecMark, parseOrderNum, readExecMarks, snFailCloses, snFireSize, snLimitMiss, snPresetPrice, snPresetShare, snSellPctNow, snSendLive, snShareLeft, SN_SL_PRESETS, SN_TP_PRESETS, validateSnGroup, type ExecMark, type SnRole } from "@/lib/starknet/orderOps";
import { starknetReserve, STRK_FEE_SWAP } from "@/lib/client/gasReserve";
import { StarknetConnect } from "../StarknetConnect";
import { SnipeTaxLine } from "../SnipeTax";
import { useChartLinesPublisher, type ChartLine, type ChartLineTool } from "@/lib/client/chartLines";
import { defaultLinePrice, guardLine, type LineGuard } from "@/lib/chartLineRules";

// "+ SL" / "+ TP" on the chart (2026-12-08): a line to drag, then Save on the chart places it. Same order system, same
// flag as this card (LIVE_ORDERS_ENABLED): with orders off the chart shows no buttons.
const CHART_TOOLS: ChartLineTool[] = [
  { key: "sl", label: "+ SL", title: "Add a stop-loss line: drag it, then Save", color: "#EF4444" },
  { key: "tp", label: "+ TP", title: "Add a take-profit line: drag it, then Save", color: "#22C55E" },
];
const NO_TOOLS: ChartLineTool[] = [];
const NO_LINES: ChartLine[] = [];
/** Where an order's trigger must sit against the current price: a sell stop below, a sell limit above; buys mirrored. */
const guardOf = (x: { side: string; kind: string; role?: string }): LineGuard | undefined =>
  x.role === "sl" ? "sl" : x.role === "tp" ? "tp" : x.kind === "stop" ? (x.side === "sell" ? "sl" : "above") : x.kind === "limit" ? (x.side === "sell" ? "tp" : "below") : undefined;
import { SnPushToggle } from "./SnPushToggle";
import { SN_PRESIGNED_ENABLED, SN_PRESIGN_CANCEL_NOTE } from "@/lib/starknet/presigned";
import { planPresign, presignSnOrders, snWantsPresign, type PresignCtx, type PresignPlan } from "@/lib/client/snPresign";
import { SnOrderList } from "./SnOrderList";

// TWAP (owner 2026-11-11): a total in N slices over a duration, each slice the same one-tap trade a fired order is.
const TWAP_DURATIONS: { ms: number; label: string }[] = [
  { ms: 10 * 60_000, label: "10 min" }, { ms: 30 * 60_000, label: "30 min" }, { ms: 3_600_000, label: "1 hour" },
  { ms: 4 * 3_600_000, label: "4 hours" }, { ms: 86_400_000, label: "1 day" }, { ms: 7 * 86_400_000, label: "7 days" },
];
type Call = { contract_address: string; entry_point: string; calldata: string[] };
type Plan = { calls: Call[]; out?: string; sim?: { ok: boolean; revertReason?: string } };
const KINDS: { k: ConditionKind; label: string; sellOnly?: boolean }[] = [
  { k: "limit", label: "Limit" },
  { k: "stop", label: "Stop" },
  { k: "bracket", label: "TP / SL", sellOnly: true },
  { k: "trailing", label: "Trailing", sellOnly: true },
  { k: "move", label: "% move" },
  { k: "dca", label: "Recurring" },
];
const EXPIRY_LABEL: Record<number, string> = { 3600000: "1 hour", 86400000: "24 hours", 604800000: "7 days" };
const PCTS = [25, 50, 75, 100];
/** The gas a buy never spends (0.5 STRK floor) and the STRK a sell needs for its own gas. */
const RESERVE = starknetReserve();
/** This browser's executed-order marks ({ id, tx }): an order sent from here is never offered twice. */
const EXEC_KEY = "sn-orders-executed";
type Leg = { price: string; pct: number };
const chip = (on: boolean) => clsx("rounded-md border px-2 py-0.5", on ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut hover:text-fg");
/** A size as a % of the position: a 1..100 slider plus 25 / 50 / 75 / 100 chips. */
function PctSlider({ v, set, label }: { v: number; set: (n: number) => void; label: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <input type="range" min={1} max={100} step={1} value={v} onChange={(e) => set(Number(e.target.value))} aria-label={label} className="min-w-0 flex-1 accent-[#EC796B]" />
      {PCTS.map((p) => <button key={p} type="button" aria-pressed={v === p} onClick={() => set(p)} className={clsx(chip(v === p), "px-1.5 text-[10.5px]")}>{p}%</button>)}
    </div>
  );
}

/** `route`: "curve" trades on the pad (a bonding-curve token), "swap" through the Ekubo/AVNU planner.
 *  `collapsible`: the token page's folded section (header + open-order count badge); `onCount` reports that count. */
// The server refused the sizes for their sum (owner 2026-12-15: "Take-profit sizes add up to 150%" after the form fix):
// the form had not read this wallet's ladder yet (the list needs the sign-in the place itself asks for), so it sized
// against 100%. The list is re-read right after (the callers' o.refresh()), the form re-fits, and the message says so.
const sharesRefused = (m: string) => {
  const x = /^(Take-profit|Stop-loss) sizes add up to \d+%/.exec(m);
  return x ? `${x[1]} orders you placed earlier on this token, open or already sold, count toward 100% of the position. The sizes below now show what is free: check them and place again.` : m;
};
export function SnOrdersCard({ token, symbol, decimals, route, collapsible = false, onCount, drafts = true, buyNotice, pageQuote }: { /** The page's own price and market cap for this token: used while the server has no quote of its own (a token it has not read yet), so the ticket, presets and chart lines are never left without a price. */ pageQuote?: { priceUsd: number; mcapUsd: number } | null; token: string; symbol: string; decimals: number; route: "curve" | "swap"; collapsible?: boolean; onCount?: (open: number, fired: number) => void; /** false while the ticket is hidden: only the open orders' lines are drawn. */ drafts?: boolean; /** shown on a buy ticket (curve pad v4: the token's max per wallet) */ buyNotice?: ReactNode }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const { t } = useT();
  const o = useSnOrders(conn ?? null, address ?? undefined);
  const [kind, setKind] = useState<ConditionKind>("limit");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  // sell size: a % of the position (re-read at fire time) or an exact token amount
  const [sizeMode, setSizeMode] = useState<"pct" | "exact">("pct");
  const [pct, setPct] = useState(100);
  const [basisPref, setBasis] = useState<"price" | "mcap">("mcap");
  const [trig, setTrig] = useState("");
  // TP / SL: a ladder of take-profits (each its own % of the position) and one stop-loss, placed as one OCO group
  const [tps, setTps] = useState<Leg[]>([{ price: "", pct: 100 }]);
  const [sl, setSl] = useState<Leg>({ price: "", pct: 100 });
  const [slOn, setSlOn] = useState(true);
  const [trail, setTrail] = useState("10");
  const [move, setMove] = useState("-20");
  const [every, setEvery] = useState<number>(DCA_INTERVALS[2]);
  const [rounds, setRounds] = useState("5");
  const [expiry, setExpiry] = useState<number>(ORDER_EXPIRIES[2]);
  const [slip, setSlip] = useState(300);
  const [twap, setTwap] = useState(false);
  const [slices, setSlices] = useState("10");
  const [twapMs, setTwapMs] = useState(3_600_000);
  const [twapLimit, setTwapLimit] = useState("");
  const [twapRandom, setTwapRandom] = useState(false);
  const [busy, setBusy] = useState("");
  // lines added from the chart's "+ SL" / "+ TP" (USD per token): drafts until Save on the chart places them
  const [chartDraft, setChartDraft] = useState<{ sl?: number; tp?: number }>({});
  useEffect(() => setChartDraft({}), [token]);
  const sellOnly = KINDS.find((x) => x.k === kind)?.sellOnly;
  const effSide = sellOnly ? "sell" : side;
  const mine = useMemo(() => o.open.filter((x) => snKey(x.token) === snKey(token)), [o.open, token]);
  const ready = useMemo(() => o.ready.filter((x) => snKey(x.token) === snKey(token)), [o.ready, token]);
  useEffect(() => { onCount?.(mine.length, ready.length); }, [mine.length, ready.length, onCount]);
  const [unfold, setUnfold] = useState(false);
  useEffect(() => { try { setUnfold(localStorage.getItem("sn-orders-open") === "1"); } catch { /* */ } }, []);
  const toggle = () => setUnfold((v) => { try { localStorage.setItem("sn-orders-open", v ? "0" : "1"); } catch { /* */ } return !v; });
  const shown = !collapsible || unfold || ready.length > 0; // a fired order always unfolds the section

  // the watcher's own price for this token (the same number a trigger compares against) and STRK's, every 3 s
  // (only while the ticket is open or this token has an open order: a folded card read it 20 times a minute for nothing,
  // measured 2026-12-07 on an idle terminal tab)
  const tq = usePoll<{ quotes?: Record<string, { priceUsd: number; mcapUsd: number } | null> }>(LIVE_ORDERS_ENABLED && (shown || mine.length > 0) ? withBase(`/api/starknet/conditions?quotes=${snKey(token)},${snKey(STRK.address)}`) : null, { every: 3_000 });
  const now = o.prices[snKey(token)] ?? tq.data?.quotes?.[snKey(token)] ?? (pageQuote && pageQuote.priceUsd > 0 ? { priceUsd: pageQuote.priceUsd, mcapUsd: pageQuote.mcapUsd > 0 ? pageQuote.mcapUsd : 0 } : null);
  const strkUsd = tq.data?.quotes?.[snKey(STRK.address)]?.priceUsd ?? 0;
  const balUrl = address ? withBase(`/api/starknet/balances?owner=${address}&extra=${token}`) : null;
  const bal = usePoll<{ holdings: { address: string; raw: string }[] }>(balUrl, { every: 15_000 });
  const rawOf = (h: { address: string; raw: string }[] | undefined, t: string) => BigInt(h?.find((x) => BigInt(x.address) === BigInt(t))?.raw ?? "0");
  const tokBal = rawOf(bal.data?.holdings, token);
  const strkBal = rawOf(bal.data?.holdings, STRK.address);
  const strkFree = strkBal > RESERVE ? strkBal - RESERVE : 0n;
  // one refresh: when any order changes state (placed, sending, filled, cancelled) the position and balances are
  // re-read in the same pass as the list and the chart lines (they waited up to 15 s for their own timer)
  useEffect(() => { if (o.rev > 0) void bal.refresh?.(); }, [o.rev]); // eslint-disable-line react-hooks/exhaustive-deps
  // the share of the position each side of this token's ladder can still take (100 minus its open and filled legs)
  const left = useMemo(() => ({ tp: snShareLeft([...o.open, ...o.history], snKey(token), "tp"), sl: snShareLeft([...o.open, ...o.history], snKey(token), "sl") }), [o.open, o.history, token]);
  // quick TP / SL: tap a preset (1), tap Set (2)
  // "Replace existing": this side's open orders are cancelled first, so their share is free for the new ones
  const [swap, setSwap] = useState<{ tp: boolean; sl: boolean }>({ tp: false, sl: false });
  const armedOf = (role: SnRole) => mine.filter((x) => x.role === role && x.status === "armed");
  const freeOf = (role: SnRole) => (swap[role] ? snShareLeftIfReplaced([...o.open, ...o.history], snKey(token), role) : left[role]);
  /** Cancels this side's open orders when Replace is on (before the new ones are placed). */
  const clearSide = async (role: SnRole) => {
    if (!swap[role] || !conn || !address) return;
    for (const x of armedOf(role)) await updateSnOrder(conn, address, x.id, "cancel");
    setSwap((v) => ({ ...v, [role]: false }));
  };
  const sideName = (role: SnRole) => (role === "tp" ? "take-profit" : "stop-loss");
  const [quick, setQuick] = useState<{ role: SnRole; pct: number } | null>(null);
  const [quickShare, setQuickShare] = useState(100);
  useEffect(() => setQuick(null), [token]);
  const priceAge = o.priceAgeMs(token);
  // signed ahead (flag off = none of this renders): which of this token's armed orders still need a signature to run
  // with the tab closed, what each would sign (worst fill as a number), and the ones that can't, with the reason
  const presign = useMemo(() => {
    if (!SN_PRESIGNED_ENABLED || !address) return null;
    const all = [...o.open, ...o.history];
    const ctx: PresignCtx = { token, symbol, decimals, route, now, strkUsd, heldRaw: tokBal, all };
    const nowSec = Math.floor(Date.now() / 1000);
    const want = mine.filter((x) => snWantsPresign(x, all, nowSec)).map((x) => planPresign(x, ctx));
    const plans = want.filter((p): p is PresignPlan => "variants" in p);
    return { ctx, plans, skips: want.filter((p) => !("variants" in p)) as { order: SnOrder; why: string }[], on: mine.filter((x) => x.status === "armed" && (x.presigned ?? []).some((p) => p.before > nowSec)).length, armed: mine.filter((x) => x.status === "armed").length };
  }, [mine, o.open, o.history, address, token, symbol, decimals, route, now, strkUsd, tokBal]);
  async function signAhead() {
    if (!conn || !address || !presign?.plans.length || busy) return;
    setBusy("presign");
    try {
      const r = await presignSnOrders(conn, address, presign.plans, presign.ctx);
      toast({ kind: r.signed ? "ok" : "err", text: `${r.signed} order${r.signed === 1 ? "" : "s"} signed to run with the tab closed${r.skipped.length ? `. ${r.skipped.length} not signed: ${r.skipped[0].why}` : ""}` });
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); o.refresh(); }
  }

  // ── the size this ticket places: sells by % (of the position now; re-read when it fires) or exact ──
  const usePct = effSide === "sell" && !twap && kind !== "dca" && sizeMode === "pct";
  const pctAmount = (p: number) => rawToDecimal((tokBal * BigInt(Math.round(p * 100))) / 10_000n, decimals);
  const placeAmount = usePct ? pctAmount(pct) : amount;
  const tokUsd = (n: number) => (now && now.priceUsd > 0 ? n * now.priceUsd : null);
  const sizeLine = (amt: string, sideX: "buy" | "sell") => {
    const n = Number(amt);
    if (!(n > 0)) return null;
    if (sideX === "sell") { const u = tokUsd(n); return `= ${fmtAmount(n)} $${symbol}${u !== null ? ` ≈ ${fmtUsd(u)}` : ""}`; }
    const u = strkUsd > 0 ? n * strkUsd : null;
    const toks = u !== null && now && now.priceUsd > 0 ? u / now.priceUsd : null;
    return `= ${fmtAmount(n)} STRK${u !== null ? ` ≈ ${fmtUsd(u)}` : ""}${toks !== null ? ` · ≈ ${fmtAmount(toks)} $${symbol} now` : ""}`;
  };

  // ── lines on the chart: draft triggers (drag = edit the input) and this wallet's open orders (drag = re-price in
  // one write; × or dragging it off the chart = cancel) ──
  const supplyK = now && now.priceUsd > 0 && now.mcapUsd > 0 ? now.mcapUsd / now.priceUsd : 0;
  // market cap only while this page HAS one: with none (a major, an unread supply) the ticket is on price and the
  // market-cap chip is off, so nobody types a figure the order can't use
  const basis = snBasisFor(basisPref, now);
  /** A market-cap trigger's price equivalent, sent beside it: the server stores the order on price if it has no market cap. */
  const eq = (v: number | undefined, b: "price" | "mcap" = basis) => (b === "mcap" && supplyK && Number(v) > 0 ? Number(v) / supplyK : undefined);
  // one strict reader for every order field (orderOps.parseOrderNum): "1.6042e-7" read as 1.60427, "50K" as 50
  const num = (v: string) => parseOrderNum(v);
  const toUsd = (v: number, b: "price" | "mcap" = basis) => (v > 0 ? (b === "mcap" ? (supplyK ? v / supplyK : 0) : v) : 0);
  const fromUsd = (p: number, b: "price" | "mcap" = basis) => (b === "mcap" ? p * supplyK : p);
  // a price under 1e-6 is written as a plain decimal: String(Number(...)) wrote "1.6042e-7", which read back 1.60427
  const show = (v: number) => (basis === "mcap" ? String(Math.round(v)) : toInputDecimal(v, 5));
  const chartLines = useMemo<ChartLine[]>(() => {
    const out: ChartLine[] = [];
    const draft = drafts && (!collapsible || unfold);
    // the position a sell line closes (for the drag readout's estimated profit or loss): its % of what is held now
    const held = Number(rawToDecimal(tokBal, decimals));
    const posOf = (p?: number) => (held > 0 ? { tokens: (held * (p ?? 100)) / 100 } : undefined);
    // an open order's line: sized the way it will execute (a take-profit from what the filled TPs left, not its
    // original % of the position: TP2 of a 40 / 30 ladder after TP1 filled sells 50% of what is held, not 30%)
    const ladder = [...o.open, ...o.history];
    for (const k of ["sl", "tp"] as const) { const v = chartDraft[k]; if (v && v > 0) out.push({ id: `chart:${k}`, price: v, color: k === "sl" ? "#EF4444" : "#22C55E", title: `${k.toUpperCase()} (not saved)`, drag: true, cancel: true, confirm: true, guard: k, pos: posOf() }); }
    if (draft && !twap && (kind === "limit" || kind === "stop") && toUsd(num(trig)) > 0) out.push({ id: "draft:trig", price: toUsd(num(trig)), color: effSide === "buy" ? "#60A5FA" : "#F59E0B", title: `${kind === "limit" ? "Limit" : "Stop"} ${effSide}`, drag: true });
    if (draft && !twap && kind === "bracket") {
      tps.forEach((l, i) => { if (toUsd(num(l.price)) > 0) out.push({ id: `draft:tp:${i}`, price: toUsd(num(l.price)), color: "#22C55E", title: `TP${tps.length > 1 ? i + 1 : ""} ${l.pct}%`, drag: true, guard: "tp", pos: posOf(l.pct) }); });
      if (slOn && toUsd(num(sl.price)) > 0) out.push({ id: "draft:sl", price: toUsd(num(sl.price)), color: "#EF4444", title: `SL ${sl.pct}%`, drag: true, guard: "sl", pos: posOf(sl.pct) });
    }
    for (const x of mine) {
      const b = x.basis ?? "price";
      const size = x.sizePct ? ` ${x.sizePct}%` : "";
      const add = (f: "limit" | "tp" | "sl", v: number | undefined, color: string, title: string) => { const p = toUsd(v ?? 0, b); if (p > 0) out.push({ id: `ord:${x.id}:${f}`, price: p, color, title, drag: x.status === "armed", cancel: true, confirm: true, guard: f === "tp" ? "tp" : f === "sl" ? "sl" : guardOf(x), ...(x.side === "sell" ? { pos: posOf(snSellPctNow(x, ladder, held)) } : {}) }); };
      if (x.kind === "limit" || x.kind === "stop") add("limit", x.limitPrice, x.role === "tp" ? "#22C55E" : x.role === "sl" ? "#EF4444" : x.side === "buy" ? "#60A5FA" : "#F59E0B", x.role ? `${x.role.toUpperCase()}${size} (open)` : `${x.kind === "limit" ? "Limit" : "Stop"} ${x.side}${size} (open)`);
      if (x.kind === "bracket") { add("tp", x.tpPrice, "#22C55E", `TP${size} (open)`); add("sl", x.slPrice, "#EF4444", `SL${size} (open)`); }
    }
    return out;
  }, [twap, kind, trig, tps, sl, slOn, effSide, mine, o.open, o.history, basis, supplyK, drafts, collapsible, unfold, chartDraft, tokBal, decimals]); // eslint-disable-line react-hooks/exhaustive-deps
  const moveRef = useMemo(() => ({ fn: (_id: string, _p: number): void | boolean | Promise<void | boolean> => {}, cancel: (_id: string) => {}, add: (_k: string) => {} }), []);
  // "+ SL" / "+ TP": a draft line 20% under / 30% over the price now. Nothing is placed until Save on the chart.
  moveRef.add = (k: string) => {
    if (k !== "sl" && k !== "tp") return;
    const at = defaultLinePrice(k, now?.priceUsd ?? 0);
    if (!(at > 0)) return toast({ kind: "err", text: "The price hasn't loaded yet. Try again in a moment." });
    setChartDraft((v) => ({ ...v, [k]: at }));
  };
  moveRef.fn = (id: string, p: number) => {
    if (id === "chart:sl" || id === "chart:tp") {
      // Save on the chart: ONE leg through the same group write the TP / SL form uses (role tp | sl, 100% of the
      // position, sized again from the balance when it fires). An armed order is a status line, never a trade row.
      const k = id === "chart:sl" ? "sl" : "tp";
      const name = k === "sl" ? "Stop-loss" : "Take-profit";
      const bad = guardLine(k, p, now?.priceUsd ?? 0, (v) => fmtPrice(v));
      if (bad) { toast({ kind: "err", text: bad }); return false; }
      setChartDraft((v) => ({ ...v, [k]: p })); // the line keeps the dragged price while it waits
      if (!conn || !address) { toast({ kind: "info", text: `Connect a Starknet wallet to save this ${name.toLowerCase()}.` }); return true; }
      if (tokBal === 0n) { toast({ kind: "info", text: `You hold no $${symbol} yet: a ${name.toLowerCase()} sells a position.` }); return true; }
      return (async () => {
        setBusy("place");
        try {
          // the share this side still has free (a second chart TP after a 50% one takes the other 50%, never 100% again)
          const share = snPresetShare(freeOf(k));
          if (!share) throw new Error(`Your open ${name.toLowerCase()} orders already cover 100% of the position. Tap Replace beside the ${k === "tp" ? "TP" : "SL"} buttons to swap them for this one, or cancel one in the list.`);
          await clearSide(k);
          await placeSnGroup(conn, address, [{ token, symbol, side: "sell", kind: k === "sl" ? "stop" : "limit", role: k, amount: pctAmount(share), sizePct: share, slippageBps: slip, basis: "price", limitPrice: p, durationMs: expiry }]);
          setChartDraft((v) => ({ ...v, [k]: undefined }));
          toast({ kind: "ok", text: `${name} saved at ${fmtPrice(p)}: watched every 250 ms` });
          return true;
        } catch (e) {
          const m = walletError(e);
          toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was placed." : m });
          return false;
        } finally { setBusy(""); o.refresh(); }
      })();
    }
    if (id === "draft:trig") return setTrig(show(fromUsd(p)));
    if (id.startsWith("draft:tp:")) { const i = Number(id.split(":")[2]); return setTps((v) => v.map((l, j) => (j === i ? { ...l, price: show(fromUsd(p)) } : l))); }
    if (id === "draft:sl") return setSl((v) => ({ ...v, price: show(fromUsd(p)) }));
    const [, oid, f] = id.split(":");
    const x = mine.find((y) => y.id === oid);
    if (!x || !conn || !address) return;
    const b = x.basis ?? "price";
    const v = fromUsd(p, b);
    // (a market-cap order while this page has no market cap: said, never a drag that silently does nothing)
    if (!(v > 0)) { if (b === "mcap" && !supplyK) toast({ kind: "info", text: "Market cap isn't available right now: edit this order from the list below." }); return; }
    return (async () => {
      setBusy("reprice");
      try {
        // one write: the old order cancelled and the moved one placed (it keeps its OCO group), so it can't fire twice
        await replaceSnOrder(conn, address, x.id, {
          token, symbol, side: x.side, kind: x.kind, amount: x.amount, slippageBps: x.slippageBps, basis: b, trigger: x.trigger,
          ...(x.sizePct ? { sizePct: x.sizePct } : {}),
          ...(f === "limit" ? { limitPrice: v } : { limitPrice: x.limitPrice }),
          priceEq: { limit: eq(f === "limit" ? v : x.limitPrice, b), tp: eq(f === "tp" ? v : x.tpPrice, b), sl: eq(f === "sl" ? v : x.slPrice, b) },
          ...(x.kind === "bracket" ? { tpPrice: f === "tp" ? v : x.tpPrice, slPrice: f === "sl" ? v : x.slPrice } : {}),
          durationMs: ORDER_EXPIRIES.find((d) => d >= x.expiresAt - Date.now()) ?? ORDER_EXPIRIES[ORDER_EXPIRIES.length - 1],
        });
        toast({ kind: "ok", text: `${orderKindLabel(x)} moved to ${b === "mcap" ? fmtUsdCompact(v) : fmtPrice(v)}` });
        return true;
      } catch (e) { toast({ kind: "err", text: walletError(e) }); return false; } finally { setBusy(""); o.refresh(); }
    })();
  };
  moveRef.cancel = (id: string) => {
    if (id === "chart:sl" || id === "chart:tp") return setChartDraft((v) => ({ ...v, [id.slice(6)]: undefined }));
    if (id.startsWith("draft:")) return;
    const x = mine.find((y) => y.id === id.split(":")[1]);
    if (x) void cancel(x);
  };
  const onLineMove = useMemo(() => (id: string, p: number) => moveRef.fn(id, p), [moveRef]);
  const onLineCancel = useMemo(() => (id: string) => moveRef.cancel(id), [moveRef]);
  const onLineAdd = useMemo(() => (k: string) => moveRef.add(k), [moveRef]);
  useChartLinesPublisher(token, "sn-orders", chartLines, onLineMove, onLineCancel);
  // the chart's "+ SL" / "+ TP" buttons, behind the same flag as every order here
  useChartLinesPublisher(token, "sn-orders-tools", NO_LINES, undefined, undefined, LIVE_ORDERS_ENABLED ? CHART_TOOLS : NO_TOOLS, onLineAdd);
  // TP / SL picked with nothing typed: start the lines at +30% / -20% of now, ready to drag
  useEffect(() => {
    if (!now) return;
    const cur = basis === "mcap" ? now.mcapUsd : now.priceUsd;
    if (!(cur > 0)) return;
    if (kind === "bracket") { setTps((v) => v.map((l, i) => (l.price ? l : { ...l, price: show(cur * (1.3 + i * 0.3)) }))); setSl((v) => (v.price ? v : { ...v, price: show(cur * 0.8) })); }
    // limit: buy below / sell above now; stop: sell below / buy above
    if (kind === "limit" || kind === "stop") setTrig((v) => v || show(cur * ((kind === "limit") === (effSide === "buy") ? 0.9 : 1.1)));
  }, [kind, basis, effSide, !!now]); // eslint-disable-line react-hooks/exhaustive-deps

  // the form's sizes always fit the share still free: scaled down by the page, never refused for their sum
  const tpFit = snFitShares(tps.map((l) => l.pct), freeOf("tp"));
  const slFit = snFitShares([sl.pct], freeOf("sl"));
  const tpEff = tps.map((l, i) => ({ ...l, pct: tpFit.pcts[i] }));
  const slEff = { ...sl, pct: slFit.pcts[0] };
  const fitErr = !tpFit.fits ? `Your open take-profits already cover ${Math.round(100 - left.tp)}% of the position: ${left.tp}% is free. Use Replace existing below, or cancel one in the list.`
    : slOn && !slFit.fits ? `Your open stop-losses already cover ${Math.round(100 - left.sl)}% of the position: ${left.sl}% is free. Use Replace existing below, or cancel one in the list.` : null;
  const groupLegs = () => {
    const legs = [
      ...tpEff.map((l) => ({ token, symbol, side: "sell" as const, kind: "limit" as const, role: "tp" as const, amount: pctAmount(l.pct), sizePct: l.pct, slippageBps: slip, basis, limitPrice: num(l.price), priceEq: { limit: eq(num(l.price)) }, durationMs: expiry })),
      ...(slOn ? [{ token, symbol, side: "sell" as const, kind: "stop" as const, role: "sl" as const, amount: pctAmount(slEff.pct), sizePct: slEff.pct, slippageBps: slip, basis, limitPrice: num(sl.price), priceEq: { limit: eq(num(sl.price)) }, durationMs: expiry }] : []),
    ];
    return legs;
  };
  const legNaN = tps.some((l) => Number.isNaN(num(l.price))) || (slOn && Number.isNaN(num(sl.price)));
  const groupErr = kind === "bracket" && !twap ? (tokBal === 0n ? `You hold no $${symbol} yet: a take-profit / stop-loss sells a position.` : legNaN ? t("Enter a valid number: digits and one decimal point (K, M or B for thousands, millions, billions).") : fitErr ?? validateSnGroup(groupLegs().map((l) => ({ ...l, maker: "0x1", chain: "starknet" })))
    // a long position: every take-profit above, the stop-loss below the price now (the same rule the chart's Save uses)
    ?? [...tps.map((l) => guardLine("tp", toUsd(num(l.price)), now?.priceUsd ?? 0, (v) => fmtPrice(v))), slOn ? guardLine("sl", toUsd(num(sl.price)), now?.priceUsd ?? 0, (v) => fmtPrice(v)) : null].find((m) => m && !/above zero/.test(m)) ?? null) : null;
  const canPlace = kind === "bracket" && !twap ? !groupErr : Number(placeAmount) > 0;

  async function place() {
    if (!conn || !address) return;
    setBusy("place");
    try {
      // an unreadable number is refused with a message (it was stripped to something else, or sent as null)
      const n = (v: string, opts?: { signed?: boolean; pct?: boolean }) => {
        const x = parseOrderNum(v, opts);
        if (Number.isNaN(x)) throw new Error(t("Enter a valid number: digits and one decimal point (K, M or B for thousands, millions, billions)."));
        return x;
      };
      if (twap) {
        const r = Math.round(n(slices));
        const plan = twapPlan(n(amount), r, twapMs);
        const lim = twapLimit ? n(twapLimit) : undefined;
        const err = validateTwap(plan.everyMs, r, twapRandom ? 20 : 0, lim);
        if (err) throw new Error(err);
        await placeSnOrder(conn, address, {
          token, symbol, side: effSide, kind: "dca", amount: plan.slice.toFixed(Math.min(effSide === "buy" ? 18 : decimals, 9)), slippageBps: slip,
          dca: { everyMs: plan.everyMs, rounds: r, twap: true, ...(lim ? { limitPrice: lim } : {}), ...(twapRandom ? { jitterPct: 20 } : {}) },
        });
        toast({ kind: "ok", text: `TWAP started · ${r} slices` });
      } else if (kind === "bracket") {
        if (groupErr) throw new Error(groupErr);
        const legs = groupLegs();
        await clearSide("tp");
        if (slOn) await clearSide("sl");
        await placeSnGroup(conn, address, legs);
        toast({ kind: "ok", text: `${legs.filter((l) => l.role === "tp").length} take-profit${tps.length > 1 ? "s" : ""}${slOn ? " + stop-loss" : ""} placed (OCO)` });
      } else {
        const lim = kind === "stop" || kind === "limit" ? n(trig) : 0;
        if (kind === "stop" || kind === "limit") {
          // the same rule as the TP / SL legs and the chart's Save: a sell stop below, a sell limit above the price now
          const bad = guardLine(guardOf({ side: effSide, kind }), toUsd(lim), now?.priceUsd ?? 0, (v) => fmtPrice(v));
          if (bad && !/above zero/.test(bad)) throw new Error(bad);
        }
        await placeSnOrder(conn, address, {
          token, symbol, side: effSide, kind, amount: placeAmount, slippageBps: slip, basis,
          ...(usePct ? { sizePct: pct } : {}),
          ...(kind === "stop" || kind === "limit" ? { limitPrice: lim, priceEq: { limit: eq(lim) } } : {}),
          ...(kind === "trailing" ? { trail: n(trail, { pct: true }) } : {}),
          ...(kind === "move" ? { movePct: n(move, { signed: true, pct: true }) } : {}),
          ...(kind === "dca" ? { dca: { everyMs: every, rounds: Math.round(n(rounds)) } } : { durationMs: expiry }),
        });
        toast({ kind: "ok", text: `${orderKindLabel({ side: effSide, kind })} placed: watched every 250 ms` });
      }
      setAmount("");
      o.refresh();
    } catch (e) {
      const m = sharesRefused(walletError(e));
      o.refresh();
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was placed." : m });
    } finally {
      setBusy("");
    }
  }

  // One tap: the size re-checked against the live balance, a fresh quote, the wallet opens; the order closes (or the
  // next DCA round arms) once the trade CONFIRMS, with its tx. A rejected or reverted trade leaves it fired, so "sell
  // now" stays. An order this tab already executed is never offered again, so nothing can run twice.
  // The marks keep the trade's tx: a revert unmarks (state AND storage, so a reload offers it again), and a mark left
  // by an earlier visit is settled by its receipt (landed = the order closes with it, reverted = offered again).
  const [executed, setExecuted] = useState<Set<string>>(() => new Set());
  const writeMarks = (f: (m: ExecMark[]) => ExecMark[]) => {
    try { localStorage.setItem(EXEC_KEY, JSON.stringify(f(readExecMarks(localStorage.getItem(EXEC_KEY))))); } catch { /* */ }
  };
  const markExecuted = (id: string, tx: string) => { setExecuted((x) => new Set(x).add(id)); writeMarks((m) => addExecMark(m, id, tx)); };
  const unmarkExecuted = (id: string) => { setExecuted((s0) => { const y = new Set(s0); y.delete(id); return y; }); writeMarks((m) => dropExecMark(m, id)); };
  // A send recorded on the order by ANOTHER tab or device (its hash is on the order): this tab settles it by the same
  // receipt, once, so the order closes even if the sender's tab was closed right after signing.
  const settling = useRef(new Set<string>());
  useEffect(() => {
    if (!conn || !address) return;
    for (const x of mine) {
      const tx = x.sending?.tx;
      if (!tx || settling.current.has(tx) || busy === x.id) continue;
      settling.current.add(tx);
      void waitStarknetTx(tx, 120_000).then(async (r) => {
        if (r.state === "succeeded") { try { if (isSnTwap(x)) await twapSnOrder(conn, address, x.id, "fill", { hash: tx }); else await updateSnOrder(conn, address, x.id, "consume", tx); } catch { /* already closed */ } }
        else if (r.state === "reverted") { await sendSnOrder(conn, address, x.id, "release", { hash: tx, note: `Reverted${r.reason ? `: ${r.reason}` : ""}. Tap to send again.` }).catch(() => {}); unmarkExecuted(x.id); }
        else settling.current.delete(tx); // still pending: looked at again on the next change
        o.refresh();
      });
    }
  }, [mine, conn, address]); // eslint-disable-line react-hooks/exhaustive-deps
  const atLoad = useRef<ExecMark[]>([]);
  useEffect(() => { try { const m = readExecMarks(localStorage.getItem(EXEC_KEY)); atLoad.current = m; setExecuted(new Set(m.map((x) => x.id))); } catch { /* */ } }, []);
  /** A sent trade's receipt decides its mark: reverted = offered again; landed = the order closes with its tx. */
  async function settleMark(id: string, tx: string) {
    const r = await waitStarknetTx(tx, 120_000);
    if (r.state === "reverted") unmarkExecuted(id);
    else if (r.state === "succeeded" && conn && address) {
      try { await updateSnOrder(conn, address, id, "consume", tx); } catch { /* already closed */ }
      o.refresh();
    }
  }
  // the marks an earlier visit stored, once the list is in: each still-open order's tx is checked
  useEffect(() => {
    if (!o.authed || !conn || !address || !atLoad.current.length) return;
    const open = new Set(o.open.map((x) => x.id));
    const due = atLoad.current.filter((m) => m.tx && open.has(m.id));
    if (!due.length) return;
    atLoad.current = atLoad.current.filter((m) => !due.includes(m));
    for (const m of due) void settleMark(m.id, m.tx);
  }, [o.authed, o.open, conn, address]); // eslint-disable-line react-hooks/exhaustive-deps
  async function placeQuick() {
    if (!conn || !address || !quick || busy) return;
    const p = snPresetPrice(quick.role, quick.pct, now?.priceUsd ?? 0);
    const share = snPresetShare(freeOf(quick.role), quickShare);
    const name = quick.role === "sl" ? "Stop-loss" : "Take-profit";
    if (!(p > 0)) { toast({ kind: "err", text: "The price hasn't loaded yet. Try again in a moment." }); return; }
    if (!share) { toast({ kind: "err", text: `Your open ${name.toLowerCase()} orders already cover 100% of the position. Tap Replace to swap them for this one.` }); return; }
    setBusy("place");
    try {
      await clearSide(quick.role);
      await placeSnGroup(conn, address, [{ token, symbol, side: "sell", kind: quick.role === "sl" ? "stop" : "limit", role: quick.role, amount: pctAmount(share), sizePct: share, slippageBps: slip, basis: "price", limitPrice: p, durationMs: ORDER_EXPIRIES[2] }]);
      toast({ kind: "ok", text: `${name} set at ${fmtPrice(p)} for ${share}% of the position` });
      setQuick(null);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); o.refresh(); }
  }
  async function execute(x: SnOrder) {
    if (!conn || !address || busy || executed.has(x.id)) return;
    setBusy(x.id);
    let tx = "";
    // one sender per fired order: this tab holds the claim from before the wallet opens until the receipt settles it
    let claimed = false;
    const release = (note?: string, hash?: string) => { if (claimed) { claimed = false; void sendSnOrder(conn, address, x.id, "release", { note, hash }).then(o.refresh, () => {}); } };
    try {
      // A TWAP slice past its per-slice price limit is skipped (recorded with the reason), never traded at a worse price.
      if (isSnTwap(x)) {
        const d = sliceDecision(x, now?.priceUsd ?? 0);
        if (!d.run) {
          await twapSnOrder(conn, address, x.id, "skip", { round: x.dca!.done, reason: d.reason });
          o.refresh();
          toast({ kind: "info", text: `TWAP slice ${x.dca!.done + 1} skipped: ${d.reason}` });
          return;
        }
      }
      // a fired LIMIT order trades only inside its limit, slippage included (a stop is a market order once hit): one
      // that fired at $1 with the market now at $5 bought 5x over its limit
      const miss = snLimitMiss(x, now);
      if (miss) {
        // the market left the limit: watched again (it sat "Triggered" until its deadline, and could only refuse)
        if (miss.now > 0 && x.status === "triggered") void sendSnOrder(conn, address, x.id, "rearm").then(o.refresh, () => {});
        const at = (v: number) => (miss.basis === "mcap" ? fmtUsdCompact(v) : `$${fmtPrice(v)}`);
        throw new Error(miss.now > 0 ? t("Not executed: the market is past this order's limit ({now} now, {limit} with slippage). It stays open; try again if the price comes back.", { now: at(miss.now), limit: at(miss.bound) }) : t("The price hasn't loaded yet. Try again in a moment."));
      }
      // the size NOW: never more than held; a buy keeps the gas reserve; a sell needs STRK for its gas
      const live = await fetch(withBase(`/api/starknet/balances?owner=${address}&extra=${token}`), { cache: "no-store" }).then((r) => r.json()) as { holdings?: { address: string; raw: string }[] };
      if (!live.holdings) throw new Error("Couldn't read your balance to size the order. Try again.");
      const fs = snFireSize(x, { tokenRaw: rawOf(live.holdings, token), strkRaw: rawOf(live.holdings, STRK.address), decimals, reserveRaw: RESERVE, gasRaw: STRK_FEE_SWAP, ladder: [...o.open, ...o.history] });
      if (!fs.ok) {
        // closed only when there is nothing to trade; short on gas keeps it open with the reason (top up, then send)
        if (x.kind !== "dca") { if (snFailCloses(fs.reason)) await failSnOrder(conn, address, x.id, fs.reason!); else await sendSnOrder(conn, address, x.id, "claim").then((c) => (c.ok ? sendSnOrder(conn, address, x.id, "release", { note: fs.reason }) : c)).catch(() => {}); o.refresh(); }
        throw new Error(`${orderKindLabel(x)}: ${fs.reason}`);
      }
      const amt = fs.amount;
      if (x.kind !== "dca") {
        const c = await sendSnOrder(conn, address, x.id, "claim");
        if (!c.ok) { o.refresh(); throw new Error(c.why === "held" ? "This order is already being sent from another tab or device. It closes when that trade lands." : "This order is no longer open."); }
        claimed = true;
        o.refresh();
      }
      const plan: Plan = route === "curve"
        ? await postJson("/api/starknet/curve", { action: "trade", taker: address, token, side: x.side, amount: amt, slippageBps: x.slippageBps })
        : await postJson("/api/starknet/swap", x.side === "buy" ? { taker: address, sell: STRK.address, buy: token, amount: amt, slippageBps: x.slippageBps } : { taker: address, sell: token, buy: STRK.address, amount: amt, slippageBps: x.slippageBps });
      if (plan.sim && !plan.sim.ok) throw new Error(`Check failed: ${plan.sim.revertReason ?? "unknown"}`);
      tx = await executeStarknet(conn, plan.calls);
      // a DCA round is a new order each time: only price orders are locked against a second run
      const marked = x.kind !== "dca";
      if (marked) markExecuted(x.id, tx);
      // the hash is on the order from here: only this transaction's receipt settles it, from any tab or device
      if (marked) { claimed = false; void sendSnOrder(conn, address, x.id, "sent", { hash: tx }).then(o.refresh, () => {}); }
      const r = await waitStarknetTx(tx);
      if (r.state === "reverted") {
        if (marked) { unmarkExecuted(x.id); void sendSnOrder(conn, address, x.id, "release", { hash: tx, note: `Reverted${r.reason ? `: ${r.reason}` : ""}. Tap to send again.` }).then(o.refresh, () => {}); }
        { const mt = maxWalletRevertText(r.reason); throw new Error(mt ? `${t(mt)} ${t("The order is still open.")}` : `Reverted${r.reason ? `: ${r.reason}` : ""}. The order is still open: try again.`); }
      }
      if (r.state === "timeout") {
        if (marked) void settleMark(x.id, tx);
        throw new Error("Still pending: the order closes when it lands. Check your wallet before trying again.");
      }
      // the tape row only once the success receipt is in (owner rule: a trade shows after it landed, never on "sent")
      const outN = Number(plan.out ?? 0);
      if (route === "curve" && outN > 0) {
        const strk = x.side === "buy" ? Number(amt) : outN / 1e18, toks = x.side === "buy" ? outN / 10 ** decimals : Number(amt);
        postOptimisticTrades(token, [{ time: Math.floor(Date.now() / 1000), side: x.side, priceBase: toks > 0 ? strk / toks : 0, baseAmount: strk, tokenAmount: toks, trader: address, txHash: tx, venue: "pool" }]);
      }
      kickTrades();
      try {
        // a TWAP slice is recorded by its hash (the server reads the receipt before it counts); any other order closes
        // with its tx (what it traded is read from the receipt; OCO siblings are cancelled in the same write)
        if (isSnTwap(x)) await twapSnOrder(conn, address, x.id, "fill", { hash: tx });
        else await updateSnOrder(conn, address, x.id, "consume", tx);
      } catch {
        toast({ kind: "err", text: "Executed, but the order couldn't be closed: cancel it in the list so it can't fire again." });
      }
      o.refresh();
      bal.refresh?.();
      toast({ kind: "ok", text: `${orderKindLabel(x)} executed${fs.partial ? ` (${fmtAmount(Number(amt))} of ${fmtAmount(Number(x.amount))}: that's all there was)` : ""}` });
    } catch (e) {
      const m = walletError(e);
      const rejected = /reject|denied|cancel|abort/i.test(m);
      if (!tx) release(rejected ? "You declined it in the wallet. Tap to send again." : m.slice(0, 150));
      toast({ kind: "err", text: rejected ? "Cancelled - the order stays armed." : m });
    } finally {
      setBusy("");
    }
  }
  async function cancel(x: SnOrder) {
    if (!conn || !address) return;
    setBusy(x.id);
    try { await updateSnOrder(conn, address, x.id, "cancel"); toast({ kind: "ok", text: x.presigned?.length ? SN_PRESIGN_CANCEL_NOTE : `${orderKindLabel(x)} cancelled` }); o.refresh(); } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }

  // a push / link with ?execute=<id>: bring that fired order's button into view; the trade waits for a CLICK on it
  // (audit 2026-12-07 H1: the STARKPad account has no wallet popup, so running it on load sent a trade with no click)
  const params = useSearchParams();
  const want = params?.get("execute") ?? "";
  const [didUrl, setDidUrl] = useState("");
  useEffect(() => {
    // only an order that has fired (or a DCA round that is due), never one that is still waiting
    const x = ready.find((m) => m.id === want);
    if (!x || didUrl === want) return;
    setDidUrl(want);
    document.querySelector("[data-sn-orders]")?.scrollIntoView({ behavior: "smooth", block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, want]);

  if (!LIVE_ORDERS_ENABLED) return null;
  const unit = basis === "mcap" ? "market cap ($)" : "price ($)";
  const nowLabel = now ? (basis === "mcap" ? fmtUsdCompact(now.mcapUsd) : fmtPrice(now.priceUsd)) : "";
  const legLine = (p: number, price: string) => {
    const amt = Number(pctAmount(p));
    if (!(amt > 0)) return "-";
    const at = toUsd(num(price));
    return `${fmtAmount(amt)} $${symbol}${at > 0 ? ` ≈ ${fmtUsd(amt * at)} there` : ""}`;
  };
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4" data-sn-orders>
      <div className={clsx("flex items-center justify-between", shown && "mb-2")}>
        {collapsible ? (
          <button type="button" onClick={toggle} aria-expanded={shown} className="flex items-center gap-2 font-display text-base font-semibold" data-orders-toggle>
            <span aria-hidden className={clsx("inline-block text-[11px] text-mut transition-transform", shown ? "rotate-90" : "rtl:rotate-180")}>▸</span>
            <T>Advanced orders</T>
            {mine.length > 0 && <span className="num rounded-full bg-[#EC796B] px-1.5 text-[10.5px] font-bold text-[#1a0b08]" data-orders-count aria-label={`${mine.length} open orders`}>{mine.length}</span>}
            {ready.length > 0 && <span className="rounded-full bg-warn/20 px-1.5 text-[10px] font-bold text-warn">{ready.length} <T>fired</T></span>}
          </button>
        ) : <h3 className="font-display text-base font-semibold"><T>Advanced orders</T></h3>}
        <span className="flex items-center gap-2 text-[10.5px] text-mut">{shown && "watched every 250 ms"}{conn && address && <SnPushToggle conn={conn} maker={address} />}</span>
      </div>
      {conn && address && tokBal > 0n && (
        <div className="mb-3 space-y-2" data-sn-quick>
          {(["tp", "sl"] as const).map((role) => (
            <div key={role} className="flex items-center gap-1.5">
              <span className={clsx("w-7 shrink-0 text-[11px] font-bold", role === "tp" ? "text-[#3ee08f]" : "text-danger")}>{role === "tp" ? "TP" : "SL"}</span>
              {(role === "tp" ? SN_TP_PRESETS : SN_SL_PRESETS).map((p) => {
                const on = quick?.role === role && quick.pct === p;
                return (
                  <button key={p} type="button" disabled={!!busy || freeOf(role) < 1} aria-pressed={on} onClick={() => { setQuick(on ? null : { role, pct: p }); setQuickShare(100); }}
                    className={clsx("min-h-[44px] flex-1 rounded-xl border text-sm font-bold disabled:opacity-40", on ? (role === "tp" ? "border-[#3ee08f] bg-[#3ee08f]/15 text-[#3ee08f]" : "border-danger bg-danger/15 text-danger") : "border-white/10 text-fg")} data-quick-preset={`${role}:${p}`}>
                    {role === "tp" ? "+" : "-"}{p}%
                  </button>
                );
              })}
              {/* nothing free: one tap swaps this side's open orders for the new one (never a dead row of greyed buttons) */}
              {left[role] < 1 && armedOf(role).length > 0 && !swap[role]
                ? <button type="button" onClick={() => setSwap((v) => ({ ...v, [role]: true }))} className="min-h-[44px] w-14 shrink-0 rounded-lg border border-[#EC796B]/50 text-[11px] font-semibold text-[#EC796B]" title={`Your open ${sideName(role)} orders cover 100% of the position. Replace cancels them when you set a new one.`} data-quick-replace={role}>Replace</button>
                : <span className="w-12 shrink-0 text-end text-[10.5px] text-mut" title={swap[role] ? `Your open ${sideName(role)} orders are cancelled when you set a new one` : "Share of the position this side can still take"} data-quick-free={role}>{freeOf(role)}% free</span>}
            </div>
          ))}
          {quick && (() => {
            const p = snPresetPrice(quick.role, quick.pct, now?.priceUsd ?? 0), share = snPresetShare(freeOf(quick.role), quickShare);
            return (
              <div className="space-y-1.5 rounded-xl border border-white/10 p-2">
                <div className="flex items-center gap-1.5">
                  <span className="shrink-0 text-[11px] text-mut"><T>Sell</T></span>
                  {[25, 50, 100].map((s) => (
                    <button key={s} type="button" disabled={freeOf(quick.role) < 1} aria-pressed={quickShare === s} onClick={() => setQuickShare(s)} className={clsx("min-h-[44px] flex-1 rounded-lg border text-[12px] font-semibold", quickShare === s ? "border-[#EC796B] text-[#EC796B]" : "border-white/10 text-mut")}>{s === 100 ? "All free" : `${s}%`}</button>
                  ))}
                </div>
                <button type="button" disabled={!!busy || !(p > 0) || !share} onClick={placeQuick} className={clsx("min-h-[48px] w-full rounded-xl text-sm font-bold disabled:opacity-50", quick.role === "tp" ? "bg-[#3ee08f] text-[#04210f]" : "bg-danger text-white")} data-quick-set>
                  {busy === "place" ? "…" : !(p > 0) ? "Price: -" : !share ? "Nothing free on this side" : `${swap[quick.role] ? "Replace with" : "Set"} ${quick.role === "tp" ? "take-profit" : "stop-loss"} at ${fmtPrice(p)} · ${share}%`}
                </button>
              </div>
            );
          })()}
        </div>
      )}
      {mine.some((x) => x.status === "armed" && x.kind !== "dca") && priceAge !== null && priceAge > 5_000 && (
        <p className="mb-2 rounded-lg border border-warn/40 px-2 py-1.5 text-[11.5px] text-warn" role="status" data-sn-price-late>
          {Number.isFinite(priceAge) ? `Price check delayed: last read ${Math.round(priceAge / 1000)} s ago. Your orders are still armed and fire on the next read.` : "Price check delayed: no price read yet. Your orders are still armed and fire on the first read."}
        </p>
      )}
      {presign && presign.armed > 0 && (
        <div className="mb-3 space-y-1.5 rounded-xl border border-white/10 p-2 text-[11.5px]" data-sn-presign>
          <p className="font-semibold text-fg">{presign.on} of {presign.armed} orders run with the tab closed{presign.on < presign.armed ? <span className="font-normal text-mut"> · the rest need this tab open</span> : null}</p>
          {presign.plans.map((p) => <p key={p.order.id} className="text-mut"><span className="font-semibold text-fg">{orderKindLabel(p.order)}{p.variants.length > 1 ? ` (${p.variants.length} signatures)` : ""}:</span> {p.worst}</p>)}
          {presign.skips.map((p) => <p key={p.order.id} className="text-mut"><span className="font-semibold text-fg">{orderKindLabel(p.order)}:</span> {p.why}</p>)}
          {presign.plans.length > 0 && (
            <button type="button" disabled={!!busy} onClick={signAhead} className="min-h-[48px] w-full rounded-xl bg-[#EC796B] text-sm font-bold text-[#1a0b08] disabled:opacity-50" data-sn-presign-sign>
              {busy === "presign" ? "Signing…" : `Sign ${presign.plans.length} order${presign.plans.length === 1 ? "" : "s"} to run with the tab closed`}
            </button>
          )}
        </div>
      )}
      {shown && (<>
      {ready.length > 0 && (
        <div className="mb-3 space-y-1.5" role="alert">
          {ready.filter((x) => !executed.has(x.id) && !(busy !== x.id && snSendLive(x, Date.now()))).map((x) => (
            <button key={x.id} type="button" disabled={!!busy} onClick={() => execute(x)} className={clsx("w-full rounded-xl py-2.5 text-sm font-bold disabled:opacity-50", x.side === "buy" ? "bg-[#3ee08f] text-[#04210f]" : "bg-danger text-white")}>
              {busy === x.id ? "Confirm in your wallet…" : `${orderKindLabel(x)} hit: ${x.side === "buy" ? "buy" : "sell"} now`}
              {busy !== x.id && x.sendNote && <span className="block px-2 text-[11px] font-medium opacity-90">{x.sendNote}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="mb-2 flex flex-wrap gap-1" role="tablist" aria-label="Order type">
        {KINDS.map((x) => (
          <button key={x.k} type="button" role="tab" aria-selected={!twap && kind === x.k} onClick={() => { setKind(x.k); setTwap(false); }} className={clsx("min-h-[34px] rounded-lg border px-2 py-1 text-[11px] font-semibold", !twap && kind === x.k ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut hover:text-fg")}><T>{x.label}</T></button>
        ))}
        <button type="button" role="tab" aria-selected={twap} onClick={() => { setKind("dca"); setTwap(true); }} className={clsx("min-h-[34px] rounded-lg border px-2 py-1 text-[11px] font-semibold", twap ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut hover:text-fg")}>TWAP</button>
      </div>
      {!sellOnly && (
        <div className="mb-2 grid grid-cols-2 gap-1 rounded-xl bg-black/20 p-1 text-xs font-bold">
          {(["buy", "sell"] as const).map((s) => (
            <button key={s} type="button" aria-pressed={side === s} onClick={() => { setSide(s); setAmount(""); }} className={clsx("min-h-[36px] rounded-lg py-1 capitalize", side === s ? (s === "buy" ? "bg-[#3ee08f]/15 text-[#3ee08f]" : "bg-danger/15 text-danger") : "text-mut")}>{s}</button>
          ))}
        </div>
      )}
      {kind === "bracket" && !twap ? (
        // ── TP / SL: take-profits (a ladder, each its own % of the position) + one stop-loss, OCO ──
        <div className="space-y-2 text-[11px] text-mut" data-tpsl>
          <div className="flex items-center justify-between">
            <span><T>Position</T>: <span className="num text-fg">{tokBal > 0n ? `${fmtAmount(Number(rawToDecimal(tokBal, decimals)))} $${symbol}` : "-"}</span>{nowLabel ? ` · now ${nowLabel}` : ""}</span>
            <span className="flex gap-1">{(["mcap", "price"] as const).map((b) => <button key={b} type="button" aria-pressed={basis === b} disabled={b === "mcap" && !supplyK} title={b === "mcap" && !supplyK ? "No market cap is available for this token: the trigger is on its price." : undefined} onClick={() => setBasis(b)} className={clsx(chip(basis === b), "disabled:cursor-not-allowed disabled:opacity-40")}>{b === "mcap" ? "Mcap" : "Price"}</button>)}</span>
          </div>
          {tps.map((l, i) => (
            <div key={i} className="rounded-lg border border-[#22C55E]/25 p-2" data-tp-leg={i}>
              <div className="flex items-center gap-2">
                <span className="w-9 shrink-0 font-bold text-[#22C55E]">TP{tps.length > 1 ? i + 1 : ""}</span>
                <input className="input min-w-0 flex-1 py-1 font-mono" inputMode="decimal" aria-label={`Take profit ${i + 1} ${unit}`} value={l.price} onChange={(e) => setTps((v) => v.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} />
                {tps.length > 1 && <button type="button" onClick={() => setTps((v) => v.filter((_, j) => j !== i))} aria-label="Remove this take-profit" className="text-mut hover:text-danger">×</button>}
              </div>
              <div className="mt-1.5"><PctSlider v={tpEff[i].pct} set={(p) => setTps((v) => { const sizes = snSetShare(tpFit.pcts, i, p, freeOf("tp")); return v.map((x, j) => ({ ...x, pct: sizes[j] ?? x.pct })); })} label={`Take profit ${i + 1} size`} /></div>
              <p dir="ltr" className="mt-1 text-start [unicode-bidi:plaintext]">{tpEff[i].pct}% · {legLine(tpEff[i].pct, l.price)}</p>
            </div>
          ))}
          {tps.length < 4 && (
            <button type="button" onClick={() => setTps((v) => { const sizes = snAddShare(tpFit.pcts, freeOf("tp")); return [...v.map((x, j) => ({ ...x, pct: sizes[j] })), { price: "", pct: sizes[v.length] }]; })} className="text-[#EC796B] hover:underline" data-add-tp>
              + <T>Add a take-profit</T> <span className="text-mut">(<T>split the sell into steps</T>)</span>
            </button>
          )}
          {/* what is free on the take-profit side, and the one-tap way out when open orders hold it */}
          {(left.tp < 100 || swap.tp) && (
            <p className="rounded-lg border border-white/10 px-2 py-1.5 text-[11px] leading-snug" data-tp-free>
              {swap.tp
                ? <>Placing this cancels your {armedOf("tp").length} open take-profit{armedOf("tp").length === 1 ? "" : "s"} first: {freeOf("tp")}% is free. </>
                : <>{left.tp}% free: your open take-profits hold {Math.round((100 - left.tp) * 100) / 100}%.{tpFit.scaled ? " The sizes here were fitted to it." : ""} </>}
              {armedOf("tp").length > 0 && <button type="button" onClick={() => setSwap((v) => ({ ...v, tp: !v.tp }))} className="font-semibold text-[#EC796B] underline [@media(pointer:coarse)]:inline-flex [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:items-center" data-tp-replace>{swap.tp ? "Keep them instead" : "Replace existing TPs"}</button>}
            </p>
          )}
          <div className={clsx("rounded-lg border p-2", slOn ? "border-[#EF4444]/25" : "border-white/[0.06] opacity-60")}>
            <div className="flex items-center gap-2">
              <label className="flex w-9 shrink-0 items-center gap-1 font-bold text-[#EF4444]"><input type="checkbox" checked={slOn} onChange={(e) => setSlOn(e.target.checked)} aria-label="Stop-loss on" />SL</label>
              <input className="input min-w-0 flex-1 py-1 font-mono" inputMode="decimal" aria-label={`Stop loss ${unit}`} disabled={!slOn} value={sl.price} onChange={(e) => setSl({ ...sl, price: e.target.value })} />
            </div>
            {slOn && <><div className="mt-1.5"><PctSlider v={slEff.pct} set={(p) => setSl({ ...sl, pct: snSetShare([sl.pct], 0, p, freeOf("sl"))[0] })} label="Stop loss size" /></div><p dir="ltr" className="mt-1 text-start [unicode-bidi:plaintext]">{slEff.pct}% · {legLine(slEff.pct, sl.price)}{(left.sl < 100 || swap.sl) ? ` · ${freeOf("sl")}% free` : ""}</p>
              {(left.sl < 100 || swap.sl) && armedOf("sl").length > 0 && <button type="button" onClick={() => setSwap((v) => ({ ...v, sl: !v.sl }))} className="mt-1 text-[11px] font-semibold text-[#EC796B] underline [@media(pointer:coarse)]:min-h-11" data-sl-replace>{swap.sl ? "Keep the open stop-loss instead" : "Replace the open stop-loss"}</button>}</>}
          </div>
          <p className="text-[10.5px]">{slOn ? <T>One cancels the other: if the stop-loss fills, the take-profits are cancelled; once the take-profits have sold the whole position, the stop-loss is cancelled. If they add up to less than 100%, it stays on for the rest.</T> : null} <T>Take-profit sizes split your position: 50 / 50 sells half, then the rest. The stop-loss sells its % of what you hold when it fires.</T></p>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between text-[11px] text-mut">
            <span>{twap ? (effSide === "buy" ? "Total STRK to spend" : `Total $${symbol} to sell`) : effSide === "buy" ? "STRK to spend" : `$${symbol} to sell`}{!twap && kind === "dca" ? " (each round)" : ""}</span>
            {effSide === "sell" && !twap && kind !== "dca" && (
              <span className="flex gap-1" role="group" aria-label="Size">{(["pct", "exact"] as const).map((m) => <button key={m} type="button" aria-pressed={sizeMode === m} onClick={() => setSizeMode(m)} className={chip(sizeMode === m)}>{m === "pct" ? "% of position" : "Exact"}</button>)}</span>
            )}
          </div>
          {usePct ? (
            <div className="mt-1" data-size-pct>
              <PctSlider v={pct} set={setPct} label="Percent of position" />
              <p dir="ltr" className="mt-1 text-start text-[11px] text-mut [unicode-bidi:plaintext]">{pct}% {tokBal > 0n ? sizeLine(placeAmount, "sell") : `· you hold no $${symbol} yet`}<span className="block text-[10px]">sized again from your balance when it fires</span></p>
            </div>
          ) : (
            <>
              <input className="input mt-1 font-mono" inputMode="decimal" placeholder="0" aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} />
              {(effSide === "sell" ? tokBal : strkFree) > 0n && (
                <div className="mt-1.5 flex gap-1">
                  {PCTS.map((p) => (
                    <button key={p} type="button" onClick={() => setAmount(rawToDecimal(((effSide === "sell" ? tokBal : strkFree) * BigInt(p)) / 100n, effSide === "sell" ? decimals : 18))} className="flex-1 rounded-lg border border-white/[0.08] py-0.5 text-[11px] font-semibold text-mut hover:text-fg">{p === 100 ? "Max" : `${p}%`}</button>
                  ))}
                </div>
              )}
              {Number(amount) > 0 && <p dir="ltr" className="mt-1 text-start text-[11px] text-mut [unicode-bidi:plaintext]">{sizeLine(amount, effSide)}{effSide === "buy" ? <span className="block text-[10px]">keeps {rawToDecimal(RESERVE, 18)} STRK for gas; never spends more than you have when it fires</span> : <span className="block text-[10px]">never sells more than you hold when it fires</span>}</p>}
              {/* a v7 token's anti-snipe buy tax while its window runs (each buy is quoted net of it when it fires) */}
              {effSide === "buy" && route === "swap" && <SnipeTaxLine token={token} />}
            </>
          )}
          {kind !== "dca" && kind !== "trailing" && kind !== "move" && (
            <div className="mt-2 flex items-center justify-between text-[11px] text-mut">
              <span>Trigger on</span>
              <span className="flex gap-1">{(["mcap", "price"] as const).map((b) => <button key={b} type="button" aria-pressed={basis === b} disabled={b === "mcap" && !supplyK} title={b === "mcap" && !supplyK ? "No market cap is available for this token: the trigger is on its price." : undefined} onClick={() => setBasis(b)} className={clsx(chip(basis === b), "disabled:cursor-not-allowed disabled:opacity-40")}>{b === "mcap" ? "Market cap" : "Price"}</button>)}</span>
            </div>
          )}
          {effSide === "buy" && buyNotice ? <div className="mt-2" data-order-buy-notice>{buyNotice}</div> : null}
          {(kind === "stop" || kind === "limit") && !twap && (
            <label className="mt-2 block text-[11px] text-mut">{kind === "limit" ? (effSide === "buy" ? "Buy at or below" : "Sell at or above") : effSide === "buy" ? "Buy when it rises to" : "Sell when it falls to"} {unit}{nowLabel ? ` · now ${nowLabel}` : ""}
              <input className="input mt-1 font-mono" inputMode="decimal" value={trig} onChange={(e) => setTrig(e.target.value)} />
            </label>
          )}
          {kind === "trailing" && <label className="mt-2 block text-[11px] text-mut">Sell when it falls this % from its peak<input className="input mt-1 font-mono" inputMode="decimal" value={trail} onChange={(e) => setTrail(e.target.value)} /></label>}
          {kind === "move" && <label className="mt-2 block text-[11px] text-mut">Fire on a move of (%; + up, − down)<input className="input mt-1 font-mono" value={move} onChange={(e) => setMove(e.target.value)} /></label>}
        </>
      )}
      {twap ? (
        <div className="mt-2 space-y-2 text-[11px] text-mut">
          <div className="grid grid-cols-2 gap-2">
            <label>Slices<input className="input mt-1 font-mono" inputMode="numeric" value={slices} onChange={(e) => setSlices(e.target.value.replace(/\D/g, ""))} /></label>
            <label>Over<select className="input mt-1" value={twapMs} onChange={(e) => setTwapMs(Number(e.target.value))}>{TWAP_DURATIONS.map((d) => <option key={d.ms} value={d.ms}>{d.label}</option>)}</select></label>
          </div>
          <label className="block">Skip a slice when the price is {effSide === "buy" ? "above" : "below"} (optional, $)
            <input className="input mt-1 font-mono" inputMode="decimal" value={twapLimit} onChange={(e) => setTwapLimit(e.target.value.replace(/[^\d.]/g, ""))} placeholder="none" />
          </label>
          <label className="flex items-center justify-between">Randomise timing ±20%<input type="checkbox" checked={twapRandom} onChange={(e) => setTwapRandom(e.target.checked)} /></label>
          {Number(amount) > 0 && Number(slices) >= 2 && (
            <p className="rounded-lg border border-white/[0.07] p-2">
              {twapPlan(Number(amount), Number(slices), twapMs).slice.toLocaleString("en-US", { maximumSignificantDigits: 6 })} {effSide === "buy" ? "STRK" : `$${symbol}`} every {Math.round(twapMs / Number(slices) / 60_000)} min{twapRandom ? " ±20%" : ""}. You&rsquo;ll sign each slice when it&rsquo;s due (an alert each time); it does not run by itself. A slice not signed within its window is skipped.
            </p>
          )}
        </div>
      ) : kind === "dca" ? (
        <div className="mt-2 grid grid-cols-2 gap-2 text-[11px] text-mut">
          <label>Every<select className="input mt-1" value={every} onChange={(e) => setEvery(Number(e.target.value))}>{DCA_INTERVALS.map((v) => <option key={v} value={v}>{DCA_INTERVAL_LABEL[v]}</option>)}</select></label>
          <label>Rounds<input className="input mt-1 font-mono" inputMode="numeric" value={rounds} onChange={(e) => setRounds(e.target.value.replace(/\D/g, ""))} /></label>
        </div>
      ) : (
        <label className="mt-2 flex items-center justify-between text-[11px] text-mut">Expires after
          <select className="input w-28 py-1" value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>{ORDER_EXPIRIES.map((v) => <option key={v} value={v}>{EXPIRY_LABEL[v]}</option>)}</select>
        </label>
      )}
      <label className="mt-2 flex items-center justify-between text-[11px] text-mut">Slippage
        <span className="flex gap-1">{[100, 300, 500, 1000].map((b) => <button key={b} type="button" aria-pressed={slip === b} onClick={() => setSlip(b)} className={clsx(chip(slip === b), "px-1.5")}>{b / 100}%</button>)}</span>
      </label>
      <div className="mt-3">
        {!conn ? <StarknetConnect /> : (
          <button type="button" disabled={!!busy || !canPlace} onClick={place} title={groupErr ?? undefined} className="w-full rounded-xl py-2.5 text-sm font-bold text-[#1a0b08] disabled:opacity-40" style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }} data-place-order>
            {busy === "place" ? (o.authed ? "Placing…" : "Sign in your wallet…") : twap ? `Start TWAP · ${slices || 0} slices` : kind === "bracket" ? `Place ${tps.length > 1 ? `${tps.length} take-profits` : "take-profit"}${slOn ? " + stop-loss" : ""}` : `Place ${orderKindLabel({ side: effSide, kind }).toLowerCase()}`}
          </button>
        )}
        {groupErr && kind === "bracket" && <p className="mt-1 text-[10.5px] text-warn">{groupErr}</p>}
        {conn && !o.authed && <p className="mt-1 text-[10.5px] text-mut">One free signature (no gas) lets this tab manage your orders for 30 minutes. <button type="button" className="underline" onClick={() => void o.signIn().catch(() => {})}>Show my orders</button></p>}
      </div>
      {conn && address && o.authed && (
        <div className="mt-3 border-t border-white/[0.06] pt-3">
          <SnOrderList conn={conn} maker={address} open={o.open} history={o.history} localFired={o.localFired} onChanged={o.refresh} token={token} />
        </div>
      )}
      </>)}
    </div>
  );
}
