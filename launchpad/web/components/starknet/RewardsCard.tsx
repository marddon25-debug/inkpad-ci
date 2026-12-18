"use client";
import { Fragment, useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { LearnMore } from "@/components/LearnMore";
import { BuybackRun, type BuybackInfo } from "@/components/starknet/BuybackRun";
import { BurnProgress } from "@/components/starknet/BurnProgress";

type SnC = { contract_address: string; entry_point: string; calldata: string[] };
type Payout = { quote: { platform: string; tax: string; holders: string; buyback: string; marketing: string; creator: string }; token: { burn: string; marketing: string; creator: string }; marketingOwed: { quote: string; token: string } };

interface Rewards {
  positionId: string;
  creator: string;
  quote: { address: string; symbol: string; decimals: number };
  pending: { quote: string; token: string };
  stream?: { perSecond: string; perDay?: string; until: number };
  tax?: { bps: number; burnBps: number };
  pendingHolders?: string;
  split: { platformBps: number; holdersBps: number; buybackBps?: number; marketingBps?: number; creatorBps?: number; marketingWallet?: string };
  /** Fee-locker launches: STARKPad's fee on every trade, on chain (now / at launch) and the pool fee, bps. */
  onchainFee?: { platformBps: number; launchPlatformBps: number; poolFeeBps: number };
  totals: { deposited: string; claimed: string; unshared: string };
  protection: { until: number; maxWallet: string; maxTx: string; active: boolean };
  account?: { claimable: string; balance: string };
  /** STARKPad v7 launches only (buyback locker). */
  buyback?: BuybackInfo;
  calls: { collect: SnC[]; claim: SnC[]; payout?: SnC[] };
  burn?: { burned: string; supply: string };
  /** v7: what "Pay out fees" pays now (the locker's own split, exact) and what the marketing wallet is owed already. */
  payout?: Payout;
}

/**
 * A STARKPad v2 token's holder rewards and launch protection, on its page: the trading fees its
 * locked liquidity has earned, what holders have been paid, what the connected wallet can claim,
 * and the anti-snipe window while it runs. Nothing for any other token.
 */
export function RewardsCard({ token, symbol, decimals = 18 }: { token: string; symbol: string; decimals?: number }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState<"" | "claim" | "collect">("");
  const q = usePoll<{ rewards: Rewards | null }>(withBase(`/api/starknet/rewards?token=${token}${address ? `&account=${address}` : ""}&r=${bump}`), { every: 30_000 });
  const r = q.data?.rewards;
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!r?.protection.active) return;
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, [r?.protection.active]);
  if (!r) return null;

  const qd = r.quote.decimals;
  // (pending is already what arrives: Ekubo keeps 20% at collection)
  const pendingHolders = BigInt(r.pendingHolders ?? "0");
  const claimable = BigInt(r.account?.claimable ?? "0");
  // per day from the exact rate (a whole raw unit per second is coarse for a 6- or 8-decimal quote)
  const perDay = BigInt(r.stream?.perDay ?? (r.stream ? BigInt(r.stream.perSecond) * 86400n : 0n));
  const left = r.protection.until - now;
  const payable = BigInt(r.pending.quote) + BigInt(r.pending.token) + BigInt(r.payout?.marketingOwed.quote ?? "0") + BigInt(r.payout?.marketingOwed.token ?? "0") > 0n;

  async function run(kind: "claim" | "collect") {
    if (!conn || busy) return;
    setBusy(kind);
    try {
      const hash = await executeStarknet(conn, kind === "claim" ? r!.calls.claim : (r!.calls.payout ?? r!.calls.collect));
      const res = await waitStarknetTx(hash, undefined, kind === "claim" && address ? { token: r!.quote.address, owner: address } : undefined);
      if (res.state === "succeeded") toast({ kind: "ok", text: kind === "claim" ? (res.received ? `Claimed ${fmtUnits(res.received, r!.quote.decimals, 6)} ${r!.quote.symbol}` : `Nothing was claimable yet`) : "Fees paid out", coin: kind === "claim" ? { address: r!.quote.address, symbol: r!.quote.symbol } : undefined });
      else if (res.state === "reverted") toast({ kind: "err", text: `Reverted${res.reason ? `: ${res.reason}` : ""}` });
      else toast({ kind: "info", text: "Still pending" });
      setBump((b) => b + 1);
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="glass space-y-3 p-4 text-xs">
      {r.protection.active && left > 0 && (
        <div className="rounded-xl border border-[#EC796B]/40 bg-[#EC796B]/10 p-3">
          <p className="font-semibold text-[#EC796B]">Anti-snipe on · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left</p>
          <p className="mt-0.5 text-mut">Until then a wallet can buy at most {fmtUnits(r.protection.maxTx, decimals, 0)} {symbol} per block and hold at most {fmtUnits(r.protection.maxWallet, decimals, 0)} {symbol}. Selling into the pool isn&apos;t limited.</p>
        </div>
      )}
      <div className="flex items-baseline justify-between">
        <p className="text-sm font-semibold text-fg">Holder rewards</p>
        <span className="text-mut">{r.split.holdersBps / 100}% of the creator&apos;s fees{r.tax?.bps ? ` · ${r.tax.bps / 100}% tax` : ""}{r.onchainFee ? ` · every trade pays ${r.onchainFee.poolFeeBps / 100}% on chain (${r.onchainFee.platformBps / 100}% platform${r.onchainFee.launchPlatformBps > r.onchainFee.platformBps ? `, lowered from ${r.onchainFee.launchPlatformBps / 100}%` : ""})` : ""}</span>
      </div>
      <p className="text-mut">Holders get their share of the pool fee in {r.quote.symbol}, paid out over 24 hours by how much they hold. <LearnMore to="lp-fees" /></p>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        <dt className="text-mut">Paid to holders</dt><dd className="num text-right">{fmtUnits(r.totals.deposited, qd, 4)} {r.quote.symbol}</dd>
        <dt className="text-mut">Waiting to be shared</dt><dd className="num text-right">≈ {fmtUnits(pendingHolders, qd, 4)} {r.quote.symbol}</dd>
        {r.stream && r.stream.until > now && perDay > 0n && (<><dt className="text-mut">Paying out now</dt><dd className="num text-right">{fmtUnits(perDay, qd, 4)} {r.quote.symbol}/day</dd></>)}
        {r.account && (<><dt className="text-mut">Yours to claim</dt><dd className="num text-right font-semibold text-fg">{fmtUnits(claimable, qd, 6)} {r.quote.symbol}</dd></>)}
      </dl>
      {r.burn && <BurnProgress burned={r.burn.burned} supply={r.burn.supply} decimals={decimals} symbol={symbol} byBuyback={r.buyback?.totalBurned} />}
      {r.buyback && <BuybackRun token={token} r={r} symbol={symbol} decimals={decimals} onDone={() => setBump((b) => b + 1)} />}
      {r.payout && <PayoutPreview p={r.payout} q={r.quote} wallet={r.split.marketingWallet} symbol={symbol} decimals={decimals} />}
      {conn ? (
        <div className="flex gap-2">
          <button type="button" disabled={!!busy || claimable === 0n} title={claimable === 0n ? (pendingHolders > 0n ? "Nothing to claim yet: shared fees pay out over 24 hours" : "Nothing to claim yet") : undefined} onClick={() => run("claim")}
            className="flex-1 rounded-xl py-2.5 text-sm font-bold text-[#1a0b08] transition enabled:hover:brightness-110 disabled:opacity-40" style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }}>
            {busy === "claim" ? "Confirm in your wallet…" : "Claim my dividends"}
          </button>
          {/* Anyone may pay out (2026-12-09 owner): collect is permissionless and pays only the launch's fixed receivers
              (holders' dividends, buyback, creator, tax, platform); on v7 it also sends the marketing wallet what it is owed. */}
          <button type="button" disabled={!!busy || !payable} onClick={() => run("collect")} data-payout-fees
            title="Pays every share of the waiting fees now: holders' dividends, buyback, marketing wallet and creator. You only pay the network fee."
            className="rounded-xl border border-white/15 px-3 py-2.5 text-xs font-semibold text-mut hover:text-fg disabled:opacity-40">
            {busy === "collect" ? "…" : "Pay out fees"}
          </button>
        </div>
      ) : (
        <p className="text-mut">Connect a Starknet wallet to see and claim your rewards.</p>
      )}
    </div>
  );
}

/** v7: who "Pay out fees" pays now, the locker's own split of the waiting fees (rewards.ts collectSplitV7, exact), the
 *  marketing wallet's part including what it is owed from earlier collects. Nothing while nothing is waiting. */
function PayoutPreview({ p, q, wallet, symbol, decimals }: { p: Payout; q: { symbol: string; decimals: number }; wallet?: string; symbol: string; decimals: number }) {
  const mq = BigInt(p.quote.marketing) + BigInt(p.marketingOwed.quote), mt = BigInt(p.token.marketing) + BigInt(p.marketingOwed.token);
  const rows: [string, bigint, bigint][] = ([
    ["Holders' dividends", BigInt(p.quote.holders), 0n],
    ["Buyback & burn", BigInt(p.quote.buyback), 0n],
    [`Marketing wallet${wallet ? ` ${wallet.slice(0, 6)}…${wallet.slice(-4)}` : ""}`, mq, mt],
    ["Creator", BigInt(p.quote.creator), BigInt(p.token.creator)],
    ["Creator tax", BigInt(p.quote.tax), 0n],
    ["STARKPad", BigInt(p.quote.platform), 0n],
  ] as [string, bigint, bigint][]).filter(([, a, t]) => a > 0n || t > 0n);
  const burn = BigInt(p.token.burn);
  if (!rows.length && burn === 0n) return null;
  return (
    <div className="space-y-1.5 rounded-xl border border-white/10 p-3" data-payout-preview>
      <p className="font-semibold text-fg">Waiting fees: who gets what</p>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
        {rows.map(([k, a, t]) => (
          <Fragment key={k}><dt className="text-mut">{k}</dt><dd className="num text-right">{fmtUnits(a, q.decimals, 4)} {q.symbol}{t > 0n ? ` + ${fmtUnits(t, decimals, 0)} ${symbol}` : ""}</dd></Fragment>
        ))}
        {burn > 0n && (<><dt className="text-mut">Burned on payout</dt><dd className="num text-right">{fmtUnits(burn, decimals, 0)} {symbol}</dd></>)}
      </dl>
    </div>
  );
}
