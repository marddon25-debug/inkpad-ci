"use client";
// "Where fees go" on a token page, for everyone: what a trade pays and how it splits between the
// creator, the holders (dividends), the platform and referrers (lib/feeFlow.ts), then what has been
// paid out so far. The platform's share is not shown at all (owner request, 2026-11-02): the rows
// are the creator, holders and referrers, the header the total a trade pays.
//
// Unknown figures print "-" with a reason, never 0 (an unread holders share is not "no dividends").
import { useEffect, useState } from "react";
import { getAddress, type Abi, type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, arcLaunchersFor, getChain } from "@/lib/chains";
import { resolveArcTokenFees } from "@/lib/arcFeeResolver";
import { resolveArcTokenLauncher } from "@/lib/arcLaunchers";
import { APP_SWAP_FEE_BPS } from "@/lib/appFee";
import { feeFlow, bpsPct, type FeeFlow } from "@/lib/feeFlow";
import { fmtUsdCompact } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { loadDividends, type DivStats } from "@/lib/client/dividends";
import type { ChainFees } from "@/lib/fees";
import { Unknown } from "@/components/ui";
import { quoteAmount } from "@/lib/arcQuoteFees";
import { QuoteLogo } from "@/components/QuoteLogo";

const SLICES = [
  { k: "creator", label: "Creator", dot: "bg-acc" },
  { k: "holders", label: "Holders (dividends)", dot: "bg-up" },
  { k: "referrers", label: "Referrers · 20% of app fee", dot: "bg-warn" },
] as const;

const usdc = (v: bigint | null | undefined) => (v == null ? null : Number(v) / 1e6);

function Bar({ f }: { f: FeeFlow }) {
  const shown = SLICES.reduce((a, s) => a + f[s.k], 0);
  if (!(shown > 0)) return null;
  return (
    <div className="flex h-2 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden>
      {SLICES.map((s) => (f[s.k] > 0 ? <div key={s.k} className={s.dot} style={{ width: `${(f[s.k] / shown) * 100}%` }} /> : null))}
    </div>
  );
}

function Money({ v, why }: { v: number | null; why: string }) {
  return v === null ? <Unknown why={why} /> : <span>{fmtUsdCompact(v)}</span>;
}

/** The panel itself: `buy`/`sell` are the two sides' splits (the same object when the fee is symmetric). */
export function FeeFlowView({ buy, sell, paid, paidIn }: {
  buy: FeeFlow;
  sell: FeeFlow;
  /** A pair token's quote (e.g. UniTSLA): its pool fees are taken and kept in it, not USDC. */
  paidIn?: { symbol: string; address?: string };
  /** Omitted rows are not shown (a pad token has no creator-tax vault or dividends). */
  paid?: { creatorUsd: number | null; taxUsd?: number | null; toHoldersUsd?: number | null; claimedUsd?: number | null; waitingUsd?: number | null } | null;
}) {
  const same = buy === sell || SLICES.every((s) => buy[s.k] === sell[s.k]);
  const cell = (f: FeeFlow, k: (typeof SLICES)[number]["k"]) => (k === "holders" && !f.holdersKnown ? <Unknown why="The holders' share was not read" /> : bpsPct(f[k]));
  return (
    <section className="glass space-y-3 p-4" aria-labelledby="fee-flow-h">
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="fee-flow-h" className="font-display text-sm font-bold">Where fees go</h2>
        <span className="num text-[12px] text-mut">{same ? `${bpsPct(buy.totalBps)} per trade` : `Buy ${bpsPct(buy.totalBps)} · Sell ${bpsPct(sell.totalBps)}`}</span>
      </div>
      <Bar f={sell} />
      <table className="w-full text-[12px]">
        {!same && (
          <thead>
            <tr className="text-[10px] uppercase tracking-wide text-mut"><th className="py-0.5 text-left font-semibold"><span className="sr-only">Who</span></th><th className="py-0.5 text-right font-semibold">Buy</th><th className="py-0.5 text-right font-semibold">Sell</th></tr>
          </thead>
        )}
        <tbody className="num">
          {SLICES.map((s) => (
            <tr key={s.k}>
              <td className="py-0.5 text-mut"><span className={`mr-1.5 inline-block h-2 w-2 rounded-full ${s.dot}`} />{s.label}</td>
              {!same && <td className="py-0.5 text-right">{cell(buy, s.k)}</td>}
              <td className="py-0.5 text-right text-fg">{cell(sell, s.k)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {paidIn && <p className="flex items-center gap-1.5 text-[11px] text-mut"><QuoteLogo address={paidIn.address} symbol={paidIn.symbol} size={14} />Pool fees are paid and kept in {paidIn.symbol}; amounts below are its USD value.</p>}
      {paid && (
        <div className="space-y-1 border-t border-white/[0.07] pt-2 text-[12px]">
          <div className="label mb-1">Paid out so far</div>
          {paid.taxUsd !== undefined && <Row k="Creator tax collected" v={<Money v={paid.taxUsd} why="Not recorded for this launch" />} />}
          {paid.toHoldersUsd !== undefined && <Row k="To holders as dividends" v={<Money v={paid.toHoldersUsd} why="Not recorded for this launch" />} />}
          {paid.claimedUsd !== undefined && <Row k="Claimed by holders" v={<Money v={paid.claimedUsd} why="Not recorded for this launch" />} />}
          {paid.waitingUsd != null && paid.waitingUsd > 0 && <Row k="Waiting for the next payout" v={fmtUsdCompact(paid.waitingUsd)} />}
          <Row k="Creator's fee share earned" v={<Money v={paid.creatorUsd} why="Still syncing the fee history, or not readable here" />} />
        </div>
      )}
    </section>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return <div className="flex items-baseline justify-between gap-3"><span className="text-mut">{k}</span><span className="num text-fg">{v}</span></div>;
}

const HOLDERS_ABI = [
  { type: "function", name: "vaultOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "holdersBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

/** The creator's earned share from /api/fees (synced history only; otherwise unknown). */
function useCreatorEarned(chain: string, token: string): number | null {
  const q = usePoll<ChainFees>(withBase(`/api/fees?chain=${encodeURIComponent(chain)}&token=${token.toLowerCase()}`), { every: 120_000, stamp: (d) => d?.at ?? 0 });
  const r = q.data?.rows[0];
  return r && r.paid.state === "synced" ? r.paid.creatorUsd : null;
}

/** An Arc launcher token: the hook's live split, the dividend vault's share and its payout totals. */
export function ArcFeeFlow({ token, pool, quote, quoteSymbol }: { token: string; pool?: string; quote?: string; quoteSymbol?: string }) {
  const [fees, setFees] = useState<{ buy: FeeFlow; sell: FeeFlow } | null>(null);
  const [stats, setStats] = useState<DivStats | null | undefined>(undefined);
  const earned = useCreatorEarned("arc-mainnet", token);
  useEffect(() => {
    let live = true;
    setFees(null);
    const read = (a: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) =>
      readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: a.address, abi: a.abi, functionName: a.functionName, args: a.args });
    (async () => {
      const [r, holders, div] = await Promise.all([
        resolveArcTokenFees(read, getAddress(token) as Address, pool && /^0x[0-9a-fA-F]{40}$/.test(pool) ? (getAddress(pool) as Address) : undefined).catch(() => null),
        (async () => {
          const owner = await resolveArcTokenLauncher(read, token, arcLaunchersFor(getChain("arc-mainnet")));
          if (!owner) return 0; // not a launcher token: no dividend vault
          const vault = (await read({ address: owner.launcher, abi: HOLDERS_ABI as unknown as Abi, functionName: "vaultOf", args: [getAddress(token)] })) as Address;
          if (!vault || /^0x0{40}$/i.test(vault)) return 0;
          return Number(await read({ address: vault, abi: HOLDERS_ABI as unknown as Abi, functionName: "holdersBps", args: [] }));
        })().catch(() => null),
        loadDividends(token).then((d) => d.tokens[0]?.stats ?? null).catch(() => null),
      ]);
      if (!live) return;
      setStats(div);
      if (!r) return;
      const cBuy = r.live?.creatorBuyBps ?? r.creatorBps ?? 0;
      const cSell = r.live?.creatorSellBps ?? r.creatorBps ?? 0;
      const tBuy = r.buyBps ?? r.feeBps ?? 0;
      const tSell = r.sellBps ?? r.feeBps ?? 0;
      const base = { holdersBpsOfTax: holders, appFeeBps: APP_SWAP_FEE_BPS };
      setFees({ buy: feeFlow({ ...base, totalBps: tBuy, creatorBps: cBuy }), sell: feeFlow({ ...base, totalBps: tSell, creatorBps: cSell }) });
    })();
    return () => { live = false; };
  }, [token, pool]);
  if (!fees) return null;
  // quote-side amounts are USDC, or the Uni stock a pair trades against: its decimals, at its USD price
  const qUsd = (raw: bigint | null | undefined) => raw == null || !stats ? null : quoteAmount(raw, stats.quoteDecimals) * stats.quoteUsd;
  // no dividend vault share: no dividend rows (a "-" there read as "unknown", not "none")
  const noHolders = fees.buy.holdersKnown && fees.sell.holdersKnown && fees.buy.holders === 0 && fees.sell.holders === 0;
  return (
    <FeeFlowView
      buy={fees.buy}
      sell={fees.sell}
      paidIn={quoteSymbol && !/^USDC$/i.test(quoteSymbol) ? { symbol: quoteSymbol, address: quote } : undefined}
      paid={{
        creatorUsd: earned,
        taxUsd: qUsd(stats?.taxedUsdc),
        ...(noHolders ? {} : { toHoldersUsd: qUsd(stats?.toHoldersUsdc), claimedUsd: qUsd(stats?.claimedUsdc) }),
        waitingUsd: stats ? qUsd(stats.waitingUsdc) : null,
      }}
    />
  );
}

/** A pad token (fee in the token itself): total = platform + creator, no dividend vault. */
export function PadFeeFlow({ chain, token, platformBps, creatorBps }: { chain: string; token: string; platformBps: number; creatorBps: number }) {
  const earned = useCreatorEarned(chain, token);
  const f = feeFlow({ totalBps: platformBps + creatorBps, creatorBps, holdersBpsOfTax: 0, appFeeBps: APP_SWAP_FEE_BPS });
  return <FeeFlowView buy={f} sell={f} paid={{ creatorUsd: earned }} />;
}
