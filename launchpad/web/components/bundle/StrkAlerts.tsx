"use client";
// STRK / USD zone and level alerts (owner 2026-12-12: "we need to have alerts there for zones"), in the STRK card:
// add a level or a zone (type it, or click the Simple chart to fill the price), pick enter / leave / cross up / cross
// down / % move within minutes, once or repeating with a cooldown. The runner lives in the market column, so it runs
// while the desk is open, on the shared cached STRK feed (/api/starknet/strk-chart?tf=1m, polled every 15 s while an
// alert is on; no per-user Binance read). Delivery as the Holder alerts: this feed, a toast, the browser notification
// and the sound when those are turned on (one setting for both). A stale or unknown price never fires.
import { useEffect, useRef, useState } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { osNotify } from "@/lib/client/osNotify";
import { fmtUsd } from "@/lib/format";
import { useToast } from "@/components/Toast";
import { playAlertSound, speakAlert } from "@/lib/client/alertSound";
import { strkAlertSound } from "@/lib/starknet/alertSounds";
import { useAlertSettings } from "@/lib/client/deskAlerts";
import { useDeskPushPresence } from "@/lib/client/deskPush";
import { clearStrkFired, pushStrkFired, setPendingLevel, setStrkAlerts, usePendingLevel, useStrkAlerts, useStrkFired } from "@/lib/client/strkAlerts";
import { describeStrkAlert, newStrkAlert, pushPrice, stepStrkAlerts, STRK_ALERT_KINDS, type PricePoint, type StrkAlertKind } from "@/lib/starknet/strkAlerts";
import { cleanAmount, selectOnFocus, typedAmount } from "@/lib/starknet/deskInput";
import type { StrkChart } from "@/lib/strkKlines";

export const STRK_ALERT_POLL_MS = 15_000;
const fmtP = (n: number) => fmtUsd(n);

/** The alert engine (mounted with the desk's market column). */
export function useStrkAlertRunner() {
  const [alerts] = useStrkAlerts();
  const [s] = useAlertSettings();
  const toast = useToast();
  useDeskPushPresence();
  const active = alerts.some((a) => a.on && !a.done);
  const q = usePoll<StrkChart>(active ? withBase("/api/starknet/strk-chart?tf=1m") : null, { every: STRK_ALERT_POLL_MS, background: active });
  const prev = useRef<number | null>(null);
  const hist = useRef<PricePoint[]>([]);
  const lastAt = useRef(0);
  const S = useRef({ s, toast });
  S.current = { s, toast };
  useEffect(() => {
    const d = q.data;
    if (!d || d.at === lastAt.current) return;
    lastAt.current = d.at;
    // a stale answer (the last good read, served while Binance doesn't answer) is not a new price
    const price = d.stale ? null : d.price;
    const now = Date.now();
    const { alerts: next, fired } = stepStrkAlerts(alerts, prev.current, price, hist.current, now);
    const before = prev.current;
    hist.current = pushPrice(hist.current, price, now);
    if (price !== null) prev.current = price;
    if (!fired.length) return;
    setStrkAlerts((l) => l.map((a) => next.find((b) => b.id === a.id) ?? a));
    for (const a of fired) {
      const text = `${a.name ? `${a.name}: ` : ""}${describeStrkAlert(a, fmtP).replace(/, (once|repeats.*)$/, "")} (now ${fmtP(price!)})`;
      pushStrkFired({ id: `${a.id}:${now}`, at: now, text, price: price! });
      S.current.toast({ kind: "ok", text });
      if (S.current.s.notify && typeof Notification !== "undefined" && Notification.permission === "granted") {
        osNotify("STARKPad STRK alert", text, a.id, withBase("/bundle?chain=starknet"));
      }
      if (S.current.s.sound) playAlertSound(strkAlertSound(a.kind, before === null || price! >= before));
      if (S.current.s.voice) speakAlert(`STRK ${price! >= (before ?? price!) ? "up" : "down"}: ${text}`);
    }
    // (alerts are read at the tick; their own updates must not re-run it)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data]);
}

const field = "min-h-11 w-24 rounded-md border border-white/10 bg-black/30 px-2 font-mono text-[16px] text-fg outline-none focus:border-acc/50 focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-8 sm:text-[12px]";

/** The alert list, the add form and the fired feed (inside the STRK card). */
export function StrkAlertsPanel({ price }: { price: number | null }) {
  const [alerts] = useStrkAlerts();
  const fired = useStrkFired();
  const pending = usePendingLevel();
  const [kind, setKind] = useState<StrkAlertKind>("crossUp");
  const [lo, setLo] = useState(""), [hi, setHi] = useState(""), [pct, setPct] = useState("2"), [mins, setMins] = useState("15");
  const [repeat, setRepeat] = useState(false), [cool, setCool] = useState("5"), [name, setName] = useState("");
  useEffect(() => {
    if (pending === null) return;
    const v = String(Number(pending.toPrecision(5)));
    if (kind === "move") setKind("crossUp");
    if ((kind === "enter" || kind === "exit") && lo && !hi) setHi(v); else setLo(v);
    setPendingLevel(null);
  }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps
  const zone = kind === "enter" || kind === "exit", level = kind === "crossUp" || kind === "crossDown";
  const n = (v: string) => { const x = Number(cleanAmount(v)); return Number.isFinite(x) && x > 0 ? x : null; };
  const ok = zone ? n(lo) !== null && n(hi) !== null : level ? n(lo) !== null : n(pct) !== null && n(mins) !== null;
  const add = () => {
    if (!ok) return;
    const id = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
    setStrkAlerts((l) => [...l, newStrkAlert(id, { kind, name: name.trim().slice(0, 60), lo: zone || level ? n(lo) : null, hi: zone ? n(hi) : null, pct: kind === "move" ? n(pct) : null, mins: kind === "move" ? n(mins) : null, repeat, cooldownMin: Math.min(1440, Math.max(0, Number(cool) || 0)) })]);
    setLo(""); setHi(""); setName("");
  };
  return (
    <div className="space-y-2 border-t border-white/[0.06] pt-2 text-xs" data-strk-alerts>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-display text-[13px] font-bold">STRK price alerts <span className="font-normal text-mut">({alerts.filter((a) => a.on && !a.done).length} active)</span></span>
        <span className="text-[10px] text-mut">Click the Simple chart to fill a price. Alerts run while this tab is open (and reach this device with the tab closed when "Push to this device" is on in the Holder alerts settings); notifications and sound follow those settings.</span>
      </div>
      <div className="flex flex-wrap items-end gap-2" data-strk-alert-form>
        <label className="flex flex-col gap-0.5 text-mut">When
          <select value={kind} onChange={(e) => setKind(e.target.value as StrkAlertKind)} className="min-h-11 rounded-md border border-white/10 bg-black/30 px-1.5 text-fg outline-none sm:min-h-8" aria-label="Alert type">
            {(Object.keys(STRK_ALERT_KINDS) as StrkAlertKind[]).map((k) => <option key={k} value={k}>{STRK_ALERT_KINDS[k]}</option>)}
          </select>
        </label>
        {(zone || level) && (
          <label className="flex flex-col gap-0.5 text-mut">{zone ? "Zone low $" : "Price $"}
            <input id="strk-alert-price" value={lo} onChange={(e) => setLo(typedAmount(e.target.value, lo))} onFocus={selectOnFocus} inputMode="decimal" autoComplete="off" placeholder={price ? String(Number(price.toPrecision(4))) : "0.0"} aria-label={zone ? "Zone low" : "Level"} className={field} />
          </label>
        )}
        {zone && (
          <label className="flex flex-col gap-0.5 text-mut">Zone high $
            <input value={hi} onChange={(e) => setHi(typedAmount(e.target.value, hi))} onFocus={selectOnFocus} inputMode="decimal" autoComplete="off" placeholder="0.0" aria-label="Zone high" className={field} />
          </label>
        )}
        {kind === "move" && (
          <>
            <label className="flex flex-col gap-0.5 text-mut">At least %
              <input value={pct} onChange={(e) => setPct(typedAmount(e.target.value, pct))} onFocus={selectOnFocus} inputMode="decimal" autoComplete="off" aria-label="Percent move" className={`${field} !w-16`} />
            </label>
            <label className="flex flex-col gap-0.5 text-mut">within min
              <input value={mins} onChange={(e) => setMins(e.target.value.replace(/[^0-9]/g, ""))} onFocus={selectOnFocus} inputMode="numeric" autoComplete="off" aria-label="Within minutes" className={`${field} !w-16`} />
            </label>
          </>
        )}
        <label className="flex min-h-11 items-center gap-1 text-mut sm:min-h-8"><input type="checkbox" checked={repeat} onChange={(e) => setRepeat(e.target.checked)} className="h-4 w-4 accent-[#EC796B]" /> Repeat</label>
        {repeat && (
          <label className="flex flex-col gap-0.5 text-mut">Cooldown min
            <input value={cool} onChange={(e) => setCool(e.target.value.replace(/[^0-9]/g, ""))} onFocus={selectOnFocus} inputMode="numeric" autoComplete="off" aria-label="Cooldown minutes" className={`${field} !w-16`} />
          </label>
        )}
        <label className="flex flex-col gap-0.5 text-mut">Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoComplete="off" placeholder="optional" aria-label="Alert name" className={`${field} !w-28 !font-sans`} />
        </label>
        <button type="button" onClick={add} disabled={!ok} className="btn btn-primary !min-h-11 px-3 text-[12px] disabled:opacity-40 sm:!min-h-8" data-strk-alert-add>Add STRK alert</button>
      </div>
      {alerts.length > 0 && (
        <ul className="space-y-1" data-strk-alert-list>
          {alerts.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-2 rounded-md border border-white/[0.06] px-2 py-1">
              <button type="button" role="switch" aria-checked={a.on && !a.done} aria-label={`${a.name || "STRK alert"} on`} onClick={() => setStrkAlerts((l) => l.map((x) => (x.id === a.id ? { ...x, on: !(x.on && !x.done), done: false, firedAt: null } : x)))}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${a.on && !a.done ? "bg-[#EC796B]" : "bg-white/15"}`}>
                <span className={`inline-block h-5 w-5 rounded-full bg-white transition ${a.on && !a.done ? "translate-x-5" : "translate-x-0.5"}`} />
              </button>
              <span className="min-w-0 flex-1">{a.name ? <b className="mr-1 text-fg">{a.name}</b> : null}{describeStrkAlert(a, fmtP)}{a.done ? <span className="text-mut"> · fired, turn on to arm again</span> : null}</span>
              <button type="button" onClick={() => setStrkAlerts((l) => l.filter((x) => x.id !== a.id))} className="min-h-11 rounded-md px-2 text-mut hover:text-down sm:min-h-7" aria-label="Delete this STRK alert">Delete</button>
            </li>
          ))}
        </ul>
      )}
      {fired.length > 0 && (
        <div className="space-y-1" data-strk-alert-feed>
          <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-mut"><span>Fired</span><button type="button" onClick={clearStrkFired} className="min-h-11 px-2 normal-case hover:text-fg sm:min-h-6">Clear</button></div>
          {fired.slice(0, 20).map((f) => <p key={f.id} className="text-[11px]"><span className="num text-mut">{new Date(f.at).toLocaleTimeString()}</span> {f.text}</p>)}
        </div>
      )}
    </div>
  );
}
