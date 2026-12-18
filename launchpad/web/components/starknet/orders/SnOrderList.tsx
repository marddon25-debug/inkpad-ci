"use client";
// A wallet's Starknet advanced orders as a list, shared by the token page (one token) and Portfolio (every token):
// each order's size, trigger and state (Active, Triggered, Filled with its tx, Partly filled, Cancelled, Failed with
// the reason), Cancel (the same signed session: no wallet popup), Edit (price / size: the old order is cancelled and
// the new one placed in one write, so it can never fire twice) and Cancel all. A cancelled order leaves the server's
// watcher with that same write.
import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { T, useT } from "@/lib/i18n/client";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import type { Connected } from "@/lib/client/communityWallets";
import { fmtAmount, fmtPrice, fmtUsdCompact } from "@/lib/format";
import { orderKindLabel } from "@/lib/live/orders";
import { parseOrderNum, snOrderState, snPriceEq, type SnOrder } from "@/lib/starknet/orderOps";
import { cancelAllSnOrders, replaceSnOrder, updateSnOrder, isSnTwap, snDcaDue, twapSnOrder } from "@/lib/client/starknetConditions";
import { twapProgress } from "@/lib/live/twap";
import { ExternalLink } from "@/components/icons";

const voyagerTx = (h: string) => `https://voyager.online/tx/${h}`;
const fmtTrig = (v: number | undefined, basis: SnOrder["basis"]) => (!(Number(v) > 0) ? "-" : basis === "mcap" ? `${fmtUsdCompact(Number(v))} mcap` : fmtPrice(Number(v)));

export function sizeText(o: SnOrder): string {
  if (o.sizePct) return `${o.sizePct}% of position`;
  return o.side === "buy" ? `${fmtAmount(Number(o.amount))} STRK` : `${fmtAmount(Number(o.amount))} $${o.symbol}`;
}
export function triggerText(o: SnOrder): string {
  const b = o.basis ?? "price";
  if (o.kind === "limit") return `${o.side === "buy" ? "at or below" : "at or above"} ${fmtTrig(o.limitPrice, b)}`;
  if (o.kind === "stop") return `${(o.trigger ?? (o.side === "sell" ? "below" : "above")) === "below" ? "falls to" : "rises to"} ${fmtTrig(o.limitPrice, b)}`;
  if (o.kind === "bracket") return `TP ${fmtTrig(o.tpPrice, b)} · SL ${fmtTrig(o.slPrice, b)}`;
  if (o.kind === "trailing") return `${o.trail}% below the peak`;
  if (o.kind === "move") return `${(o.movePct ?? 0) > 0 ? "+" : ""}${o.movePct}% move`;
  if (isSnTwap(o) && o.dca) { const p = twapProgress(o); return `TWAP ${p.filled}/${o.dca.rounds}${p.skipped ? `, ${p.skipped} skipped` : ""}${o.dca.paused ? " · paused" : snDcaDue(o) ? " · slice due" : ""}`; }
  if (o.kind === "dca" && o.dca) return `${o.dca.done}/${o.dca.rounds} rounds${snDcaDue(o) ? " · due" : ""}`;
  return "";
}
const TONE = { live: "border-[#3ee08f]/40 text-[#3ee08f]", warn: "border-warn/50 text-warn", ok: "border-sky-400/40 text-sky-300", mut: "border-white/15 text-mut", bad: "border-danger/50 text-danger" } as const;
export function StateChip({ o, fired }: { o: SnOrder; fired?: boolean }) {
  const s = fired && o.status === "armed" ? { label: "Triggered" as const, tone: "warn" as const, detail: undefined } : snOrderState(o);
  return <span title={s.detail} data-order-state={s.label} className={clsx("shrink-0 rounded-full border px-1.5 py-px text-[9.5px] font-bold uppercase tracking-wide", TONE[s.tone])}><T>{s.label}</T></span>;
}

/** Which fields an edit changes, per kind (DCA / TWAP are cancelled and placed again instead). */
const editable = (o: SnOrder) => o.status === "armed" && o.kind !== "dca";

export function SnOrderList({ conn, maker, open, history, localFired, onChanged, token, showToken, historyMax = 5 }: {
  conn: Connected | null; maker: string | undefined; open: SnOrder[]; history: SnOrder[]; localFired?: Record<string, string>;
  onChanged: () => void; token?: string; showToken?: boolean; historyMax?: number;
}) {
  const toast = useToast();
  const { t } = useT();
  const [busy, setBusy] = useState("");
  const [edit, setEdit] = useState<{ id: string; a: string; b: string; size: string } | null>(null);

  async function cancel(o: SnOrder) {
    if (!conn || !maker) return;
    setBusy(o.id);
    try { await updateSnOrder(conn, maker, o.id, "cancel"); toast({ kind: "ok", text: `${orderKindLabel(o)} cancelled` }); } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); onChanged(); }
  }
  async function cancelAll() {
    if (!conn || !maker) return;
    setBusy("all");
    try { const ids = await cancelAllSnOrders(conn, maker, token); toast({ kind: "ok", text: `${ids.length} order${ids.length === 1 ? "" : "s"} cancelled` }); } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); onChanged(); }
  }
  function startEdit(o: SnOrder) {
    const a = o.kind === "bracket" ? o.tpPrice : o.kind === "trailing" ? o.trail : o.kind === "move" ? o.movePct : o.limitPrice;
    setEdit({ id: o.id, a: String(a ?? ""), b: o.kind === "bracket" ? String(o.slPrice ?? "") : "", size: o.sizePct ? String(o.sizePct) : o.amount });
  }
  async function saveEdit(o: SnOrder) {
    if (!conn || !maker || !edit) return;
    // the strict reader (orderOps.parseOrderNum): "1.6042e-7" was read as 1.60427, "50K" as 50; junk is refused
    const n = (s: string, opts?: { signed?: boolean; pct?: boolean }) => parseOrderNum(s, opts);
    setBusy(o.id);
    try {
      const pct = o.sizePct ? n(edit.size, { pct: true }) : undefined;
      const a = n(edit.a, o.kind === "move" ? { signed: true, pct: true } : o.kind === "trailing" ? { pct: true } : undefined);
      const b = o.kind === "bracket" ? n(edit.b) : 0;
      if ([pct ?? 0, a, b].some((x) => Number.isNaN(x))) throw new Error(t("Enter a valid number: digits and one decimal point (K, M or B for thousands, millions, billions)."));
      const amount = o.sizePct ? (Number(o.amount) * (pct! / o.sizePct)).toFixed(6).replace(/\.?0+$/, "") || o.amount : String(edit.size).replace(/[^\d.]/g, "");
      await replaceSnOrder(conn, maker, o.id, {
        token: o.token, symbol: o.symbol, side: o.side, kind: o.kind, amount, slippageBps: o.slippageBps, basis: o.basis, trigger: o.trigger,
        ...(pct ? { sizePct: pct } : {}),
        ...(o.kind === "limit" || o.kind === "stop" ? { limitPrice: a } : {}),
        ...(o.kind === "bracket" ? { tpPrice: a, slPrice: b } : {}),
        // (a market-cap order edited while the server has no market cap is stored on its price, not refused)
        ...(o.basis === "mcap" ? { priceEq: { limit: snPriceEq(a, o.lastPriceUsd, o.lastMcapUsd) || undefined, tp: snPriceEq(a, o.lastPriceUsd, o.lastMcapUsd) || undefined, sl: snPriceEq(b, o.lastPriceUsd, o.lastMcapUsd) || undefined } } : {}),
        ...(o.kind === "trailing" ? { trail: a } : {}),
        ...(o.kind === "move" ? { movePct: a } : {}),
        durationMs: [3_600_000, 86_400_000, 604_800_000].find((d) => d >= o.expiresAt - Date.now()) ?? 604_800_000,
      });
      toast({ kind: "ok", text: `${orderKindLabel(o)} updated` });
      setEdit(null);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); onChanged(); }
  }

  const rows = token ? open.filter((o) => o.token.toLowerCase() === token.toLowerCase()) : open;
  const past = (token ? history.filter((o) => o.token.toLowerCase() === token.toLowerCase()) : history).slice(0, historyMax);
  const href = (o: SnOrder) => (o.page === "token" ? `/starknet/curve/${o.token}` : `/terminal/${o.token}?chain=starknet`);
  const legTag = (o: SnOrder) => (o.role ? <span className="rounded bg-white/[0.06] px-1 text-[9px] font-bold uppercase text-mut" title="TP and SL placed together: when the stop-loss fills, the take-profits are cancelled; once the take-profits have sold the whole position, the stop-loss is cancelled (under 100%, it stays on for the rest)">{o.role === "tp" ? "TP" : "SL"} · OCO</span> : null);
  return (
    <div className="space-y-2 text-[11px] [@media(pointer:coarse)]:text-[13px]" data-sn-open-orders>
      <div className="flex items-center justify-between">
        <span className="font-semibold text-fg"><T>Open orders</T> <span className="num ms-1 rounded-full bg-white/[0.07] px-1.5 text-[10px]">{rows.length}</span></span>
        {rows.length > 1 && <button type="button" disabled={!!busy} onClick={cancelAll} className="rounded-md border border-danger/40 px-2 py-0.5 text-[10.5px] font-semibold text-danger hover:bg-danger/10 disabled:opacity-50 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-3 [@media(pointer:coarse)]:text-[13px]" data-cancel-all>{busy === "all" ? "…" : <T>Cancel all</T>}</button>}
      </div>
      {rows.length === 0 ? <p className="text-mut"><T>No open orders.</T></p> : (
        <ul className="space-y-1" aria-label="Open orders">
          {rows.map((o) => (
            <li key={o.id} className="rounded-lg border border-white/[0.07] px-2 py-1.5" data-order-id={o.id}>
              <div className="flex items-center gap-1.5">
                <StateChip o={o} fired={!!localFired?.[o.id]} />
                <span className={clsx("font-semibold", o.side === "buy" ? "text-[#3ee08f]" : "text-danger")}>{orderKindLabel(o)}</span>
                {legTag(o)}
                {showToken && <Link prefetch={false} href={href(o)} className="truncate font-semibold hover:text-[#EC796B]"><bdi dir="ltr">${o.symbol}</bdi></Link>}
                <span className="ms-auto flex shrink-0 items-center gap-2 [@media(pointer:coarse)]:gap-0">
                  {isSnTwap(o) && o.status === "armed" && conn && maker && (
                    <button type="button" disabled={!!busy} onClick={() => void twapSnOrder(conn, maker, o.id, o.dca!.paused ? "resume" : "pause").then(onChanged, (e) => toast({ kind: "err", text: walletError(e) }))} className="text-mut hover:text-fg [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] [@media(pointer:coarse)]:px-2 [@media(pointer:coarse)]:text-[13px]">{o.dca!.paused ? <T>Resume</T> : <T>Pause</T>}</button>
                  )}
                  {editable(o) && <button type="button" disabled={!!busy} onClick={() => (edit?.id === o.id ? setEdit(null) : startEdit(o))} className="text-mut hover:text-fg [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] [@media(pointer:coarse)]:px-2 [@media(pointer:coarse)]:text-[13px]" data-edit-order>{edit?.id === o.id ? <T>Close</T> : <T>Edit</T>}</button>}
                  <button type="button" disabled={!!busy} onClick={() => cancel(o)} className="text-mut hover:text-danger [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px] [@media(pointer:coarse)]:px-2 [@media(pointer:coarse)]:text-[13px]" data-cancel-order>{busy === o.id ? "…" : <T>Cancel</T>}</button>
                </span>
              </div>
              <div dir="ltr" className="mt-0.5 text-start text-mut [unicode-bidi:plaintext]">{sizeText(o)} · {triggerText(o)}{o.fromMcap ? ` · set on price (you typed ${fmtUsdCompact(o.fromMcap)} market cap; none could be read)` : ""}{o.status === "triggered" && o.reason ? ` · ${o.reason}` : ""}{o.sendNote ? ` · ${o.sendNote}` : ""}{o.presigned?.some((p) => p.before * 1000 > Date.now()) ? " · runs with the tab closed" : ""}</div>
              {o.dca && o.dca.rounds > 0 && <div aria-hidden data-order-progress className="mt-1 h-1 overflow-hidden rounded-full bg-white/[0.08]"><span className="block h-full rounded-full bg-[#EC796B]" style={{ width: `${Math.min(100, ((isSnTwap(o) ? twapProgress(o).filled : o.dca.done) / o.dca.rounds) * 100)}%` }} /></div>}
              {edit?.id === o.id && (
                <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                  <label className="text-mut">{o.kind === "trailing" ? "Trail %" : o.kind === "move" ? "Move %" : o.kind === "bracket" ? "Take profit" : o.basis === "mcap" ? "Market cap $" : "Price $"}
                    <input className="input mt-0.5 py-1 font-mono text-[11px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:text-base" inputMode="decimal" value={edit.a} onChange={(e) => setEdit({ ...edit, a: e.target.value })} />
                  </label>
                  {o.kind === "bracket" ? (
                    <label className="text-mut"><T>Stop loss</T><input className="input mt-0.5 py-1 font-mono text-[11px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:text-base" inputMode="decimal" value={edit.b} onChange={(e) => setEdit({ ...edit, b: e.target.value })} /></label>
                  ) : (
                    <label className="text-mut">{o.sizePct ? "Size % of position" : o.side === "buy" ? "STRK" : `$${o.symbol}`}
                      <input className="input mt-0.5 py-1 font-mono text-[11px] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:text-base" inputMode="decimal" value={edit.size} onChange={(e) => setEdit({ ...edit, size: e.target.value })} />
                    </label>
                  )}
                  <button type="button" disabled={!!busy} onClick={() => saveEdit(o)} className="col-span-2 rounded-lg bg-[#EC796B] py-1 font-bold text-[#1a0b08] disabled:opacity-50 [@media(pointer:coarse)]:min-h-[48px] [@media(pointer:coarse)]:text-sm" data-save-edit>{busy === o.id ? "…" : <T>Save (replaces the order)</T>}</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {past.length > 0 && (
        <details className="text-mut">
          <summary className="cursor-pointer select-none"><T>Recent</T> ({past.length})</summary>
          <ul className="mt-1 space-y-1">
            {past.map((o) => {
              const s = snOrderState(o);
              return (
                <li key={o.id} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.05] px-2 py-1" data-order-id={o.id}>
                  <StateChip o={o} />
                  <span>{orderKindLabel(o)}</span>
                  {legTag(o)}
                  {showToken && <bdi dir="ltr">${o.symbol}</bdi>}
                  <span dir="ltr" className="[unicode-bidi:plaintext]">{o.filled ? `${o.side === "buy" ? "got" : "sold"} ${fmtAmount(Number(o.filled))} $${o.symbol}` : sizeText(o)}</span>
                  {s.detail && <span className="text-[10px]">· {s.detail}</span>}
                  {o.txHash && <a href={voyagerTx(o.txHash)} target="_blank" rel="noreferrer" className="ms-auto text-[#EC796B] hover:underline">tx<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </div>
  );
}
