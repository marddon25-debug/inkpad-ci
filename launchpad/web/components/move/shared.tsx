"use client";
import clsx from "clsx";
import { parseWholeMoveAmount } from "@/lib/client/moveAmount";

// Shared pieces for the Sui + Aptos trade panels. The SDK-specific bits (connect, signing,
// wrong-network detection) live in each component; everything below is identical between them.

export const Spinner = () => <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;

/** Linear curve cost over whole tokens [from, from+n), in BigInt to match the on-chain u128 math. */
export function cost(base: bigint, slope: bigint, from: bigint, n: bigint): bigint {
  if (n <= 0n) return 0n;
  return base * n + slope * (n * from + (n * (n - 1n)) / 2n);
}

/** Est. cost/proceeds in native units from the same curve integral the tx uses: buy adds the
 *  platform fee, sell prices the down-leg [sold-n, sold). Marginal-price * n understated both. */
export function estimate(side: "buy" | "sell", base: bigint, slope: bigint, feeBps: bigint, sold: number, n: number, unit: number): string {
  if (n <= 0) return "0";
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(sold) || sold < 0 || !Number.isFinite(unit) || unit <= 0) return "unavailable";
  const nBn = BigInt(n);
  const soldBn = BigInt(Math.max(0, Math.floor(sold)));
  if (side === "buy") return (Number((cost(base, slope, soldBn, nBn) * (10000n + feeBps)) / 10000n) / unit).toPrecision(4);
  const take = nBn > soldBn ? soldBn : nBn;
  return (Number(cost(base, slope, soldBn - take, take)) / unit).toPrecision(4);
}

/** The buy/sell toggle + amount field + estimate row + confirm button - the presentational
 *  shell both trade panels render once a wallet is connected and on the right network. */
export function TradeControls({
  side, setSide, amt, setAmt, est, native, symbol, busy, onSubmit, decimals = 0,
}: {
  side: "buy" | "sell";
  setSide: (s: "buy" | "sell") => void;
  amt: string;
  setAmt: (v: string) => void;
  est: string;
  native: string;
  symbol: string;
  busy: boolean;
  onSubmit: () => void;
  decimals?: number;
}) {
  const n = parseWholeMoveAmount(amt, decimals);
  return (
    <>
      <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} aria-pressed={side === s} className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>
            {s}
          </button>
        ))}
      </div>
      <label className="block">
        <span className="label">Amount ({symbol})</span>
        <input className="input mt-1" inputMode="numeric" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="0" aria-invalid={amt !== "" && n === null} />
        {amt !== "" && n === null && <span className="mt-1 block text-[11px] text-warn">Enter a positive whole-token amount within the supported limit.</span>}
      </label>
      <div className="flex justify-between text-[11px] text-mut">
        <span>{side === "buy" ? "Est. cost (incl. fee)" : "Est. proceeds"}</span>
        <span className="num">~{est} {native}</span>
      </div>
      <button onClick={onSubmit} disabled={busy || n === null} className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
        {busy && <Spinner />}
        {busy ? "Confirming…" : `${side === "buy" ? "Buy" : "Sell"} ${n || ""} ${symbol}`}
      </button>
    </>
  );
}
