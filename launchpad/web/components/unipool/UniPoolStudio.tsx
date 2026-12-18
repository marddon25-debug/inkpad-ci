"use client";
// /unipool: UniPad's own v4 pools (fees the owner and the platform set, from zero) and their shared, self-running
// order books. Anyone: trade the best of book + pool, provide to the book or the pool. Pool owner / admin: fees and
// the book's shape, with a live preview. Until UniPool is live on mainnet the page shows the read-only Arc TESTNET
// pool and book the contracts were proven on. Every write is signed by the user's own wallet (lib/client/unipool.ts).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { formatUnits, getAddress, isAddress, parseUnits, type Address } from "viem";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { TokenAvatar } from "@/components/TokenAvatar";
import { EmptyState, InfoTip, Skeleton } from "@/components/ui";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { withBase } from "@/lib/basePath";
import { fmtCompact, fmtPct, fmtUsd, fmtWei, shortAddr, unitsToInput } from "@/lib/format";
import { BOOK_PRESETS, feeBreakdown, pairedQuote, pairedToken, previewLadder, priceFromSqrt, sqrtPriceForPrice, type BookSide } from "@/lib/unipool/math";
import { autoSlippageBps } from "@/lib/fastRouter/route";
import {
  PREVIEW, addLiquidity, claimFees, createBook, createUniPool, depositBook, mainnetLive, quoteBest, readBalances, readLadder, readUniPool,
  setBookFees, setBookShape, setPlatformBps, setPoolFees, tradeBest, withdrawBook, type BestQuote, type UniPoolState, type UniSource,
} from "@/lib/client/unipool";

type Run = (label: string, fn: () => Promise<unknown>) => Promise<void>;
type Ladder = { prices: bigint[]; remaining: bigint[] } | null;
const pctOfBps = (bps: number, dp = 2) => fmtPct(bps / 100, { dp });
const num = (v: string) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// ───────────────────────── small UI parts ─────────────────────────

function Seg<T extends string>({ value, options, onChange, size = "md" }: { value: T; options: { v: T; label: string }[]; onChange: (v: T) => void; size?: "sm" | "md" }) {
  return (
    <div role="tablist" className="inline-grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-white/[0.04] p-1">
      {options.map((o) => (
        <button key={o.v} type="button" role="tab" aria-selected={value === o.v} onClick={() => onChange(o.v)}
          className={`rounded-lg font-semibold transition ${size === "sm" ? "px-2 py-1 text-[11px]" : "px-3 py-1.5 text-[13px]"} ${value === o.v ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function PctInput({ label, value, onChange, hint, suffix = "%" }: { label: string; value: string; onChange: (v: string) => void; hint?: string; suffix?: string }) {
  return (
    <label className="block text-[11px] text-mut">
      <span className="flex items-center gap-1">{label}{hint && <InfoTip text={hint} />}</span>
      <span className="mt-1 flex items-center rounded-xl border border-white/[0.08] bg-black/20 px-2.5 focus-within:border-acc/50">
        <input className="w-full !border-0 !bg-transparent !px-0 py-2 !shadow-none font-mono text-[13px] text-fg shadow-none outline-none ring-0 focus:outline-none focus:ring-0" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
        <span className="text-mut">{suffix}</span>
      </span>
    </label>
  );
}

function StatTile({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2">
      <div className="text-[11px] text-mut">{label}</div>
      <div className="font-mono text-[15px] font-semibold text-fg">{value}</div>
      {sub && <div className="text-[11px] text-mut">{sub}</div>}
    </div>
  );
}

// ───────────────────────── page ─────────────────────────

export function UniPoolStudio() {
  const { address } = useAccount();
  const toast = useToast();
  const [live, setLive] = useState<boolean | null>(null);
  const [source, setSource] = useState<UniSource>("preview");
  const [tokenIn, setTokenIn] = useState("");
  const [st, setSt] = useState<UniPoolState | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [tick, setTick] = useState(0);

  // Mainnet once UniPool is registered there; the live testnet preview until then.
  useEffect(() => {
    mainnetLive().then((ok) => { setLive(ok); setSource(ok ? "mainnet" : "preview"); }).catch(() => setLive(false));
  }, []);
  // the preview opens on its example token; leaving it clears that (it is a testnet address, not a mainnet token)
  useEffect(() => {
    if (source === "preview") setTokenIn(PREVIEW.token);
    else setTokenIn((t) => (t.trim().toLowerCase() === PREVIEW.token.toLowerCase() ? "" : t));
  }, [source]);
  // starting points on mainnet: UniPad's own Arc tokens
  const [picks, setPicks] = useState<{ address: string; symbol: string; logo?: string }[]>([]);
  useEffect(() => {
    if (source !== "mainnet") return;
    fetch(withBase("/api/tokens?chain=arc-mainnet"), { cache: "no-store" }).then((r) => r.json())
      .then((d) => setPicks(((d?.tokens ?? []) as { address: string; symbol: string; logo?: string; mcapUsd?: number }[])
        .sort((a, b) => (b.mcapUsd ?? 0) - (a.mcapUsd ?? 0)).slice(0, 8)))
      .catch(() => {});
  }, [source]);

  const token = isAddress(tokenIn.trim()) ? getAddress(tokenIn.trim()) : null;
  useEffect(() => {
    if (!token || live === null) { setSt(null); return; }
    let dead = false;
    setErr("");
    setLoading(true);
    readUniPool(token, address, source)
      .then((s) => { if (!dead) setSt(s); })
      .catch((e) => { if (!dead) { setSt(null); setErr(e?.shortMessage ?? e?.message ?? String(e)); } })
      .finally(() => { if (!dead) setLoading(false); });
    return () => { dead = true; };
  }, [token, address, source, live, tick]);
  // the book and the price move: refresh every 12 s while the page is open
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 12_000); return () => clearInterval(t); }, []);

  const run: Run = useCallback(async (label, fn) => {
    setBusy(label);
    try {
      await fn();
      toast({ kind: "ok", text: `${label}: done` });
      setTick((t) => t + 1);
    } catch (e) {
      toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  }, [toast]);

  const isOwner = !!(st?.cfg && address && getAddress(address) === getAddress(st.cfg.owner));
  const isAdmin = !!(st?.admin && address && getAddress(address) === getAddress(st.admin));
  const price = st?.spotSqrt ? priceFromSqrt(st.spotSqrt, st.tokenDecimals, 6, st.tokenIsC0) : null;
  const preview = source === "preview";

  return (
    <div className="mx-auto max-w-6xl space-y-5 px-4 py-6">
      {/* hero */}
      <header className="glass relative overflow-hidden p-5 sm:p-6">
        <div className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-acc/10 blur-3xl" />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl space-y-2">
            <h1 className="font-display text-3xl font-bold tracking-tight">UniPool</h1>
            <p className="text-[14px] leading-relaxed text-mut">
              Your own pool and fees, plus an order book.
            </p>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {["Fees from 0%", "Shared order book, no bots", "Book + pool in one trade", "LP position NFT you own"].map((t, i) => (
                <span key={t} className={`rounded-full border px-2.5 py-1 text-[12px] ${i === 0 ? "border-up/30 bg-up/10 text-up" : "border-white/[0.08] bg-white/[0.04] text-fg/80"}`}>{t}</span>
              ))}
            </div>
          </div>
          <Seg<UniSource> value={source} onChange={setSource} options={[{ v: "mainnet", label: live ? "Mainnet" : "Mainnet · soon" }, { v: "preview", label: "Live preview" }]} />
        </div>
      </header>

      {preview && (
        <p className="rounded-xl border border-acc/30 bg-acc/[0.06] px-3 py-2 text-[12px] text-acc">
          You are viewing the real pool and order book on Arc testnet, live and read-only. Trading opens on mainnet once UniPool is deployed.
        </p>
      )}
      {source === "mainnet" && live === false && (
        <EmptyState title="UniPool is not live on mainnet yet" hint="The owner deploys it from /owner. Until then, explore the live testnet pool and book." action={<button type="button" className="btn-primary" onClick={() => setSource("preview")}>Open the live preview</button>} />
      )}

      {/* token bar */}
      {(preview || live) && (
        <div className="glass flex flex-wrap items-center gap-3 p-3">
          {st ? <TokenAvatar address={st.tokenIsC0 ? st.key.currency0 : st.key.currency1} symbol={st.tokenSymbol} size={36} /> : <div className="h-9 w-9 rounded-full bg-white/[0.06]" />}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 font-display text-lg font-bold">{st ? `${st.tokenSymbol} / USDC` : "Pick a token"}{st?.exists && <span className="rounded-full border border-up/30 bg-up/10 px-2 py-0.5 text-[11px] font-normal text-up">UniPool</span>}</div>
            <input aria-label="Token address" className="min-h-9 w-full !border-0 !bg-transparent !p-0 !shadow-none font-mono text-[12px] text-mut shadow-none outline-none ring-0 placeholder:text-mut/60 focus:outline-none focus:ring-0" placeholder="Paste a token address (paired with USDC)" value={tokenIn} onChange={(e) => setTokenIn(e.target.value)} readOnly={preview} />
          </div>
          {!address && !preview && <ConnectWallet />}
        </div>
      )}
      {!preview && live && !token && picks.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12px] text-mut">UniPad tokens:</span>
          {picks.map((p) => (
            <button key={p.address} type="button" onClick={() => setTokenIn(p.address)} className="flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[12px] hover:border-acc/50">
              <TokenAvatar address={p.address} symbol={p.symbol} src={p.logo} size={16} />{p.symbol}
            </button>
          ))}
        </div>
      )}
      {err && <p className="text-[12px] text-down">{err}</p>}
      {loading && !st && <div className="grid gap-3 sm:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-16" />)}</div>}

      {st && !st.exists && !preview && <CreatePool st={st} me={address} busy={busy} run={run} />}
      {st?.exists && st.cfg && (
        <>
          <Stats st={st} price={price} />
          <div className="grid gap-5 lg:grid-cols-[1.05fr_1fr]">
            <Trade st={st} price={price} me={address} busy={busy} run={run} />
            <BookView st={st} price={price} tick={tick} />
          </div>
          <Provide st={st} price={price} busy={busy} run={run} />
          {(isOwner || isAdmin || preview) && <Manage st={st} price={price} isAdmin={isAdmin} busy={busy} run={run} />}
        </>
      )}
    </div>
  );
}

// ───────────────────────── stats ─────────────────────────

function Stats({ st, price }: { st: UniPoolState; price: number | null }) {
  const c = st.cfg!;
  const lpNow = st.lpFeeNow ?? c.lpFeePips;
  const total = feeBreakdown(100, lpNow, c.platformBps, c.ownerBps).totalPct;
  const b = st.bookInfo;
  const depth = b && price ? Number(formatUnits(b.quoteBal, 6)) + Number(formatUnits(b.tokenBal, st.tokenDecimals)) * price : null;
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <StatTile label="Price" value={price === null ? "-" : fmtUsd(price)} />
      <StatTile label="Total trading fee" value={fmtPct(total, { dp: 2 })} sub={`vs 0.30% on Uniswap's common tier`} />
      <StatTile label="LP fee now" value={fmtPct(lpNow / 10_000, { dp: 2 })} sub={c.volBoostBps ? "rises with volatility" : "fixed"} />
      <StatTile label="Order book" value={depth === null ? "None yet" : fmtUsd(depth)} sub={b ? `${pctOfBps(b.fees.takerFeeBps)} taker fee` : "anyone can open one"} />
    </div>
  );
}

// ───────────────────────── trade ─────────────────────────

function Trade({ st, price, me, busy, run }: { st: UniPoolState; price: number | null; me?: Address; busy: string; run: Run }) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [q, setQ] = useState<BestQuote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [bal, setBal] = useState<{ token: bigint; usdc: bigint } | null>(null);
  const [open, setOpen] = useState(false);
  const inDec = side === "buy" ? 6 : st.tokenDecimals;
  const outDec = side === "buy" ? st.tokenDecimals : 6;
  const inSym = side === "buy" ? "USDC" : st.tokenSymbol;
  const outSym = side === "buy" ? st.tokenSymbol : "USDC";
  const raw = (() => { try { return amt.trim() ? parseUnits(amt.trim(), inDec) : 0n; } catch { return 0n; } })();
  const have = bal ? (side === "buy" ? bal.usdc : bal.token) : null;

  useEffect(() => { readBalances(st, me).then(setBal).catch(() => setBal(null)); }, [st, me]);
  useEffect(() => {
    setQ(null);
    if (raw <= 0n) return;
    let dead = false;
    setQuoting(true);
    const t = setTimeout(() => {
      quoteBest(st, side === "buy", raw).then((x) => { if (!dead) setQ(x); }).catch(() => {}).finally(() => { if (!dead) setQuoting(false); });
    }, 250);
    return () => { dead = true; clearTimeout(t); setQuoting(false); };
  }, [st, side, raw]);

  const gainPct = q && q.poolOnly > 0n && q.out > q.poolOnly ? Number(((q.out - q.poolOnly) * 1_000_000n) / q.poolOnly) / 10_000 : 0;
  const spent = Number(formatUnits(raw, inDec));
  const got = q ? Number(formatUnits(q.out, outDec)) : 0;
  const execPrice = q && got > 0 ? (side === "buy" ? spent / got : got / spent) : null;
  const impact = execPrice && price ? Math.abs(execPrice / price - 1) * 100 : null;
  const slip = autoSlippageBps(impact === null ? 50 : impact * 100);
  const over = have !== null && raw > have;
  const label = !me && st.source !== "preview" ? "Connect a wallet" : raw <= 0n ? "Enter an amount" : over ? `Not enough ${inSym}` : quoting && !q ? "Finding the best route…" : side === "buy" ? `Buy ${st.tokenSymbol}` : `Sell ${st.tokenSymbol}`;

  return (
    <section className="glass space-y-3 p-4 sm:p-5">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-lg font-bold">Trade</h2>
        <Seg value={side} onChange={(v) => { setSide(v); setAmt(""); }} options={[{ v: "buy", label: "Buy" }, { v: "sell", label: "Sell" }]} />
      </div>
      <div className="rounded-2xl border border-white/[0.08] bg-black/25 p-3 transition focus-within:border-acc/50">
        <div className="flex justify-between text-[11px] text-mut"><span>You pay</span>{have !== null && <span>Balance {fmtWei(have, inDec)}</span>}</div>
        <div className="mt-1 flex items-center gap-2">
          <input aria-label={`${inSym} to pay`} className="w-full !border-0 !bg-transparent !p-0 !shadow-none font-mono text-2xl font-semibold text-fg shadow-none outline-none ring-0 placeholder:text-mut/50 focus:outline-none focus:ring-0" inputMode="decimal" placeholder="0.0" value={amt} onChange={(e) => setAmt(e.target.value)} />
          <span className="shrink-0 rounded-full bg-white/[0.06] px-2.5 py-1 text-[13px] font-semibold">{inSym}</span>
        </div>
        {have !== null && (
          <div className="mt-2 flex gap-1">
            {[25, 50, 100].map((p) => (
              <button key={p} type="button" className="btn-ghost btn-sm px-2 text-[11px]" onClick={() => setAmt(unitsToInput((have * BigInt(p)) / 100n, inDec))}>{p === 100 ? "Max" : `${p}%`}</button>
            ))}
          </div>
        )}
      </div>
      <div className="rounded-2xl border border-white/[0.08] bg-black/25 p-3">
        <div className="text-[11px] text-mut">You receive</div>
        <div className="mt-1 flex items-center gap-2">
          <div className="w-full truncate font-mono text-2xl font-semibold">{q ? fmtWei(q.out, outDec) : quoting ? <span className="text-mut">…</span> : <span className="text-mut/50">0.0</span>}</div>
          <span className="shrink-0 rounded-full bg-white/[0.06] px-2.5 py-1 text-[13px] font-semibold">{outSym}</span>
        </div>
      </div>
      {q && (
        <div className="space-y-2 rounded-2xl border border-white/[0.06] p-3 text-[12px]">
          <div className="flex items-center justify-between">
            <span className="text-mut">Route</span>
            <span className="font-semibold">{q.bookShareBps ? `${pctOfBps(q.bookShareBps, 0)} order book · ${pctOfBps(10_000 - q.bookShareBps, 0)} pool` : "Pool"}</span>
          </div>
          {q.bookShareBps > 0 && (
            <div className="flex h-1.5 overflow-hidden rounded-full bg-white/[0.08]" aria-hidden>
              <div className="h-full bg-acc" style={{ width: `${q.bookShareBps / 100}%` }} />
              <div className="h-full bg-white/30" style={{ width: `${100 - q.bookShareBps / 100}%` }} />
            </div>
          )}
          {gainPct > 0 && <div className="flex justify-between"><span className="text-mut">Better than the pool alone</span><span className="font-semibold text-up">+{fmtPct(gainPct, { dp: 2 })} more {outSym}</span></div>}
          <button type="button" className="flex w-full justify-between text-mut hover:text-fg" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            <span>Details</span><span>{open ? "Hide" : "Show"}</span>
          </button>
          {open && (
            <div className="space-y-1 border-t border-white/[0.06] pt-2">
              <div className="flex justify-between"><span className="text-mut">Price</span><span className="font-mono">{execPrice ? fmtUsd(execPrice) : "-"} per {st.tokenSymbol}</span></div>
              <div className="flex justify-between"><span className="text-mut">Price impact</span><span className={`font-mono ${impact !== null && impact > 3 ? "text-down" : ""}`}>{impact === null ? "-" : fmtPct(impact, { dp: 2 })}</span></div>
              <div className="flex justify-between"><span className="text-mut">Minimum received</span><span className="font-mono">{fmtWei((q.out * BigInt(10_000 - slip)) / 10_000n, outDec)} {outSym}</span></div>
              <div className="flex justify-between"><span className="text-mut">Slippage (auto)</span><span className="font-mono">{pctOfBps(slip)}</span></div>
              <div className="flex justify-between"><span className="text-mut">Pool only would give</span><span className="font-mono">{fmtWei(q.poolOnly, outDec)} {outSym}</span></div>
            </div>
          )}
        </div>
      )}
      <button type="button" className="btn-primary w-full py-3 text-[15px]" disabled={!q || !!busy || over || st.source === "preview"} onClick={() => q && run(side === "buy" ? "Buy" : "Sell", () => tradeBest(st, side === "buy", q, slip))}>
        {busy || (st.source === "preview" && q ? "Preview: trading opens on mainnet" : label)}
      </button>
    </section>
  );
}

// ───────────────────────── order book view ─────────────────────────

function BookView({ st, price, tick }: { st: UniPoolState; price: number | null; tick: number }) {
  const [lad, setLad] = useState<{ ask: Ladder; bid: Ladder }>({ ask: null, bid: null });
  useEffect(() => {
    let dead = false;
    Promise.all([readLadder(st, true), readLadder(st, false)]).then(([a, b]) => { if (!dead) setLad({ ask: a, bid: b }); }).catch(() => {});
    return () => { dead = true; };
  }, [st, tick]);
  const px = (x36: bigint) => (Number(x36) / 1e36) * 10 ** (st.tokenDecimals - 6);
  const rows = useMemo(() => {
    // sizes in TOKENS on both sides (bids hold quote: shown as the tokens it buys); depth bars are cumulative from the mid
    const asks = (lad.ask?.prices ?? []).map((p, i) => { const tok = Number(formatUnits(lad.ask!.remaining[i], st.tokenDecimals)); return { price: px(p), tok, usd: tok * px(p), cum: 0 }; });
    const bids = (lad.bid?.prices ?? []).map((p, i) => { const usd = Number(formatUnits(lad.bid!.remaining[i], 6)); return { price: px(p), tok: px(p) > 0 ? usd / px(p) : 0, usd, cum: 0 }; });
    let c = 0; for (const r of asks) { c += r.usd; r.cum = c; }
    c = 0; for (const r of bids) { c += r.usd; r.cum = c; }
    return { asks: asks.reverse(), bids };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lad, st.tokenDecimals]);
  const maxUsd = Math.max(1e-12, ...rows.asks.map((r) => r.cum), ...rows.bids.map((r) => r.cum));
  const bestAsk = rows.asks.length ? rows.asks[rows.asks.length - 1].price : null;
  const bestBid = rows.bids.length ? rows.bids[0].price : null;
  const spread = bestAsk && bestBid ? ((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 100 : null;

  if (!st.book) return <section className="glass p-5"><EmptyState title="Order books open soon" hint="The owner deploys UniBook from /owner." /></section>;
  if (!st.bookInfo) return <section className="glass p-5"><EmptyState title="No order book on this pool yet" hint="The pool owner opens one with a shape preset; then anyone can supply it." /></section>;
  const Row = ({ r, ask }: { r: (typeof rows.asks)[number]; ask: boolean }) => (
    <div className="relative grid grid-cols-3 px-2 py-[3px] font-mono text-[12px]">
      <div className={`absolute inset-y-0 right-0 ${ask ? "bg-down/15" : "bg-up/15"}`} style={{ width: `${(r.cum / maxUsd) * 100}%` }} />
      <span className={`relative ${ask ? "text-down" : "text-up"}`}>{r.price.toPrecision(5)}</span>
      <span className="relative text-right text-fg/80">{fmtCompact(r.tok)}</span>
      <span className="relative text-right text-mut">{fmtUsd(r.usd)}</span>
    </div>
  );
  return (
    <section className="glass space-y-2 p-4 sm:p-5">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-lg font-bold">Order book {st.bookInfo.paused && <span className="chip chip-warn ml-1 text-[10px]">paused</span>}</h2>
        <span className="text-[11px] text-mut">laid out by the contract · refreshes live</span>
      </div>
      <div className="grid grid-cols-3 px-2 text-[11px] text-mut"><span>Price (USDC)</span><span className="text-right">Size ({st.tokenSymbol})</span><span className="text-right">Value</span></div>
      <div className="overflow-hidden rounded-xl bg-black/20">
        {rows.asks.length ? rows.asks.map((r, i) => <Row key={`a${i}`} r={r} ask />) : <div className="px-2 py-2 text-[12px] text-mut">No asks</div>}
        <div className="flex items-center justify-between border-y border-white/[0.06] bg-white/[0.03] px-2 py-1.5 text-[12px]">
          <span className="font-mono font-semibold">{price === null ? "-" : price.toPrecision(5)}</span>
          <span className="text-mut">pool price{spread !== null ? ` · spread ${fmtPct(spread, { dp: 2 })}` : ""}</span>
        </div>
        {rows.bids.length ? rows.bids.map((r, i) => <Row key={`b${i}`} r={r} ask={false} />) : <div className="px-2 py-2 text-[12px] text-mut">No bids</div>}
      </div>
      <p className="text-[11px] leading-relaxed text-mut">Sells sit above the higher of the block&apos;s opening price and the live price, buys below the lower, so a swap earlier in the same block cannot move them in an attacker&apos;s favour. Each block lays a fresh ladder.</p>
    </section>
  );
}

// ───────────────────────── provide: book deposit / pool liquidity ─────────────────────────

function Provide({ st, price, busy, run }: { st: UniPoolState; price: number | null; busy: string; run: Run }) {
  const [tab, setTab] = useState<"book" | "pool">(st.bookInfo ? "book" : "pool");
  const [t, setT] = useState("");
  const [u, setU] = useState("");
  const b = st.bookInfo;
  const readOnly = st.source === "preview";
  // the pool takes both sides at the price: fill the other one in
  const onT = (v: string) => { setT(v); if (tab === "pool" && price) setU(v ? String(+pairedQuote(num(v), price).toPrecision(8)) : ""); };
  const onU = (v: string) => { setU(v); if (tab === "pool" && price) setT(v ? String(+pairedToken(num(v), price).toPrecision(8)) : ""); };
  const share = b && b.totalShares ? Number((b.myShares * 10_000n) / b.totalShares) / 100 : 0;
  const tAmt = (() => { try { return t ? parseUnits(t, st.tokenDecimals) : 0n; } catch { return -1n; } })();
  const uAmt = (() => { try { return u ? parseUnits(u, 6) : 0n; } catch { return -1n; } })();
  const bad = tAmt < 0n || uAmt < 0n;
  return (
    <section className="glass space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-bold">Provide</h2>
        <Seg value={tab} onChange={(v) => { setTab(v); setT(""); setU(""); }} options={[{ v: "book", label: "Order book" }, { v: "pool", label: "Pool liquidity" }]} />
      </div>
      {tab === "book" ? (
        b ? (
          <>
            <p className="text-[12px] leading-relaxed text-mut">Deposit {st.tokenSymbol}, USDC or both. You own a share of the book: it earns the spread on every fill plus the depositors&apos; part of the taker fee. Withdraw your share of both any time.</p>
            <div className="grid grid-cols-3 gap-2">
              <StatTile label="Book holds" value={fmtUsd(price ? Number(formatUnits(b.quoteBal, 6)) + Number(formatUnits(b.tokenBal, st.tokenDecimals)) * price : null)} sub={`${fmtCompact(Number(formatUnits(b.tokenBal, st.tokenDecimals)))} ${st.tokenSymbol} + ${fmtCompact(Number(formatUnits(b.quoteBal, 6)))} USDC`} />
              <StatTile label="Your share" value={share ? fmtPct(share, { dp: 2 }) : "-"} />
              <StatTile label="Taker fee" value={pctOfBps(b.fees.takerFeeBps)} sub={`${pctOfBps(10_000 - b.fees.platformCutBps - b.fees.ownerCutBps, 0)} of it to depositors`} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <PctInput label={st.tokenSymbol} value={t} onChange={setT} suffix={st.tokenSymbol} />
              <PctInput label="USDC" value={u} onChange={setU} suffix="USDC" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className="btn-primary" disabled={readOnly || !!busy || bad || (!tAmt && !uAmt)} onClick={() => run("Deposit", () => depositBook(st, tAmt, uAmt))}>{readOnly ? "Preview only" : "Deposit"}</button>
              <button type="button" className="btn-ghost" disabled={readOnly || !!busy || !b.myShares} onClick={() => run("Withdraw", () => withdrawBook(st, b.myShares))}>Withdraw my share</button>
            </div>
          </>
        ) : <EmptyState title="No order book yet" hint="The pool owner opens it below with a shape preset." />
      ) : (
        <>
          <p className="text-[12px] leading-relaxed text-mut">Full range, through Uniswap&apos;s own v4 PositionManager: you get a standard v4 position NFT that earns this pool&apos;s LP fee and can be withdrawn anywhere. Type either side; the other fills at the pool price.</p>
          <div className="grid grid-cols-2 gap-2">
            <PctInput label={st.tokenSymbol} value={t} onChange={onT} suffix={st.tokenSymbol} />
            <PctInput label="USDC" value={u} onChange={onU} suffix="USDC" />
          </div>
          <button type="button" className="btn-primary w-full" disabled={readOnly || !!busy || bad || !tAmt || !uAmt} onClick={() => run("Add liquidity", () => addLiquidity(st, tAmt, uAmt))}>{readOnly ? "Preview only" : "Add liquidity"}</button>
        </>
      )}
    </section>
  );
}

// ───────────────────────── manage (pool owner / admin) ─────────────────────────

function Manage({ st, price, isAdmin, busy, run }: { st: UniPoolState; price: number | null; isAdmin: boolean; busy: string; run: Run }) {
  const [tab, setTab] = useState<"book" | "fees">("book");
  return (
    <section className="glass space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-bold">{st.source === "preview" ? "Owner tools" : "Manage"} <span className="text-[12px] font-normal text-mut">{st.source === "preview" ? "what a pool owner controls · read-only preview" : `${isAdmin ? "admin" : "pool owner"} · changes apply instantly`}</span></h2>
        <Seg value={tab} onChange={setTab} options={[{ v: "book", label: "Book shape" }, { v: "fees", label: "Fees" }]} />
      </div>
      {tab === "book" ? <ShapeEditor st={st} price={price} isAdmin={isAdmin} busy={busy} run={run} /> : <FeeEditor st={st} isAdmin={isAdmin} busy={busy} run={run} />}
    </section>
  );
}

function SideEditor({ title, s, set }: { title: string; s: BookSide; set: (s: BookSide) => void }) {
  const n = (v: string) => Math.max(0, Math.round(num(v) * 100));
  return (
    <div className="space-y-2 rounded-xl border border-white/[0.06] bg-black/15 p-3">
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-semibold">{title}</span>
        <Seg size="sm" value={String(s.curve) as "0" | "1" | "2"} onChange={(v) => set({ ...s, curve: Number(v) as 0 | 1 | 2 })} options={[{ v: "0", label: "Flat" }, { v: "1", label: "Grow" }, { v: "2", label: "Shrink" }]} />
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <PctInput label="Levels" suffix="" value={String(s.levels)} onChange={(v) => set({ ...s, levels: Math.min(24, Math.max(0, Math.round(num(v)))) })} hint="0 turns this side off; up to 24" />
        <PctInput label="First level" value={String(s.firstBps / 100)} onChange={(v) => set({ ...s, firstBps: n(v) })} hint="distance of the closest level from the price" />
        <PctInput label="Step" value={String(s.stepBps / 100)} onChange={(v) => set({ ...s, stepBps: n(v) })} hint="added for each further level" />
        <PctInput label="Deploy" value={String(s.deployBps / 100)} onChange={(v) => set({ ...s, deployBps: Math.min(10_000, n(v)) })} hint="share of this side's stock laid out per block" />
      </div>
    </div>
  );
}

function ShapeEditor({ st, price, isAdmin, busy, run }: { st: UniPoolState; price: number | null; isAdmin: boolean; busy: string; run: Run }) {
  const b = st.bookInfo;
  const [ask, setAsk] = useState<BookSide>(b?.ask ?? BOOK_PRESETS.maker.ask);
  const [bid, setBid] = useState<BookSide>(b?.bid ?? BOOK_PRESETS.maker.bid);
  const [fee, setFee] = useState(String((b?.fees.takerFeeBps ?? 10) / 100));
  const [ownCut, setOwnCut] = useState(String((b?.fees.ownerCutBps ?? 2500) / 100));
  const [platCut, setPlatCut] = useState(String((b?.fees.platformCutBps ?? 2500) / 100));
  // the live preview: the ladder this shape lays out at today's price and the book's stock (or a $1,000 example)
  const invTok = b && b.tokenBal ? Number(formatUnits(b.tokenBal, st.tokenDecimals)) : price ? 500 / price : 0;
  const invUsd = b && b.quoteBal ? Number(formatUnits(b.quoteBal, 6)) : 500;
  const asks = price ? previewLadder(ask, price, invTok, false) : [];
  const bids = price ? previewLadder(bid, price, invUsd, true) : [];
  const max = Math.max(1e-12, ...asks.map((l) => l.size * l.price), ...bids.map((l) => l.size));
  const bidBad = bid.levels > 0 && bid.firstBps + bid.stepBps * (bid.levels - 1) >= 10_000;
  const fees = { takerFeeBps: Math.round(num(fee) * 100), platformCutBps: Math.round(num(platCut) * 100), ownerCutBps: Math.round(num(ownCut) * 100) };
  const feeBad = fees.takerFeeBps > 1_000 || fees.platformCutBps + fees.ownerCutBps > 10_000;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {Object.entries(BOOK_PRESETS).map(([k, p]) => {
          const on = JSON.stringify(p.ask) === JSON.stringify(ask) && JSON.stringify(p.bid) === JSON.stringify(bid);
          return (
          <button key={k} type="button" aria-pressed={on} onClick={() => { setAsk(p.ask); setBid(p.bid); }}
            className={`rounded-xl border p-3 text-left transition hover:border-acc/50 ${on ? "border-acc/60 bg-acc/10" : "border-white/[0.08] bg-black/20"}`}>
            <div className="text-[13px] font-semibold">{p.label}</div>
            <div className="mt-0.5 text-[11px] leading-snug text-mut">{p.note}</div>
          </button>
          );
        })}
      </div>
      <div className="grid gap-3 lg:grid-cols-[1fr_300px]">
        <div className="space-y-2">
          <SideEditor title="Sells (asks)" s={ask} set={setAsk} />
          <SideEditor title="Buys (bids)" s={bid} set={setBid} />
          {bidBad && <p className="text-[12px] text-down">The deepest buy level would be at or below zero: lower the levels, first level or step.</p>}
        </div>
        <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3">
          <div className="mb-2 flex justify-between text-[11px] text-mut"><span>Preview</span><span>{b ? "this book's stock" : "with $1,000 of stock"}</span></div>
          <div className="space-y-[3px]">
            {[...asks].reverse().map((l, i) => (
              <div key={`a${i}`} className="flex items-center gap-2 font-mono text-[11px]"><span className="w-20 text-down">{l.price.toPrecision(4)}</span><span className="h-2 rounded-sm bg-down/40" style={{ width: `${((l.size * l.price) / max) * 100}%` }} /></div>
            ))}
            <div className="my-1 border-t border-dashed border-white/15 py-0.5 text-center font-mono text-[11px] text-mut">{price ? price.toPrecision(4) : "-"}</div>
            {bids.map((l, i) => (
              <div key={`b${i}`} className="flex items-center gap-2 font-mono text-[11px]"><span className="w-20 text-up">{l.price.toPrecision(4)}</span><span className="h-2 rounded-sm bg-up/40" style={{ width: `${(l.size / max) * 100}%` }} /></div>
            ))}
            {!asks.length && !bids.length && <p className="text-[12px] text-mut">Both sides are off.</p>}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <PctInput label="Taker fee" value={fee} onChange={setFee} hint="charged on what the taker receives; up to 10%" />
        <PctInput label="Owner cut of fee" value={ownCut} onChange={setOwnCut} />
        <PctInput label="Platform cut of fee" value={platCut} onChange={setPlatCut} hint={isAdmin ? "admin only" : "set by the admin; your value is ignored"} />
      </div>
      <p className="text-[11px] text-mut">The rest of the taker fee ({fmtPct(Math.max(0, 100 - num(ownCut) - num(platCut)), { dp: 0 })}) stays with the depositors. A new shape applies from the next block.</p>
      <button type="button" className="btn-primary w-full" disabled={!!busy || bidBad || feeBad || st.source === "preview"} onClick={() => run(b ? "Save the book" : "Open the book", async () => {
        if (!b) return createBook(st, ask, bid, fees);
        await setBookShape(st, ask, bid);
        return setBookFees(st, fees);
      })}>{b ? "Save shape and fees" : "Open the order book"}</button>
    </div>
  );
}

function FeeEditor({ st, isAdmin, busy, run }: { st: UniPoolState; isAdmin: boolean; busy: string; run: Run }) {
  const c = st.cfg!;
  const [lp, setLp] = useState(String(c.lpFeePips / 10_000));
  const [own, setOwn] = useState(String(c.ownerBps / 100));
  const [boost, setBoost] = useState(String(c.volBoostBps / 100));
  const [cap, setCap] = useState(String(c.volCapPips / 10_000));
  const [plat, setPlat] = useState(String(c.platformBps / 100));
  const lpPips = Math.round(num(lp) * 10_000), ownBps = Math.round(num(own) * 100), platBps = Math.round(num(plat) * 100);
  const f = feeBreakdown(100, lpPips, platBps, ownBps);
  const bad = lpPips > 100_000 || ownBps + platBps > 1_000 || lpPips + Math.round(num(cap) * 10_000) > 100_000;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <PctInput label="LP fee" value={lp} onChange={setLp} hint="to the pool's liquidity providers; 0 allowed, up to 10%" />
        <PctInput label="Owner share" value={own} onChange={setOwn} hint="to the pool owner; platform + owner up to 10%" />
        <PctInput label="Volatility boost" value={boost} onChange={setBoost} hint="LP fee rises by this % of the price move inside the block" />
        <PctInput label="Boost cap" value={cap} onChange={setCap} hint="the most the boost can add" />
      </div>
      {isAdmin && <div className="grid grid-cols-2 gap-2 sm:grid-cols-4"><PctInput label="Platform share (admin)" value={plat} onChange={setPlat} /></div>}
      <div className="rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
        <div className="text-mut">A $100 trade pays</div>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono">
          <span>LPs {fmtUsd(f.lp)}</span><span>owner {fmtUsd(f.owner)}</span><span>platform {fmtUsd(f.platform)}</span>
          <span className="font-semibold">= {fmtUsd(f.total)} ({fmtPct(f.totalPct, { dp: 2 })})</span>
        </div>
        <div className="mt-1 text-[11px] text-mut">Uniswap&apos;s common tier charges 0.30%. Traders are protected from a change landing just before their trade by their own minimum-received.</div>
      </div>
      {bad && <p className="text-[12px] text-down">Above the caps: LP fee (with boost) up to 10%, platform + owner up to 10%.</p>}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className="btn-primary" disabled={!!busy || bad || st.source === "preview"} onClick={() => run("Save fees", async () => {
          await setPoolFees(st, lpPips, ownBps, Math.round(num(boost) * 100), Math.round(num(cap) * 10_000));
          if (isAdmin && platBps !== c.platformBps) await setPlatformBps(st, platBps);
        })}>Save fees</button>
        <button type="button" className="btn-ghost" disabled={!!busy || st.source === "preview"} onClick={() => run("Claim fees", () => claimFees(st))}>Claim my fees</button>
      </div>
    </div>
  );
}

// ───────────────────────── create ─────────────────────────

function CreatePool({ st, me, busy, run }: { st: UniPoolState; me?: Address; busy: string; run: Run }) {
  const [price, setPrice] = useState("0.001");
  const [lp, setLp] = useState("0.20");
  const [own, setOwn] = useState("0.05");
  const f = feeBreakdown(100, Math.round(num(lp) * 10_000), 5, Math.round(num(own) * 100));
  let sqrt: bigint | null = null;
  try { sqrt = sqrtPriceForPrice(price, st.tokenDecimals, 6, st.tokenIsC0); } catch { sqrt = null; }
  return (
    <section className="glass space-y-4 p-5">
      <div>
        <h2 className="font-display text-lg font-bold">Create the {st.tokenSymbol}/USDC UniPool</h2>
        <p className="text-[12px] text-mut">You own the pool and can change every fee later.</p>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <PctInput label="Start price" value={price} onChange={setPrice} suffix="USDC" />
        <PctInput label="LP fee" value={lp} onChange={setLp} hint="0 allowed" />
        <PctInput label="Your share" value={own} onChange={setOwn} hint="0 allowed" />
      </div>
      <p className="text-[12px] text-mut">Traders will pay {fmtPct(f.totalPct, { dp: 2 })} in total (Uniswap&apos;s common tier: 0.30%).</p>
      <button type="button" className="btn-primary w-full py-3" disabled={!me || !!busy || !sqrt} onClick={() => sqrt && run("Create pool", () => createUniPool(st, sqrt!, Math.round(num(lp) * 10_000), Math.round(num(own) * 100), me!))}>
        {busy || (me ? "Create pool" : "Connect a wallet")}
      </button>
    </section>
  );
}
