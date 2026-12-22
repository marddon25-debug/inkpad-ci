"use client";
// The bundle dashboard's trade desk: pick Buy or Sell, the wallets (all or the ticked ones), drag the
// slider to the portion, then run it in BULK (every wallet at once, bounded-parallel) or SLOW (cut
// into chunks and paced one leg at a time over a chosen duration, sizes/timing optionally jittered).
// Buys spend each wallet's OWN USDC (proceeds of earlier sells, or funding from "Build bundle").
// Slow runs live in this tab: the keys never leave the browser, so the tab must stay open.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Address, Hex } from "viem";
import {
  portionAmounts, rangeAmounts, planSlow, skipReason, clampLeg, tokenRangeAmounts, valueRangeAmounts, holdingsMatch, scalePrice, tokenValue, parseAmount,
  type DeskSide,
} from "@/lib/bundleDesk";
import type { LegState } from "@/lib/client/arcWalletBundle";
import { ARC_ENGINE, type BundleEngine } from "@/lib/client/bundle/engine";
import { useToast } from "@/components/Toast";
import { useArcPoolLive } from "@/lib/client/arcPoolLive";
import { fmtPct, fmtPrice, fmtUsd } from "@/lib/format";
import { quoteArcV4 } from "@/lib/arcV4Quote";
import { explainTradeError, isPoolEmptyError } from "@/lib/client/tradeErrors";

const TOK = 10n ** 18n;
export type DeskPosition = { address: Address; secret: Hex; usdc: bigint; tokens: bigint; unread?: boolean };
/** What a run traded, so "Retry failed" can send the failed wallets' legs again. */
export type DeskRun = { side: DeskSide; legs: { address: Address; secret: Hex; amount: bigint; held: bigint }[] };
type Mode = "bulk" | "slow";
type Run = { total: number; done: number; failed: number; moved: bigint; startedAt: number; nextAt: number | null };
/** "usd": a quote-coin range (a buy spends it; a sell sells tokens WORTH it at the price). "tokens" (sells): a token range. */
type SizeMode = "same" | "range" | "usd" | "tokens";
/** A bulk click, frozen when it was made: what to trade, from which wallets, sized how. */
type BulkJob = { side: DeskSide; wallets: DeskPosition[]; mode: SizeMode; pct: number; rangePct: [number, number]; rangeUsd: [string, string];
  /** token range (whole tokens, "500k" ok) and the price a value-sized sell uses (quote base units per token, scaled) */
  rangeTok: [string, string]; priceX: bigint;
  /** Amounts drawn on hover (and pre-simulated then): the click trades exactly these, so the simulation applies. */
  amounts?: bigint[];
  /** when those amounts were drawn (ms) */
  drawnAt?: number;
  /** One batch of a batched click: batch k of `of`, started `waitMs` after the previous one landed. */
  batch?: { k: number; of: number; waitMs: number } };
const TOK_DEC = 18;
/** A typed [min, max] token range in base units: a blank side takes the other side's value. */
const tokBounds = (r: readonly [string, string]): [bigint, bigint] => {
  const a = parseAmount(r[0], TOK_DEC), b = parseAmount(r[1], TOK_DEC);
  return [a ?? b ?? 0n, b ?? a ?? 0n];
};
function sizeJob(j: Omit<BulkJob, "wallets">, pos: DeskPosition[], E: BundleEngine): bigint[] {
  if (j.mode === "range") return rangeAmounts(j.side, pos, "pct", BigInt(Math.round(j.rangePct[0] * 100)), BigInt(Math.round(j.rangePct[1] * 100)), E.ownGasReserve);
  if (j.mode === "tokens" && j.side === "sell") { const [lo, hi] = tokBounds(j.rangeTok); return tokenRangeAmounts(pos, lo, hi); }
  if (j.mode === "usd") {
    const u = E.toUnits;
    if (j.side === "sell") return valueRangeAmounts(pos, u(j.rangeUsd[0]), u(j.rangeUsd[1]), j.priceX, TOK_DEC);
    return rangeAmounts(j.side, pos, "usdc", u(j.rangeUsd[0]), u(j.rangeUsd[1]), E.ownGasReserve);
  }
  return portionAmounts(j.side, pos, j.pct, E.ownGasReserve);
}

const DURATIONS = [5, 15, 60, 240]; // minutes
const fmtTokN = (t: bigint) => {
  const n = Number(t) / 1e18;
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
};
const fmtDur = (min: number) => (min >= 60 ? `${+(min / 60).toFixed(1)} h` : `${min} min`);
const fmtSecs = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function BundleTradeDesk(p: {
  token: Address;
  symbol: string;
  priceUsd: number;
  positions: DeskPosition[];
  selected: Set<string>;
  feeBps: number;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onLegs: (s: LegState[]) => void;
  refresh: () => Promise<void>;
  onSold: (wallet: Address, sold: bigint, heldBefore: bigint) => void;
  onBought: (wallet: Address, usdc: bigint) => void;
  /** Each run's legs, before it starts (the results panel retries the failed ones). */
  onRun?: (r: DeskRun) => void;
  txMode?: "separate" | "one";
  referrer?: Address | null;
  setTxMode?: (m: "separate" | "one") => void;
  /** Tick these wallets in the table (the desk's wallet range follows the row selection). */
  onSelect?: (addresses: string[]) => void;
  /** The chain's engine (lib/client/bundle/engine.ts; Arc by default) and its quote coin's USD price (USDC: 1). */
  engine?: BundleEngine;
  quoteUsd?: number;
  /** Rendered at the bottom of the desk (the dashboard puts Sweep there: one Trade card for buy, sell and sweep). */
  footer?: ReactNode;
}) {
  const toast = useToast();
  const E = p.engine ?? ARC_ENGINE;
  const OWN_BUY_GAS_RESERVE = E.ownGasReserve, LEG_GAS_USDC = E.legGas, fmtUsdc = E.fmt, Q = E.quote;
  const { readPositions: readBundlePositions, runLegsBulk, buyFromWallet, sellFromWallet } = E;
  const qUsd = p.quoteUsd ?? 1;
  // the chain's adapter re-reads balances at send time and clamps sells to what is held (Elysium): a fresh hover draw
  // can go straight to signing. Arc keeps its click-time re-read.
  const selfClamps = E.chain === "elysium-mainnet";
  // the shared skip line speaks Arc's 6-dp USDC: the gas-money case in this chain's coin
  const skipWhy = (r: string | null) => { return r && E.decimals !== 6 && r.startsWith("only gas money") ? `only gas money (keeps ${fmtUsdc(OWN_BUY_GAS_RESERVE)} ${Q}) - use Fund` : r; };
  // a bundle with nothing to sell opens on Buy
  const [side, setSide] = useState<DeskSide>(() => (p.positions.some((x) => x.tokens > 0n) ? "sell" : "buy"));
  const [target, setTarget] = useState<"all" | "selected" | "range" | "holdings">("all");
  // Holdings target (owner 2026-11-09: "do holdings by amount in range"): wallets holding within [min, max] tokens, or
  // worth within [min, max] of the quote coin at the current price. A blank bound is open.
  const [holdUnit, setHoldUnit] = useState<"tokens" | "value">("tokens");
  const [holdMin, setHoldMin] = useState("");
  const [holdMax, setHoldMax] = useState("");
  // Wallet range by row number (#1 = the first wallet of the list), and batches: N wallets per batch, X s apart.
  const [rangeFrom, setRangeFrom] = useState("1");
  const [rangeTo, setRangeTo] = useState("");
  const [batchOn, setBatchOn] = useState(false);
  // ranges (owner 2026-11-02: "the slow paced, we can set a range"): each batch draws its size and its wait at random
  const [batchSize, setBatchSize] = useState<[string, string]>(["15", "25"]);
  const [batchWait, setBatchWait] = useState<[string, string]>(["5", "20"]);
  const [batchInfo, setBatchInfo] = useState<{ k: number; of: number; nextAt: number | null } | null>(null);
  const batchStop = useRef(false);
  const [pct, setPct] = useState(25);
  // Sizing: one % for every wallet, a random % per wallet between min and max, a quote-coin range (a buy spends it, a
  // sell sells tokens worth it), or (sells) a token range.
  const [sizeMode, setSizeMode] = useState<SizeMode>("same");
  const [rangePct, setRangePct] = useState<[number, number]>([20, 60]);
  const [rangeUsd, setRangeUsd] = useState<[string, string]>(E.defaults.deskRange);
  const [rangeTok, setRangeTok] = useState<[string, string]>(["", ""]);
  const [roll, setRoll] = useState(0); // new random draw
  const [mode, setMode] = useState<Mode>("bulk");
  const [minutes, setMinutes] = useState(15);
  const [steps, setSteps] = useState(4);
  const [randomize, setRandomize] = useState(true);
  const [run, setRun] = useState<Run | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const stopRef = useRef(false);

  useEffect(() => { if (p.selected.size === 0 && target === "selected") setTarget("all"); }, [p.selected.size, target]);
  // countdown tick between batches
  useEffect(() => { if (!batchInfo?.nextAt) return; const id = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(id); }, [batchInfo?.nextAt]);
  // keep pool / contracts / gas price warm, so a click goes straight to signing
  useEffect(() => { E.prewarm(p.token); const id = setInterval(() => E.prewarm(p.token), 20_000); return () => clearInterval(id); }, [p.token, E]);
  // Tick for the countdown while a slow run is live, and warn before closing the tab mid-run.
  useEffect(() => {
    if (!run) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => { clearInterval(id); window.removeEventListener("beforeunload", warn); };
  }, [run]);

  const nAll = p.positions.length;
  const from = Math.min(Math.max(1, Math.floor(Number(rangeFrom)) || 1), Math.max(1, nAll));
  const to = Math.max(from, Math.min(nAll, Math.floor(Number(rangeTo)) || nAll));
  // the token's price in the quote coin, as an exact bigint (value-sized sells, the Holdings target by value)
  const priceX = useMemo(() => scalePrice(qUsd > 0 ? p.priceUsd / qUsd : 0, E.decimals), [p.priceUsd, qUsd, E.decimals]);
  const holdDec = holdUnit === "tokens" ? TOK_DEC : E.decimals;
  const holdOk = useMemo(
    () => holdingsMatch(p.positions, holdUnit, parseAmount(holdMin, holdDec), parseAmount(holdMax, holdDec), priceX, TOK_DEC),
    [p.positions, holdUnit, holdMin, holdMax, holdDec, priceX],
  );
  const targets = useMemo(
    () => (target === "selected" ? p.positions.filter((w) => p.selected.has(w.address.toLowerCase())) : target === "range" ? p.positions.slice(from - 1, to)
      : target === "holdings" ? p.positions.filter((_, i) => holdOk[i]) : p.positions),
    [target, p.positions, p.selected, from, to, holdOk],
  );
  // the table's ticks follow the range, and the Holdings match
  const rangeKey = target === "range" ? `${from}-${to}-${nAll}` : target === "holdings" ? `h:${targets.map((w) => w.address).join(",")}` : "";
  useEffect(() => { if (rangeKey) p.onSelect?.(targets.map((w) => w.address.toLowerCase())); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [rangeKey]);
  // what the wallets hold, smallest to largest holder (a scale for the Holdings and Token range inputs)
  const heldSpan = useMemo(() => {
    let lo: bigint | null = null, hi: bigint | null = null;
    for (const w of p.positions) if (w.tokens > 0n) { if (lo === null || w.tokens < lo) lo = w.tokens; if (hi === null || w.tokens > hi) hi = w.tokens; }
    return lo === null || hi === null ? null : { lo, hi };
  }, [p.positions]);
  const bMin = Math.max(1, Math.floor(Number(batchSize[0])) || 1);
  const bMax = Math.max(bMin, Math.floor(Number(batchSize[1])) || bMin);
  const wMin = Math.max(0, Number(batchWait[0]) || 0);
  const wMax = Math.max(wMin, Number(batchWait[1]) || wMin);
  const rnd = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
  // the count shown is the expected one (sizes are drawn at the click); a run uses the drawn sizes
  const batches = batchOn && mode === "bulk" ? Math.ceil(targets.length / ((bMin + bMax) / 2)) : 1;
  // a token range only sizes sells: a buy falls back to the quote-coin range (its own amount range)
  const mode2: SizeMode = side === "buy" && sizeMode === "tokens" ? "usd" : sizeMode;
  const amounts = useMemo(
    () => sizeJob({ side, mode: mode2, pct, rangePct, rangeUsd, rangeTok, priceX }, targets, E),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [side, targets, pct, mode2, rangePct, rangeUsd, rangeTok, priceX, roll, E],
  );
  const total = amounts.reduce((a, b) => a + b, 0n);
  const active = amounts.filter((a) => a > 0n).length;
  const byValueNoPrice = side === "sell" && mode2 === "usd" && priceX === 0n;
  // The wallets this click leaves out, grouped by why - so "5 wallets" vs "Selling from 3" is never a mystery.
  const sitOut = useMemo(() => {
    const m = new Map<string, number>();
    targets.forEach((w, i) => {
      const why = (byValueNoPrice && w.tokens > 0n ? `the price isn't known yet, so a ${Q} value can't be sized (use Token range)` : null)
        ?? skipWhy(skipReason(side, w, amounts[i] ?? 0n, OWN_BUY_GAS_RESERVE, p.symbol))
        ?? (side === "sell" && w.usdc < LEG_GAS_USDC ? `too little ${Q} for gas - Top up gas first` : null);
      if (why) m.set(why, (m.get(why) ?? 0) + 1);
    });
    return [...m];
  }, [targets, amounts, side, p.symbol, byValueNoPrice]);
  const holding = p.positions.filter((w) => w.tokens > 0n).length;
  const canSpend = p.positions.filter((w) => w.usdc > OWN_BUY_GAS_RESERVE).length;
  const feePct = p.feeBps / 100;
  // Rough value at the current price (the real fill includes price impact and the on-chain fees).
  const estQuote = side === "sell" ? 0 : Number(total) / 10 ** E.decimals;
  const estUsd = side === "sell" ? (Number(total) / 1e18) * p.priceUsd : estQuote * qUsd;
  const spotTokens = side === "buy" && p.priceUsd > 0 ? (estUsd * (1 - feePct / 100)) / p.priceUsd : 0;
  // IMPACT-AWARE preview: every wallet's leg walked through the pool one after another (each leg moves the price
  // the next one pays), on the live pool state (lib/client/arcPoolLive.ts, pushed per swap) with the launch's own
  // fee. Instant, no network; the legs still simulate on chain before they sign.
  const pool = useArcPoolLive(p.token, E.caps.poolWalk);
  const walk = useMemo(() => {
    if (!pool || !active) return null;
    let st = pool.state, out = 0n;
    for (const a of amounts) {
      if (a <= 0n) continue;
      const net = side === "buy" ? (a * BigInt(10_000 - p.feeBps)) / 10_000n : a; // the bundle fee comes off a buy's USDC
      const q = quoteArcV4(st, side, net, 0, pool.feeBps);
      out += q.out;
      st = { ...st, sqrtPriceX96: q.sqrtAfter };
    }
    const p0 = Number(pool.state.sqrtPriceX96) ** 2, p1 = Number(st.sqrtPriceX96) ** 2;
    return { out, impactPct: p0 > 0 ? Math.abs(p1 / p0 - 1) * 100 : 0 };
  }, [pool, amounts, side, active, p.feeBps]);
  const estTokens = side === "buy" ? (walk ? Number(walk.out) / 1e18 : spotTokens) : 0;
  const estSellUsd = side === "sell" && walk ? Number(walk.out) / 10 ** E.decimals * qUsd : null;
  // the same figures in the quote coin (HYPE on Elysium) next to the dollars: a sell's value and either side's bundle fee
  const sellQ = side === "sell" ? (walk ? walk.out : tokenValue(total, priceX, TOK_DEC)) : 0n;
  const feeQ = ((side === "sell" ? sellQ : total) * BigInt(p.feeBps)) / 10_000n;
  const usdQ = (v: bigint) => (qUsd > 0 ? Number(v) / 10 ** E.decimals * qUsd : NaN); // unknown quote price: "-"
  const qAndUsd = (v: bigint, usd: number) => (E.decimals === 6 && Q === "USDC" ? fmtUsd(usd) : `${fmtUsdc(v)} ${Q} · ${fmtUsd(usd)}`);
  const legsCount = mode === "slow" ? active * steps : active;
  const every = mode === "slow" && legsCount > 0 ? (minutes * 60_000) / legsCount : 0;
  const isSell = side === "sell";
  const span = (a: string, b: string) => (!a.trim() || !b.trim() || a.trim() === b.trim() ? (a.trim() || b.trim() || "?") : `${a.trim()}-${b.trim()}`);
  const sizeText = mode2 === "same" ? `${pct}%` : mode2 === "range" ? `${rangePct[0]}-${rangePct[1]}%`
    : mode2 === "tokens" ? `${span(rangeTok[0], rangeTok[1])} $${p.symbol} each`
    : `${span(rangeUsd[0], rangeUsd[1])} ${Q}${isSell ? " worth" : ""}`;
  // Pointer on the button: read what the click needs now (a sell also its router nonces + approvals, and starts
  // any missing approval), so the click goes straight to signing.
  // Bulk mode also draws the amounts now and pre-simulates that exact bundle; a click within 2.5 s trades it.
  const hoverDraw = useRef<{ at: number; side: DeskSide; key: string; amounts: bigint[] } | null>(null);
  const jobOf = (): BulkJob => ({ side, wallets: targets, mode: mode2, pct, rangePct, rangeUsd, rangeTok, priceX });
  const drawKey = () => `${side}|${mode2}|${pct}|${rangePct.join("-")}|${rangeUsd.join("-")}|${rangeTok.join("-")}|${targets.map((w) => `${w.address}:${w.usdc}:${w.tokens}`).join(",")}`;
  const warmRun = () => {
    if (isSell) E.warmSell(p.token, targets.filter((w) => w.tokens > 0n)); else E.warmWallets(targets.map((w) => w.address));
    if (mode !== "bulk" || bulkOn.current) return;
    const key = drawKey();
    const cur = hoverDraw.current;
    const amounts = cur && cur.key === key && Date.now() - cur.at < 2_000 ? cur.amounts : sizeJob(jobOf(), targets, E);
    hoverDraw.current = { at: cur && cur.key === key && Date.now() - cur.at < 2_000 ? cur.at : Date.now(), side, key, amounts };
    E.preSim({ token: p.token, side, legs: targets.map((w, i) => ({ address: w.address, secret: w.secret, amount: amounts[i] })), feeBps: p.feeBps });
  };
  // Sell side showing with wallets that hold the token: get their one-time router approvals going now.
  const holdingKey = targets.filter((w) => w.tokens > 0n).map((w) => w.address).join(",");
  useEffect(() => {
    if (isSell && holdingKey) E.warmSell(p.token, targets.filter((w) => w.tokens > 0n));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSell, holdingKey, p.token]);

  // BULK RUNS BACK TO BACK: a click while a bundle is still landing is queued, and the next one fires the moment
  // the previous transaction is mined - sized from the wallets' fresh balances. The desk never waits on the
  // table refresh (that runs in the background).
  const queueRef = useRef<BulkJob[]>([]);
  const bulkOn = useRef(false);
  const [queued, setQueued] = useState(0);
  const runQueue = async () => {
    bulkOn.current = true; p.setBusy(true); p.onLegs([]);
    let first = true;
    const before = new Map<string, { usdc: bigint; tokens: bigint }>(); // the last run's wallets, as they were before it
    try {
      while (queueRef.current.length) {
        const job = queueRef.current.shift()!;
        setQueued(queueRef.current.length);
        if (job.batch) {
          if (job.batch.k > 1 && job.batch.waitMs > 0) {
            const at = Date.now() + job.batch.waitMs;
            setBatchInfo({ k: job.batch.k, of: job.batch.of, nextAt: at });
            while (Date.now() < at && !batchStop.current) await sleep(200);
          }
          if (batchStop.current) { queueRef.current = queueRef.current.filter((j) => !j.batch); setQueued(queueRef.current.length); toast({ kind: "info", text: `Stopped before batch ${job.batch.k} of ${job.batch.of}` }); continue; }
          setBatchInfo({ k: job.batch.k, of: job.batch.of, nextAt: null });
        }
        let pos = job.wallets;
        // A FRESH hover draw (drawn < 2.5 s before the click, already prepared by E.preSim) skips the click-time read on a
        // chain whose adapter re-reads holdings and balances itself and clamps sells to what is held (Elysium,
        // lib/client/bundle/evmAdapter.ts): one round trip less, and the click sends the SAME amounts the hover prepared.
        const hot = first && selfClamps && !!job.amounts && job.amounts.length === pos.length && Date.now() - (job.drawnAt ?? 0) < 2_500;
        if (first) {
          // the click's balances can be seconds old (a 5 s refresh): read every wallet NOW, so a wallet that just got
          // tokens or USDC is in the run and none is sized past what it holds. Unchanged balances keep the hover's
          // pre-simulated amounts.
          const r = hot ? null : await readBundlePositions(p.token, pos.map((w) => w.address)).catch(() => null);
          if (r) {
            const fresh = pos.map((w, i) => (r[i]?.ok ? { ...w, usdc: r[i].usdc, tokens: r[i].tokens, unread: false } : w));
            if (fresh.some((w, i) => w.usdc !== pos[i].usdc || w.tokens !== pos[i].tokens)) job.amounts = undefined;
            pos = fresh;
          }
        } else {
          // fresh balances; a node a block behind still shows the pre-trade ones, so re-read until they moved
          for (let tries = 0; tries < 8; tries++) {
            const r = await readBundlePositions(p.token, pos.map((w) => w.address)).catch(() => null);
            if (!r) break;
            const fresh = pos.map((w, i) => (r[i]?.ok ? { ...w, usdc: r[i].usdc, tokens: r[i].tokens } : w));
            const stale = fresh.some((w) => { const b = before.get(w.address); return !!b && b.usdc === w.usdc && b.tokens === w.tokens; });
            pos = fresh;
            if (!stale) break;
            await new Promise((res) => setTimeout(res, 250));
          }
        }
        const amts = first && job.amounts && job.amounts.length === pos.length ? job.amounts : sizeJob(job, pos, E);
        first = false;
        before.clear();
        const legs = pos.map((w, i) => ({ address: w.address, secret: w.secret, amount: amts[i], held: w.tokens })).filter((l) => l.amount > 0n);
        for (const w of pos) if (legs.some((l) => l.address === w.address)) before.set(w.address, { usdc: w.usdc, tokens: w.tokens });
        const jobSell = job.side === "sell";
        // every wallet of the run gets a line: the ones that sit it out say why (no tokens, only gas money, unread)
        const skipped: LegState[] = pos.flatMap((w, i) => { const why = skipWhy(skipReason(job.side, w, amts[i] ?? 0n, OWN_BUY_GAS_RESERVE, p.symbol)); return why ? [{ address: w.address, phase: "skipped" as const, note: why }] : []; });
        if (!legs.length) { p.onLegs(skipped); toast({ kind: "info", text: jobSell ? "Those wallets hold no tokens." : `Those wallets have no spendable ${Q}.` }); continue; }
        p.onRun?.({ side: job.side, legs });
        try {
          const res = await runLegsBulk({ token: p.token, side: job.side, legs, feeBps: p.feeBps, oneTx: p.txMode === "one", referrer: p.referrer, onLeg: (st) => p.onLegs([...st, ...skipped]) });
          res.states.forEach((st, i) => { if (st.phase === "done") (jobSell ? p.onSold(legs[i].address, legs[i].amount, legs[i].held) : p.onBought(legs[i].address, legs[i].amount)); });
          const bad = res.states.filter((st) => st.phase === "failed").length;
          toast({ kind: res.ok && !bad ? "ok" : "err", text: `${jobSell ? "Sold" : "Bought"} from ${res.ok}/${legs.length} wallet${legs.length === 1 ? "" : "s"}${bad ? ` · ${bad} failed (see results, Retry failed)` : ""}${skipped.length ? ` · ${skipped.length} sat out` : ""}` });
        } catch (e: any) {
          toast({ kind: "err", text: (explainTradeError(e) || "Run failed.") });
        }
        void p.refresh();
      }
    } finally {
      bulkOn.current = false; setQueued(0); p.setBusy(false); setBatchInfo(null); batchStop.current = false;
    }
  };

  const execute = async () => {
    if (!active) { toast({ kind: "info", text: isSell ? "Those wallets hold no tokens." : `Those wallets have no spendable ${Q}. Fund them in Build bundle.` }); return; }
    if (mode === "bulk") {
      const hd = hoverDraw.current;
      hoverDraw.current = null;
      const amounts = hd && hd.key === drawKey() && Date.now() - hd.at < 2_500 ? hd.amounts : undefined;
      if (batches > 1) {
        // N wallets per batch, each batch sized from fresh balances when its turn comes, X s after the previous landed
        batchStop.current = false;
        const sizes: number[] = [];
        for (let left = targets.length; left > 0; ) { const n = Math.min(left, Math.round(rnd(bMin, bMax))); sizes.push(n); left -= n; }
        let at = 0;
        sizes.forEach((n, k) => {
          queueRef.current.push({ ...jobOf(), wallets: targets.slice(at, at + n), batch: { k: k + 1, of: sizes.length, waitMs: Math.round(rnd(wMin, wMax) * 1000) } });
          at += n;
        });
      } else queueRef.current.push({ ...jobOf(), amounts, drawnAt: amounts ? hd?.at : undefined });
      setQueued(queueRef.current.length - (bulkOn.current ? 0 : 1));
      if (!bulkOn.current) void runQueue();
      return;
    }
    const legs = targets.map((w, i) => ({ address: w.address, secret: w.secret, amount: amounts[i], held: w.tokens })).filter((l) => l.amount > 0n);
    p.setBusy(true); p.onLegs([]); stopRef.current = false;
    p.onRun?.({ side, legs });
    try {
      // SLOW: paced single legs. The held-before amount is tracked per wallet so the cost basis
      // scales by what each leg actually sold.
      const plan = planSlow(legs.map((l) => l.amount), steps, minutes * 60_000, randomize);
      const held = legs.map((l) => l.held);
      // what each wallet's LANDED chunks traded so far: the results panel's run summary counts these (a wallet shows
      // "done" after its first chunk; the planned total would overcount until the last one lands)
      const traded = legs.map(() => 0n);
      const states: (LegState & { traded?: bigint })[] = legs.map((l) => ({ address: l.address, phase: "idle" }));
      const st = (i: number, phase: LegState["phase"], note?: string): LegState & { traded?: bigint } =>
        ({ address: legs[i].address, phase, ...(note ? { note } : {}), ...(traded[i] > 0n ? { traded: traded[i] } : {}) });
      const startedAt = Date.now();
      let r: Run = { total: plan.length, done: 0, failed: 0, moved: 0n, startedAt, nextAt: startedAt + (plan[0]?.at ?? 0) };
      setRun(r);
      for (let k = 0; k < plan.length; k++) {
        const leg = plan[k];
        const due = startedAt + leg.at;
        r = { ...r, nextAt: due }; setRun(r);
        while (Date.now() < due && !stopRef.current) await sleep(250);
        if (stopRef.current) break;
        const l = legs[leg.wallet];
        states[leg.wallet] = st(leg.wallet, isSell ? "selling" : "buying", `${k + 1}/${plan.length}`); p.onLegs([...states]);
        try {
          // sized when the run started: clamp to what the wallet holds NOW. Each earlier leg paid its gas from the
          // same USDC, so a many-chunk buy's last legs ran past the 0.05 gas reserve and failed "needs gas".
          const now = (await readBundlePositions(p.token, [l.address]).catch(() => null))?.[0];
          const amount = now?.ok ? clampLeg(side, leg.amount, now, OWN_BUY_GAS_RESERVE) : leg.amount;
          if (amount <= 0n) {
            r = { ...r, failed: r.failed + 1 };
            states[leg.wallet] = st(leg.wallet, "skipped", isSell ? `no $${p.symbol} left` : `no spendable ${Q} left`);
            setRun(r); p.onLegs([...states]);
            continue;
          }
          if (isSell) { held[leg.wallet] = now?.ok ? now.tokens : held[leg.wallet]; await sellFromWallet(p.token, l, amount, p.feeBps, undefined, p.referrer); }
          else await buyFromWallet(p.token, l, amount, p.feeBps, undefined, p.referrer);
          if (isSell) { p.onSold(l.address, amount, held[leg.wallet]); held[leg.wallet] -= amount; }
          else p.onBought(l.address, amount);
          r = { ...r, done: r.done + 1, moved: r.moved + amount };
          traded[leg.wallet] += amount;
          states[leg.wallet] = st(leg.wallet, "done", `${k + 1}/${plan.length}`);
        } catch (e: any) {
          r = { ...r, failed: r.failed + 1 };
          states[leg.wallet] = st(leg.wallet, "failed", (isPoolEmptyError(e) ? `Pool has no ${Q} left to sell into` : explainTradeError(e)).slice(0, 60));
        }
        setRun(r); p.onLegs([...states]);
        void p.refresh();
      }
      await p.refresh();
      const moved = isSell ? `${fmtTokN(r.moved)} $${p.symbol}` : `${fmtUsdc(r.moved)} ${Q}`;
      toast({ kind: r.done ? "ok" : "err", text: `${stopRef.current ? "Stopped" : "Slow run finished"} · ${r.done}/${r.total} legs · ${moved}${r.failed ? ` · ${r.failed} failed` : ""}` });
    } catch (e: any) {
      toast({ kind: "err", text: (explainTradeError(e) || "Run failed.") });
    } finally {
      setRun(null); p.setBusy(false);
    }
  };

  return (
    <div className="glass space-y-3.5 p-4">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">3 · Trade</span>
        <span className="text-[10px] text-mut">{feePct}% fee</span>
      </div>

      {/* Side */}
      <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.07] bg-black/25 p-1">
        {(["buy", "sell"] as DeskSide[]).map((s) => (
          <button key={s} onClick={() => setSide(s)} disabled={!!run}
            className={`rounded-lg py-1.5 text-[13px] font-semibold capitalize transition-colors ${side === s ? (s === "sell" ? "bg-down/20 text-down" : "bg-up/20 text-up") : "text-mut hover:text-fg"}`}>{s}</button>
        ))}
      </div>

      {/* Wallets: all, the ones ticked, or a range */}
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        <span className="mr-1 text-mut">From</span>
        <Chip on={target === "all"} onClick={() => setTarget("all")} disabled={!!run}>All wallets · {p.positions.length}</Chip>
        <Chip on={target === "selected"} onClick={() => setTarget("selected")} disabled={!!run || p.selected.size === 0}>Selected · {p.selected.size}</Chip>
        <Chip on={target === "range"} onClick={() => setTarget("range")} disabled={!!run || nAll < 2}>Range</Chip>
        <Chip on={target === "holdings"} onClick={() => setTarget("holdings")} disabled={!!run}>Holdings{target === "holdings" ? ` · ${targets.length}` : ""}</Chip>
        <span className="ml-auto text-[11px] text-mut" title={isSell ? `Wallets holding $${p.symbol}` : `Wallets with ${Q} above the gas reserve`}>{isSell ? `${holding} hold` : `${canSpend} can buy`}</span>
      </div>
      {target === "holdings" && (
        <div className="space-y-2 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-mut">Wallets holding</span>
            <input value={holdMin} onChange={(e) => setHoldMin(e.target.value)} placeholder="min" inputMode="decimal" disabled={!!run} aria-label={holdUnit === "tokens" ? `Fewest $${p.symbol} held` : `Least ${Q} value held`}
              className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">to</span>
            <input value={holdMax} onChange={(e) => setHoldMax(e.target.value)} placeholder="max" inputMode="decimal" disabled={!!run} aria-label={holdUnit === "tokens" ? `Most $${p.symbol} held` : `Most ${Q} value held`}
              className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <div className="ml-auto grid grid-cols-2 gap-0.5 rounded-lg border border-white/10 p-0.5 text-[11px]" role="group" aria-label="Count holdings in">
              <button onClick={() => setHoldUnit("tokens")} disabled={!!run} className={`rounded-md px-2 py-0.5 ${holdUnit === "tokens" ? "bg-acc/20 text-acc" : "text-mut hover:text-fg"}`}>${p.symbol}</button>
              <button onClick={() => setHoldUnit("value")} disabled={!!run} className={`rounded-md px-2 py-0.5 ${holdUnit === "value" ? "bg-acc/20 text-acc" : "text-mut hover:text-fg"}`}>{Q} value</button>
            </div>
          </div>
          <div className="flex items-baseline justify-between gap-2 text-[11px]">
            <span className="text-mut">{holdUnit === "tokens" ? `In $${p.symbol}.` : `Worth, in ${Q} at the current price.`} Blank means no limit; 500k, 2.5m work.</span>
            <span className="shrink-0 font-mono text-fg">{targets.length} of {nAll} match</span>
          </div>
          {heldSpan && (
            <p className="text-[10px] text-mut">
              Holders now: {fmtTokN(heldSpan.lo)} to {fmtTokN(heldSpan.hi)} ${p.symbol}{priceX > 0n ? ` (${fmtUsdc(tokenValue(heldSpan.lo, priceX, TOK_DEC))} to ${fmtUsdc(tokenValue(heldSpan.hi, priceX, TOK_DEC))} ${Q})` : ""}. The table ticks the matching wallets.
            </p>
          )}
          {holdUnit === "value" && priceX === 0n && <p className="text-[10px] text-warn">The price isn&apos;t known yet, so no wallet can be matched by {Q} value. Count in ${p.symbol} instead.</p>}
        </div>
      )}
      {target === "range" && (
        <div className="space-y-2 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
          <div className="flex items-center gap-2">
            <span className="text-mut">Wallets #</span>
            <input value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value.replace(/\D/g, ""))} inputMode="numeric" aria-label="From wallet number" className="w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">to</span>
            <input value={rangeTo} onChange={(e) => setRangeTo(e.target.value.replace(/\D/g, ""))} placeholder={`${nAll}`} inputMode="numeric" aria-label="To wallet number" className="w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="ml-auto font-mono text-fg">{to - from + 1} wallet{to - from + 1 === 1 ? "" : "s"}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-mut">Use the first</span>
            {[10, 50, 100, 200].filter((n) => n < nAll).concat(nAll).map((n) => (
              <Chip key={n} on={from === 1 && to === n} onClick={() => { setRangeFrom("1"); setRangeTo(String(n)); }} disabled={!!run}>{n === nAll ? `all ${n}` : n}</Chip>
            ))}
          </div>
        </div>
      )}

      {/* Sizing */}
      <div className="flex flex-wrap gap-1.5 text-[11px]">
        <Chip on={mode2 === "same"} onClick={() => setSizeMode("same")} disabled={!!run} grow>Same %</Chip>
        <Chip on={mode2 === "range"} onClick={() => setSizeMode("range")} disabled={!!run} grow>Range %</Chip>
        {isSell && <Chip on={mode2 === "tokens"} onClick={() => setSizeMode("tokens")} disabled={!!run} grow>Token range</Chip>}
        <Chip on={mode2 === "usd"} onClick={() => setSizeMode("usd")} disabled={!!run} grow>{Q} range</Chip>
      </div>
      {mode2 === "tokens" && (
        <div className="space-y-1.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
          <div className="text-mut">Each wallet sells a random amount of ${p.symbol} between</div>
          <div className="flex flex-wrap items-center gap-2">
            <input value={rangeTok[0]} onChange={(e) => setRangeTok(([, hi]) => [e.target.value, hi])} placeholder="min" inputMode="decimal" aria-label={`Minimum $${p.symbol} per wallet`} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">and</span>
            <input value={rangeTok[1]} onChange={(e) => setRangeTok(([lo]) => [lo, e.target.value])} placeholder="max" inputMode="decimal" aria-label={`Maximum $${p.symbol} per wallet`} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">${p.symbol}</span>
            <button onClick={() => setRoll((r) => r + 1)} disabled={!!run} className="ml-auto text-[11px] text-acc hover:underline">Re-roll</button>
          </div>
          <p className="text-[10px] leading-snug text-mut">A wallet holding less than the min sells all it holds. 500k, 2.5m work.{heldSpan ? ` Holders now: ${fmtTokN(heldSpan.lo)} to ${fmtTokN(heldSpan.hi)}.` : ""}</p>
        </div>
      )}
      {mode2 === "range" && (
        <div className="space-y-1.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
          <div className="flex items-center justify-between"><span className="text-mut">Each wallet {isSell ? "sells" : "spends"} a random</span><span className="font-mono text-fg">{rangePct[0]}-{rangePct[1]}%</span></div>
          <div className="flex items-center gap-2"><span className="w-8 text-mut">min</span><input type="range" min={1} max={100} value={rangePct[0]} onChange={(e) => { const v = +e.target.value; setRangePct(([, hi]) => [v, Math.max(v, hi)]); }} className="min-w-0 flex-1 accent-[#ff4fa3]" aria-label="Minimum %" /></div>
          <div className="flex items-center gap-2"><span className="w-8 text-mut">max</span><input type="range" min={1} max={100} value={rangePct[1]} onChange={(e) => { const v = +e.target.value; setRangePct(([lo]) => [Math.min(lo, v), v]); }} className="min-w-0 flex-1 accent-[#ff4fa3]" aria-label="Maximum %" /></div>
          <button onClick={() => setRoll((r) => r + 1)} disabled={!!run} className="text-[11px] text-acc hover:underline">Re-roll sizes</button>
        </div>
      )}
      {mode2 === "usd" && (
        <div className="space-y-1.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
          <div className="text-mut">{isSell ? `Each wallet sells $${p.symbol} worth a random amount between` : "Each wallet spends a random amount between"}</div>
          <div className="flex items-center gap-2">
            <input value={rangeUsd[0]} onChange={(e) => setRangeUsd(([, hi]) => [e.target.value, hi])} inputMode="decimal" aria-label={`Minimum ${Q}`} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">and</span>
            <input value={rangeUsd[1]} onChange={(e) => setRangeUsd(([lo]) => [lo, e.target.value])} inputMode="decimal" aria-label={`Maximum ${Q}`} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">{Q}</span>
            <button onClick={() => setRoll((r) => r + 1)} disabled={!!run} className="ml-auto text-[11px] text-acc hover:underline">Re-roll</button>
          </div>
          <p className="text-[10px] leading-snug text-mut">{isSell
            ? `At the current price${priceX > 0n ? ` (${fmtPrice(p.priceUsd / qUsd)} ${Q} per token)` : ""}. Never more than a wallet holds; one worth less than the min sells all it holds.`
            : "Never more than a wallet holds (each keeps its gas)."}</p>
          {byValueNoPrice && <p className="text-[10px] text-warn">The price isn&apos;t known yet, so nothing can be sized by {Q} value. Use Token range, or wait for the price.</p>}
        </div>
      )}

      {/* Portion slider */}
      {mode2 === "same" && <div className="space-y-2">
        <div className="flex items-baseline justify-between">
          <span className="text-[12px] text-mut">{isSell ? "How much of each wallet's tokens" : `How much of each wallet's ${Q}`}</span>
          <span className={`font-mono text-2xl font-bold tabular-nums ${isSell ? "text-down" : "text-up"}`}>{pct}%</span>
        </div>
        <input type="range" min={1} max={100} value={pct} onChange={(e) => setPct(+e.target.value)} disabled={!!run} aria-label="portion"
          className={`w-full ${isSell ? "accent-[#ec6d6d]" : "accent-[#3da667]"}`} />
        <div className="flex gap-1.5">
          {[10, 25, 50, 75, 100].map((v) => <Chip key={v} on={pct === v} onClick={() => setPct(v)} disabled={!!run} grow>{v}%</Chip>)}
        </div>
      </div>}

      {/* Preview */}
      <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-2.5 text-[12px]">
        {isSell ? (
          <>
            <Row k={`Selling from ${active} wallet${active === 1 ? "" : "s"}`} v={`${fmtTokN(total)} $${p.symbol}`} />
            <Row k={estSellUsd !== null ? "≈ you receive (after impact + fees)" : "≈ value now"} v={walk || priceX > 0n ? qAndUsd(sellQ, estSellUsd ?? estUsd) : fmtUsd(estUsd)} />
          </>
        ) : (
          <>
            <Row k={`Spending from ${active} wallet${active === 1 ? "" : "s"}`} v={Q === "USDC" ? `${fmtUsdc(total)} ${Q}` : `${fmtUsdc(total)} ${Q} · ${fmtUsd(usdQ(total))}`} />
            <Row k={walk ? "≈ tokens (after impact + fees)" : "≈ tokens"} v={estTokens ? `${fmtTokN(BigInt(Math.floor(estTokens)) * TOK)} $${p.symbol}` : "-"} />
          </>
        )}
        {walk && walk.impactPct >= 0.01 && <Row k="Price impact (all legs)" v={fmtPct(walk.impactPct)} />}
        {sitOut.length > 0 && (
          <p className="pb-0.5 text-[10px] leading-snug text-warn">
            {sitOut.map(([why, n]) => `${n} of ${targets.length} wallet${n === 1 ? "" : "s"}: ${why}`).join(" · ")}
          </p>
        )}
        <Row k={`Bundle fee · ${feePct}%`} v={isSell && !walk && priceX === 0n ? fmtUsd(estUsd * feePct / 100) : qAndUsd(feeQ, isSell ? (estSellUsd ?? estUsd) * feePct / 100 : usdQ(feeQ))} />
        {!isSell && total === 0n && <p className="pt-0.5 text-[10px] text-mut">Wallets keep {fmtUsdc(OWN_BUY_GAS_RESERVE)} {Q} for gas. Add {Q} with Build bundle or sell first.</p>}
      </div>

      {/* Execution: every wallet at once, paced over time, or in batches */}
      <div className="space-y-2">
        <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.07] bg-black/25 p-1">
          <ModeBtn on={mode === "bulk"} onClick={() => setMode("bulk")} disabled={!!run} title="Bulk" sub="all wallets at once" />
          <ModeBtn on={mode === "slow"} onClick={() => setMode("slow")} disabled={!!run} title="Slow" sub="paced over time" />
        </div>
        {mode === "bulk" && p.setTxMode && (
          <div className="space-y-1 text-[11px]">
            <div className="grid grid-cols-2 gap-1 rounded-lg border border-white/[0.07] bg-black/20 p-0.5">
              <button onClick={() => p.setTxMode?.("separate")} disabled={!!run} className={`rounded-md py-1 ${p.txMode !== "one" ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>Each wallet its own tx</button>
              <button onClick={() => p.setTxMode?.("one")} disabled={!!run} className={`rounded-md py-1 ${p.txMode === "one" ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>One transaction</button>
            </div>
            <p className="text-[10px] leading-snug text-mut">{p.txMode === "one" ? `One transaction: cheaper gas, but Dexscreener and ${E.explorerName} show it as one trader.` : `Each wallet sends its own swap, so every wallet shows as its own trader. Gas comes from each wallet's ${fmtUsdc(E.gasBuffer)} ${Q}.`}</p>
          </div>
        )}
        {mode === "bulk" && (
          <div className="space-y-2 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
            <label className="flex items-center gap-2 text-fg">
              <input type="checkbox" checked={batchOn} onChange={(e) => setBatchOn(e.target.checked)} disabled={bulkOn.current} />
              In batches
            </label>
            {batchOn && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <NumIn v={batchSize[0]} set={(v) => setBatchSize(([, b]) => [v, b])} label="Fewest wallets per batch" />
                  <span className="text-mut">to</span>
                  <NumIn v={batchSize[1]} set={(v) => setBatchSize(([a]) => [a, v])} label="Most wallets per batch" />
                  <span className="text-mut">wallets per batch</span>
                  <span className="ml-auto font-mono text-fg">~{batches} batch{batches === 1 ? "" : "es"}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-mut">wait</span>
                  <NumIn v={batchWait[0]} set={(v) => setBatchWait(([, b]) => [v, b])} label="Shortest wait, seconds" decimal />
                  <span className="text-mut">to</span>
                  <NumIn v={batchWait[1]} set={(v) => setBatchWait(([a]) => [a, v])} label="Longest wait, seconds" decimal />
                  <span className="text-mut">s between batches</span>
                </div>
                <p className="text-[10px] leading-snug text-mut">Each batch takes a random size and a random wait in these ranges. For random amounts per wallet too, pick Range % above.</p>
              </div>
            )}
          </div>
        )}
        {mode === "slow" && (
          <div className="space-y-2.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
            <div className="space-y-1.5">
              <div className="flex justify-between"><span className="text-mut">Over</span><span className="font-mono text-fg">{fmtDur(minutes)}</span></div>
              <input type="range" min={1} max={240} value={minutes} onChange={(e) => setMinutes(+e.target.value)} disabled={!!run} aria-label="duration" className="w-full accent-[var(--acc)]" />
              <div className="flex gap-1.5">{DURATIONS.map((d) => <Chip key={d} on={minutes === d} onClick={() => setMinutes(d)} disabled={!!run} grow>{fmtDur(d)}</Chip>)}</div>
            </div>
            <div className="space-y-1.5">
              <div className="flex justify-between"><span className="text-mut">Chunks per wallet</span><span className="font-mono text-fg">{steps}</span></div>
              <input type="range" min={1} max={20} value={steps} onChange={(e) => setSteps(+e.target.value)} disabled={!!run} aria-label="chunks" className="w-full accent-[var(--acc)]" />
            </div>
            <label className="flex items-center gap-2 text-mut">
              <input type="checkbox" checked={randomize} onChange={(e) => setRandomize(e.target.checked)} disabled={!!run} />
              Vary chunk sizes and timing
            </label>
            <p className="text-[10px] leading-snug text-mut">{legsCount} trade{legsCount === 1 ? "" : "s"}, one about every {fmtSecs(every)}. Runs in this tab, so keep it open. You can stop at any time.</p>
          </div>
        )}
      </div>

      {batchInfo && (
        <div className="space-y-2">
          <div className="h-2 overflow-hidden rounded-full bg-white/[0.06]">
            <div className={`h-full ${isSell ? "bg-down" : "bg-up"} transition-[width]`} style={{ width: `${(100 * (batchInfo.k - (batchInfo.nextAt ? 1 : 0.5))) / Math.max(1, batchInfo.of)}%` }} />
          </div>
          <div className="flex justify-between text-[11px] text-mut">
            <span>Batch {batchInfo.k}/{batchInfo.of}</span>
            <span>{batchInfo.nextAt && batchInfo.nextAt > now ? `next in ${fmtSecs(batchInfo.nextAt - now)}` : "trading…"}</span>
          </div>
          <button onClick={() => { batchStop.current = true; }} className="btn-ghost w-full !min-h-9 text-[13px]">Stop after this batch</button>
        </div>
      )}
      {run ? (
        <div className="space-y-2">
          <div className="h-2 overflow-hidden rounded-full bg-white/[0.06]">
            <div className={`h-full ${isSell ? "bg-down" : "bg-up"} transition-[width]`} style={{ width: `${(100 * (run.done + run.failed)) / Math.max(1, run.total)}%` }} />
          </div>
          <div className="flex justify-between text-[11px] text-mut">
            <span>{run.done + run.failed}/{run.total} trades{run.failed ? ` · ${run.failed} failed` : ""}</span>
            <span>{run.nextAt && run.nextAt > now ? `next in ${fmtSecs(run.nextAt - now)}` : "trading…"}</span>
          </div>
          <div className="flex justify-between text-[11px]"><span className="text-mut">{isSell ? "Sold" : "Spent"}</span><span className="font-mono text-fg">{isSell ? `${fmtTokN(run.moved)} $${p.symbol}` : `${fmtUsdc(run.moved)} ${Q}`}</span></div>
          <button onClick={() => { stopRef.current = true; }} className="btn-ghost w-full !min-h-9 text-[13px]">Stop</button>
        </div>
      ) : (
        <button onClick={execute} disabled={(p.busy && !(mode === "bulk" && bulkOn.current)) || !active}
          onPointerEnter={warmRun} onPointerDown={warmRun} onFocus={warmRun}
          className={`btn w-full !min-h-11 text-[14px] font-semibold disabled:opacity-40 ${isSell ? "bg-down text-white hover:brightness-110" : "btn-primary"}`}>
          {mode === "bulk" && bulkOn.current ? `Landing… tap to queue another${queued ? ` · ${queued} queued` : ""}` : p.busy ? "Working…" : mode === "bulk"
            ? `${isSell ? "Sell" : "Buy"} ${sizeText} · ${active} wallet${active === 1 ? "" : "s"}${batches > 1 ? ` in ~${batches} batches` : " at once"}`
            : `Start slow ${side} · ${fmtDur(minutes)}`}
        </button>
      )}
      {p.footer}
    </div>
  );
}

function NumIn({ v, set, label, decimal }: { v: string; set: (v: string) => void; label: string; decimal?: boolean }) {
  return <input value={v} onChange={(e) => set(e.target.value.replace(decimal ? /[^\d.]/g : /\D/g, ""))} inputMode={decimal ? "decimal" : "numeric"} aria-label={label}
    className="w-12 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />;
}
function Chip({ on, onClick, disabled, grow, children }: { on: boolean; onClick: () => void; disabled?: boolean; grow?: boolean; children: React.ReactNode }) {
  return (
    <button onClick={onClick} disabled={disabled}
      className={`${grow ? "flex-1" : ""} rounded-lg px-2.5 py-1 text-[11px] disabled:opacity-40 ${on ? "bg-acc/20 text-acc" : "border border-white/10 text-mut hover:text-fg"}`}>{children}</button>
  );
}
function ModeBtn({ on, onClick, disabled, title, sub }: { on: boolean; onClick: () => void; disabled?: boolean; title: string; sub: string }) {
  return (
    <button onClick={onClick} disabled={disabled} className={`rounded-lg px-2 py-1.5 text-left ${on ? "bg-acc/15" : "hover:bg-white/[0.03]"}`}>
      <div className={`text-[13px] font-semibold ${on ? "text-acc" : "text-fg"}`}>{title}</div>
      <div className="text-[10px] text-mut">{sub}</div>
    </button>
  );
}
function Row({ k, v }: { k: string; v: string }) {
  return <div className="flex justify-between"><span className="text-mut">{k}</span><span className="font-mono text-fg">{v}</span></div>;
}
