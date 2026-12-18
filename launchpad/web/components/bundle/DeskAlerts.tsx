"use client";
// HOLDER ALERTS (owner 2026-12-12: "alerts on wallets sold ... filter them by amount they bought or pnl, or wallet size..
// or avg holding ... a trigger of the buys ... or sells.. like a threshold, needs to be flexi"). The engine
// (useHolderAlerts) runs in the desk's market column while any rule is on: every NEW trade of the desk's receipt-only
// live feed (the terminal's tape, one row per swap; nothing before its success receipt) is matched against the token's
// rules with that wallet's Holder book row (the same /api/starknet/holder-book read the Holder book polls, shared by
// usePoll). No chain read per trade. One alert per transaction (dedupe), at most N toasts / notifications a minute
// ("+X more" after), every match in the in-page feed. Browser notifications are asked for only when turned on; the
// sound is a short tone made here (no file). Alerts run while this tab is open.
import { playAlertSound, speakAlert, testAlert } from "@/lib/client/alertSound";
import { ALERT_SOUNDS, ALERT_SOUND_NAMES, holderAlertSound, type AlertSoundId } from "@/lib/starknet/alertSounds";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useToast } from "@/components/Toast";
import { isOurs } from "@/lib/starknet/ourWallets";
import { ExternalLink } from "@/components/icons";
import type { TerminalTrade } from "@/lib/server/terminal";
import type { HolderBook } from "@/lib/server/starknet/holderBook";
import { canonical } from "@/lib/devWallets";
import { tapeKey } from "@/lib/bundleDesk";
import { STRK } from "@/lib/starknet/constants";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { osNotify } from "@/lib/client/osNotify";
import { fmtCompact, fmtUsdCompact, shortAddr } from "@/lib/format";
import { holdText, rowFigures, type HolderRow } from "@/lib/starknet/holderPnl";
import { cleanAmount, selectOnFocus, typedAmount } from "@/lib/starknet/deskInput";
import { useAlertRules, useAlertSettings } from "@/lib/client/deskAlerts";
import { disableDeskPush, enableDeskPush, useDeskPushPresence, useDeskPushState } from "@/lib/client/deskPush";
import { useWalletLabels } from "@/lib/client/deskLayout";
import {
  ALERT_PRESETS, ALERT_TAGS, ALERT_TAG_NAMES, describeRule, drainHeld, gate, GATE0, matching, newRule, walletFacts,
  type AlertRule, type AlertTrade, type GateState, type Range, type WalletFacts,
} from "@/lib/starknet/holderAlerts";

export interface AlertItem {
  id: string; at: number; time: number; txHash: string; trader: string; side: "buy" | "sell"; valueUsd: number | null; valueStrk: number | null;
  pnlUsd: number | null; holdSec: number | null; tags: string[]; rules: string[]; others: number; quiet: boolean;
}

const STRK_C = canonical(STRK.address);
const strkOf = (t: TerminalTrade & { pool?: string }, pairIsStrk: boolean): number | null =>
  t.pool ? (t.pool.split(":").slice(0, 2).map(canonical).includes(STRK_C) && t.quoteAmount > 0 ? t.quoteAmount : null) : pairIsStrk && t.quoteAmount > 0 ? t.quoteAmount : null;
const tagList = (f: WalletFacts): string[] => [
  ...(f.insider ? ["DEV / insider"] : []), ...(f.desk ? ["desk"] : []), ...(f.allocation ? ["allocation"] : []),
  ...(f.exited ? ["exited"] : []), ...(f.soldAll ? ["sold all"] : []), ...(f.newBuyer ? ["new buyer"] : []),
];

/** A short test tone (kept for callers that just need "a sound"); real alerts play their own sound. */
export function beep(id: AlertSoundId = "buy") { playAlertSound(id); }

/** The alert engine: returns the feed (newest first). Runs while mounted, for this token's rules that are on. */
export function useHolderAlerts({ token, trades, devs, mine, priceUsd, strkUsd, quoteSym }: {
  token: string; trades: readonly TerminalTrade[]; devs: ReadonlySet<string>; mine: ReadonlySet<string>; priceUsd: number; strkUsd: number; quoteSym: string;
}): { feed: AlertItem[]; clear: () => void; bookReady: boolean } {
  const toast = useToast();
  const [rules] = useAlertRules(token);
  const [settings] = useAlertSettings();
  const active = rules.some((r) => r.on);
  // an open desk keeps the server's tab-closed push quiet for this wallet (lib/client/deskPush.ts): never both
  useDeskPushPresence({ token, devs, mine });
  // the Holder book rows (one shared read with the Holder book card)
  // background: the alerts keep running while this tab is hidden (owner 2026-12-13)
  const q = usePoll<HolderBook>(active ? withBase(`/api/starknet/holder-book?token=${token}`) : null, { every: 60_000, background: active });
  const rows = useMemo(() => new Map<string, HolderRow>((q.data?.rows ?? []).map((r) => [canonical(r.address), r])), [q.data]);
  const [feed, setFeed] = useState<AlertItem[]>([]);
  const seen = useRef<Set<string> | null>(null);
  const gateS = useRef<GateState>(GATE0);
  const summary = useRef<ReturnType<typeof setTimeout> | null>(null);
  const live = useRef({ rules, settings, rows, devs, mine, priceUsd, strkUsd, quoteSym });
  live.current = { rules, settings, rows, devs, mine, priceUsd, strkUsd, quoteSym };
  useEffect(() => () => { if (summary.current) clearTimeout(summary.current); }, []);

  useEffect(() => {
    // the first batch is history: only trades that arrive after it can alert
    if (!seen.current) { if (trades.length) seen.current = new Set(trades.map(tapeKey)); return; }
    const fresh = trades.filter((t) => !seen.current!.has(tapeKey(t)));
    if (!fresh.length) return;
    for (const t of fresh) seen.current.add(tapeKey(t));
    const L = live.current;
    if (!L.rules.some((r) => r.on)) return;
    // one wallet's side of one transaction, legs merged
    const groups = new Map<string, AlertTrade>();
    for (const t of fresh) {
      const k = `${t.txHash.toLowerCase()}|${canonical(t.trader)}|${t.side}`;
      const s = strkOf(t as TerminalTrade & { pool?: string }, L.quoteSym === "STRK");
      const g = groups.get(k);
      if (!g) groups.set(k, { txHash: t.txHash, trader: t.trader, side: t.side, time: t.time, tokenAmount: t.tokenAmount, valueUsd: t.valueUsd > 0 ? t.valueUsd : null, valueStrk: s });
      else { g.tokenAmount += t.tokenAmount; g.valueUsd = g.valueUsd !== null && t.valueUsd > 0 ? g.valueUsd + t.valueUsd : null; g.valueStrk = g.valueStrk !== null && s !== null ? g.valueStrk + s : null; }
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const byTx = new Map<string, { t: AlertTrade; f: WalletFacts; rules: AlertRule[] }[]>();
    for (const t of groups.values()) {
      if (t.valueStrk === null && t.valueUsd !== null && L.strkUsd > 0) t.valueStrk = t.valueUsd / L.strkUsd;
      const k = canonical(t.trader);
      const row = L.rows.get(k);
      const fig = row ? rowFigures(row, L.priceUsd, nowSec) : null;
      const f = walletFacts(row, fig, t, { nowSec, insider: L.devs.has(k), desk: isOurs(k, L.mine) });
      const hit = matching(L.rules, t, f);
      if (!hit.length) continue;
      const tx = t.txHash.toLowerCase();
      byTx.set(tx, [...(byTx.get(tx) ?? []), { t, f, rules: hit }]);
    }
    const items: AlertItem[] = [];
    let throttled = false;
    for (const [tx, hits] of byTx) {
      const r = gate(gateS.current, tx, Date.now(), L.settings.perMin);
      gateS.current = r.s;
      if (r.verdict === "dup") continue;
      const top = hits.reduce((a, b) => ((b.t.valueUsd ?? 0) > (a.t.valueUsd ?? 0) ? b : a));
      const item: AlertItem = {
        id: tx, at: Date.now(), time: top.t.time, txHash: top.t.txHash, trader: top.t.trader, side: top.t.side, valueUsd: top.t.valueUsd, valueStrk: top.t.valueStrk,
        pnlUsd: top.f.pnlUsd, holdSec: top.f.holdSec, tags: tagList(top.f), rules: [...new Set(hits.flatMap((h) => h.rules.map((x) => x.name)))], others: hits.length - 1, quiet: r.verdict === "throttled",
      };
      items.push(item);
      if (r.verdict === "throttled") { throttled = true; continue; }
      const text = `${item.rules[0]}: ${shortAddr(item.trader)} ${item.side === "buy" ? "bought" : "sold"} ${fmtUsdCompact(item.valueUsd)}${item.others ? ` (+${item.others} wallets in this tx)` : ""}`;
      toast({ kind: "info", text });
      if (L.settings.notify && typeof Notification !== "undefined" && Notification.permission === "granted") {
        osNotify("STARKPad holder alert", text, tx, withBase(`/bundle?chain=starknet&token=${token}`));
      }
      if (L.settings.sound) {
        // owner 2026-12-12: every alert sounds, and each kind sounds different (the strongest rule that matched decides)
        const rule = top.rules.find((x) => x.sound !== "auto" && x.sound !== "none") ?? top.rules[0];
        playAlertSound(holderAlertSound(rule, { side: top.t.side, insider: !!top.f.insider, allocation: !!top.f.allocation, newBuyer: !!top.f.newBuyer, valueUsd: top.t.valueUsd }));
      }
      if (L.settings.voice) speakAlert(`${item.rules[0]}. ${item.side === "buy" ? "Bought" : "Sold"} ${fmtUsdCompact(item.valueUsd)}`);
    }
    if (items.length) setFeed((f) => [...items.reverse(), ...f].slice(0, 200));
    // "+X more": once the minute has passed, one summary for every alert the cap held back
    if (throttled && !summary.current) {
      summary.current = setTimeout(() => {
        summary.current = null;
        const d = drainHeld(gateS.current);
        gateS.current = d.s;
        if (d.held) toast({ kind: "info", text: `+${d.held} more holder alert${d.held === 1 ? "" : "s"} in the last minute (see the alert feed)` });
      }, 60_000);
    }
  }, [trades, toast]);

  return { feed, clear: () => setFeed([]), bookReady: !!q.data };
}

const field = "min-h-11 w-24 rounded-md border border-white/10 bg-black/30 px-2 font-mono text-[16px] text-fg outline-none focus:border-acc/50 focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-8 sm:text-[12px]";
const sel = "min-h-11 rounded-md border border-white/10 bg-black/30 px-1.5 text-fg outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:min-h-8";

/** A min / max pair (empty = open). */
function RangeIn({ label, r, set, unit }: { label: string; r: Range; set: (r: Range) => void; unit?: ReactNode }) {
  const [lo, setLo] = useState(r.min === null ? "" : String(r.min));
  const [hi, setHi] = useState(r.max === null ? "" : String(r.max));
  const commit = (a: string, b: string) => { const n = (v: string) => { const c = cleanAmount(v.replace(/^-/, "")); return c === "" ? null : (v.trim().startsWith("-") ? -1 : 1) * Number(c); }; set({ min: n(a), max: n(b) }); };
  const typed = (v: string, prev: string) => (v.trim().startsWith("-") ? "-" : "") + typedAmount(v, prev.replace(/^-/, ""));
  return (
    <fieldset className="flex flex-wrap items-center gap-1.5">
      <legend className="mb-1 w-full text-[11px] font-semibold text-mut">{label}</legend>
      <input value={lo} onChange={(e) => { const v = typed(e.target.value, lo); setLo(v); commit(v, hi); }} onFocus={selectOnFocus} inputMode="decimal" placeholder="min" aria-label={`${label} minimum`} className={field} />
      <span className="text-mut">to</span>
      <input value={hi} onChange={(e) => { const v = typed(e.target.value, hi); setHi(v); commit(lo, v); }} onFocus={selectOnFocus} inputMode="decimal" placeholder="max" aria-label={`${label} maximum`} className={field} />
      {unit}
    </fieldset>
  );
}

function RuleEditor({ r, set, onClose }: { r: AlertRule; set: (r: AlertRule) => void; onClose: () => void }) {
  return (
    <div className="space-y-3 rounded-lg border border-acc/30 bg-acc/[0.04] p-3" data-alert-editor>
      <div className="flex flex-wrap items-center gap-2">
        <input value={r.name} maxLength={60} onChange={(e) => set({ ...r, name: e.target.value })} onFocus={selectOnFocus} aria-label="Alert name" placeholder="Alert name"
          className="min-h-11 min-w-0 flex-1 rounded-md border border-white/10 bg-black/30 px-2 text-[16px] font-semibold text-fg outline-none focus:border-acc/50 sm:min-h-8 sm:text-[12px]" />
        <select value={r.side} onChange={(e) => set({ ...r, side: e.target.value as AlertRule["side"] })} aria-label="Side" className={sel}>
          <option value="sell">Sells</option><option value="buy">Buys</option><option value="either">Buys or sells</option>
        </select>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <RangeIn label="Trade size" r={r.size} set={(x) => set({ ...r, size: { ...r.size, ...x } })}
          unit={<select value={r.size.unit} onChange={(e) => set({ ...r, size: { ...r.size, unit: e.target.value as "usd" | "strk" } })} aria-label="Trade size unit" className={sel}><option value="usd">USD</option><option value="strk">STRK</option></select>} />
        <RangeIn label="Wallet invested in all (USD)" r={r.invested} set={(x) => set({ ...r, invested: x })} />
        <RangeIn label="Wallet P&L" r={r.pnl} set={(x) => set({ ...r, pnl: { ...r.pnl, ...x } })}
          unit={<select value={r.pnl.unit} onChange={(e) => set({ ...r, pnl: { ...r.pnl, unit: e.target.value as "usd" | "pct" } })} aria-label="P&L unit" className={sel}><option value="usd">USD</option><option value="pct">%</option></select>} />
        <RangeIn label="Wallet size (holding now)" r={r.wallet} set={(x) => set({ ...r, wallet: { ...r.wallet, ...x } })}
          unit={<select value={r.wallet.unit} onChange={(e) => set({ ...r, wallet: { ...r.wallet, unit: e.target.value as "tokens" | "pct" } })} aria-label="Wallet size unit" className={sel}><option value="tokens">tokens</option><option value="pct">% of supply</option></select>} />
        <RangeIn label="Hold time (hours)" r={r.holdH} set={(x) => set({ ...r, holdH: x })} unit={<span className="text-[11px] text-mut">h</span>} />
        <fieldset className="space-y-1">
          <legend className="mb-1 text-[11px] font-semibold text-mut">Only these wallets (any of)</legend>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {ALERT_TAGS.map((t) => (
              <label key={t} className="flex min-h-11 items-center gap-1.5 sm:min-h-7">
                <input type="checkbox" className="h-4 w-4 accent-[#EC796B]" checked={r.tags.includes(t)} onChange={() => set({ ...r, tags: r.tags.includes(t) ? r.tags.filter((x) => x !== t) : [...r.tags, t] })} />{ALERT_TAG_NAMES[t]}
              </label>
            ))}
            <label className="flex min-h-11 items-center gap-1.5 sm:min-h-7">
              <input type="checkbox" className="h-4 w-4 accent-[#EC796B]" checked={r.excludeDesk} onChange={() => set({ ...r, excludeDesk: !r.excludeDesk })} />Exclude our wallets (desk and platform)
            </label>
          </div>
        </fieldset>
      </div>
      <p className="text-[11px] text-mut">Every filter is optional; set ones must all hold (both ends included). A wallet whose figure is unknown never passes a filter on it. Figures are the Holder book&apos;s (refreshed every minute).</p>
      <button type="button" onClick={onClose} className="min-h-11 rounded-md bg-acc/20 px-4 font-semibold text-acc sm:min-h-8">Done</button>
    </div>
  );
}

/** The Holder alerts section's body: settings, rules, feed. */
export function DeskAlertsPanel({ token, feed, clear, onWallet, bookReady }: { token: string; feed: AlertItem[]; clear: () => void; onWallet: (a: string | null) => void; bookReady: boolean }) {
  const [rules, setRules] = useAlertRules(token);
  const [s, setS] = useAlertSettings();
  const labels = useWalletLabels();
  const toast = useToast();
  const [edit, setEdit] = useState<string | null>(null);
  const [per, setPer] = useState(String(s.perMin));
  useEffect(() => setPer(String(s.perMin)), [s.perMin]);
  const now = Math.floor(Date.now() / 1000);
  const add = (p: Partial<AlertRule> & { name?: string }) => {
    const id = `r${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
    setRules((l) => [...l, newRule(id, p)]);
    if (!p.side) setEdit(id);
  };
  const notifyOn = async (on: boolean) => {
    if (!on) { setS({ notify: false }); return; }
    if (typeof Notification === "undefined") { toast({ kind: "err", text: "This browser has no notifications." }); return; }
    const p = Notification.permission === "default" ? await Notification.requestPermission().catch(() => "denied" as NotificationPermission) : Notification.permission;
    if (p !== "granted") { toast({ kind: "err", text: "Notifications are blocked for this site in the browser's settings." }); setS({ notify: false }); return; }
    setS({ notify: true });
  };
  const push = useDeskPushState();
  const [pushBusy, setPushBusy] = useState(false);
  const pushOn = async (on: boolean) => {
    setPushBusy(true);
    try {
      if (on) { await enableDeskPush(); toast({ kind: "ok", text: "Alerts will reach this device while the desk tab is closed (the browser must stay running)." }); }
      else await disableDeskPush();
    } catch (e) { toast({ kind: "err", text: e instanceof Error ? e.message : "Couldn't change tab-closed alerts." }); }
    finally { setPushBusy(false); }
  };
  const chip = (on: boolean) => `inline-flex min-h-11 items-center rounded-full border px-3 font-semibold transition sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${on ? "border-acc/50 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`;
  return (
    <div className="space-y-3 text-xs" data-desk-alerts>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-pressed={s.notify} onClick={() => void notifyOn(!s.notify)} className={chip(s.notify)} data-alert-notify>Browser notifications</button>
        <button type="button" aria-pressed={s.sound} onClick={() => { setS({ sound: !s.sound }); if (!s.sound) beep(); }} className={chip(s.sound)} data-alert-sound>Sound</button>
        <button type="button" aria-pressed={s.voice} onClick={() => { setS({ voice: !s.voice }); if (!s.voice) speakAlert("Voice alerts on"); }} className={chip(s.voice)} title="Speaks each alert out loud, holder alerts and STRK price alerts" data-alert-voice>Voice</button>
        <button type="button" onClick={() => testAlert(s.sound, s.voice)} className="min-h-11 rounded-lg border border-white/15 px-3 font-semibold text-fg/85 hover:border-white/30 sm:min-h-8" title="Plays a sample alert: the sound, then the spoken line. If you hear nothing, check the tab is not muted and the computer's volume" data-alert-test>Test alert</button>
        <label className="flex items-center gap-1 text-mut">At most
          <input value={per} onChange={(e) => { const v = e.target.value.replace(/[^0-9]/g, ""); setPer(v); const n = Number(v); if (n >= 1) setS({ perMin: Math.min(60, n) }); }} onFocus={selectOnFocus} inputMode="numeric" aria-label="Alerts per minute" className={`${field} !w-14`} />
          a minute
        </label>
        {push.enabled && (
          <button type="button" aria-pressed={push.on} disabled={pushBusy} onClick={() => void pushOn(!push.on)} className={`${chip(push.on)} disabled:opacity-50`}
            title="Holder and STRK price alerts reach this device as notifications while the desk tab is closed (the browser must keep running). Uses your saved desk alerts; while a desk tab is open, the tab alerts instead, never both" data-alert-push>
            Push to this device when the tab is closed
          </button>
        )}
        <span className="text-[11px] text-mut">{push.enabled && push.on ? "Tab closed: pushed to this device." : "Alerts run while this tab is open."}</span>
      </div>

      <div className="space-y-1.5" data-alert-rules>
        {!rules.length && <p className="rounded-lg border border-dashed border-white/10 px-3 py-4 text-center text-mut">No alert rules for this token yet. Add a preset below or build your own: sells over a size, insider sells, new buyers, wallets in profit selling all.</p>}
        {rules.map((r) => (
          <div key={r.id} className="space-y-2 rounded-lg border border-white/[0.07] px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" role="switch" aria-checked={r.on} aria-label={`${r.name} on`} onClick={() => setRules((l) => l.map((x) => (x.id === r.id ? { ...x, on: !x.on } : x)))}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${r.on ? "bg-[#EC796B]" : "bg-white/15"}`} data-alert-toggle>
                <span className={`inline-block h-5 w-5 rounded-full bg-white transition ${r.on ? "translate-x-5" : "translate-x-0.5"}`} />
              </button>
              <span className="font-semibold">{r.name}</span>
              <span className="min-w-0 flex-1 text-[11px] text-mut">{describeRule(r)}</span>
              <select value={r.sound} aria-label={`${r.name}: sound`} title="This alert's sound. Automatic picks by what happened: buy, sell, new holder, big buy, big sell, DEV / insider"
                onChange={(e) => { const v = e.target.value as AlertSoundId; setRules((l) => l.map((x) => (x.id === r.id ? { ...x, sound: v } : x))); if (v !== "auto") playAlertSound(v); }}
                className="min-h-11 max-w-[11rem] rounded-md border border-white/10 bg-transparent px-1.5 text-[11px] text-fg/85 sm:min-h-7" data-alert-rule-sound>
                {ALERT_SOUNDS.map((id) => <option key={id} value={id} className="bg-[#111]">{ALERT_SOUND_NAMES[id]}</option>)}
              </select>
              <button type="button" onClick={() => playAlertSound(r.sound === "auto" ? holderAlertSound(r, { side: r.side === "sell" ? "sell" : "buy", newBuyer: r.tags.includes("newBuyer"), insider: r.tags.includes("insider"), valueUsd: r.size.min }) : r.sound)}
                className="min-h-11 rounded-md px-1.5 text-[11px] text-mut hover:text-acc sm:min-h-7" aria-label={`Play the sound of ${r.name}`} data-alert-rule-play>Play</button>
              <button type="button" onClick={() => setEdit(edit === r.id ? null : r.id)} className="min-h-11 rounded-md px-2 text-acc hover:underline sm:min-h-7">{edit === r.id ? "Close" : "Edit"}</button>
              <button type="button" onClick={() => { if (window.confirm(`Delete the alert "${r.name}"?`)) setRules((l) => l.filter((x) => x.id !== r.id)); }} className="min-h-11 rounded-md px-2 text-mut hover:text-down sm:min-h-7">Delete</button>
            </div>
            {edit === r.id && <RuleEditor r={r} set={(n) => setRules((l) => l.map((x) => (x.id === r.id ? n : x)))} onClose={() => setEdit(null)} />}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {rules.length > 0 && (
            <button type="button" data-alert-all
              onClick={() => { const on = !rules.some((r) => r.on); setRules((l) => l.map((x) => ({ ...x, on }))); }}
              title="Owner 2026-12-12: switch every alert of this token off (or back on) in one click; each alert keeps its own switch too"
              className="min-h-11 rounded-lg border border-white/15 px-3 font-semibold text-fg/85 hover:border-white/30 sm:min-h-8">
              {rules.some((r) => r.on) ? "Turn all alerts off" : "Turn all alerts on"}
            </button>
          )}
          <button type="button" onClick={() => add({ name: "New alert" })} className="min-h-11 rounded-lg border border-acc/40 px-3 font-semibold text-acc sm:min-h-8" data-alert-add>Add alert</button>
          <select value="" onChange={(e) => { const p = ALERT_PRESETS.find((x) => x.name === e.target.value); if (p) add({ name: p.name, ...p.rule }); }} aria-label="Add a preset" className={sel} data-alert-presets>
            <option value="">Add a preset…</option>
            {ALERT_PRESETS.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
          </select>
        </div>
      </div>

      <div className="space-y-1" data-alert-feed>
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-mut">Alert feed {feed.length ? `(${feed.length})` : ""}</h3>
          {feed.length > 0 && <button type="button" onClick={clear} className="min-h-11 px-2 text-mut hover:text-fg sm:min-h-7">Clear</button>}
        </div>
        {!feed.length ? (
          <p className="py-3 text-center text-mut">{rules.some((r) => r.on) ? (bookReady ? "Watching new trades. Matches show here, newest first." : "Reading the Holder book, then watching new trades…") : "Turn a rule on to start watching new trades."}</p>
        ) : (
          <ul className="space-y-1 overflow-auto overscroll-contain" style={{ maxHeight: "var(--desk-h, 420px)" }}>
            {feed.map((a) => {
              const k = canonical(a.trader), name = labels[k]?.name;
              return (
                <li key={a.id} className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border px-2.5 py-1.5 ${a.side === "sell" ? "border-down/20" : "border-up/20"}`} data-alert-item>
                  <span className="text-mut" title={new Date(a.time * 1000).toLocaleString()}>{holdText(now - a.time)} ago</span>
                  <span className={`rounded px-1.5 font-semibold ${a.side === "buy" ? "bg-up/[0.14] text-up" : "bg-down/[0.14] text-down"}`}>{a.side === "buy" ? "Buy" : "Sell"}</span>
                  <span className="num font-semibold">{fmtUsdCompact(a.valueUsd)}</span>
                  <span className="num text-mut">{a.valueStrk === null ? "-" : `${fmtCompact(a.valueStrk)} STRK`}</span>
                  {name && <span className="font-semibold">{name}</span>}
                  <span className="font-mono">{shortAddr(a.trader)}</span>
                  {a.tags.map((t) => <span key={t} className={`rounded px-1 text-[10px] font-bold ${t === "DEV / insider" ? "bg-warn/15 text-warn" : "border border-white/15 text-mut"}`}>{t}</span>)}
                  <span className="text-mut">P&L <span className={a.pnlUsd === null ? "" : a.pnlUsd >= 0 ? "text-up" : "text-down"}>{a.pnlUsd === null ? "-" : `${a.pnlUsd >= 0 ? "+" : "-"}${fmtUsdCompact(Math.abs(a.pnlUsd))}`}</span></span>
                  <span className="text-mut">held {a.holdSec === null ? "-" : holdText(a.holdSec)}</span>
                  {a.others > 0 && <span className="text-mut">+{a.others} wallets in this tx</span>}
                  <span className="text-[10px] text-acc">{a.rules.join(", ")}{a.quiet ? " (over the per-minute cap: no toast)" : ""}</span>
                  <span className="ml-auto flex items-center gap-1">
                    <button type="button" onClick={() => onWallet(a.trader)} className="min-h-11 rounded-md px-1.5 text-acc hover:underline sm:min-h-7" data-alert-filter>Filter trades to this wallet</button>
                    <a href={`https://voyager.online/tx/${a.txHash}`} target="_blank" rel="noreferrer" aria-label="Open the transaction on Voyager" className="inline-grid h-11 w-11 place-items-center text-mut hover:text-acc sm:h-7 sm:w-7"><ExternalLink size={12} /></a>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
