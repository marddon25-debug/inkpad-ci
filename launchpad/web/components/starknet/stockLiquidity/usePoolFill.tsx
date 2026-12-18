"use client";
// The trade box's instant path (lib/starknet/stockPoolFill.ts): while the liquidity flag is on, each quote is also asked
// of the S- stock / USDC pool; when the pool gives at least what the normal route is expected to give, the box fills the
// trade from the pool in one Starknet transaction. Flag off, no pool, a thin pool, a worse price, or no normal quote to
// compare with: `fill` is null and the box behaves exactly as before.
// Owner rule: nothing shows as bought or sold before the success receipt.
import { useCallback, useEffect, useRef, useState } from "react";
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { withBase } from "@/lib/basePath";
import { fmtWei } from "@/lib/format";
import { USDC } from "@/lib/starknet/constants";
import { LP_FEE_PCT } from "@/lib/starknet/stockLiquidity";
import { pickPoolFill, poolFillCalls, type FillSide, type PoolFill } from "@/lib/starknet/stockPoolFill";
import { STOCKS_LP_ON } from "./gate";

const DEBOUNCE_MS = 250, REFRESH_MS = 10_000;
type Conn = Parameters<typeof executeStarknet>[0];
export interface PoolTrade { tx: string; state: "sent" | "done" | "reverted" | "unknown"; text: string }

async function askPool(user: string, ticker: string, side: FillSide, amount: bigint): Promise<bigint | null> {
  const r = await fetch(withBase(`/api/starknet/stock-liquidity?user=${user}&quote=${encodeURIComponent(ticker)}&side=${side}&amount=${amount}`), { cache: "no-store" });
  if (!r.ok) return null;
  const j = (await r.json()) as { out?: unknown };
  return typeof j.out === "string" && /^\d{1,40}$/.test(j.out) ? BigInt(j.out) : null;
}

export function usePoolFill(a: { stock: { ticker: string; symbol: string; sToken: string; decimals: number }; side: FillSide; amount: bigint | null; slippageBps: number; address: string | null | undefined; /** the normal route's expected amount, raw, from its quote; null = no quote */ routeExpect: bigint | null; enabled: boolean; onLanded?: () => void }) {
  const { stock, side, amount, slippageBps, address, routeExpect } = a;
  const on = STOCKS_LP_ON && a.enabled && !!address && !!amount;
  const [got, setGot] = useState<{ key: string; out: bigint | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [trades, setTrades] = useState<PoolTrade[]>([]);
  const key = on ? `${stock.ticker}:${side}:${amount}:${address}` : "";
  const now = useRef(key);
  now.current = key;
  const ask = useCallback(async () => {
    if (!key || !address || !amount) return;
    const out = await askPool(address, stock.ticker, side, amount).catch(() => null);
    if (now.current === key) setGot({ key, out });
  }, [key, address, amount, stock.ticker, side]);
  useEffect(() => { if (!key) return; const t = setTimeout(() => void ask(), DEBOUNCE_MS); return () => clearTimeout(t); }, [key, ask]);
  useEffect(() => { if (!key || busy) return; const i = setInterval(() => void ask(), REFRESH_MS); return () => clearInterval(i); }, [key, busy, ask]);
  // an answer for another amount, side, stock or wallet is never used
  const fill: PoolFill | null = key && got?.key === key ? pickPoolFill({ side, amountIn: amount, poolOut: got.out, routeExpect, slippageBps }) : null;

  /** Sign and send `fill` as shown. Resolves to a sentence when nothing was signed, null once it was sent. */
  async function go(conn: Conn): Promise<string | null> {
    if (!fill || !address || busy) return "No price on screen yet. Nothing was signed.";
    setBusy(true);
    try {
      // the minimum on screen is what gets signed; if the pool can't give it any more, say so instead of a failed transaction
      const fresh = await askPool(address, stock.ticker, side, fill.amountIn).catch(() => null);
      if (fresh === null || fresh < fill.min) { if (now.current === key) setGot({ key, out: fresh }); return "The price moved: check the new amount and confirm again. Nothing was signed."; }
      const tx = await executeStarknet(conn, poolFillCalls(stock.sToken, fill, address));
      const what = side === "buy" ? `Buying ${stock.symbol}` : `Selling ${stock.symbol}`;
      const put = (t: PoolTrade) => setTrades((l) => [t, ...l.filter((x) => x.tx !== tx)].slice(0, 4));
      put({ tx, state: "sent", text: `${what}: waiting for Starknet to confirm.` });
      void waitStarknetTx(tx).then((r) => {
        if (r.state === "reverted") put({ tx, state: "reverted", text: `${what}: the transaction reverted. Nothing moved.` });
        else if (r.state === "succeeded") { put({ tx, state: "done", text: side === "buy" ? `${stock.symbol} is in your wallet.` : "USDC is in your wallet." }); a.onLanded?.(); }
        else put({ tx, state: "unknown", text: `${what}: not confirmed yet. Check your wallet before trying again.` });
      }, () => put({ tx, state: "unknown", text: `${what}: couldn't read the result. Check your wallet before trying again.` }));
      return null;
    } catch (e) {
      const m = walletError(e);
      return /reject|denied|cancel|abort/i.test(m) ? "Cancelled: nothing was sent." : m;
    } finally { setBusy(false); }
  }
  return { fill, busy, go, trades };
}

/** The quote panel while the pool path is picked. */
export function PoolFillPanel({ fill, stock }: { fill: PoolFill; stock: { symbol: string; decimals: number } }) {
  const buy = fill.side === "buy", dp = buy ? stock.decimals : USDC.decimals, sym = buy ? stock.symbol : "USDC";
  const s = Number(buy ? fill.out : fill.amountIn) / 10 ** stock.decimals, u = Number(buy ? fill.amountIn : fill.out) / 10 ** USDC.decimals;
  const row = (k: string, v: string, strong = false) => (
    <div className="flex items-baseline justify-between gap-3"><span className={strong ? "font-semibold text-fg" : "text-mut"}>{k}</span><span className={`num text-right ${strong ? "font-semibold text-fg" : "text-white/90"}`}>{v}</span></div>
  );
  return (
    <div className="space-y-1 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.04] px-3 py-2.5 text-[12px]" data-testid="sn-stock-pool-fill">
      <p className="text-[11px] font-semibold text-emerald-300">Instant: filled on Starknet in one transaction</p>
      {row("Minimum you get", fmtWei(fill.min, dp, sym), true)}
      {row("Expected", `≈ ${fmtWei(fill.out, dp, sym)}`)}
      {row("All-in price", s > 0 ? `1 ${stock.symbol} ≈ ${(u / s).toFixed(2)} USDC` : "-")}
      {row("Pool fee", `${LP_FEE_PCT}%, already in the price`)}
      <p className="text-[11px] text-mut">If it can&apos;t fill at the minimum, the transaction reverts and nothing moves.</p>
    </div>
  );
}

export function PoolTrades({ trades }: { trades: PoolTrade[] }) {
  if (!trades.length) return null;
  return (
    <ul className="space-y-1.5" data-testid="sn-stock-pool-trades" aria-live="polite">
      {trades.map((t) => <li key={t.tx} className={`rounded-xl border px-3 py-2 text-[12px] ${t.state === "done" ? "border-emerald-400/30 text-emerald-200" : t.state === "reverted" ? "border-red-400/30 text-red-200" : "border-white/[0.08] text-mut"}`}>{t.text}</li>)}
    </ul>
  );
}
