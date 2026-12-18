"use client";
// The trader's side of /stocks/arc: what they hold (read live from Arc), their trades with each one's status (a stuck
// one shows where it is and can be re-run), and the "add to wallet" prompt after a buy lands.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { formatUnits, type Address } from "viem";
import { useAccount, useReadContracts } from "wagmi";
import { getWalletClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { stockLogoUrls, stockLogoPngPath } from "@/lib/stockLogo";
import { withBase } from "@/lib/basePath";
import type { MirrorDeployment, MirrorStock } from "@/lib/mirrors";
import { MirrorLogo, fmtUsd } from "@/components/mirrors/MirrorBits";
import { recheckTrade, removeTrade, useTradeHistory, type TradeRecord, type TradeStatus } from "@/lib/client/mirrorHistory";

const ARC_SCAN = "https://arc.etherscan.io";
const RH_SCAN = "https://robinhoodchain.blockscout.com";
const balAbi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;

/** Every Uni stock the connected wallet holds on Arc, valued at the live price. Refreshed every 10 s. */
export function useHoldings(dep: MirrorDeployment) {
  const { address } = useAccount();
  const q = useReadContracts({
    contracts: dep.stocks.map((s) => ({ address: s.token as Address, abi: balAbi, functionName: "balanceOf" as const, args: [address as Address], chainId: dep.chainId })),
    query: { enabled: !!address, refetchInterval: 8_000, refetchOnWindowFocus: true },
  });
  const { refetch } = q;
  useEffect(() => {
    const f = () => { void refetch(); };
    window.addEventListener("unipad:balances", f);
    return () => window.removeEventListener("unipad:balances", f);
  }, [refetch]);
  return dep.stocks.map((s, i) => ({ stock: s, raw: (q.data?.[i]?.result as bigint | undefined) ?? 0n })).filter((h) => h.raw > 0n);
}

export function Holdings({ dep, priceOf, onPick }: { dep: MirrorDeployment; priceOf: (s: MirrorStock) => number | null | undefined; onPick: (s: MirrorStock) => void }) {
  const { address } = useAccount();
  const hold = useHoldings(dep);
  if (!address) return null;
  const rows = hold.map((h) => { const n = Number(formatUnits(h.raw, h.stock.decimals)); const px = priceOf(h.stock); return { ...h, n, usd: px ? n * px : null }; });
  const total = rows.reduce((a, r) => a + (r.usd ?? 0), 0);
  return (
    <div className="glass p-4 sm:p-5">
      <div className="flex items-baseline justify-between">
        <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-mut">Your holdings</h2>
        <span className="font-mono text-[18px] font-semibold tabular-nums text-white">{fmtUsd(total)}</span>
      </div>
      {rows.length ? (
        <ul className="mt-3 divide-y divide-white/[0.05]">
          {rows.map((r) => (
            <li key={r.stock.token}>
              <button type="button" onClick={() => onPick(r.stock)} className="flex w-full items-center gap-3 py-2.5 text-left hover:opacity-90">
                <MirrorLogo a={r.stock} size={30} brand />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-semibold text-white">{r.stock.mirrorSymbol}</span>
                  <span className="block font-mono text-[11px] text-mut">{r.n.toLocaleString("en-US", { maximumFractionDigits: 6 })}</span>
                </span>
                <span className="font-mono text-[13px] tabular-nums text-white">{fmtUsd(r.usd)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="mt-3 text-[12px] text-mut">No Uni stocks in this wallet yet.</p>}
    </div>
  );
}

const STATUS: Record<TradeStatus, { label: string; cls: string }> = {
  done: { label: "Done", cls: "bg-emerald-400/10 text-emerald-300" },
  pending: { label: "Processing", cls: "bg-sky-400/10 text-sky-300" },
  chainlink: { label: "Waiting on Chainlink", cls: "bg-amber-400/10 text-amber-200" },
  refunded: { label: "Refunded", cls: "bg-white/10 text-white/70" },
  failed: { label: "Failed", cls: "bg-rose-400/10 text-rose-300" },
};

/** What a trade that hasn't settled is doing, step by step. */
function stuckSteps(t: TradeRecord): string[] {
  if (t.side === "buy") return [
    "Paid on Arc",
    t.rhTx ? "Real stock bought and locked on Robinhood Chain" : "Bridge filling on Robinhood Chain (or it refunds your USDC)",
    t.status === "chainlink" ? "Your token arrives by Chainlink (~40 min) if the instant delivery can't run" : "Delivering your token on Arc",
  ];
  return [
    "Burned on Arc",
    t.status === "chainlink" ? "Instant sale retried; if it keeps failing the stock is released by Chainlink (~40 min) and sold then" : "Selling the real stock on Robinhood Chain",
    "USDC paid to your Arc wallet",
  ];
}

export function Activity() {
  const { address } = useAccount();
  const list = useTradeHistory(address);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // a trade that hasn't settled is re-checked on its own every 20 s (the server re-runs it)
  useEffect(() => {
    if (!address) return;
    const open_ = list.filter((t) => t.status === "pending" || t.status === "chainlink");
    if (!open_.length) return;
    const iv = setInterval(() => { for (const t of open_) void recheckTrade(address, t); }, 20_000);
    return () => clearInterval(iv);
  }, [address, list]);
  if (!address) return null;
  return (
    <div className="glass p-4 sm:p-5">
      <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-mut">Your trades</h2>
      {list.length ? (
        <ul className="mt-3 space-y-2">
          {list.slice(0, 20).map((t) => {
            const st = STATUS[t.status];
            const unsettled = t.status === "pending" || t.status === "chainlink";
            return (
              <li key={t.id} className="rounded-xl border border-white/[0.05] bg-white/[0.02] px-3 py-2.5">
                <div className="flex items-center gap-3">
                  <span className={clsx("rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase", t.side === "buy" ? "bg-emerald-400/10 text-emerald-300" : "bg-rose-400/10 text-rose-300")}>{t.side}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold text-white">{t.symbol} <span className="font-mono font-normal text-white/70">· {t.amount}</span></span>
                    <span className="block text-[11px] text-mut">{new Date(t.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
                  </span>
                  <button type="button" onClick={() => setOpen(open === t.id ? null : t.id)} className={clsx("rounded-md px-2 py-0.5 text-[11px] font-semibold", st.cls)}>{st.label}{unsettled ? " ▾" : ""}</button>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                  {t.payTx && <a className="text-mut hover:text-white" target="_blank" rel="noreferrer" href={`${ARC_SCAN}/tx/${t.payTx}`}>{t.side === "buy" ? "Payment" : "Burn"} ↗</a>}
                  {t.rhTx && <a className="text-mut hover:text-white" target="_blank" rel="noreferrer" href={`${RH_SCAN}/tx/${t.rhTx}`}>Robinhood Chain ↗</a>}
                  {t.arcTx && <a className="text-mut hover:text-white" target="_blank" rel="noreferrer" href={`${ARC_SCAN}/tx/${t.arcTx}`}>{t.side === "buy" ? "Delivery" : "Payout"} ↗</a>}
                </div>
                {unsettled && open === t.id && (
                  <div className="mt-2 rounded-lg bg-black/20 p-2.5">
                    <ol className="space-y-1 text-[11px]">
                      {stuckSteps(t).map((x, i) => (
                        <li key={i} className="flex gap-2"><span className={clsx("font-mono", i === 0 || (i === 1 && t.rhTx) ? "text-emerald-300" : "text-mut")}>{i === 0 || (i === 1 && t.rhTx) ? "✓" : "…"}</span><span className="text-white/80">{x}</span></li>
                      ))}
                    </ol>
                    {t.note && <p className="mt-1.5 text-[11px] text-mut">{t.note}</p>}
                    <button type="button" disabled={busy === t.id} onClick={async () => { setBusy(t.id); await recheckTrade(address, t); setBusy(null); }}
                      className="mt-2 w-full rounded-lg border border-white/10 bg-white/[0.04] py-1.5 text-[12px] font-semibold text-white transition hover:bg-white/[0.08] disabled:opacity-50">
                      {busy === t.id ? "Checking…" : "Retry now"}
                    </button>
                    {t.side === "buy" && !t.rhTx && Date.now() - t.at > 30 * 60_000 && (
                      <div className="mt-2 text-[11px] text-mut">
                        This record can't be matched to its bridge fill. If the {t.symbol} is in your wallet, it was delivered.
                        <button type="button" onClick={() => removeTrade(address, t.id)} className="ml-1.5 font-semibold text-white/80 underline hover:text-white">Remove</button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : <p className="mt-3 text-[12px] text-mut">Your buys and sells show here.</p>}
    </div>
  );
}

/** EIP-747 wallet_watchAsset for a Uni stock, with its PNG logo on our own domain (MetaMask mobile and others drop
 *  SVG / third-party logos). Resolves true when the wallet added it. */
async function watchUniStock(stock: MirrorStock): Promise<boolean> {
  const image = `${window.location.origin}${withBase(stockLogoPngPath(stock.symbol))}`;
  const w = await getWalletClient(wagmiConfig);
  return w.watchAsset({ type: "ERC20", options: { address: stock.token, symbol: stock.mirrorSymbol.slice(0, 11), decimals: stock.decimals, image } });
}

/** A small "Add to wallet" button, any time (the stock page header). */
export function AddToWalletButton({ stock }: { stock: MirrorStock }) {
  const { isConnected } = useAccount();
  const [state, setState] = useState<"idle" | "busy" | "added" | "err">("idle");
  useEffect(() => { setState("idle"); }, [stock]);
  if (!isConnected) return null;
  return (
    <button type="button" disabled={state === "busy"} title={`Show ${stock.mirrorSymbol} in your wallet`}
      onClick={() => { setState("busy"); watchUniStock(stock).then((ok) => setState(ok ? "added" : "idle"), () => setState("err")); }}
      className="rounded-full border border-white/10 px-2.5 py-0.5 text-[11px] font-semibold text-mut transition hover:border-white/25 hover:text-white disabled:opacity-60">
      {state === "busy" ? "Check wallet…" : state === "added" ? "Added ✓" : state === "err" ? "Wallet refused" : "+ Add to wallet"}
    </button>
  );
}

/** "Add UniTSLA to your wallet" after a buy lands (EIP-747 wallet_watchAsset). */
export function AddToWallet({ stock, onClose }: { stock: MirrorStock | null; onClose: () => void }) {
  const [state, setState] = useState<"idle" | "busy" | "added" | "err">("idle");
  useEffect(() => { setState("idle"); }, [stock]);
  if (!stock) return null;
  async function add() {
    setState("busy");
    try {
      const ok = await watchUniStock(stock!);
      setState(ok ? "added" : "idle");
      if (ok) setTimeout(onClose, 900);
    } catch { setState("err"); }
  }
  return (
    <div role="dialog" aria-modal="true" aria-label={`Add ${stock.mirrorSymbol} to your wallet`} className="fixed inset-0 z-50 grid place-items-center bg-black/75 p-4" onClick={onClose}>
      <div className="glass w-full max-w-[360px] rounded-3xl p-6 text-center shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mx-auto w-fit rounded-2xl bg-white p-2 shadow-[0_10px_40px_-10px_rgba(52,211,153,0.6)]"><MirrorLogo a={stock} size={52} badge={false} brand /></div>
        <div className="mt-4 text-[12px] font-semibold uppercase tracking-[0.14em] text-emerald-300">Bought</div>
        <h3 className="mt-1 font-display text-[22px] font-semibold text-white">{stock.mirrorSymbol} is in your wallet</h3>
        <p className="mt-1 text-[13px] text-mut">Add it to your wallet&apos;s token list to see it there.</p>
        <button type="button" onClick={() => void add()} disabled={state === "busy" || state === "added"}
          className="mt-5 w-full rounded-2xl bg-gradient-to-b from-emerald-400 to-emerald-600 py-3 text-[15px] font-bold text-[#04160e] shadow-[0_10px_30px_-10px_rgba(52,211,153,0.7)] transition hover:brightness-110 disabled:opacity-70">
          {state === "busy" ? "Check your wallet…" : state === "added" ? "Added ✓" : `Add ${stock.mirrorSymbol} to wallet`}
        </button>
        {state === "err" && <p className="mt-2 text-[12px] text-warn">Your wallet didn&apos;t accept the request. Token address: <span className="font-mono">{stock.token.slice(0, 8)}…{stock.token.slice(-6)}</span></p>}
        <button type="button" onClick={onClose} className="mt-2 w-full py-2 text-[13px] text-mut hover:text-white">Not now</button>
      </div>
    </div>
  );
}
