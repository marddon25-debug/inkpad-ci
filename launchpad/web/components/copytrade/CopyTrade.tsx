"use client";
// /copytrade dashboard: copy wallets, followed pump.fun wallets with per-target settings, the live
// feed of their trades and our copies, and positions with P&L and one-click sells. All of it
// drives the in-tab engine (lib/client/copytrade/engine.ts); this file only renders and edits.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useToast } from "@/components/Toast";
import { copyEngine, type EngineView, type FeedItem, type Position } from "@/lib/client/copytrade/engine";
import { Plays, PositionCards } from "@/components/copytrade/Plays";
import { GettingStarted, Presets, Referrals } from "@/components/copytrade/Onboarding";
import { DEFAULT_SETTINGS, lamportsToSol, solToLamports, type TargetSettings } from "@/lib/copytrade/sizing";

/** Overhead of one copy at the default settings: tip + priority fee + a new token account's rent. */
const DEFAULT_PER_COPY = DEFAULT_SETTINGS.tipSol + DEFAULT_SETTINGS.priorityFeeSol + 0.0021;

const short = (a: string, n = 4) => (a.length > 2 * n + 1 ? `${a.slice(0, n)}…${a.slice(-n)}` : a);
const sol = (l: string | bigint | number | null | undefined, dp = 4) => {
  if (l === null || l === undefined) return "-";
  const v = typeof l === "number" ? l : lamportsToSol(BigInt(l));
  return `${v.toFixed(dp).replace(/\.?0+$/, "") || "0"} SOL`;
};
const B = (s: string | undefined) => { try { return BigInt(s || "0"); } catch { return 0n; } };
const tokens = (raw: string) => { const v = Number(raw) / 1e6; return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : v.toFixed(2); };
const solscan = (sig: string) => `https://solscan.io/tx/${sig}`;
const pumpLink = (mint: string) => `https://pump.fun/coin/${mint}`;
const ago = (t: number) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };

function useEngine(): EngineView {
  const e = copyEngine();
  return useSyncExternalStore(e.subscribe, e.getView, e.getServerView);
}

export function useCopyEngineView(): EngineView { return useEngine(); }

export function CopyTrade() {
  const v = useEngine();
  const e = copyEngine();
  const w = useWallets();
  const toast = useToast();
  const [busy, setBusy] = useState("");
  const act = async (label: string, f: () => Promise<unknown> | unknown, ok?: string) => {
    setBusy(label);
    try { await f(); if (ok) toast({ kind: "ok", text: ok }); }
    catch (err) { toast({ kind: "err", text: (err as Error).message || "Failed." }); }
    finally { setBusy(""); }
  };
  // A ?ref=<wallet> invite link: the first one sticks (an existing referral is never replaced).
  useEffect(() => {
    const r = new URLSearchParams(window.location.search).get("ref");
    if (r && !e.getView().referral.by) void e.setReferrer(r).catch(() => {});
  }, [e]);
  const avgLatency = useMemo(() => {
    const all = Object.values(v.stats).flatMap((s) => s.latencies);
    return all.length ? Math.round(all.reduce((a, b) => a + b, 0) / all.length) : null;
  }, [v.stats]);

  return (
    <div className="mx-auto w-full max-w-[1200px]">
      <header className="mb-5">
        <span className="label">Solana · pump.fun</span>
        <h1 className="font-display text-3xl font-semibold tracking-[-0.03em] text-white sm:text-4xl">Copytrade.</h1>
        <p className="mt-3 max-w-[70ch] text-[14px] leading-relaxed text-mut">
          Copy pump.fun wallets in about a second. {v.referral.feeBps / 100}% per copied trade{v.referral.active ? " (invite discount)" : ""}{v.feeWallet ? "" : " (no fee right now)"}.
        </p>
      </header>

      <div role="note" className="glass mb-5 border-warn/30 p-4 text-[12px] leading-relaxed text-mut">
        <span className="font-semibold text-warn">Keep this tab open.</span> Copying stops if it closes or sleeps. Copy wallets live
        only in this tab. Copy only what you can lose.
      </div>

      <GettingStarted v={v} hasSolana={!!w.solana} connect={() => w.connect("solana")} busy={busy} act={act} />

      <StatusBar v={v} avgLatency={avgLatency} />

      {!v.unlocked ? (
        <section className="glass mb-5 p-5">
          <h2 className="font-display text-lg font-semibold text-white">Unlock your copy wallets</h2>
          <p className="hint mt-1 max-w-[70ch]">
            One free signature.
            {v.owner && <> Last unlocked with <span className="font-mono">{short(v.owner)}</span>.</>}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            {!w.solana ? (
              <button className="btn btn-primary" onClick={() => w.connect("solana")}>Connect a Solana wallet</button>
            ) : (
              <button className="btn btn-primary" disabled={!!busy} onClick={() => act("unlock", () => e.unlock())}>
                {busy === "unlock" ? "Waiting for signature…" : "Sign to unlock"}
              </button>
            )}
          </div>
        </section>
      ) : (
        <Wallets v={v} busy={busy} act={act} />
      )}

      <Targets v={v} busy={busy} act={act} />
      <PositionCards v={v} busy={busy} act={act} />
      <Plays v={v} busy={busy} act={act} />
      <Positions v={v} busy={busy} act={act} />
      <Feed v={v} />
      <Referrals v={v} me={w.solana ?? v.owner} />
      <Settings v={v} />
    </div>
  );
}

type Act = (label: string, f: () => Promise<unknown> | unknown, ok?: string) => Promise<void>;

function StatusBar({ v, avgLatency }: { v: EngineView; avgLatency: number | null }) {
  const e = copyEngine();
  const [err, setErr] = useState("");
  const wsChip = v.ws === "live" ? "chip-ok" : v.ws === "connecting" ? "chip-warn" : v.ws === "down" ? "chip-bad" : "chip-mut";
  return (
    <div className="glass mb-5 flex flex-wrap items-center gap-3 p-4">
      <button
        className={clsx("btn", v.armed ? "btn-danger" : "btn-primary")}
        disabled={!v.unlocked}
        onClick={async () => { setErr(""); try { if (v.armed) e.disarm(); else await e.arm(); } catch (x) { setErr((x as Error).message); } }}
        title={v.unlocked ? "" : "Unlock your copy wallets first"}
      >
        {v.armed ? "Stop copying" : "Start copying"}
      </button>
      <span className={clsx("chip", wsChip)}>{v.armed ? `stream ${v.ws}` : "stopped"}</span>
      {v.armed && v.sockets.map((k) => <span key={k.host} className={clsx("chip", k.state === "live" ? "chip-ok" : k.state === "connecting" ? "chip-warn" : "chip-bad")} title="Each websocket carries every subscription; the first to deliver a trade wins">{k.host}</span>)}
      <span className="chip chip-mut">following {v.targets.filter((t) => !t.paused).length}/{v.targets.length}</span>
      {/* Speed readouts only mean something while copying. */}
      {v.armed && <>
      <span className="chip chip-mut">blockhash {v.blockhashAgeMs === null ? "-" : `${(v.blockhashAgeMs / 1000).toFixed(1)}s old`}</span>
      <span className="chip chip-mut">RPC {v.rpcMs === null ? "-" : `${v.rpcMs} ms`}</span>
      <span className="chip chip-mut" title="From the websocket notification of the target's trade to our copy's broadcast, averaged over recent copies">detect→sent {avgLatency === null ? "-" : `${avgLatency} ms`}</span>
      </>}
      {(err || v.wsError) && <span className="text-[12px] text-danger">{err || v.wsError}</span>}
    </div>
  );
}

const FUND_PRESETS = ["0.05", "0.1", "0.25", "0.5", "1"];

function Wallets({ v, busy, act }: { v: EngineView; busy: string; act: Act }) {
  const e = copyEngine();
  const [panel, setPanel] = useState<{ i: number; kind: "fund" | "withdraw" } | null>(null);
  const [amt, setAmt] = useState("0.1");
  const [shown, setShown] = useState<{ i: number; key: string } | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const lamports = solToLamports(Number(amt));
  const valid = lamports > 0n;
  // What one copy costs on top of its size: tip + priority fee + a new token account's rent.
  const perCopy = (t: TargetSettings) => t.tipSol + t.priorityFeeSol + 0.0021;
  const need = (i: number) => {
    const ts = v.targets.filter((t) => t.walletIndex === i && !t.paused);
    if (!ts.length) return null;
    return ts.reduce((s, t) => s + Math.min(t.dailyCapSol, (t.mode === "fixed" ? t.fixedSol : t.maxSol) * 5) + 5 * perCopy(t), 0.005);
  };
  const copy = (i: number, a: string) => { void navigator.clipboard?.writeText(a); setCopied(i); setTimeout(() => setCopied((c) => (c === i ? null : c)), 1500); };
  const open = (i: number, kind: "fund" | "withdraw") => {
    if (panel?.i === i && panel.kind === kind) return setPanel(null);
    const n = need(i);
    setAmt(kind === "fund" ? (n ? String(Math.ceil(n * 100) / 100) : "0.1") : "");
    setPanel({ i, kind });
  };
  return (
    <section id="copy-wallets" className="glass mb-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Copy wallets</h2>
        <div className="flex gap-2">
          <button className="btn btn-ghost btn-sm" disabled={!!busy || v.wallets.length >= 20} onClick={() => act("addw", () => e.addWallet())}>+ Wallet</button>
          <button className="btn btn-ghost btn-sm" onClick={() => e.lockWallets()}>Lock</button>
        </div>
      </div>
      <p className="hint mt-1">
        Copies are paid from these wallets, so put SOL in the one each target uses. Fund asks your connected wallet to send it; or
        send SOL to the wallet&apos;s address from any wallet or exchange, which needs no approval from this site. Copying itself never
        asks your wallet for anything.
      </p>
      <div className="mt-3 space-y-2">
        {v.wallets.map((cw) => {
          const n = need(cw.index);
          const empty = cw.lamports !== null && BigInt(cw.lamports) < 10_000_000n;
          return (
            <div key={cw.index} className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="font-mono text-white">#{cw.index + 1}</span>
                <a className="font-mono text-[13px] hover:text-white" href={`https://solscan.io/account/${cw.address}`} target="_blank" rel="noreferrer">{short(cw.address, 6)}</a>
                <button className="text-[11px] text-mut hover:text-white" onClick={() => copy(cw.index, cw.address)}>{copied === cw.index ? "copied" : "copy address"}</button>
                <span className={clsx("font-mono text-[13px]", empty && "text-warn")}>{sol(cw.lamports)}</span>
                {empty && <span className="chip chip-warn">needs SOL to copy</span>}
                {v.speedTables[cw.index] === "ready" && <span className="chip chip-ok" title="This wallet's lookup table: smaller copy transactions, so routed copies (coins priced in other tokens) fit. ~0.009 SOL of rent sits in the table.">speed table</span>}
                {v.speedTables[cw.index] === "creating" && <span className="chip chip-mut">creating speed table…</span>}
                <div className="ml-auto flex flex-wrap gap-1">
                  <button className={clsx("btn btn-sm", empty ? "btn-primary" : "btn-ghost")} disabled={!!busy} onClick={() => open(cw.index, "fund")}>Fund</button>
                  <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => open(cw.index, "withdraw")}>Withdraw</button>
                  <button className="btn btn-ghost btn-sm" onClick={async () => {
                    if (shown?.i === cw.index) return setShown(null);
                    if (!confirm("Show this wallet's private key? Anyone who sees it controls its funds.")) return;
                    const key = await e.exportKey(cw.index);
                    setShown({ i: cw.index, key });
                    setTimeout(() => setShown((x) => (x?.i === cw.index ? null : x)), 30_000);
                  }}>{shown?.i === cw.index ? "Hide key" : "Export key"}</button>
                </div>
              </div>
              {panel?.i === cw.index && (
                <div className="mt-3 border-t border-white/5 pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="label">{panel.kind === "fund" ? "Fund with" : "Withdraw"}</span>
                    {(panel.kind === "fund" ? FUND_PRESETS : []).map((p) => (
                      <button key={p} className={clsx("btn btn-sm", amt === p ? "btn-violet" : "btn-ghost")} onClick={() => setAmt(p)}>{p}</button>
                    ))}
                    <input className="input w-28" value={amt} onChange={(x) => setAmt(x.target.value)} inputMode="decimal" placeholder="SOL" aria-label={panel.kind === "fund" ? "SOL to fund" : "SOL to withdraw"} autoFocus />
                    <span className="text-[12px] text-mut">SOL</span>
                  </div>
                  {panel.kind === "fund" ? (
                    <>
                      <p className="mt-2 text-[12px] text-mut">
                        {n ? <>Your targets on this wallet need about <span className="text-white">{(Math.ceil(n * 100) / 100).toFixed(2)} SOL</span> for five copies each (size + tip + priority fee + token-account rent). </> : "No target uses this wallet yet. "}
                        Each copy costs its size plus about {(DEFAULT_PER_COPY).toFixed(4)} SOL.
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <button className="btn btn-primary btn-sm" disabled={!!busy || !valid} onClick={() => act(`fund${cw.index}`, () => e.fund(cw.index, lamports), `Sent ${amt} SOL to copy wallet #${cw.index + 1}.`)}>
                          {busy === `fund${cw.index}` ? "Confirm in your wallet…" : valid ? `Fund wallet #${cw.index + 1} with ${amt} SOL` : "Enter an amount"}
                        </button>
                        {valid && <span className="text-[12px] text-mut">All {amt} SOL reaches the copy wallet: adding SOL is free.</span>}
                        <span className="text-[12px] text-mut">or send {valid ? `${amt} SOL` : "SOL"} to</span>
                        <button className="break-all rounded bg-black/30 px-2 py-1 text-left font-mono text-[12px] text-white hover:bg-black/50" title="Copy" onClick={() => copy(cw.index, cw.address)}>{cw.address}</button>
                      </div>
                    </>
                  ) : (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button className="btn btn-ghost btn-sm" disabled={!!busy || !valid} onClick={() => act(`wd${cw.index}`, () => e.withdraw(cw.index, lamports), `Withdrew ${amt} SOL.`)}>{valid ? `Withdraw ${amt} SOL` : "Enter an amount"}</button>
                      <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => act(`wda${cw.index}`, () => e.withdraw(cw.index, null), "Withdrew everything.")}>Withdraw all ({sol(cw.lamports)})</button>
                      <span className="text-[12px] text-mut">to your connected wallet, free. Sell open positions first to withdraw their SOL.</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {shown && <p className="mt-2 break-all rounded bg-black/40 p-2 font-mono text-[11px] text-warn">Wallet #{shown.i + 1} secret (Phantom/Solflare import, hides in 30 s): {shown.key}</p>}
      </div>
    </section>
  );
}

function Targets({ v, busy, act }: { v: EngineView; busy: string; act: Act }) {
  const e = copyEngine();
  // /copytrade?follow=<wallet>&label=<name> (the picks dashboard's Copy): fill the form, never follow on its own.
  // Read after mount (the server render has no query), so hydration matches.
  const [prefill, setPrefill] = useState({ a: "", l: "" });
  const [addr, setAddr] = useState("");
  const [label, setLabel] = useState("");
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const a = q.get("follow") ?? "", l = (q.get("label") ?? "").slice(0, 32);
    if (!a) return;
    setPrefill({ a, l }); setAddr(a); setLabel(l);
    document.getElementById("follow")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section id="follow" className="glass mb-5 p-5">
      <h2 className="font-display text-lg font-semibold text-white">Wallets you follow</h2>
      {prefill.a && addr === prefill.a && <p className="mt-1 text-[12px] text-warn">Filled in from your picks: check the settings below, then press Follow to start copying this wallet.</p>}
      <p className="hint mt-1">A pump.fun profile link or any Solana wallet.</p>
      <form className="mt-3 flex flex-wrap gap-2" onSubmit={(x) => { x.preventDefault(); void act("add", () => { const a = addr.trim().replace(/^https?:\/\/(www\.)?pump\.fun\/(profile\/)?/, "").replace(/[/?#].*$/, ""); e.addTarget(a, label.trim()); setAddr(""); setLabel(""); setOpen(a); }); }}>
        <input className="input min-w-[260px] flex-1 font-mono" placeholder="Wallet address or pump.fun profile link" value={addr} onChange={(x) => setAddr(x.target.value)} aria-label="Wallet to follow" />
        <input className="input w-40" placeholder="Label (optional)" value={label} maxLength={32} onChange={(x) => setLabel(x.target.value)} aria-label="Label" />
        <button className="btn btn-primary" disabled={!!busy || !addr.trim()}>Follow</button>
      </form>
      {v.targets.length === 0 && <p className="hint mt-4">Not following anyone yet.</p>}
      {v.targets.length > 0 && !v.armed && <p className="mt-3 text-[13px] text-warn">Copying is stopped. Press <span className="font-semibold">Start copying</span> at the top to copy these wallets.</p>}
      <div className="mt-4 space-y-2">
        {v.targets.map((t) => {
          const st = v.stats[t.wallet];
          const lat = st?.latencies.length ? Math.round(st.latencies.reduce((a, b) => a + b, 0) / st.latencies.length) : null;
          return (
            <div key={t.wallet} className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={clsx("chip", t.paused ? "chip-mut" : v.armed ? "chip-ok" : "chip-warn")} title={v.armed ? "" : "Press Start copying to copy this wallet"}>{t.paused ? "paused" : v.armed ? "copying" : "not copying"}</span>
                <span className="font-semibold text-white">{t.label || short(t.wallet)}</span>
                <a className="font-mono text-[12px] text-mut hover:text-white" href={`https://pump.fun/profile/${t.wallet}`} target="_blank" rel="noreferrer">{short(t.wallet, 6)}</a>
                <span className="text-[12px] text-mut">
                  {t.mode === "fixed" ? `${t.fixedSol} SOL` : `${t.percent}% of theirs`} · max {t.maxSol} · {t.sells === "none" ? "buy only" : t.sells === "all" ? "exit on any sell" : "mirror sells"} · wallet #{t.walletIndex + 1}
                </span>
                <span className="ml-auto text-[12px] text-mut">
                  {st ? `${st.copies} copied · ${st.failed} failed · ${st.skipped} skipped · spent ${sol(st.spentLamports, 3)} · realized ${sol(st.realizedLamports, 3)}${lat !== null ? ` · ${lat} ms` : ""}` : "no trades yet"}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1">
                <button className="btn btn-ghost btn-sm" onClick={() => e.updateTarget(t.wallet, { paused: !t.paused })}>{t.paused ? "Resume" : "Pause"}</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setOpen(open === t.wallet ? null : t.wallet)}>{open === t.wallet ? "Close settings" : "Settings"}</button>
                <button className="btn btn-ghost btn-sm" onClick={() => { if (confirm(`Stop following ${t.label || short(t.wallet)}?`)) e.removeTarget(t.wallet); }}>Remove</button>
              </div>
              {open === t.wallet && <TargetForm t={t} wallets={v.wallets.length} />}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function TargetForm({ t, wallets }: { t: TargetSettings; wallets: number }) {
  const e = copyEngine();
  const set = (p: Partial<TargetSettings>) => e.updateTarget(t.wallet, p);
  const num = (k: keyof TargetSettings, label: string, hint: string, step = "0.01", scale = 1) => (
    <label className="flex flex-col gap-1">
      <span className="label">{label}</span>
      <input className="input" type="number" step={step} min="0" defaultValue={Number(t[k]) / scale}
        onBlur={(x) => { const n = Number(x.target.value); if (Number.isFinite(n)) set({ [k]: n * scale } as Partial<TargetSettings>); }} />
      <span className="text-[11px] text-mut">{hint}</span>
    </label>
  );
  return (
    <>
    <Presets t={t} />
    <div className="mt-3 grid grid-cols-1 gap-3 border-t border-white/5 pt-3 sm:grid-cols-2 lg:grid-cols-4">
      <label className="flex flex-col gap-1">
        <span className="label">Size</span>
        <select className="input" value={t.mode} onChange={(x) => set({ mode: x.target.value as TargetSettings["mode"] })}>
          <option value="fixed">Fixed SOL per buy</option>
          <option value="percent">% of their buy</option>
        </select>
        <span className="text-[11px] text-mut">How each copy buy is sized.</span>
      </label>
      {t.mode === "fixed" ? num("fixedSol", "SOL per buy", "Spent on every copied buy.") : num("percent", "% of their size", "10 = a tenth of what they spent.", "1")}
      {num("maxSol", "Max per trade (SOL)", "Ceiling on one copy buy.")}
      {num("dailyCapSol", "Daily cap (SOL)", "Stops buying for the day past this.", "0.1")}
      {num("minTargetSol", "Ignore buys under (SOL)", "Skips their dust / test buys.")}
      {num("maxMcapSol", "Max market cap (SOL)", "Copies only low-cap coins: 400 ≈ pump graduation. 0 = any.", "10")}
      <label className="flex flex-col gap-1">
        <span className="label">Sells</span>
        <select className="input" value={t.sells} onChange={(x) => set({ sells: x.target.value as TargetSettings["sells"] })}>
          <option value="mirror">Sell with them (same % of bag)</option>
          <option value="all">Sell all on their first sell</option>
          <option value="none">Don&apos;t sell with them (my exits only)</option>
        </select>
        <span className="text-[11px] text-mut">What their sells do to your position.</span>
      </label>
      {num("takeProfitPct", "Take profit (%)", "Sell once up this much. 0 = off.", "5")}
      {num("takeProfitSellPct", "Take profit sells (%)", "Share of the bag sold at take profit.", "5")}
      {num("stopLossPct", "Stop loss (%)", "Sell all once down this much. Fees put a new bag ~3% down. 0 = off.", "5")}
      {num("trailingPct", "Trailing stop (%)", "Sell all once it drops this much from its best. 0 = off.", "5")}
      {num("maxBuysPerToken", "Buys per token", "1 = first buy only (default), 0 = every buy.", "1")}
      <label className="flex flex-col gap-1">
        <span className="label">Slippage</span>
        <select className="input" value={t.autoSlippage ? "auto" : "fixed"} onChange={(x) => set({ autoSlippage: x.target.value === "auto" })}>
          <option value="auto">Auto (per trade)</option>
          <option value="fixed">Fixed</option>
        </select>
        <span className="text-[11px] text-mut">Auto: 10% + how far their trade moved the price, widened after a miss.</span>
      </label>
      {t.autoSlippage
        ? num("maxAutoSlippageBps", "Max auto slippage (%)", "Buys never above this; exits up to 1.5×.", "1", 100)
        : <>
            {num("slippageBps", "Buy slippage (%)", "You land after them: 10-25% is usual.", "1", 100)}
            {num("sellSlippageBps", "Sell slippage (%)", "Wider, so exits on a dumping coin don't fail.", "1", 100)}
          </>}
      {num("priorityFeeSol", "Priority fee (SOL)", "Per copy transaction.", "0.0001")}
      {num("tipSol", "Sender/Jito tip (SOL)", "≥0.001 for staked + Jito, ≥0.0005 SWQoS only.", "0.0001")}
      <label className="flex flex-col gap-1">
        <span className="label">Copy wallet</span>
        <select className="input" value={t.walletIndex} onChange={(x) => set({ walletIndex: Number(x.target.value) })}>
          {Array.from({ length: Math.max(wallets, t.walletIndex + 1) }, (_, i) => <option key={i} value={i}>#{i + 1}</option>)}
        </select>
        <span className="text-[11px] text-mut">Which wallet signs these copies.</span>
      </label>
    </div>
    </>
  );
}

function Positions({ v, busy, act }: { v: EngineView; busy: string; act: Act }) {
  const e = copyEngine();
  const open = v.positions.filter((p) => B(p.tokens) > 0n);
  const closed = v.positions.filter((p) => B(p.tokens) === 0n && (p.buys > 0 || p.sells > 0));
  const label = (wallet: string) => v.targets.find((t) => t.wallet === wallet)?.label || (wallet ? short(wallet) : "-");
  const totals = open.reduce((a, p) => ({ cost: a.cost + B(p.costLamports), value: a.value + B(p.valueLamports) }), { cost: 0n, value: 0n });
  const realized = v.positions.reduce((a, p) => a + B(p.realizedLamports), 0n);
  const mcap = (p: Position) => (p.mcapLamports && p.mcapLamports !== "0" ? `${Math.round(Number(p.mcapLamports) / 1e9).toLocaleString("en-US")} SOL` : "-");
  // The trader's own bag in this coin (seen while copying): still in or out, how much sold, their P&L.
  const trader = (p: Position) => {
    const b = v.traders[`${p.lastTarget}:${p.mint}`];
    if (!b) return <span className="text-mut">-</span>;
    const sold = B(b.sold), rem = B(b.remaining), total = sold + rem;
    const soldPct = total > 0n ? Number((sold * 1000n) / total) / 10 : 0;
    const pnl = B(b.received) + B(b.valueLamports) - B(b.spent);
    const out = rem === 0n && b.sells > 0;
    return (
      <span title={`${b.buys} buys, ${b.sells} sells seen while copying${b.exact ? "" : " (a bag bought before you followed is not counted)"}`}>
        <span className={clsx("chip mr-1", out ? "chip-warn" : b.sells ? "chip-mut" : "chip-ok")}>{out ? "sold all" : b.sells ? `sold ${soldPct.toFixed(0)}%` : "holding"}</span>
        <span className={clsx("font-mono", pnl >= 0n ? "text-up" : "text-danger")}>{pnl >= 0n ? "+" : ""}{sol(pnl, 3)}</span>
      </span>
    );
  };
  const row = (p: Position) => {
    const cost = B(p.costLamports), val = p.valueLamports ? B(p.valueLamports) : null;
    const pnl = val !== null ? val - cost : null;
    return (
      <tr key={`${p.wallet}:${p.mint}`} className="border-t border-white/5">
        <td className="py-2 pr-3 font-mono"><a className="hover:text-white" href={pumpLink(p.mint)} target="_blank" rel="noreferrer">{short(p.mint)}</a></td>
        <td className="pr-3 font-mono">{mcap(p)}</td>
        <td className="pr-3">{label(p.lastTarget)} <span className="text-mut">#{p.wallet + 1}</span></td>
        <td className="pr-3 font-mono">{tokens(p.tokens)}</td>
        <td className="pr-3 font-mono">{sol(p.costLamports)}</td>
        <td className="pr-3 font-mono">{val === null ? "-" : sol(val)}</td>
        <td className={clsx("pr-3 font-mono", pnl === null ? "" : pnl >= 0n ? "text-up" : "text-danger")}>{pnl === null ? "-" : `${pnl >= 0n ? "+" : ""}${sol(pnl)}`}{pnl !== null && cost > 0n ? ` (${((Number(pnl) / Number(cost)) * 100).toFixed(0)}%)` : ""}</td>
        <td className="pr-3 whitespace-nowrap">{trader(p)}</td>
        <td className="pr-3 font-mono">{sol(p.realizedLamports)}</td>
        <td className="flex justify-end gap-1 py-1">
          {[2500, 5000, 10_000].map((bps) => (
            <button key={bps} className={clsx("btn btn-sm", bps === 10_000 ? "btn-danger" : "btn-ghost")} disabled={!!busy || !v.unlocked}
              onClick={() => act(`sell${p.mint}${bps}`, () => e.sellPosition(p.wallet, p.mint, bps), "Sell sent.")}>{bps === 10_000 ? "Sell all" : `${bps / 100}%`}</button>
          ))}
        </td>
      </tr>
    );
  };
  return (
    <section className="glass mb-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Positions</h2>
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-mut">
          <span>open cost {sol(totals.cost, 3)} · value {sol(totals.value, 3)} · realized {sol(realized, 3)}</span>
          <button className="btn btn-ghost btn-sm" disabled={!v.unlocked || !!busy} onClick={() => act("resync", () => e.resyncPositions(), "Positions re-read from chain.")}>Re-read</button>
          <button className="btn btn-danger btn-sm" disabled={!v.unlocked || !open.length || !!busy} onClick={() => { if (confirm("Sell every open position now?")) void act("sellall", () => e.sellAll(), "Sells sent."); }}>Sell everything</button>
        </div>
      </div>
            {open.length === 0 ? <p className="hint mt-3">No open positions.</p> : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[980px] text-[13px]">
            <thead className="text-left text-mut"><tr>{["Token", "MCap", "From", "Held", "Cost", "Value", "Your P&L", "Trader", "Realized", ""].map((h) => <th key={h} className="py-1 pr-3 font-normal">{h}</th>)}</tr></thead>
            <tbody>{open.map(row)}</tbody>
          </table>
        </div>
      )}
      {closed.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[12px] text-mut">Closed ({closed.length})</summary>
          <table className="mt-2 w-full text-[12px]"><tbody>
            {closed.map((p) => (
              <tr key={`${p.wallet}:${p.mint}`} className="border-t border-white/5">
                <td className="py-1 pr-3 font-mono"><a href={pumpLink(p.mint)} target="_blank" rel="noreferrer">{short(p.mint)}</a></td>
                <td className="pr-3">{label(p.lastTarget)}</td>
                <td className="pr-3 whitespace-nowrap">{trader(p)}</td>
                <td className={clsx("pr-3 font-mono", B(p.realizedLamports) >= 0n ? "text-up" : "text-danger")}>{sol(p.realizedLamports)}</td>
                <td className="text-right"><button className="text-mut hover:text-white" onClick={() => e.forgetPosition(p.wallet, p.mint)}>forget</button></td>
              </tr>
            ))}
          </tbody></table>
        </details>
      )}
    </section>
  );
}

const STATUS_CHIP: Record<FeedItem["status"], string> = { detected: "chip-mut", skipped: "chip-mut", sending: "chip-warn", landed: "chip-ok", failed: "chip-bad", expired: "chip-bad" };
function Feed({ v }: { v: EngineView }) {
  const e = copyEngine();
  const [onlyCopies, setOnlyCopies] = useState(false);
  const rows = onlyCopies ? v.feed.filter((f) => f.copySig) : v.feed;
  return (
    <section className="glass mb-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Live feed</h2>
        <div className="flex items-center gap-3 text-[12px] text-mut">
          <label className="flex items-center gap-1"><input type="checkbox" checked={onlyCopies} onChange={(x) => setOnlyCopies(x.target.checked)} /> copies only</label>
          <button className="tap hover:text-white" onClick={() => e.clearFeed()}>clear</button>
        </div>
      </div>
      {rows.length === 0 ? <p className="hint mt-3">No trades yet.</p> : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[860px] text-[12px]">
            <thead className="text-left text-mut"><tr>{["When", "Who", "Trade", "Token", "Their SOL", "Our copy", "Status", "Detect→sent", "Slots", ""].map((h) => <th key={h} className="py-1 pr-3 font-normal">{h}</th>)}</tr></thead>
            <tbody>
              {rows.slice(0, 100).map((f) => (
                <tr key={f.id} className="border-t border-white/5 align-top">
                  <td className="py-1.5 pr-3 text-mut">{ago(f.at)}</td>
                  <td className="pr-3">{f.manual ? "you" : f.targetLabel || short(f.target)}</td>
                  <td className={clsx("pr-3 font-semibold", f.side === "buy" ? "text-up" : "text-danger")}>{f.side} <span className="font-normal text-mut">{f.venue === "curve" ? "curve" : "PumpSwap"}</span></td>
                  <td className="pr-3 font-mono">{f.mint ? <a className="hover:text-white" href={pumpLink(f.mint)} target="_blank" rel="noreferrer">{short(f.mint)}</a> : "-"}</td>
                  <td className="pr-3 font-mono">{f.manual ? "-" : f.targetSig ? <a className="hover:text-white" href={solscan(f.targetSig)} target="_blank" rel="noreferrer">{sol(f.targetSol, 3)}</a> : sol(f.targetSol, 3)}</td>
                  <td className="pr-3 font-mono">{f.copySig ? <a className="hover:text-white" href={solscan(f.copySig)} target="_blank" rel="noreferrer">{f.copySol !== undefined ? sol(f.copySol, 4) : "tx"}</a> : "-"}</td>
                  <td className="pr-3"><span className={clsx("chip", STATUS_CHIP[f.status])}>{f.status}</span>{f.reason && <div className="mt-0.5 max-w-[240px] text-[11px] text-mut">{f.reason}</div>}</td>
                  <td className="pr-3 font-mono">{f.detectToSentMs !== undefined ? `${f.detectToSentMs} ms` : "-"}</td>
                  <td className="pr-3 font-mono" title="Slots between their trade and our copy landing">{f.slotLag !== undefined ? `+${f.slotLag}` : "-"}</td>
                  <td />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Settings({ v }: { v: EngineView }) {
  const e = copyEngine();
  const [http, setHttp] = useState(v.config.rpcHttp);
  const [ws, setWs] = useState(v.config.rpcWs);
  return (
    <details className="glass mb-8 p-5">
      <summary className="cursor-pointer font-display text-lg font-semibold text-white">Connection</summary>
      <p className="hint mt-2 max-w-[75ch]">
        Trades stream through UniPad&apos;s relay by default: public Solana websockets either refuse browsers or deliver no logs to
        them. The relay sees only the addresses you follow, never a key. Add your own websocket (a free Helius key supports the
        logs stream) and the tab listens to it as well, acting on whichever reports a trade first. The URLs stay in this browser only. Copies are broadcast to Helius Sender (keyless; staked
        connections + Jito) and to the RPC at once, and re-sent every 2 s until they land or their blockhash expires.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1"><span className="label">RPC (https)</span><input className="input font-mono" value={http} onChange={(x) => setHttp(x.target.value)} /></label>
        <label className="flex flex-col gap-1"><span className="label">Your websockets (optional, wss, space separated)</span><input className="input font-mono" value={ws} onChange={(x) => setWs(x.target.value)} /></label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button className="btn btn-ghost btn-sm" onClick={() => { if (/^https:\/\//.test(http) && ws.trim().split(/[\s,]+/).filter(Boolean).every((u) => /^wss:\/\//.test(u))) e.setConfig({ rpcHttp: http.trim(), rpcWs: ws.trim() }); }}>Save</button>
        <label className="flex items-center gap-2 text-[12px] text-mut"><input type="checkbox" checked={v.config.useSender} onChange={(x) => e.setConfig({ useSender: x.target.checked })} /> Send through Helius Sender</label>
        <label className="flex items-center gap-2 text-[12px] text-mut"><input type="checkbox" checked={v.config.useRelay} onChange={(x) => e.setConfig({ useRelay: x.target.checked })} /> Stream through the UniPad relay</label>
      </div>
    </details>
  );
}
