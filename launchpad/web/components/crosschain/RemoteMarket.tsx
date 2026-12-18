"use client";
// The bridged token's market on Robinhood Chain or BNB Chain: create its first pool at the Arc price, or - once it
// has one - its price there vs Arc, and a quick buy / sell routed by KyberSwap (lib/client/uniWarpDex.ts).
import { useCallback, useEffect, useState } from "react";
import { formatUnits, parseUnits, type Address } from "viem";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { WARP_DEX, readPool, nativeUsd, addLiquidity, kyberTrade, type PoolInfo } from "@/lib/client/uniWarpDex";
import { visibleInterval } from "@/lib/client/visibleInterval";

const num = (s: string, d: number) => { try { return s.trim() ? parseUnits(s.trim(), d) : 0n; } catch { return 0n; } };
const short = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: 4 });

export function RemoteMarket({ chainId, chainName, token, symbol, decimals, arcPriceUsd, balance, account, onDone }: {
  chainId: number; chainName: string; token: Address; symbol: string; decimals: number; arcPriceUsd: number; balance: bigint | null; account?: Address; onDone: () => void;
}) {
  const d = WARP_DEX[chainId];
  const toast = useToast();
  const [pool, setPool] = useState<PoolInfo | null>(null);
  const [usd, setUsd] = useState(0);
  const [tokIn, setTokIn] = useState("");
  const [natIn, setNatIn] = useState("");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(() => {
    readPool(chainId, token).then(setPool).catch(() => {});
    nativeUsd(chainId).then(setUsd).catch(() => {});
  }, [chainId, token]);
  useEffect(() => { load(); const id = visibleInterval(load, 20_000); return () => clearInterval(id); }, [load]);

  // seeding at the Arc price: native = tokens × (Arc USD price ÷ native USD price)
  const matchArc = (tokens: string) => {
    setTokIn(tokens);
    const t = Number(tokens) || 0;
    if (t > 0 && arcPriceUsd > 0 && usd > 0) setNatIn(String(Number(((t * arcPriceUsd) / usd).toPrecision(6))));
  };
  const wrap = async (label: string, fn: () => Promise<unknown>) => {
    if (!account) return;
    setBusy(label);
    try { await fn(); load(); onDone(); } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  };

  if (!pool) return null;
  const priceUsd = pool.priceNative * usd;
  const diff = arcPriceUsd > 0 && priceUsd > 0 ? ((priceUsd - arcPriceUsd) / arcPriceUsd) * 100 : null;

  return (
    <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/20 p-3">
      <div className="flex items-center justify-between text-[12px]">
        <span className="text-fg">{chainName}</span>
        <a href={d.dexUrl(token)} target="_blank" rel="noreferrer" className="text-[11px] text-mut hover:text-fg">{d.name} ↗</a>
      </div>
      {!pool.pair ? (
        <>
          <p className="text-[11px] text-mut">No pool yet. Add the first liquidity at the Arc price{arcPriceUsd > 0 ? ` ($${short(arcPriceUsd)})` : ""}; the LP tokens are yours.</p>
          <div className="grid grid-cols-2 gap-1.5">
            <input className="input font-mono text-xs" inputMode="decimal" placeholder={`${symbol}`} value={tokIn} onChange={(e) => matchArc(e.target.value)} aria-label={`${symbol} to pool`} />
            <input className="input font-mono text-xs" inputMode="decimal" placeholder={d.native} value={natIn} onChange={(e) => setNatIn(e.target.value)} aria-label={`${d.native} to pool`} />
          </div>
          {balance !== null && <div className="text-right text-[10px] text-mut">you hold {Number(formatUnits(balance, decimals)).toLocaleString("en-US", { maximumFractionDigits: 2 })} {symbol} here</div>}
          <button type="button" className="btn-primary btn-sm w-full" disabled={!account || !!busy || num(tokIn, decimals) <= 0n || num(natIn, 18) <= 0n || (balance !== null && num(tokIn, decimals) > balance)}
            onClick={() => void wrap("pool", () => addLiquidity(chainId, token, num(tokIn, decimals), num(natIn, 18), account!, setBusy).then(() => toast({ kind: "ok", text: `${symbol} is tradeable on ${chainName}` })))}>
            {busy || "Create pool"}
          </button>
        </>
      ) : (
        <>
          <div className="flex justify-between text-[11px]">
            <span className="text-mut">Price here</span>
            <span className="font-mono">${short(priceUsd)}{diff !== null && <span className={Math.abs(diff) < 2 ? "text-mut" : diff > 0 ? "text-up" : "text-down"}> ({diff > 0 ? "+" : ""}{diff.toFixed(1)}% vs Arc)</span>}</span>
          </div>
          <div className="grid grid-cols-[auto_1fr_auto] gap-1.5">
            <button type="button" onClick={() => setSide(side === "buy" ? "sell" : "buy")} className={`btn-ghost btn-sm px-2 text-[12px] ${side === "buy" ? "text-up" : "text-down"}`}>{side === "buy" ? "Buy" : "Sell"}</button>
            <input className="input font-mono text-xs" inputMode="decimal" placeholder={side === "buy" ? d.native : symbol} value={amt} onChange={(e) => setAmt(e.target.value)} aria-label={side === "buy" ? `${d.native} to spend` : `${symbol} to sell`} />
            <button type="button" className="btn-primary btn-sm" disabled={!account || !!busy || num(amt, side === "buy" ? 18 : decimals) <= 0n}
              onClick={() => void wrap("trade", () => kyberTrade({ chainId, token, side, amountIn: num(amt, side === "buy" ? 18 : decimals), account: account!, slipBps: 300, onStage: setBusy }).then(() => { setAmt(""); toast({ kind: "ok", text: `${side === "buy" ? "Bought" : "Sold"} $${symbol} on ${chainName}` }); }))}>
              {busy ? "…" : "Go"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
