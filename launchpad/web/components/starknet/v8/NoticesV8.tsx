"use client";
// STARKPad launcher v8, buyer-facing notices on a token page: the pool fee and the buy fee (when the launch has one), a
// pending raise with its time, the anti-snipe countdown, the max a wallet can HOLD now and next (pool launches check
// every arrival, wallet-to-wallet transfers included; the curve's wording is "the max a wallet can buy from the curve",
// so this is its own line), and the supply the creator placed at launch (airdrop total + wallets, opening bundle).
// Every number is read from chain; countdowns run on the chain's clock (the latest block's timestamp); unread = "-".
// Renders nothing unless v8 is live (flag + lib/starknet/v8.json) and the token is a v8 launch.
import { useEffect, useMemo, useState } from "react";
import { useT } from "@/lib/i18n/client";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { DASH, fmtBps, fmtDate, fmtDuration, fmtPct, fmtWei } from "@/lib/format";
import { maxWalletView, pctOfBps, rowsToWire, statusToWire, usdShort, type MaxWalletWire } from "@/lib/starknet/maxWallet";
import { V8 } from "@/lib/starknet/launcherV8/config";
import { buyerNotices, launchViewFromWire, type LaunchView } from "@/lib/starknet/launcherV8/rules";

export interface V8Answer { launch: unknown; actions?: unknown; strkUsd?: number; locker?: string }

/** The shared max-wallet maths works in the curve's units (1e9 tokens, 6 decimals: CURVE_SUPPLY). A v8 token's amounts
 *  are scaled into them (and back with `fromCurveUnits`), so rows between tiers resolve against the right supply. */
const CURVE_SUPPLY = 1_000_000_000_000_000n;
export const fromCurveUnits = (x: bigint, supply: bigint): bigint => (x * supply) / CURVE_SUPPLY;
export function v8MaxWalletWire(v: LaunchView): MaxWalletWire | null {
  if (!v.maxWallet || v.supply <= 0n) return null;
  const s = v.maxWallet, k = (x: bigint) => (x * CURVE_SUPPLY) / v.supply;
  return {
    rows: rowsToWire(v.maxWalletRows),
    status: statusToWire({ ...s, maxTokens: k(s.maxTokens), pendingMaxTokens: k(s.pendingMaxTokens), maxTxTokens: k(s.maxTxTokens), pendingMaxTxTokens: k(s.pendingMaxTxTokens) }),
    chainNow: v.chainNow,
  };
}
/** Share of supply, as a percent number, of a token amount (null when supply is unread). */
export const pctOfSupply = (amount: bigint, supply: bigint): number | null => (supply > 0n ? Number((amount * 1_000_000n) / supply) / 10_000 : null);

/** "Max a wallet can hold" for a pool launch: the cap now, until which market cap, the rows above, and that it counts
 *  every arrival. Unread = "-". */
export function V8HoldLine({ v, strkUsd, now }: { v: LaunchView; strkUsd: number; now: number }) {
  const { t } = useT();
  if (!v.maxWallet) return <p className="text-mut">{t("Max a wallet can hold")}: {DASH}</p>;
  if (v.maxWallet.removed) return <p className="text-mut">{t("Max a wallet can hold")}: {t("Removed by the creator: no limit.")}</p>;
  const mv = maxWalletView(v8MaxWalletWire(v), 0n, strkUsd, now);
  if (!mv.active || !mv.known) return <p className="text-mut">{t("Max a wallet can hold")}: {DASH}</p>;
  if (mv.cap === null) return <p className="text-mut">{t("Max a wallet can hold")}: {t("No limit")}</p>;
  const cap = fromCurveUnits(mv.cap, v.supply), txCap = mv.txCap === null ? null : fromCurveUnits(mv.txCap, v.supply);
  const next = mv.next.map((r) => (r.bps >= 10_000
    ? t("no limit above {from}", { from: usdShort(r.fromUsd) })
    : r.toUsd !== null ? t("{pct} from {from} to {to}", { pct: pctOfBps(r.bps), from: usdShort(r.fromUsd), to: usdShort(r.toUsd) }) : t("{pct} from {from}", { pct: pctOfBps(r.bps), from: usdShort(r.fromUsd) }))).join(", ");
  return (
    <p className="text-mut" data-v8-hold-line>
      {mv.untilStrk !== null
        ? t("Max a wallet can hold: {pct} of supply ({tokens} tokens) while market cap is under {mcap}.", { pct: pctOfBps(mv.bps), tokens: fmtWei(cap, 18), mcap: usdShort(mv.untilUsd) })
        : t("Max a wallet can hold: {pct} of supply ({tokens} tokens).", { pct: pctOfBps(mv.bps), tokens: fmtWei(cap, 18) })}
      {txCap !== null && txCap < cap ? ` ${t("Max per buy: {tokens} {symbol}.", { tokens: fmtWei(txCap, 18), symbol: t("tokens") })}` : ""}
      {next ? ` ${t("Then: {next}.", { next })}` : ""} {t("It counts every arrival at a wallet, transfers between wallets included. Selling is never blocked.")}
    </p>
  );
}

export function V8TokenNotices({ token }: { token: string }) {
  const { t } = useT();
  const q = usePoll<V8Answer>(V8 ? withBase(`/api/starknet/v8?token=${token}`) : null, { every: 15_000, enabled: !!V8 });
  const v = useMemo(() => (q.data?.launch ? launchViewFromWire(q.data.launch) : null), [q.data]);
  const [tick, setTick] = useState(0);
  const live = !!v;
  useEffect(() => { if (!live) return; const h = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(h); }, [live]);
  if (!V8 || !v) return null;
  // the chain's clock at the last read (latest block timestamp), moved on locally until the next read (every 15 s)
  const now = v.chainNow + Math.max(0, Math.floor((Date.now() - (q.updatedAt || Date.now())) / 1000));
  void tick;
  const n = buyerNotices({ buyTax: v.buyTax, snipe: v.snipe, chainNow: now });
  const wallets = v.reserve.sends ? new Set(v.reserve.sends.map((x) => x.to)).size : null;
  const rPct = pctOfSupply(v.reserve.total, v.supply), oPct = pctOfSupply(v.terms.openingTokens, v.supply);
  return (
    <section className="glass space-y-1.5 p-3 text-[11px]" aria-label={t("Fees and limits")} data-v8-notices>
      <p className="text-mut">
        {n.buyTaxMax > 0
          ? t("Buy fee now: {now} (ceiling {max}). Sells pay only the pool fee.", { now: fmtBps(n.buyTaxNow), max: fmtBps(n.buyTaxMax) })
          : t("Pool fee on every buy and sell: {fee}. No buy fee, and none can be added.", { fee: fmtBps(v.poolFeeBps) })}
      </p>
      {n.pendingRaise && (
        <p className="font-semibold text-warn" role="status">
          {t("Announced: the buy fee rises to {bps} on {date} (in {wait}).", { bps: fmtBps(n.pendingRaise.bps), date: fmtDate(n.pendingRaise.at, { time: true }), wait: fmtDuration(n.pendingRaise.at - now) })}
        </p>
      )}
      {n.snipeLeft > 0 && (
        <p className="font-semibold text-warn" role="timer">
          {t("Anti-snipe tax: {now} now, falling to 0 in {left}.", { now: fmtBps(n.snipeNow), left: fmtDuration(n.snipeLeft) })}
        </p>
      )}
      <V8HoldLine v={v} strkUsd={q.data?.strkUsd ?? 0} now={now} />
      <p className="text-mut" data-v8-placed>
        {v.reserve.total > 0n
          ? t("Airdrop at launch: {pct} of supply to {n} wallets.", { pct: fmtPct(rPct), n: wallets ?? DASH })
          : t("No airdrop at launch.")}{" "}
        {v.terms.openingLegs > 0 ? t("Opening buys: {pct} of supply to {n} wallets.", { pct: fmtPct(oPct), n: v.terms.openingLegs }) : ""}
      </p>
    </section>
  );
}
