"use client";
// Trade the Solana copy at the ONE price (contracts/solana/uni_oracle_market): the keeper-pushed home price plus local
// fills not yet mirrored, from the keeper treasury's inventory. Shown inside the Solana card only when a market is
// open for this copy. The quote is the program's own math (lib/multichain/solanaMarket.ts) on one consistent read; the
// program re-checks everything and the wallet signs one transaction (SOL wrapped / unwrapped around the trade).
import { useCallback, useEffect, useState } from "react";
import { formatUnits, parseUnits } from "viem";
import type { Address as SolAddress } from "@solana/kit";
import { useToast } from "@/components/Toast";
import type { SolRpc } from "@/lib/sol/padSol";
import { MARKET_ERRORS, quoteBuy, quoteSell, spotLamportsPerCopy, type QuoteError } from "@/lib/multichain/solanaMarket";
import { readMarket, tradeOnMarket, type MarketView, type SolSigner } from "@/lib/client/multichainSolana";

const QUOTE_TEXT: Record<QuoteError, string> = {
  paused: "Trading on Solana is paused right now.",
  stale: "The price is being refreshed; try again in a second.",
  "mirror-lag": "Solana's trades are catching up with the home market; try again in a few seconds.",
  "too-large": "That trade is larger than this market takes at once. Trade less, or on the home chain.",
  "too-small": "That trade is below this market's minimum size.",
  window: "This market has reached its limit for the next few minutes. Trade less, or on the home chain.",
  impact: "That trade would move the price too much here. Trade less, or on the home chain.",
  inventory: "The market does not hold enough for that trade right now. Trade less.",
  empty: "No price yet.",
  zero: "That amount is too small to trade.",
  slippage: "The price moved; check the amount and try again.",
};
const SLIPPAGE_BPS = 100n;
const isRejection = (e: unknown) => /reject|denied|cancel/i.test(String((e as Error)?.message));

export function SolanaMarketTrade(p: { rpc: SolRpc; program: SolAddress; mint: SolAddress; symbol: string; signer: (() => SolSigner) | null; onDone: () => void }) {
  const toast = useToast();
  const [view, setView] = useState<MarketView | null | undefined>(undefined);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const { rpc, program, mint } = p;

  const load = useCallback(() => readMarket(rpc, program, mint).then(setView, () => setView(null)), [rpc, program, mint]);
  useEffect(() => { void load(); const id = setInterval(() => void load(), 4_000); return () => clearInterval(id); }, [load]);

  if (!view) return null; // no market for this copy (or not read yet): nothing to show
  const m = view.state;
  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), side === "buy" ? 9 : m.decimals) : 0n; } catch { return 0n; } })();
  const q = raw > 0n ? (side === "buy" ? quoteBuy(m, raw, view.slot, view.vaultTokens) : quoteSell(m, raw, view.slot, view.vaultLamports)) : null;
  const spot = spotLamportsPerCopy(m);

  async function trade() {
    if (!p.signer || !q || q.error || raw <= 0n) return;
    setBusy(true);
    try {
      // a fresh read right before the prompt: the price may have moved since the quote on screen
      const fresh = await readMarket(rpc, program, mint);
      if (!fresh) throw new Error("The market is gone.");
      const f = side === "buy" ? quoteBuy(fresh.state, raw, fresh.slot, fresh.vaultTokens) : quoteSell(fresh.state, raw, fresh.slot, fresh.vaultLamports);
      if (f.error) throw new Error(QUOTE_TEXT[f.error]);
      await tradeOnMarket({ rpc, keys: fresh.keys, signer: p.signer(), side, amount: raw, minOut: (f.out * (10_000n - SLIPPAGE_BPS)) / 10_000n });
      toast({ kind: "ok", text: side === "buy" ? `Bought ${formatUnits(f.out, m.decimals)} $${p.symbol} on Solana` : `Sold for ${formatUnits(f.out, 9)} SOL` });
      setAmount("");
      p.onDone();
      void load();
    } catch (e) {
      if (isRejection(e)) return;
      const code = (e as { code?: unknown })?.code;
      toast({ kind: "err", text: typeof code === "number" && MARKET_ERRORS[code] ? MARKET_ERRORS[code] : (e as Error)?.message ?? "The trade did not go through." });
    } finally { setBusy(false); }
  }

  return (
    <div className="space-y-1.5 border-t border-white/[0.07] pt-2" data-testid="solana-market">
      <div className="flex items-center justify-between">
        <span className="font-semibold">Trade on Solana</span>
        <span className="font-mono text-mut">{spot == null ? "-" : `${(spot / 1e9).toLocaleString("en-US", { maximumSignificantDigits: 4 })} SOL`} per ${p.symbol}</span>
      </div>
      <div className="flex gap-1">
        <button type="button" onClick={() => setSide("buy")} className={`chip text-[10px] ${side === "buy" ? "border-acc/40 bg-acc/10 text-acc" : ""}`}>Buy</button>
        <button type="button" onClick={() => setSide("sell")} className={`chip text-[10px] ${side === "sell" ? "border-acc/40 bg-acc/10 text-acc" : ""}`}>Sell</button>
      </div>
      <input className="input w-full font-mono" inputMode="decimal" placeholder={side === "buy" ? "SOL to spend" : `$${p.symbol} to sell`} value={amount} onChange={(e) => setAmount(e.target.value)}
        aria-label={side === "buy" ? "SOL to spend" : `${p.symbol} to sell`} />
      <div className="flex justify-between text-mut">
        <span>You get</span>
        <span className="font-mono">{!q ? "-" : q.error ? "-" : side === "buy" ? `${formatUnits(q.out, m.decimals)} $${p.symbol}` : `${formatUnits(q.out, 9)} SOL`}</span>
      </div>
      {q?.error && <p className="text-warn">{QUOTE_TEXT[q.error]}</p>}
      <button type="button" className="btn-primary w-full" disabled={!p.signer || busy || !q || !!q.error} onClick={() => void trade()}>
        {busy ? "Confirm in your wallet…" : !p.signer ? "Connect a Solana wallet" : side === "buy" ? `Buy $${p.symbol}` : `Sell $${p.symbol}`}
      </button>
      <p className="text-[10px] text-mut">One price on every chain: the home market&apos;s, with fills here applied at once and mirrored to home in seconds. {m.feeBps / 100}% fee; 1% slippage limit.</p>
    </div>
  );
}
