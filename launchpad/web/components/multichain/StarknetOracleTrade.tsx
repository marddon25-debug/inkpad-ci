"use client";
// Token page, multi-chain tokens: buy and sell on Starknet at exactly the home pool's swap. The market
// (UniOracleExtension v3) runs Uniswap v4's own math on the Arc pool's pushed state: what a trade gets here is what the
// same trade gets on Arc, to the wei, and the keeper replays it there within seconds. One Starknet signature (approve +
// trade). Rendered inside OracleTrade when the picked chain is Starknet.
import { receiveText } from "@/lib/tradeFees";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatUnits, parseUnits } from "viem";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { DASH, fmtUsd, unitsToInput } from "@/lib/format";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { quoteStarknet, readStarknetMarket, starknetBalance, tradeStarknet, SN_FILL_SELECTOR } from "@/lib/client/oracleStarknet";
import { postStarknetFill } from "@/lib/client/remoteOptimistic";
import { STARKNET_WARP } from "@/lib/multichain/starknet";
import type { OraclePoolEntry } from "@/lib/multichain/oraclePools";

const num = (v: bigint, d: number) => Number(formatUnits(v, d));
const short = (n: number) => (n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : n.toLocaleString("en-US", { maximumSignificantDigits: 4 }));
const isRejection = (e: unknown) => /reject|denied|cancel|declined/i.test(String((e as Error)?.message));

export function StarknetOracleTrade({ e, homeToken, symbol, decimals, homeName, tabs, onPrice }: {
  e: OraclePoolEntry; homeToken: string; symbol: string; decimals: number; homeName: string; tabs?: ReactNode; onPrice?: (usd: number | null) => void;
}) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const name = e.testnet ? "Starknet Sepolia" : "Starknet";
  const strk = e.testnet ? STARKNET_WARP.testnet.strk : STARKNET_WARP.mainnet.strk;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [usd, setUsd] = useState<number | null>(null);
  const [fee, setFee] = useState<number | null>(null);
  const [out, setOut] = useState<bigint | null>(null);
  const [err, setErr] = useState("");
  const [bal, setBal] = useState<{ strk: bigint; tokens: bigint } | null>(null);
  const [busy, setBusy] = useState("");
  const trading = useRef(false);

  const inDec = side === "buy" ? 18 : decimals;
  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), inDec) : 0n; } catch { return 0n; } })();
  const [rawSettled, setRawSettled] = useState(0n);
  useEffect(() => { setOut(null); const t = setTimeout(() => setRawSettled(raw), 200); return () => clearTimeout(t); }, [raw.toString(), side]); // eslint-disable-line react-hooks/exhaustive-deps

  // the live price, fee and preview every 5 s (the market's own state: Arc's price with every local fill in it)
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      if (trading.current) return;
      try {
        const s = await readStarknetMarket(e, decimals);
        const o = rawSettled > 0n && !s.paused && s.ageS <= s.maxAge ? await quoteStarknet(e, side, rawSettled).catch(() => null) : null;
        if (stop) return;
        setUsd(s.usd); onPrice?.(s.usd); setFee(side === "buy" ? s.buyFeeBps : s.sellFeeBps); setOut(o);
        setErr(s.paused ? `Trading on ${name} is paused for a safety check. Trade on ${homeName} meanwhile.`
          : s.ageS > s.maxAge ? "The price here is being refreshed; try again in a few seconds."
          : rawSettled > 0n && o == null ? `Too large for ${name} in one trade: try a smaller amount, or trade on ${homeName}.` : "");
      } catch {
        if (!stop) { setErr("No price right now; try again in a moment."); setOut(null); }
      }
    };
    void tick();
    const id = setInterval(() => void tick(), 5_000);
    return () => { stop = true; clearInterval(id); };
  }, [e.pool, side, rawSettled.toString()]); // eslint-disable-line react-hooks/exhaustive-deps

  // the connected Starknet account's balances
  useEffect(() => {
    setBal(null);
    if (!address) return;
    let stop = false;
    const load = async () => {
      const [s, t] = await Promise.all([starknetBalance(e, strk, address).catch(() => null), starknetBalance(e, e.copy, address).catch(() => null)]);
      if (!stop && s != null && t != null) setBal({ strk: s, tokens: t });
    };
    void load();
    const id = setInterval(() => void load(), 15_000);
    return () => { stop = true; clearInterval(id); };
  }, [e.pool, address, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  const max = side === "buy" ? bal?.strk ?? null : bal?.tokens ?? null;
  const over = max != null && raw > max;

  async function trade() {
    if (!conn || raw <= 0n) return;
    trading.current = true;
    setBusy("Getting the price…");
    try {
      const o = await quoteStarknet(e, side, raw);
      setBusy("Confirm in your Starknet wallet…");
      // 1% floor: the price may move before it lands; confirmed: the viewer's row on the home chart and tape at once
      await tradeStarknet(conn, e, side, raw, (o * 9_900n) / 10_000n, (events, h) => postStarknetFill(homeToken, e.chainId, e.pool, events, SN_FILL_SELECTOR, conn.address, h, decimals));
      toast({ kind: "ok", text: `${side === "buy" ? "Bought" : "Sold"} $${symbol} on ${name}` });
      setAmount("");
    } catch (x) {
      const m = (x as Error)?.message ?? "";
      if (!isRejection(x)) toast({ kind: "err", text: /TooLarge|NoInventory|depth/i.test(m) ? `Too large for ${name} in one trade: try a smaller amount, or trade on ${homeName}.` : /PriceLimit/i.test(m) ? "The price moved before the trade landed: try again." : /StalePrice|Paused/i.test(m) ? "Trading here is briefly paused while the price refreshes: try again in a few seconds." : "The trade didn't go through: try again." });
    } finally {
      trading.current = false;
      setBusy("");
    }
  }

  return (
    <div className="glass space-y-3 p-4" aria-label={`Trade $${symbol} on ${name}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-display text-sm font-bold">Trade on any chain</span>
        <span className="text-[11px] text-mut">one price: <span className="font-mono text-fg">{fmtUsd(usd)}</span></span>
      </div>
      {tabs}
      <div className="grid grid-cols-2 gap-1.5" role="tablist" aria-label="Side">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" role="tab" aria-selected={side === s} onClick={() => { setSide(s); setAmount(""); }}
            className={`btn-sm rounded-lg ${side === s ? (s === "buy" ? "bg-up/20 text-up" : "bg-down/20 text-down") : "btn-ghost"}`}>{s === "buy" ? "Buy" : "Sell"}</button>
        ))}
      </div>
      <div className="flex gap-1.5">
        <input className="input flex-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(x) => setAmount(x.target.value)}
          aria-label={side === "buy" ? "STRK to spend" : `$${symbol} to sell`} />
        <span className="self-center text-[12px] text-mut">{side === "buy" ? "STRK" : `$${symbol}`}</span>
        <button type="button" disabled={!max} onClick={() => max && setAmount(unitsToInput(side === "buy" ? (max * 98n) / 100n : max, inDec))} className="btn-ghost btn-sm px-3 text-[12px] disabled:opacity-40">Max</button>
      </div>
      <div className="space-y-0.5 text-[11px] text-mut">
        <div className="flex justify-between"><span>You get</span><span className="font-mono text-fg" data-you-get={out != null ? "amount" : "pending"}>{out != null ? `≈ ${side === "buy" ? `${short(num(out, decimals))} $${symbol}` : `${short(num(out, 18))} STRK`}` : receiveText({ receive: null, loading: raw > 0n && !err, error: raw > 0n ? err : null }).text}</span></div>
        <div className="flex justify-between"><span>Min received (1% slippage)</span><span className="font-mono">{out == null ? DASH : side === "buy" ? `${short(num((out * 9_900n) / 10_000n, decimals))} $${symbol}` : `${short(num((out * 9_900n) / 10_000n, 18))} STRK`}</span></div>
        <div className="flex justify-between"><span>Fee (the same as on {homeName})</span><span className="font-mono">{fee == null ? DASH : `${(fee / 100).toFixed(2)}%`}</span></div>
        <div className="flex justify-between"><span>Your balance on {name}</span><span className="font-mono">{bal ? (side === "buy" ? `${short(num(bal.strk, 18))} STRK` : `${short(num(bal.tokens, decimals))} $${symbol}`) : DASH}</span></div>
      </div>
      {err && <p className="text-[11px] text-warn">{err}</p>}
      {!address ? <StarknetConnect compact /> : (
        <button type="button" className="btn-primary w-full" onClick={() => void trade()} disabled={raw <= 0n || over || !!busy || !!err}>
          {busy || (over ? "Not enough balance" : `${side === "buy" ? "Buy" : "Sell"} on ${name}`)}
        </button>
      )}
      <p className="text-[10px] leading-relaxed text-mut">
        Fills at exactly the price the same trade gets on {homeName}, then lands there within seconds: one price on every chain. A trade bigger than {name} takes in one go goes on {homeName}.
      </p>
    </div>
  );
}
