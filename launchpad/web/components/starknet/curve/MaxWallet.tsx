"use client";
// STARKPad curve pad v4's tiered max wallet in the app (rules and math: lib/starknet/maxWallet.ts; design:
// docs/STARKPAD_TIERED_MAX_WALLET.md). Renders only for v4: the callers pass nothing for any other launch.
// - MaxWalletBox: the curve launch form's rows (defaults 2% to $10K, 1.5% to $50K, then no limit), Off switch, preview.
// - MaxWalletNotice: above every curve buy (token page buy box, bulk buy): the cap, what this wallet holds and may still
//   buy, the next rows, a stricter tier landing soon, and "Buy the maximum". Unread = "-" and the buy waits.
// - MaxWalletBadge: "Max wallet 2%" on cards and the token header while a cap is in force.
// - MaxWalletTokenLine: the token page's line (the cap now and the rows above it).
// Numbers are on-chain reads only (max_wallet_status, max_wallet_tiers, balance_of); copy goes through the i18n catalog.
import clsx from "clsx";
import { useT } from "@/lib/i18n/client";
import {
  DEFAULT_TIERS_USD, MW_MAX_TIERS, maxWalletFormOut, maxWalletView, pctOfBps, tokens6, usdShort,
  type MaxWalletView, type MaxWalletWire, type TierRowUsd,
} from "@/lib/starknet/maxWallet";

type T = (en: string, vars?: Record<string, string | number>) => string;
const strk4 = (raw: bigint) => { const v = Number(raw) / 1e18; return v >= 100 ? Math.floor(v).toLocaleString("en-US") : (Math.floor(v * 10_000) / 10_000).toString(); };
const clock = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** The rows above the one in force, in words ("1.5% from $10K to $50K, no limit above $50K"). */
function nextWords(v: MaxWalletView, t: T): string {
  return v.next.map((r) => (r.bps >= 10_000
    ? t("no limit above {from}", { from: usdShort(r.fromUsd) })
    : r.toUsd !== null
    ? t("{pct} from {from} to {to}", { pct: pctOfBps(r.bps), from: usdShort(r.fromUsd), to: usdShort(r.toUsd) })
    : t("{pct} from {from}", { pct: pctOfBps(r.bps), from: usdShort(r.fromUsd) }))
    + (r.txBps < r.bps ? ` (${t("{pct} per buy", { pct: pctOfBps(r.txBps) })})` : "")).join(", ");
}

/** The launch form's rows. `on` / `rows` are the form's state; `mcap0` the opening market cap (raw STRK). */
export function MaxWalletBox({ on, rows, onChange, strkUsd, mcap0 }: {
  on: boolean; rows: TierRowUsd[]; onChange: (on: boolean, rows: TierRowUsd[]) => void; strkUsd: number; mcap0: bigint;
}) {
  const { t } = useT();
  const out = maxWalletFormOut(on, rows, strkUsd, mcap0);
  const setRow = (i: number, r: Partial<TierRowUsd>) => onChange(on, rows.map((x, j) => (j === i ? { ...x, ...r } : x)));
  const num = (s: string) => (s.trim() === "" ? NaN : Number(s.replace(/[^\d.]/g, "")));
  return (
    <section className="block" data-max-wallet-box aria-labelledby="sp-mw-title">
      <div className="flex items-baseline justify-between">
        <span id="sp-mw-title" className="text-[10.5px] uppercase tracking-wide text-mut">{t("Max per wallet")}</span>
        <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on, rows.length ? rows : DEFAULT_TIERS_USD.map((r) => ({ ...r })))}
          className={clsx("rounded-full border px-2.5 py-0.5 text-[11px] font-semibold", on ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.12] text-mut")} data-max-wallet-switch>
          {on ? t("On") : t("Off")}
        </button>
      </div>
      <p className="mt-0.5 text-[10.5px] text-mut">{t("Limit the max a wallet can buy from the curve while the market cap is small. After launch you can only remove it.")}</p>
      {on && (
        <div className="mt-1.5 space-y-1.5">
          {rows.map((r, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-1.5" data-max-wallet-row>
              <label className="block">
                <span className="text-[10px] text-mut">{t("From market cap")}</span>
                <input className="input mt-0.5 w-full py-1 font-mono text-xs" inputMode="decimal" disabled={i === 0} value={i === 0 ? "$0" : String(r.fromUsd)}
                  onChange={(e) => setRow(i, { fromUsd: num(e.target.value) })} aria-label={`${t("From market cap")} ${i + 1}`} />
              </label>
              <label className="block">
                <span className="text-[10px] text-mut">{t("Max %")}</span>
                <input className="input mt-0.5 w-full py-1 font-mono text-xs" inputMode="decimal" value={r.pct >= 100 ? t("No limit") : String(r.pct)}
                  onFocus={(e) => { if (r.pct >= 100) e.currentTarget.select(); }}
                  onChange={(e) => setRow(i, { pct: num(e.target.value) })} aria-label={`${t("Max %")} ${i + 1}`} />
              </label>
              <label className="block">
                <span className="text-[10px] text-mut">{t("Max per buy %")}</span>
                <input className="input mt-0.5 w-full py-1 font-mono text-xs" inputMode="decimal" placeholder={t("Same")} value={r.txPct === undefined || r.txPct === 0 ? "" : String(r.txPct)}
                  onChange={(e) => setRow(i, { txPct: e.target.value.trim() === "" ? undefined : num(e.target.value) })} aria-label={`${t("Max per buy %")} ${i + 1}`} />
              </label>
              <button type="button" className="min-h-[30px] rounded-lg border border-white/[0.08] px-2 text-[11px] text-mut hover:text-fg disabled:opacity-30" disabled={rows.length <= 1}
                onClick={() => onChange(on, rows.filter((_, j) => j !== i))} aria-label={`${t("Remove row")} ${i + 1}`}>{t("Remove row")}</button>
            </div>
          ))}
          {rows.length < MW_MAX_TIERS && (
            <button type="button" className="text-[11px] font-semibold text-[#EC796B] hover:underline"
              onClick={() => { const last = rows[rows.length - 1]; onChange(on, [...rows, { fromUsd: (last?.fromUsd || 0) * 2 || 10_000, pct: 100 }]); }}>{t("Add a row")}</button>
          )}
          {out.error
            ? <span className="block text-[11px] text-danger" role="alert">{t(out.error.key, out.error.vars)}</span>
            : out.start && (
              <span className="block text-[11px] text-fg" data-max-wallet-preview>
                {t("At launch, the max a wallet can buy from the curve is {tokens} tokens ({pct}).", { tokens: out.start.tokens === 0n ? t("No limit") : tokens6(out.start.tokens), pct: pctOfBps(out.start.bps) })}
                {out.start.txBps < out.start.bps ? ` ${t("Max per buy: {tokens} tokens ({pct}).", { tokens: tokens6(out.start.txTokens), pct: pctOfBps(out.start.txBps) })}` : ""}
              </span>
            )}
          <span className="block text-[10.5px] text-mut">{t("Max per buy is optional: empty means the same as the row's max per wallet; it can only be lower.")}</span>
          <span className="block text-[10.5px] text-mut">{t("Thresholds are converted to STRK at today's price and fixed at launch.")}</span>
          <span className="block text-[10.5px] text-mut">{t("A higher row starts once the market cap has stayed above it for 2 minutes and never goes back down. It limits buys from the curve, not what a wallet holds: sells and transfers are never limited, and several wallets can each buy up to the limit.")}</span>
        </div>
      )}
    </section>
  );
}

/**
 * Above a curve buy. `wire`: the state endpoint's `maxWallet` (undefined = no rule: renders nothing; null = unread).
 * `held`: this wallet's balance (null = unread). `roomStrk`: the plan's STRK for "Buy the maximum" (when over).
 */
export function MaxWalletNotice({ wire, held, symbol, strkUsd, chainNow, over, roomStrk, onBuyMax }: {
  wire: MaxWalletWire | null | undefined; held: bigint | null; symbol: string; strkUsd: number; chainNow?: number;
  over?: boolean; roomStrk?: bigint | null; onBuyMax?: (strk: bigint) => void;
}) {
  const { t } = useT();
  if (wire === undefined) return null;
  const v = maxWalletView(wire, held, strkUsd, chainNow);
  if (!v.known) {
    return <p className="mt-2 rounded-lg border border-warn/40 bg-warn/[0.06] px-2.5 py-1.5 text-[11px] text-warn" role="status" data-max-wallet-notice="unread">{t("Max per wallet: -. It could not be read, so buying waits until it loads.")}</p>;
  }
  if (!v.active || (v.cap === null && v.txCap === null)) return null;
  const sym = `$${symbol}`;
  const perBuy = v.txCap !== null && (v.cap === null || v.txCap < v.cap);
  const head = v.cap === null
    ? (v.untilStrk !== null
      ? t("Max per buy: {pct} of supply ({tokens} {symbol}) while market cap is under {mcap}.", { pct: pctOfBps(v.txBps), tokens: tokens6(v.txCap!), symbol: sym, mcap: usdShort(v.untilUsd) })
      : t("Max per buy: {pct} of supply ({tokens} {symbol}) until graduation.", { pct: pctOfBps(v.txBps), tokens: tokens6(v.txCap!), symbol: sym }))
    : v.untilStrk !== null
    ? t("Max a wallet can buy from the curve: {pct} of supply ({tokens} {symbol}) while market cap is under {mcap}.", { pct: pctOfBps(v.bps), tokens: tokens6(v.cap), symbol: sym, mcap: usdShort(v.untilUsd) })
    : t("Max a wallet can buy from the curve: {pct} of supply ({tokens} {symbol}) until graduation.", { pct: pctOfBps(v.bps), tokens: tokens6(v.cap), symbol: sym });
  const next = nextWords(v, t);
  return (
    <div className={clsx("mt-2 rounded-lg border px-2.5 py-1.5 text-[11px]", over ? "border-danger/50 bg-danger/[0.06]" : "border-white/[0.08] bg-white/[0.02]")} role="status" data-max-wallet-notice>
      <p className="text-fg">{head}</p>
      {perBuy && v.cap !== null && <p className="text-fg" data-max-wallet-per-buy>{t("Max per buy: {tokens} {symbol}.", { tokens: tokens6(v.txCap!), symbol: sym })}</p>}
      <p className="text-mut">{v.cap === null
        ? t("You hold {held}. One buy can get up to {room}.", { held: v.held === null ? "-" : tokens6(v.held), room: v.room === null ? "-" : tokens6(v.room) })
        : t("You hold {held}, you can buy up to {room} more.", { held: v.held === null ? "-" : tokens6(v.held), room: v.room === null ? "-" : tokens6(v.room) })}</p>
      {v.tightening && v.changesAt !== null && (
        <p className="text-warn" data-max-wallet-tightening>{t("The limit becomes {pct} at {time}: this buy can bring you to at most {tokens} {symbol}.", { pct: pctOfBps(v.cap === null ? v.txBps : v.bps), time: clock(v.changesAt), tokens: v.room === null ? "-" : tokens6((v.held ?? 0n) + v.room), symbol: sym })}</p>
      )}
      {next && <p className="text-mut">{t("Then: {next}.", { next })}</p>}
      {over && <p className="text-danger" role="alert">{perBuy && v.room !== null && v.room === v.txCap
        ? t("Over the max per buy: one buy can get up to {room} {symbol}.", { room: tokens6(v.room), symbol: sym })
        : t("Over the max a wallet can buy from the curve: this wallet can buy up to {room} more {symbol}.", { room: v.room === null ? "-" : tokens6(v.room), symbol: sym })}</p>}
      {over && onBuyMax && roomStrk != null && roomStrk > 0n && (
        <button type="button" className="mt-1 rounded-lg border border-[#3ee08f]/50 px-2 py-0.5 text-[11px] font-semibold text-[#3ee08f] hover:bg-[#3ee08f]/10" onClick={() => onBuyMax(roomStrk)} data-max-wallet-buy-max>
          {t("Buy the maximum ({amount} STRK)", { amount: strk4(roomStrk) })}
        </button>
      )}
    </div>
  );
}

/** "Max wallet 2%" (bps null = unread: "-"). Nothing when there is no cap in force. */
export function MaxWalletBadge({ bps, className }: { bps: number | null | undefined; className?: string }) {
  const { t } = useT();
  if (bps === undefined) return null;
  return <span className={clsx("rounded-full border border-[#EC796B]/40 px-2 py-0.5 text-[10px] font-semibold text-[#EC796B]", className)} data-max-wallet-badge>{t("Max wallet {pct}", { pct: bps === null ? "-" : pctOfBps(bps) })}</span>;
}

/** The badge value for a page's `maxWallet` (undefined: no rule / none in force; null: unread). */
export function badgeBpsOf(wire: MaxWalletWire | null | undefined): number | null | undefined {
  if (wire === undefined) return undefined;
  if (wire === null) return null;
  return !wire.status.removed && BigInt(wire.status.maxTokens) > 0n ? wire.status.maxBps : undefined;
}

/** The token page's line: the cap in force and the rows above it (nothing off v4 / without a rule). */
export function MaxWalletTokenLine({ wire, strkUsd }: { wire: MaxWalletWire | null | undefined; strkUsd: number }) {
  const { t } = useT();
  if (wire === undefined) return null;
  if (wire === null) return <p className="text-[11px] text-mut" data-max-wallet-line>{t("Max per wallet")}: -</p>;
  if (wire.status.removed) return <p className="text-[11px] text-mut" data-max-wallet-line>{t("Max per wallet")}: {t("Removed by the creator: no limit.")}</p>;
  const v = maxWalletView(wire, 0n, strkUsd, wire.chainNow);
  if (!v.active || (v.cap === null && v.txCap === null)) return <p className="text-[11px] text-mut" data-max-wallet-line>{t("Max per wallet")}: {t("No limit")}</p>;
  if (v.cap === null) return <p className="text-[11px] text-mut" data-max-wallet-line>{t("Max per wallet")}: {t("No limit")}. {t("Max per buy: {tokens} {symbol}.", { tokens: tokens6(v.txCap!), symbol: t("tokens") })}</p>;
  const next = nextWords(v, t);
  return (
    <p className="text-[11px] text-mut" data-max-wallet-line>
      {v.untilStrk !== null
        ? t("Max a wallet can buy from the curve: {pct} of supply ({tokens} {symbol}) while market cap is under {mcap}.", { pct: pctOfBps(v.bps), tokens: tokens6(v.cap), symbol: t("tokens"), mcap: usdShort(v.untilUsd) })
        : t("Max a wallet can buy from the curve: {pct} of supply ({tokens} {symbol}) until graduation.", { pct: pctOfBps(v.bps), tokens: tokens6(v.cap), symbol: t("tokens") })}
      {v.txCap !== null && v.txCap < v.cap ? ` ${t("Max per buy: {tokens} {symbol}.", { tokens: tokens6(v.txCap), symbol: t("tokens") })}` : ""}
      {next ? ` ${t("Then: {next}.", { next })}` : ""} {t("Thresholds are in STRK, fixed at launch; dollar figures use today's STRK price.")}
    </p>
  );
}
