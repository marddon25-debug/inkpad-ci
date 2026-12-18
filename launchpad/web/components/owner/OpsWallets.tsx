"use client";
// Owner dashboard: every platform wallet that spends gas (/api/ops-wallets), with its balance, measured burn, days
// and operations left, and a REFILL badge with the exact amount to send. Refreshes every 60 s.
import { useCallback, useEffect, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { withBase } from "@/lib/basePath";
import { fmtWei, shortAddr, DASH } from "@/lib/format";
import { Refresh, Copy, Check } from "@/components/icons";
import { PushToggle } from "@/components/account/PushToggle";
import { sessionHeaders, signIn } from "@/lib/client/account";
import type { OpsWalletsBody, OpsLeg, OpsWalletRow } from "@/lib/server/opsWallets";

const big = (v: string | null) => (v === null ? null : BigInt(v));
const days = (d: number | null) => (d === null ? DASH : d >= 365 ? "1 year+" : d >= 10 ? `${Math.round(d)} days` : `${d.toFixed(1)} days`);

function CopyAddr({ a }: { a: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" aria-label="Copy address" title="Copy address" className="grid h-6 w-6 place-items-center rounded-md border border-white/10 text-mut hover:text-fg"
      onClick={() => { void navigator.clipboard?.writeText(a).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}>
      {done ? <Check size={11} className="text-up" /> : <Copy size={11} />}
    </button>
  );
}

function LegRow({ w, l }: { w: OpsWalletRow; l: OpsLeg }) {
  const amt = (v: string | null) => fmtWei(big(v), l.decimals, l.unit);
  if (l.error) return <div className="text-[11px] text-down">{l.chainLabel}: {l.error}</div>;
  if (w.signsOnly) return <div className="text-[11px] text-mut">{l.chainLabel}: holds {amt(l.balance)} · signs only, never needs gas</div>;
  const young = l.historyHours < 24;
  return (
    <div className={`rounded-lg border p-2.5 ${l.low ? "border-down/40 bg-down/10" : "border-white/10"}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
        <span className="font-semibold text-fg">{l.chainLabel}</span>
        <span className="tabular-nums text-fg">{amt(l.balance)}</span>
        {l.low ? <span className="rounded-md bg-down px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">Refill</span>
          : <span className="rounded-md bg-up/15 px-1.5 py-0.5 text-[10px] font-semibold text-up">OK</span>}
        <span className="text-mut">refill line {amt(l.floor)}</span>
        {l.explorer && <a href={l.explorer} target="_blank" rel="noreferrer" className="text-acc hover:underline">explorer</a>}
      </div>
      <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-mut sm:grid-cols-4">
        <span>Gas 24 h: <b className="tabular-nums text-fg">{amt(l.spent24h)}</b>{l.ops24h !== null ? ` · ${l.ops24h} tx` : ""}</span>
        <span>Gas 7 d: <b className="tabular-nums text-fg">{amt(l.spent7d)}</b>{l.ops7d !== null ? ` · ${l.ops7d} tx` : ""}</span>
        <span>Lasts: <b className="tabular-nums text-fg">{days(l.daysLeft)}</b></span>
        <span>Operations left: <b className="tabular-nums text-fg">{l.opsLeft === null ? DASH : l.opsLeft.toLocaleString("en-US")}</b>{l.perOp ? ` (${amt(l.perOp)} each)` : ""}</span>
      </div>
      {young && <div className="mt-1 text-[10px] text-mut">Burn is measured from hourly readings: {l.historyHours} h recorded so far, so the rate settles after a day.</div>}
      {l.low && l.refill && w.address && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-black/20 px-2 py-1.5 text-[12px]">
          <span className="text-fg">Send <b className="tabular-nums">{amt(l.refill)}</b> on {l.chainLabel} to</span>
          <code className="break-all text-[11px] text-acc">{w.address}</code>
          <CopyAddr a={w.address} />
        </div>
      )}
    </div>
  );
}

export function OpsWallets({ owner }: { owner?: string | null }) {
  const [d, setD] = useState<OpsWalletsBody | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    try {
      // refill details are the owner's: sent only with the owner's sign-in session (one free signature)
      const r = await fetch(withBase("/api/ops-wallets"), { cache: "no-store", headers: sessionHeaders(owner) });
      if (!r.ok) throw new Error(`wallet check answered ${r.status}`);
      setD(await r.json()); setErr("");
    } catch (e) { setErr(e instanceof Error ? e.message : "couldn't read the wallets"); }
    finally { setLoading(false); }
  }, [owner]);
  useEffect(() => { void load(); return visiblePoll(() => void load(), 60_000); }, [load]);
  const unlock = async () => { if (!owner) return; try { await signIn(owner); await load(); } catch (e) { setErr(e instanceof Error ? e.message : "sign-in failed"); } };

  const low = d?.alerts.lowNow.length ?? 0;
  const gas = d?.wallets.filter((w) => !w.signsOnly) ?? [];
  const signers = d?.wallets.filter((w) => w.signsOnly) ?? [];
  return (
    <div id="ops-wallets" className="glass mb-4 space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={`h-2.5 w-2.5 rounded-full ${!d ? "bg-mut" : low ? "animate-pulse bg-down" : "bg-up"}`} />
        <h2 className="whitespace-nowrap text-sm font-semibold text-fg">Operations wallets</h2>
        <span className="whitespace-nowrap text-[11px] text-mut">{!d ? "reading…" : low ? `${low} need${low === 1 ? "s" : ""} a refill` : "all funded"}</span>
        <button onClick={() => void load()} disabled={loading} aria-label="Check now" className="ml-auto grid h-7 w-7 place-items-center rounded-lg border border-white/10 text-mut hover:text-fg"><Refresh size={12} className={loading ? "animate-spin text-acc" : ""} /></button>
      </div>
      <p className="text-[11px] text-mut">Every wallet the platform runs that pays gas. A wallet shows REFILL below its line or when it has under 3 days left at its measured burn; the amount covers 14 days. You get one alert per crossing.</p>
      {err && <p className="text-[12px] text-down">{err}</p>}
      {d?.redacted && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 p-2 text-[12px] text-mut">
          <span>Balances only. Refill amounts and alerts are shown to the owner{owner ? "" : ": connect the owner wallet"}.</span>
          {owner && <button type="button" className="btn-primary btn-sm" onClick={() => void unlock()}>Sign in to see refills</button>}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut">
        <span>Alerts go to the owner wallet {d ? shortAddr(d.alerts.owner) : ""}:</span>
        {owner ? <PushToggle maker={owner} /> : <span>connect the owner wallet here to turn on browser alerts</span>}
        <span>· Telegram {d?.alerts.telegram ? "on" : "not set up (Fly secrets OPS_TELEGRAM_BOT_TOKEN + OPS_TELEGRAM_CHAT_ID)"}</span>
      </div>

      <div className="space-y-3">
        {gas.map((w) => (
          <div key={w.id} className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="text-[13px] font-semibold text-fg">{w.label}</span>
              <span className="rounded border border-white/10 px-1 text-[10px] text-mut">{w.host === "Mac" ? "ops Mac" : "site server"}</span>
              {w.address && <><code className="text-[11px] text-mut">{shortAddr(w.address)}</code><CopyAddr a={w.address} /></>}
            </div>
            <p className="text-[11px] text-mut">{w.role}</p>
            {w.legs.map((l) => <LegRow key={l.chain} w={w} l={l} />)}
          </div>
        ))}
      </div>

      {d && (
        <div className="grid gap-3 border-t border-white/10 pt-3 sm:grid-cols-2">
          <div className="space-y-1">
            <div className="text-[12px] font-semibold text-fg">Signers (no gas needed)</div>
            {signers.map((w) => (
              <div key={w.id} className="text-[11px] text-mut">
                <span className="text-fg">{w.label}</span> {w.address ? shortAddr(w.address) : `(${w.missing} not set)`}
                {w.legs[0] && !w.legs[0].error ? ` · holds ${fmtWei(big(w.legs[0].balance), w.legs[0].decimals, w.legs[0].unit)}` : ""}
              </div>
            ))}
          </div>
          <div className="space-y-1">
            <div className="text-[12px] font-semibold text-fg">Fees collected</div>
            <div className="text-[11px] text-mut">Fee wallet {shortAddr(d.feeWallet.address)} holds <b className="text-fg">{fmtWei(big(d.feeWallet.arcUsdc), 18, "USDC")}</b> on Arc.</div>
            <div className="pt-1 text-[12px] font-semibold text-fg">No hot wallet</div>
            {d.noHotWallet.map((n) => <div key={n.label} className="text-[11px] text-mut"><span className="text-fg">{n.label}:</span> {n.why}</div>)}
          </div>
        </div>
      )}
    </div>
  );
}
