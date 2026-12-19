// STARKStock instant buy ("mint-first"): the watchdog check, PURE (inputs read by the caller; tested in
// scripts/stock-mint-first-watch.test.mjs). It pages when:
//   - a vault can't be read, or its on-chain minter is not the pinned one;
//   - unbacked value reaches 80% of the $2,000 total (warn) or the total (page), or one vault nears its share cap;
//   - any early mint is older than 10 minutes without its backing; any paid order waits more than 2 minutes unminted;
//   - a vault's on-chain unbacked is MORE than our own ledger explains (a mint we did not make: the minter key);
//   - a payment did not match its quote.
// It also returns the income/shortfall figure per order and in total.
import { MF, sharesUsd6, type MintFirstVault, type VaultView } from "../../starknet/stockMintFirst";
import type { MfOrder } from "./stockMintFirstKeeper";

export interface WatchAlarm { key: string; level: "page" | "warn" | "info"; text: string }
export interface WatchInput {
  now: number;
  minter: string;
  vaults: { v: MintFirstVault; view: VaultView | null; px6: bigint | null }[];
  orders: MfOrder[];
  /** per vault: S- the owner sent in to cover shortfalls, and surplus withdrawn (raw), from the owner's own log */
  topUps?: Record<string, bigint>;
  withdrawn?: Record<string, bigint>;
}
export interface WatchResult {
  alarms: WatchAlarm[];
  unbackedUsd6: bigint | null;
  /** per ticker: on-chain unbacked and what the ledger explains */
  vaults: { ticker: string; unbacked: bigint | null; explained: bigint; usd6: bigint | null }[];
  income: { hash: string; ticker: string; shares: bigint; usd6: bigint }[];
  incomeUsd6: bigint;
}

const OPEN: MfOrder["state"][] = ["minted"];
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

/** What our own orders explain: every share we minted less every share delivered for them, plus withdrawn surplus,
 *  less owner top-ups; floored at 0 (wraps, unwraps and converts cancel out). */
export function explainedUnbacked(orders: MfOrder[], ticker: string, topUp = 0n, withdrawn = 0n): bigint {
  const mine = orders.filter((o) => o.ticker === ticker && o.mintTx);
  const minted = sum(mine.map((o) => BigInt(o.shares)));
  const delivered = sum(orders.filter((o) => o.ticker === ticker && o.delivered !== undefined).map((o) => BigInt(o.delivered!)));
  const e = minted - delivered - topUp + withdrawn;
  return e > 0n ? e : 0n;
}

export function mintFirstWatch(i: WatchInput): WatchResult {
  const alarms: WatchAlarm[] = [];
  let total: bigint | null = 0n;
  const vaults: WatchResult["vaults"] = [];
  for (const { v, view, px6 } of i.vaults) {
    const explained = explainedUnbacked(i.orders, v.ticker, i.topUps?.[v.ticker] ?? 0n, i.withdrawn?.[v.ticker] ?? 0n);
    if (!view) {
      alarms.push({ key: `mf:unread:${v.ticker}`, level: "page", text: `Instant vault ${v.ticker} unread.` });
      vaults.push({ ticker: v.ticker, unbacked: null, explained, usd6: null });
      total = null;
      continue;
    }
    if (BigInt(view.minter) !== 0n && BigInt(view.minter) !== BigInt(i.minter)) alarms.push({ key: `mf:minter:${v.ticker}`, level: "page", text: `Instant vault ${v.ticker} has a minter that is not ours: ${view.minter}. Pause it.` });
    if (view.unbacked > explained) alarms.push({ key: `mf:unexplained:${v.ticker}`, level: "page", text: `Instant vault ${v.ticker}: unbacked ${view.unbacked} raw is more than our orders explain (${explained}). A mint we did not make? Pause and revoke the minter.` });
    if (view.totalCap > 0n && view.unbacked * 10_000n >= view.totalCap * BigInt(MF.nearCapBps)) alarms.push({ key: `mf:nearcap:${v.ticker}`, level: "warn", text: `Instant vault ${v.ticker} is at ${(view.unbacked * 100n) / view.totalCap}% of its share cap.` });
    if (view.unbacked > 0n && view.unbackedSince > 0 && i.now / 1000 - view.unbackedSince > MF.vaultMaxAgeS) alarms.push({ key: `mf:agestop:${v.ticker}`, level: "page", text: `Instant vault ${v.ticker}: unbacked for over 10 minutes; early mints have stopped on chain.` });
    const usd6 = px6 === null ? null : sharesUsd6(view.unbacked, px6, v.decimals);
    if (usd6 === null) total = null;
    else if (total !== null) total += usd6;
    vaults.push({ ticker: v.ticker, unbacked: view.unbacked, explained, usd6 });
  }
  if (total === null) alarms.push({ key: "mf:total:unread", level: "page", text: "Instant unbacked total unread: treat instant as closed." });
  else if (total >= MF.totalCapUsd6) alarms.push({ key: "mf:total:cap", level: "page", text: `Instant unbacked total $${Number(total) / 1e6} is at the $${Number(MF.totalCapUsd6) / 1e6} cap.` });
  else if (total * 10_000n >= MF.totalCapUsd6 * BigInt(MF.nearCapBps)) alarms.push({ key: "mf:total:near", level: "warn", text: `Instant unbacked total $${Number(total) / 1e6} is near the cap.` });

  for (const o of i.orders) {
    if (OPEN.includes(o.state) && o.mintedAt !== undefined && i.now - o.mintedAt > MF.maxEarlyAgeMs) alarms.push({ key: `mf:late:${o.hash}`, level: "page", text: `Instant order ${o.hash.slice(0, 10)} (${o.ticker}) minted ${Math.round((i.now - o.mintedAt) / 60_000)} min ago and its backing has not landed.` });
    if (o.state === "owed" && o.paidAt !== undefined && i.now - o.paidAt > MF.owedPageMs) alarms.push({ key: `mf:owedlate:${o.hash}`, level: "page", text: `Instant order ${o.hash.slice(0, 10)} (${o.ticker}) paid ${Math.round((i.now - o.paidAt) / 1000)} s ago and the buyer has nothing yet (${o.note ?? "owed"}).` });
    if (o.state === "pay_mismatch") alarms.push({ key: `mf:paymismatch:${o.hash}`, level: "page", text: `Instant order ${o.hash.slice(0, 10)}: payment did not match its quote.` });
  }
  const income = i.orders.filter((o) => o.incomeShares !== undefined).map((o) => ({ hash: o.hash, ticker: o.ticker, shares: BigInt(o.incomeShares!), usd6: BigInt(o.incomeUsd6 ?? "0") }));
  return { alarms, unbackedUsd6: total, vaults, income, incomeUsd6: sum(income.map((x) => x.usd6)) };
}
