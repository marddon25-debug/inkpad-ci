"use client";
// The token page's bundle panel, FOR THE TOKEN'S DEPLOYER ONLY (owner 2026-10-29: "replace the bulk buy on the token page
// with bundle for only deployers"). The deployer is the launcher's own creator field, read by the server (token.creator);
// anyone else sees nothing here (the full /bundle page stays open to everyone for their own wallets).
// Arc: the creator's bundle wallets for this token (recovered from one free signature), Buy / Sell with every wallet or
// the ones holding - each wallet its own transaction - Fund from Arc (0.5%), per-wallet results, and the full dashboard.
// Other chains: the dashboard link (their bundle engines arrive per chain group).
import { explainTradeError } from "@/lib/client/tradeErrors";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { getAddress, type Address, type Hex } from "viem";
import { cachedBundleSeed, getBundleSeed, deriveRecoverySetAsync } from "@/lib/client/bundleDerive";
import { BUNDLE_MAX_WALLETS, bundleFeeBps } from "@/lib/arcWalletBundle";
import { readBundlePositionsAll, runLegsBulk, bundleReferrer, fmtUsdc, OWN_BUY_GAS_RESERVE, type LegState } from "@/lib/client/arcWalletBundle";
import { fundSameChain } from "@/lib/client/bundleFund";
import { fetchReferrerOf } from "@/lib/client/referral";
import { BundleResults } from "@/components/bundle/BundleResults";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { fmtCompact } from "@/lib/format";

type W = { address: Address; secret: Hex; usdc: bigint; tokens: bigint };
const TOK = 10n ** 18n;

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export function DeployerBundlePanel({ chain, token, symbol, creator, priceUsd = 0, quoteUsd = 1 }: {
  chain: string; token: string; symbol: string; creator?: string | null;
  /** live token price (USD) and the pool quote's USD price (1 on USDC, the stock's price on a pair): value and P&L */
  priceUsd?: number; quoteUsd?: number;
}) {
  const { address } = useAccount();
  const toast = useToast();
  const isDeployer = !!address && !!creator && address.toLowerCase() === creator.toLowerCase();
  const [wallets, setWallets] = useState<W[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [legs, setLegs] = useState<LegState[]>([]);
  const [pct, setPct] = useState(50);
  const [only, setOnly] = useState<"all" | "holding">("all");
  const [each, setEach] = useState("1");
  const [ref, setRef] = useState<string | null>(null);
  // the token's indexed trades, summed per bundle wallet: bought / sold in the pool's quote (P&L that needs no browser state)
  const [book, setBook] = useState<{ buy: number; sell: number } | null>(null);
  useEffect(() => { if (isDeployer && address) void fetchReferrerOf(address).then(setRef); }, [isDeployer, address]);

  const load = useCallback(async () => {
    const seed = cachedBundleSeed() ?? (await getBundleSeed());
    const derived = await deriveRecoverySetAsync(seed, getAddress(token), BUNDLE_MAX_WALLETS);
    const read = await readBundlePositionsAll(getAddress(token), derived.map((d) => d.address));
    const ws = derived.map((d, i) => ({ address: getAddress(d.address), secret: d.secret, usdc: read[i]?.usdc ?? 0n, tokens: read[i]?.tokens ?? 0n })).filter((w, i) => read[i]?.ok && (w.usdc > 0n || w.tokens > 0n));
    setWallets(ws);
    const mine = new Set(derived.map((d) => d.address.toLowerCase()));
    void fetch(withBase(`/api/token/${token}/trades?chain=${chain}`)).then((r) => r.json()).then((j: { trades?: { side: string; baseAmount: number; trader?: string }[] }) => {
      let buy = 0, sell = 0;
      for (const t of j.trades ?? []) if (t.trader && mine.has(t.trader.toLowerCase())) { if (t.side === "buy") buy += Number(t.baseAmount) || 0; else sell += Number(t.baseAmount) || 0; }
      setBook({ buy, sell });
    }).catch(() => setBook(null));
  }, [token, chain]);
  // a seed already unlocked this session loads by itself; otherwise the creator presses Unlock (one free signature)
  useEffect(() => { if (isDeployer && chain === "arc-mainnet" && cachedBundleSeed()) void load().catch(() => {}); }, [isDeployer, chain, load]);

  const referrer = useMemo(() => bundleReferrer(ref, address, wallets ?? []), [ref, address, wallets]);
  const pool = useMemo(() => (wallets ?? []).filter((w) => only === "all" || w.tokens > 0n), [wallets, only]);
  const held = pool.reduce((a, w) => a + w.tokens, 0n);
  if (!isDeployer) return null;
  // the bundle desk of THIS token's chain (Elysium has its own: /bundle?chain=elysium-mainnet, lib/client/bundle/elysiumAdapter.ts)
  const dash = chain === "arc-mainnet" ? `/bundle?token=${token}` : `/bundle?chain=${chain}&token=${token}`;

  if (chain !== "arc-mainnet") return (
    <div className="glass space-y-2 p-4 text-[12px]">
      <div className="font-display text-sm font-bold">Your bundle wallets</div>
      <p className="text-mut">You launched ${symbol}. Run your bundle wallets for it from the bundle dashboard.</p>
      <Link href={dash} className="btn btn-primary !min-h-9 w-full text-[13px]">Open bundle dashboard</Link>
    </div>
  );

  const trade = async (side: "buy" | "sell") => {
    const legsIn = pool.map((w) => ({ address: w.address, secret: w.secret, amount: side === "sell" ? (w.tokens * BigInt(pct)) / 100n : w.usdc > OWN_BUY_GAS_RESERVE ? ((w.usdc - OWN_BUY_GAS_RESERVE) * BigInt(pct)) / 100n : 0n })).filter((l) => l.amount > 0n);
    if (!legsIn.length) { toast({ kind: "info", text: side === "sell" ? "No wallet holds tokens." : "No wallet has spendable USDC - Fund first." }); return; }
    setBusy(true); setLegs([]);
    try {
      const r = await runLegsBulk({ token: getAddress(token), side, legs: legsIn, feeBps: bundleFeeBps(wallets?.length ?? legsIn.length), referrer, onLeg: setLegs });
      toast({ kind: r.ok === legsIn.length ? "ok" : "err", text: `${side === "sell" ? "Sold" : "Bought"} from ${r.ok}/${legsIn.length} wallets` });
      await load();
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Bundle failed.") }); }
    finally { setBusy(false); }
  };
  const fund = async () => {
    const amt = BigInt(Math.round((Number(each) || 0) * 1e6));
    const ws = wallets ?? [];
    if (!address || amt <= 0n || !ws.length) { toast({ kind: "err", text: ws.length ? "Enter USDC per wallet." : "No bundle wallets yet - build one on the dashboard." }); return; }
    setBusy(true); setLegs([]);
    try {
      await fundSameChain({ owner: address, wallets: ws.map((w) => ({ address: w.address, secret: w.secret, amount: amt })), referrer, onLeg: setLegs });
      await load();
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Funding failed.") }); }
    finally { setBusy(false); }
  };

  const all = wallets ?? [];
  const heldAll = Number(all.reduce((a, w) => a + w.tokens, 0n) / 10n ** 12n) / 1e6;
  const cash = Number(all.reduce((a, w) => a + w.usdc, 0n)) / 1e6;
  const value = heldAll * priceUsd + cash;
  const pnl = book && book.buy > 0 ? heldAll * priceUsd + (book.sell - book.buy) * quoteUsd : null;
  const unlock = () => void load().catch((e) => toast({ kind: "err", text: (explainTradeError(e) || "Couldn't unlock.") }));
  return (
    <div className="glass space-y-3 p-4 text-[12px]">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">Your bundle wallets</span>
        <Link href={dash} className="text-[11px] text-acc hover:underline">Open bundle →</Link>
      </div>
      {wallets === null ? (
        <>
          <p className="text-mut">Sign once (free, no gas) to see the wallets you bundled ${symbol} with: holdings, value and P&amp;L.</p>
          <div className="grid grid-cols-2 gap-2">
            <button onClick={unlock} className="btn btn-primary !min-h-9 text-[13px]">Show my wallets</button>
            <Link href={dash} className="btn btn-ghost !min-h-9 text-[13px]">Open bundle</Link>
          </div>
        </>
      ) : !wallets.length ? (
        <>
          <p className="text-mut">No bundle wallets for ${symbol} yet. Create and fund them in a few taps.</p>
          <Link href={dash} className="btn btn-primary !min-h-9 w-full text-[13px]">Open bundle</Link>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            {[
              ["Wallets", `${wallets.length}`],
              ["Holding", `${fmtCompact(heldAll)} ${symbol}`],
              ["Value", usd(value)],
              ["P&L", pnl === null ? "-" : `${pnl >= 0 ? "+" : ""}${usd(pnl)}`],
            ].map(([k, v]) => (
              <div key={k} className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
                <div className="text-[10px] uppercase tracking-wide text-mut">{k}</div>
                <div className={`font-mono text-[14px] ${k === "P&L" && pnl !== null ? (pnl >= 0 ? "text-up" : "text-down") : "text-fg"}`}>{v}</div>
              </div>
            ))}
          </div>
          <details className="group space-y-3">
            <summary className="cursor-pointer list-none text-[12px] font-semibold text-fg [&::-webkit-details-marker]:hidden">Buy, sell or fund from here <span aria-hidden="true" className="inline-block text-mut transition group-open:rotate-90">›</span></summary>
          <div className="mt-3 flex justify-between font-mono text-mut"><span>{pool.length} in use</span><span>{(Number(held / TOK)).toLocaleString()} ${symbol}</span></div>
          <div className="grid grid-cols-2 gap-1 rounded-lg border border-white/10 p-0.5 text-[11px]">
            {(["all", "holding"] as const).map((k) => <button key={k} onClick={() => setOnly(k)} className={`rounded-md py-1 ${only === k ? "bg-acc/15 text-acc" : "text-mut"}`}>{k === "all" ? "All wallets" : "Holding only"}</button>)}
          </div>
          <div className="flex items-center gap-2">
            <input type="range" min={1} max={100} value={pct} onChange={(e) => setPct(+e.target.value)} aria-label="Portion" className="min-w-0 flex-1 accent-[#ff4fa3]" />
            <span className="w-10 text-right font-mono text-fg">{pct}%</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => void trade("buy")} disabled={busy} className="rounded-lg bg-up/15 py-2 font-semibold text-up disabled:opacity-40">Buy {pct}% of USDC</button>
            <button onClick={() => void trade("sell")} disabled={busy} className="rounded-lg bg-down/15 py-2 font-semibold text-down disabled:opacity-40">Sell {pct}%</button>
          </div>
          <div className="flex items-center gap-2">
            <input value={each} onChange={(e) => setEach(e.target.value)} inputMode="decimal" aria-label="USDC per wallet" className="w-16 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-fg outline-none" />
            <span className="text-mut">USDC each</span>
            <button onClick={() => void fund()} disabled={busy} className="ml-auto rounded-lg border border-white/10 px-3 py-1 text-fg hover:border-acc/40 disabled:opacity-40">Fund · 0.5%</button>
          </div>
          <p className="text-[10px] text-mut">Each wallet trades in its own transaction. Bundle fee {bundleFeeBps(wallets.length) / 100}%. USDC in wallets: {fmtUsdc(wallets.reduce((a, w) => a + w.usdc, 0n))}.</p>
          </details>
        </>
      )}
      <BundleResults legs={legs} busy={busy} onClear={() => setLegs([])} />
    </div>
  );
}
