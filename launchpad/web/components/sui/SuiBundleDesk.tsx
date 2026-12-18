"use client";
// The Sui wallet-bundle desk (/bundle?chain=sui[&token=<market id>]). Same job as the Arc dashboard:
// derive up to 100 burner wallets from ONE signature of the connected Sui wallet (nothing stored;
// reconnect + sign brings the same wallets back), fund + buy for all of them in ONE PTB the wallet
// signs, then manage every burner from one table: sell 25/50/75/Max, sweep SUI (and tokens) home.
// Burner txs are signed in the tab with their own Ed25519 keys and broadcast in parallel (16 at a time).
// Hovering Buy / Sell re-quotes and dry-runs the transaction(s) so the click signs at once.
//
// Money path: lib/client/suiWalletBundle.ts. Pure math: lib/sui/walletBundle.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSignPersonalMessage } from "@mysten/dapp-kit";
import { getChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { SuiConnectList, SuiWalletProviders, captureSigner, signAndExecute, useSuiSigner } from "@/components/move/SuiTrade";
import { Spinner } from "@/components/move/shared";
import {
  explainSuiError, formatSuiAmount, parseSuiAmount, suiAppFeeBps, suiId, suiLaunchpadConfig, suiMarket, suiTradeContext,
  type SuiLaunchpadConfig, type SuiTradeContext,
} from "@/lib/move/suiLaunchpad";
import { dropOptimisticTx, kickTrades, postOptimisticTrades, type OptimisticTrade } from "@/lib/client/liveTrades";
import { freshPrepared, suiOptimisticRow, type Prepared } from "@/lib/sui/fastTrade";
import {
  SUI_BURNER_GAS, SUI_DESK_MAX_WALLETS, bulkFills, cachedSuiBundleSeed, clearSuiBundleSeed, deriveSuiBundleWallets, getSuiBundleSeed,
  parallelSellMins, planSuiFundBuy, prepareBurnerSell, prepareBurnerSweep, prepareFundBuy, prepareFundOnly, prepareMany,
  readBurnerBalances, runBurnerJobs, sellAmountFor, sizeEqual, sizeManual, sizeRandom, suiPnl, tokenValue,
  type BurnerBalance, type BurnerJob, type FundBuyPrepared, type SuiBurner, type SuiSizing,
} from "@/lib/client/suiWalletBundle";

const cfg = getChain("sui");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const SUI = (v: bigint, f = 4) => formatSuiAmount(v, 9, f);

// Net invested per burner (funded - withdrawn), public numbers only, in localStorage.
const ckey = (m: string, w: string) => `unipad:sui-bundle-cost:${m}:${w}`;
const readCost = (m: string, w: string) => { try { return BigInt(localStorage.getItem(ckey(m, w)) ?? "0"); } catch { return 0n; } };
const addCost = (m: string, w: string, d: bigint) => { try { localStorage.setItem(ckey(m, w), (readCost(m, w) + d).toString()); } catch { /* private window */ } };
const setCost = (m: string, w: string, v: bigint) => { try { localStorage.setItem(ckey(m, w), v.toString()); } catch { /* private window */ } };

type MarketInfo = { id: string; coinType: string; symbol: string };
type RowState = { state: "sending" | "done" | "failed"; info?: string };
type SellPrep = { ctx: SuiTradeContext; jobs: BurnerJob[]; expected: Map<string, { tokens: bigint; out: bigint; fee: bigint }> };

export default function SuiBundleDesk({ initialMarket }: { initialMarket?: string }) {
  const lp = useMemo(() => suiLaunchpadConfig(cfg.move), []);
  if (!lp) return <p className="py-16 text-center text-sm text-warn">The Sui launchpad is not configured.</p>;
  return (
    <SuiWalletProviders lp={lp}>
      <Desk lp={lp} initialMarket={initialMarket} />
    </SuiWalletProviders>
  );
}

function Desk({ lp, initialMarket }: { lp: SuiLaunchpadConfig; initialMarket?: string }) {
  const toast = useToast();
  const signer = useSuiSigner(lp);
  const { account, wrongNetwork } = signer;
  const owner = account?.address ?? "";
  const { mutateAsync: signPersonalMessage } = useSignPersonalMessage();

  // ── market ──
  const [input, setInput] = useState(initialMarket ?? "");
  const [market, setMarket] = useState<MarketInfo | null>(null);
  const [marketErr, setMarketErr] = useState<string | null>(null);
  const load = useCallback(async (raw: string) => {
    const id = suiId(raw.trim());
    if (!id) { setMarketErr("Paste a Sui market object id (0x…64 hex)."); return; }
    setMarketErr(null);
    try {
      const v = await suiMarket(lp, id);
      setMarket({ id: suiId(v.market)!, coinType: v.coinType, symbol: v.symbol });
    } catch (e) { setMarket(null); setMarketErr(explainSuiError(e)); }
  }, [lp]);
  useEffect(() => { if (initialMarket) void load(initialMarket); }, [initialMarket, load]);

  // ── burners (derived from the signature; memory only) ──
  const [seed, setSeed] = useState<Uint8Array | null>(null);
  useEffect(() => { setSeed(cachedSuiBundleSeed(owner)); }, [owner]);
  const [count, setCount] = useState(20);
  const burners: SuiBurner[] = useMemo(() => (seed && market ? deriveSuiBundleWallets(seed, market.id, count) : []), [seed, market, count]);
  async function unlock() {
    try {
      const s = await getSuiBundleSeed(owner, (message) => signPersonalMessage({ message }));
      setSeed(s);
    } catch (e) { toast({ kind: "err", text: explainSuiError(e) }); }
  }

  // ── balances + market state, every 8 s ──
  const [bal, setBal] = useState<Map<string, BurnerBalance>>(new Map());
  const [ctx, setCtx] = useState<SuiTradeContext | null>(null);
  const [tick, setTick] = useState(0);
  const busyRef = useRef(false);
  useEffect(() => {
    if (!market) return;
    let live = true;
    const read = () => {
      if (busyRef.current) return;
      suiTradeContext(lp, market.id, market.coinType).then((c) => { if (live) setCtx(c); }, () => undefined);
      if (burners.length) readBurnerBalances(lp, burners.map((b) => b.address), market.coinType).then((m) => { if (live) setBal(m); }, () => undefined);
    };
    read();
    const id = setInterval(read, 8_000);
    return () => { live = false; clearInterval(id); };
  }, [lp, market, burners, tick]);

  // ── sizing ──
  const [mode, setMode] = useState<SuiSizing>("equal");
  const [totalText, setTotalText] = useState("1");
  const [manualText, setManualText] = useState("");
  const [rseed, setRseed] = useState(1);
  const [gasText, setGasText] = useState("0.01");
  const [fundOnly, setFundOnly] = useState(false);
  const [slip, setSlip] = useState(200);
  const gasEach = parseSuiAmount(gasText, 9) ?? SUI_BURNER_GAS;
  const total = parseSuiAmount(totalText, 9) ?? 0n;
  const payments: bigint[] = useMemo(() => {
    const n = burners.length;
    if (mode === "manual") return sizeManual(manualText.split(/[\n,]+/).filter((l) => l.trim()).slice(0, n)).map((v) => v ?? 0n);
    return mode === "random" ? sizeRandom(total, n, rseed) : sizeEqual(total, n);
  }, [mode, manualText, total, rseed, burners.length]);
  const appBps = suiAppFeeBps(lp);
  const plan = useMemo(() => planSuiFundBuy({ payments, gasEach, appFeeBps: appBps || 30, appFeeInside: !!lp.appFeeEntry, feeBps: ctx?.market.feeBps ?? 100n, fundOnly }), [payments, gasEach, appBps, lp.appFeeEntry, ctx, fundOnly]);
  const sizeProblem = mode === "manual" && payments.length !== burners.length ? `Enter one amount per wallet (${payments.length}/${burners.length}).` : null;

  // ── per-row state ──
  const [rows, setRows] = useState<Map<string, RowState>>(new Map());
  const setRow = useCallback((a: string, s: RowState) => setRows((m) => new Map(m).set(a, s)), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const targets = useMemo(() => burners.filter((b) => !selected.size || selected.has(b.address)), [burners, selected]);

  // ── fund + buy: hover pre-simulation, then ONE wallet signature ──
  const buyKey = `${owner}|${market?.id}|${payments.join(",")}|${gasEach}|${slip}|${fundOnly}`;
  const buyPrep = useRef<Prepared<{ who: string; fb?: FundBuyPrepared; fo?: Awaited<ReturnType<typeof prepareFundOnly>> }> | null>(null);
  const buyWarming = useRef("");
  const buildBuy = useCallback(async (who: string) => {
    if (!market) throw new Error("Load a market first.");
    const addrs = burners.map((b) => b.address);
    if (fundOnly) return { who, fo: await prepareFundOnly(lp, who, addrs, payments.map((p) => p + gasEach)) };
    return { who, fb: await prepareFundBuy(lp, { market: market.id, coinType: market.coinType, sender: who, burners: addrs, payments, gasEach, slippageBps: slip }) };
  }, [lp, market, burners, payments, gasEach, slip, fundOnly]);
  function warmBuy() {
    if (busyRef.current || plan.problem || sizeProblem || !owner || !burners.length) return;
    if (freshPrepared(buyPrep.current, buyKey) || buyWarming.current === buyKey) return;
    const k = buyKey;
    buyWarming.current = k;
    buildBuy(owner).then((v) => { buyPrep.current = { key: k, at: Date.now(), value: v }; }, () => undefined).finally(() => { if (buyWarming.current === k) buyWarming.current = ""; });
  }
  async function fundBuy() {
    if (busyRef.current || !market || plan.problem || sizeProblem) return;
    busyRef.current = true; setBusy("buy");
    const token = market.id;
    let posted = "";
    try {
      const who = captureSigner(signer);
      const ready = freshPrepared(buyPrep.current, buyKey);
      const p = ready && ready.who === who.account.address ? ready : await buildBuy(who.account.address);
      buyPrep.current = null;
      const prepared = p.fb?.prepared ?? p.fo!.prepared;
      const executed = await signAndExecute(lp, signer, who, prepared, (done) => {
        if (p.fb) {
          const m = p.fb.ctx.market;
          const fills = bulkFills({ vN: m.vN, vT: m.vT }, m.feeBps, p.fb.quote.legs.map((l) => ({ recipient: l.recipient, tokensOut: l.tokensOut, spend: l.spend })));
          const opt = fills.map((f) => suiOptimisticRow(f.before, { side: "buy", suiIn: f.suiIn, fee: f.fee, tokens: f.tokens }, lp.decimals, lp.nativeDecimals, f.recipient, done.digest)).filter((r): r is OptimisticTrade => !!r);
          if (opt.length) { posted = done.digest; postOptimisticTrades(token, opt); }
        }
        kickTrades();
      });
      burners.forEach((b, i) => addCost(token, b.address, (payments[i] ?? 0n) + gasEach));
      toast({ kind: "ok", text: fundOnly ? `Funded ${burners.length} wallets` : `Bought ${market.symbol} in ${burners.length} wallets · ${executed.digest.slice(0, 8)}…` });
    } catch (e) {
      if (posted) dropOptimisticTx(token, posted);
      toast({ kind: "err", text: explainSuiError(e) });
    } finally {
      busyRef.current = false; setBusy(null); setTick((t) => t + 1); kickTrades();
    }
  }

  // ── sells: per-burner txs, worst-order minimums, hover pre-simulation ──
  const sellPrep = useRef<Prepared<SellPrep> | null>(null);
  const sellWarming = useRef("");
  const balKey = (list: SuiBurner[]) => list.map((b) => `${b.address}:${bal.get(b.address)?.tokens ?? 0n}`).join(",");
  const buildSell = useCallback(async (list: SuiBurner[], pct: number): Promise<SellPrep> => {
    if (!market) throw new Error("Load a market first.");
    const c = await suiTradeContext(lp, market.id, market.coinType);
    const held = list.map((b) => sellAmountFor(bal.get(b.address)?.tokens ?? 0n, pct));
    const go = list.map((b, i) => ({ b, amount: held[i] })).filter((x) => x.amount > 0n);
    if (!go.length) throw new Error("None of these wallets hold tokens.");
    const q = parallelSellMins(c.market, c.market.feeBps, go.map((x) => x.amount), slip, appBps);
    const expected = new Map(go.map((x, i) => [x.b.address, { tokens: x.amount, out: q.expected[i], fee: q.fee[i] }]));
    const jobs: BurnerJob[] = go.map((x, i) => ({ address: x.b.address, keypair: x.b.keypair, prepare: () => prepareBurnerSell(lp, c, x.b.address, x.amount, q.min[i], appBps) }));
    return { ctx: c, jobs, expected };
  }, [lp, market, bal, slip, appBps]);
  function warmSell(list: SuiBurner[], pct: number) {
    if (busyRef.current || !market) return;
    const k = `${pct}|${slip}|${balKey(list)}`;
    if (freshPrepared(sellPrep.current, k) || sellWarming.current === k) return;
    sellWarming.current = k;
    (async () => {
      const s = await buildSell(list, pct);
      const pre = await prepareMany(s.jobs);
      s.jobs.forEach((j, i) => { j.prepared = pre[i]; });
      sellPrep.current = { key: k, at: Date.now(), value: s };
    })().catch(() => undefined).finally(() => { if (sellWarming.current === k) sellWarming.current = ""; });
  }
  async function sell(list: SuiBurner[], pct: number) {
    if (busyRef.current || !market) return;
    busyRef.current = true; setBusy(`sell${pct}`);
    const token = market.id;
    try {
      const s = freshPrepared(sellPrep.current, `${pct}|${slip}|${balKey(list)}`) ?? (await buildSell(list, pct));
      sellPrep.current = null;
      const out = await runBurnerJobs(lp, s.jobs, {
        onState: (a, st, info) => setRow(a, { state: st, info }),
        onExecuted: (job, d) => {
          const e = s.expected.get(job.address);
          const row = e && suiOptimisticRow(s.ctx.market, { side: "sell", fee: e.fee, tokens: e.tokens, suiOut: e.out }, lp.decimals, lp.nativeDecimals, job.address, d.digest);
          if (row) postOptimisticTrades(token, [row]);
          kickTrades();
        },
      });
      const failed = out.filter((o) => !o.ok);
      for (const f of failed) if (!f.ok) setRow(f.address, { state: "failed", info: explainSuiError(f.error) });
      toast(failed.length ? { kind: "err", text: `${out.length - failed.length}/${out.length} sells landed; ${failed.length} failed (see the table).` } : { kind: "ok", text: `Sold from ${out.length} wallet${out.length === 1 ? "" : "s"}` });
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally {
      busyRef.current = false; setBusy(null); setTick((t) => t + 1); kickTrades();
    }
  }

  // ── sweep: every burner sends its SUI (and optionally tokens) home ──
  const [sweepTokens, setSweepTokens] = useState(false);
  async function sweep(list: SuiBurner[]) {
    if (busyRef.current || !market || !owner) return;
    busyRef.current = true; setBusy("sweep");
    try {
      const go = list.filter((b) => (bal.get(b.address)?.sui ?? 0n) > 2_000_000n);
      if (!go.length) throw new Error("No wallet holds enough SUI to send.");
      const before = new Map(go.map((b) => [b.address, bal.get(b.address)!]));
      const out = await runBurnerJobs(lp, go.map((b) => ({ address: b.address, keypair: b.keypair, prepare: () => prepareBurnerSweep(lp, b.address, owner, market.coinType, sweepTokens) })), { onState: (a, st, info) => setRow(a, { state: st, info }) });
      for (const o of out) {
        if (!o.ok) { setRow(o.address, { state: "failed", info: explainSuiError(o.error) }); continue; }
        if (sweepTokens) setCost(market.id, o.address, 0n);
        else addCost(market.id, o.address, -(before.get(o.address)?.sui ?? 0n));
      }
      const bad = out.filter((o) => !o.ok).length;
      toast(bad ? { kind: "err", text: `${out.length - bad}/${out.length} sweeps landed.` } : { kind: "ok", text: `Swept ${out.length} wallet${out.length === 1 ? "" : "s"} to your wallet` });
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally {
      busyRef.current = false; setBusy(null); setTick((t) => t + 1);
    }
  }

  function exportKeys() {
    const csv = ["index,address,private_key"].concat(burners.map((b) => `${b.index},${b.address},${b.keypair.getSecretKey()}`)).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = `unipad-sui-bundle-${market?.symbol.toLowerCase() ?? "wallets"}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
  }

  // ── table figures ──
  const table = burners.map((b) => {
    const x = bal.get(b.address);
    const value = ctx && x ? tokenValue(ctx.market, ctx.market.feeBps, x.tokens) : 0n;
    const cost = market ? readCost(market.id, b.address) : 0n;
    return { b, sui: x?.sui ?? null, tokens: x?.tokens ?? null, value, pnl: x ? suiPnl(cost, x.sui, value) : null };
  });
  const sum = table.reduce((a, r) => ({ sui: a.sui + (r.sui ?? 0n), tokens: a.tokens + (r.tokens ?? 0n), value: a.value + r.value, pnl: a.pnl + (r.pnl ?? 0n) }), { sui: 0n, tokens: 0n, value: 0n, pnl: 0n });
  const supplyPct = ctx && ctx.market.totalSupply > 0n ? Number((sum.tokens * 1_000_000n) / ctx.market.totalSupply) / 10_000 : 0;
  const sym = market?.symbol ?? "tokens";
  const blocked = !owner ? "Connect a Sui wallet." : wrongNetwork ? "Switch your wallet to Sui testnet." : !seed ? "Unlock your bundle wallets first." : plan.problem ?? sizeProblem;

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-4">
      <div className="glass flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3">
        <div className="min-w-0">
          <h1 className="page-title leading-tight">Bundle dashboard · Sui{market ? <span className="text-mut"> · ${market.symbol}</span> : null}</h1>
          <p className="text-[11px] text-mut">Up to {SUI_DESK_MAX_WALLETS} wallets · one transaction funds and buys for all · {cfg.label}</p>
        </div>
        <div className="flex min-w-[240px] flex-1 items-center gap-2">
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Sui market id 0x…" spellCheck={false}
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-[12px] text-fg outline-none focus:border-acc/50" />
          <button onClick={() => void load(input)} className="btn btn-primary !min-h-9 shrink-0 px-4 text-[13px]">Load</button>
        </div>
        {market && <Link href={`/token/${market.id}?chain=sui`} className="text-[12px] text-acc hover:underline">Chart ↗</Link>}
      </div>
      {marketErr && <p className="text-[12px] text-warn">{marketErr}</p>}

      {!account ? <SuiConnectList title="Connect a Sui wallet to use the bundle desk" /> : !market ? (
        <p className="py-16 text-center text-[13px] text-mut">Paste a Sui market id to manage its bundle.</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <section className="glass min-w-0 overflow-hidden p-0">
            <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] px-4 py-3 text-[12px]">
              <h2 className="font-display text-[15px] font-bold">Wallets</h2>
              <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-mut">{burners.length}</span>
              <span className="text-mut">{SUI(sum.sui)} SUI · {formatSuiAmount(sum.tokens, lp.decimals, 0)} {sym} ({supplyPct.toFixed(2)}% of supply) · value {SUI(sum.value)} SUI · P&amp;L <b className={sum.pnl >= 0n ? "text-up" : "text-down"}>{SUI(sum.pnl)}</b></span>
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                {[25, 50, 75, 100].map((p) => (
                  <button key={p} disabled={!!busy || !seed} onPointerEnter={() => warmSell(targets, p)} onFocus={() => warmSell(targets, p)} onClick={() => void sell(targets, p)}
                    className="rounded-lg border border-down/30 px-2.5 py-1.5 text-down hover:bg-down/10 disabled:opacity-40">{busy === `sell${p}` ? <Spinner /> : p === 100 ? "Sell all" : `Sell ${p}%`}</button>
                ))}
                <button disabled={!!busy || !seed} onClick={() => void sweep(targets)} className="rounded-lg border border-white/10 px-2.5 py-1.5 hover:border-acc/40 disabled:opacity-40">{busy === "sweep" ? <Spinner /> : "Sweep"}</button>
                <label className="flex items-center gap-1 text-mut"><input type="checkbox" checked={sweepTokens} onChange={(e) => setSweepTokens(e.target.checked)} /> + tokens</label>
                <button disabled={!seed} onClick={exportKeys} className="rounded-lg border border-white/10 px-2.5 py-1.5 text-mut hover:text-fg disabled:opacity-40">Export keys</button>
              </div>
            </div>
            <p className="border-b border-white/[0.06] px-4 py-2 text-[11px] text-mut">
              {selected.size ? <>Acting on <b className="text-acc">{selected.size} selected</b> · <button className="underline" onClick={() => setSelected(new Set())}>clear</button></> : "Acting on every wallet (tick rows to narrow)."}
              {" "}Bundle wallets are insiders: they show as BUNDLE here and on the token page. Sells use a worst-order minimum ({slip / 100}% slippage) since they land in parallel.
            </p>
            {!seed ? (
              <div className="space-y-2 p-6 text-center text-[12px] text-mut">
                <p><b className="text-fg">Recoverable wallets.</b> Sign once (free, no transaction) to derive your bundle wallets for this market from your own wallet. Sign again any time to get the same wallets back; keys stay in this tab only.</p>
                <button onClick={() => void unlock()} className="btn btn-primary px-4 text-[13px]">Unlock bundle wallets</button>
              </div>
            ) : (
              <div className="max-h-[600px] overflow-auto">
                <table className="w-full min-w-[720px] text-[12px]">
                  <thead className="sticky top-0 z-[1] bg-[#0f0b15]/95 text-[11px] text-mut">
                    <tr>
                      <th className="py-2 pl-4 text-left"><input type="checkbox" aria-label="Select all" checked={selected.size === burners.length && burners.length > 0} onChange={(e) => setSelected(e.target.checked ? new Set(burners.map((b) => b.address)) : new Set())} /></th>
                      <th className="px-2 text-left font-medium">Wallet</th>
                      <th className="px-2 text-right font-medium">SUI</th>
                      <th className="px-2 text-right font-medium">{sym}</th>
                      <th className="px-2 text-right font-medium">P&amp;L (est.)</th>
                      <th className="px-2 text-left font-medium">Status</th>
                      <th className="pr-4 text-right font-medium">Trade</th>
                    </tr>
                  </thead>
                  <tbody>
                    {table.map(({ b, sui, tokens, pnl }) => {
                      const r = rows.get(b.address);
                      return (
                        <tr key={b.address} className="border-t border-white/[0.04]">
                          <td className="py-1.5 pl-4"><input type="checkbox" checked={selected.has(b.address)} onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(b.address); else n.delete(b.address); return n; })} /></td>
                          <td className="px-2 font-mono">
                            <span className="mr-1 rounded bg-warn/15 px-1 text-[10px] font-bold text-warn">BUNDLE</span>
                            <a href={`${cfg.explorer}/account/${b.address}`} target="_blank" rel="noreferrer" className="hover:text-acc" title={b.address}>#{b.index + 1} {short(b.address)}</a>
                          </td>
                          <td className="num px-2 text-right">{sui === null ? "…" : SUI(sui)}</td>
                          <td className="num px-2 text-right">{tokens === null ? "…" : formatSuiAmount(tokens, lp.decimals, 0)}</td>
                          <td className={`num px-2 text-right ${pnl !== null && pnl < 0n ? "text-down" : "text-up"}`}>{pnl === null ? "…" : SUI(pnl)}</td>
                          <td className="max-w-[160px] truncate px-2 text-[11px]" title={r?.info}>
                            {r?.state === "sending" ? <span className="text-mut">sending…</span> : r?.state === "done" ? <a className="text-up" target="_blank" rel="noreferrer" href={`${cfg.explorer}/tx/${r.info}`}>done ↗</a> : r?.state === "failed" ? <span className="text-down">{r.info}</span> : ""}
                          </td>
                          <td className="whitespace-nowrap pr-4 text-right">
                            {[50, 100].map((p) => (
                              <button key={p} disabled={!!busy || !tokens} onPointerEnter={() => warmSell([b], p)} onClick={() => void sell([b], p)} className="ml-1 rounded-md border border-white/10 px-1.5 py-0.5 text-[11px] text-mut hover:text-down disabled:opacity-30">{p === 100 ? "Max" : "50%"}</button>
                            ))}
                            <button disabled={!!busy || !sui} onClick={() => void sweep([b])} className="ml-1 rounded-md border border-white/10 px-1.5 py-0.5 text-[11px] text-mut hover:text-fg disabled:opacity-30">Sweep</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <aside className="glass space-y-3 p-4 text-[12px]">
            <h2 className="font-display text-[15px] font-bold">Fund + buy</h2>
            <label className="flex items-center justify-between gap-2"><span className="text-mut">Wallets</span>
              <input type="number" min={1} max={SUI_DESK_MAX_WALLETS} value={count} disabled={!!busy} onChange={(e) => setCount(Math.max(1, Math.min(SUI_DESK_MAX_WALLETS, Number(e.target.value) || 1)))} className="input w-24 text-right" />
            </label>
            <div className="flex rounded-lg border border-white/10 p-0.5">
              {(["equal", "random", "manual"] as const).map((m) => (
                <button key={m} onClick={() => setMode(m)} className={`flex-1 rounded-md py-1 capitalize ${mode === m ? "bg-white/[0.09] text-fg" : "text-mut"}`}>{m}</button>
              ))}
            </div>
            {mode === "manual" ? (
              <textarea value={manualText} onChange={(e) => setManualText(e.target.value)} rows={5} placeholder={"One SUI amount per wallet\n0.5\n0.25"} className="input w-full font-mono text-[11px]" />
            ) : (
              <label className="flex items-center justify-between gap-2"><span className="text-mut">Total SUI to buy with</span>
                <span className="flex items-center gap-1">
                  <input value={totalText} onChange={(e) => setTotalText(e.target.value.trim())} inputMode="decimal" className="input w-24 text-right" />
                  {mode === "random" && <button onClick={() => setRseed((s) => s + 1)} className="rounded-md border border-white/10 px-1.5 py-1 text-mut" title="Re-roll the split">↻</button>}
                </span>
              </label>
            )}
            <label className="flex items-center justify-between gap-2"><span className="text-mut">Gas left in each wallet</span>
              <input value={gasText} onChange={(e) => setGasText(e.target.value.trim())} inputMode="decimal" className="input w-24 text-right" />
            </label>
            <label className="flex items-center justify-between gap-2"><span className="text-mut">Slippage</span>
              <select value={slip} onChange={(e) => setSlip(Number(e.target.value))} className="input w-24">{[100, 200, 300, 500, 1000].map((b) => <option key={b} value={b}>{b / 100}%</option>)}</select>
            </label>
            <label className="flex items-center gap-2 text-mut"><input type="checkbox" checked={fundOnly} onChange={(e) => setFundOnly(e.target.checked)} /> Fund only (send SUI, no buy)</label>
            <dl className="space-y-1 rounded-lg border border-white/[0.06] p-2.5">
              {!fundOnly && <div className="flex justify-between"><dt className="text-mut">Buys</dt><dd className="num">{SUI(plan.totalPayments)} SUI</dd></div>}
              <div className="flex justify-between"><dt className="text-mut">{fundOnly ? "Sent to wallets" : "Gas to wallets"}</dt><dd className="num">{SUI(plan.gasTotal)} SUI</dd></div>
              {!fundOnly && <div className="flex justify-between"><dt className="text-mut">Trade fee (on chain, {Number(ctx?.market.feeBps ?? 100n) / 100}%, inside buys)</dt><dd className="num">{SUI(plan.onchainFee, 6)}</dd></div>}
              {!fundOnly && <div className="flex justify-between"><dt className="text-mut">App fee {plan.appFeeOnTop ? "(on top)" : "(inside buys)"}</dt><dd className="num">{SUI(plan.appFee, 6)}</dd></div>}
              <div className="flex justify-between font-semibold"><dt>You pay</dt><dd className="num">{SUI(plan.total)} SUI + network gas</dd></div>
              <div className="flex justify-between text-[11px] text-mut"><dt>Network gas bound</dt><dd className="num">≤ {SUI(plan.networkGasMax, 3)} SUI</dd></div>
            </dl>
            {blocked && <p className="text-[11px] text-warn">{blocked}</p>}
            <button disabled={!!busy || !!blocked} onPointerEnter={warmBuy} onFocus={warmBuy} onClick={() => void fundBuy()} className="btn-primary flex w-full items-center justify-center gap-2">
              {busy === "buy" && <Spinner />}{busy === "buy" ? "Confirm in your wallet…" : fundOnly ? `Fund ${burners.length} wallets` : `Fund + buy ${sym} in ${burners.length} wallets`}
            </button>
            <p className="text-[11px] leading-relaxed text-mut">One transaction from your wallet buys for every wallet (all fill or none) and leaves each the gas above so it can sell on its own. Sells and sweeps are signed in this tab by each wallet's own key and sent in parallel.</p>
            {seed && <button onClick={() => { clearSuiBundleSeed(); setSeed(null); }} className="text-[11px] text-mut underline">Lock wallets (forget keys in this tab)</button>}
          </aside>
        </div>
      )}
    </div>
  );
}
