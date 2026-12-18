"use client";
// Token page, multi-chain tokens: buy and sell on the chain the wallet is on, at the ONE home price. A signed quote from
// UniPad's quote server, one transaction against that chain's UniOraclePool, filled at once; UniPad's keeper replays
// the fill on the home pool within seconds, so the price is the same on every chain. Bigger trades than a chain's
// pool takes in one go are refused there: trade them on the home chain.
import { receiveText } from "@/lib/tradeFees";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, parseAbiItem, parseUnits, type Address } from "viem";
import { getBalance, getPublicClient, readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useToast } from "@/components/Toast";
import { DASH, fmtUsd, unitsToInput } from "@/lib/format";
import { hubChain } from "@/lib/client/multichain";
import { nativeUsdOf } from "@/components/multichain/ChainsPicker";
import { fetchOracleQuote, previewOracle, tradeOracle, type SignedQuote } from "@/lib/client/oraclePool";
import { oraclePoolsFor, quotePriceUsd, remoteChain, type OraclePoolEntry } from "@/lib/multichain/oraclePools";
import { oracleBuyOut, oracleSellOut } from "@/lib/multichain/oracle";
import { previewHook, readHook, tradeHook } from "@/lib/client/oracleHook";
import { StarknetOracleTrade } from "@/components/multichain/StarknetOracleTrade";
import { postHookFill } from "@/lib/client/remoteOptimistic";
import { useMarketList } from "@/lib/client/registeredMarkets";

// a reader for previews before a wallet connects (quotes are bound to a taker; a preview quote is never filled)
const PREVIEW_TAKER = "0x0000000000000000000000000000000000000001" as Address;
const FILL = parseAbiItem("event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 fee, uint64 mirrored, address to)");
const num = (v: bigint, d: number) => Number(formatUnits(v, d));
const short = (n: number) => (n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : n.toLocaleString("en-US", { maximumSignificantDigits: 4 }));
const isRejection = (e: unknown) => /reject|denied|cancel/i.test(String((e as Error)?.message));
// only short, known messages reach the screen (RPC errors carry URLs and request bodies)
const friendly = (e: unknown) => {
  const m = String((e as Error)?.message ?? "");
  return m.length > 0 && m.length <= 120 && !/https?:|Request|0x[0-9a-f]{40}/i.test(m) ? m : "No price right now; try again in a moment.";
};
type Fill = { chainId: number; id: bigint; isBuy: boolean; tokens: number; native: number; tx: string };

export function OracleTrade({ homeChainId, homeToken, symbol, decimals, onPrice }: { homeChainId: number; homeToken: string; symbol: string; decimals: number; onPrice?: (usd: number | null) => void }) {
  const { address, chainId: walletChain } = useAccount();
  const toast = useToast();
  const marketList = useMarketList(homeChainId, homeToken);
  const pools = useMemo(() => oraclePoolsFor(homeChainId, homeToken, marketList), [homeChainId, homeToken, marketList]);
  const [pick, setPick] = useState<number | null>(null);
  const p: OraclePoolEntry | undefined = pools.find((x) => x.chainId === (pick ?? walletChain)) ?? pools[0];
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [q, setQ] = useState<SignedQuote | null>(null);
  const [hookFee, setHookFee] = useState<number | null>(null);
  const [hookExtra, setHookExtra] = useState(0); // this chain's extra fee (bps) inside hookFee
  const [usd, setUsd] = useState<number | null>(null);
  const [out, setOut] = useState<bigint | null>(null);
  const [err, setErr] = useState("");
  const [bal, setBal] = useState<{ native: bigint; tokens: bigint } | null>(null);
  const [busy, setBusy] = useState("");
  const [fills, setFills] = useState<Fill[]>([]);
  const trading = useRef(false);

  const inDec = side === "buy" ? 18 : decimals;
  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), inDec) : 0n; } catch { return 0n; } })();
  // the preview follows the amount after typing pauses (not on every key)
  const [rawSettled, setRawSettled] = useState(0n);
  useEffect(() => { setOut(null); const t = setTimeout(() => setRawSettled(raw), 200); return () => clearTimeout(t); }, [raw.toString(), side]); // eslint-disable-line react-hooks/exhaustive-deps

  // the live price + preview: an UNSIGNED preview quote every 5 s (no wallet's quote budget is spent on display)
  useEffect(() => {
    if (!p || p.kind === "starknet") return; // a Starknet market renders its own card (StarknetOracleTrade)
    let stop = false;
    const tick = async () => {
      if (trading.current) return;
      if (p.kind === "hook") {
        // a real v4 pool: the hook's own state (pushed home price + local fills), no quote server
        try {
          const h = await readHook(p);
          const nusd = await nativeUsdOf(p.native);
          const o = rawSettled > 0n ? await previewHook(p, side, rawSettled).catch(() => null) : null;
          if (stop) return;
          const price = quotePriceUsd(h.tokenReserve, h.quoteReserve, nusd, decimals);
          setUsd(price); onPrice?.(price); setHookFee(side === "buy" ? h.buyFeeBps : h.sellFeeBps); setHookExtra(side === "buy" ? h.extraBuyBps : h.extraSellBps); setOut(o);
          setErr(h.paused ? "Trading on this chain is paused for a safety check. Trade on the home chain meanwhile." : h.ageS > h.maxAge ? "The price here is being refreshed; try again in a few seconds." : "");
        } catch (e) {
          if (!stop) { setErr(friendly(e)); setOut(null); }
        }
        return;
      }
      try {
        const sq = await fetchOracleQuote(p.chainId, p.copy, address ?? PREVIEW_TAKER, side, rawSettled > 0n ? rawSettled : 1n, true);
        const nusd = await nativeUsdOf(p.native);
        // the pool's own view (local fills not yet on home included); if that read fails, the quote's reserves
        const o = rawSettled <= 0n ? null : await previewOracle(p.chainId, sq, side, rawSettled).catch(() =>
          side === "buy" ? oracleBuyOut(sq.quote.tokenReserve, sq.quote.quoteReserve, rawSettled, sq.quote.feeBps) : oracleSellOut(sq.quote.tokenReserve, sq.quote.quoteReserve, rawSettled, sq.quote.feeBps));
        if (stop) return; // a newer amount, side or chain started meanwhile
        const price = quotePriceUsd(sq.quote.tokenReserve, sq.quote.quoteReserve, nusd, decimals);
        setQ(sq); setUsd(price); onPrice?.(price); setErr(""); setOut(o);
      } catch (e) {
        if (!stop) { setErr(friendly(e)); setOut(null); }
      }
    };
    void tick();
    const id = setInterval(() => void tick(), 5_000);
    return () => { stop = true; clearInterval(id); };
  }, [p?.chainId, p?.copy, address, side, rawSettled.toString()]); // eslint-disable-line react-hooks/exhaustive-deps

  // the wallet's balances on that chain
  useEffect(() => {
    setBal(null); // never show another account's or chain's balance
    if (!p || !address || p.kind === "starknet") return;
    let stop = false;
    const load = async () => {
      const [n, t] = await Promise.all([
        getBalance(wagmiConfig, { chainId: p.chainId, address }).then((b) => b.value).catch(() => null),
        readContract(wagmiConfig, { chainId: p.chainId, address: p.copy, abi: erc20Abi, functionName: "balanceOf", args: [address] }).catch(() => null),
      ]);
      if (!stop && n != null && t != null) setBal({ native: n, tokens: t });
    };
    void load();
    const id = setInterval(() => void load(), 15_000);
    return () => { stop = true; clearInterval(id); };
  }, [p?.chainId, p?.copy, address, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  // recent fills on every chain (the home chart and tape carry their mirrors as home trades)
  useEffect(() => {
    let stop = false;
    const load = async () => {
      const all: Fill[] = [];
      for (const x of pools) {
        if (x.kind === "starknet") continue; // its fills are Starknet events, not EVM logs
        const pc = getPublicClient(wagmiConfig, { chainId: x.chainId });
        if (!pc) continue;
        const head = await pc.getBlockNumber().catch(() => null);
        if (head == null) continue;
        const from = head > 3_000n ? head - 3_000n : 0n;
        const logs = await pc.getLogs({ address: x.pool, event: FILL, fromBlock: from > BigInt(x.fromBlock) ? from : BigInt(x.fromBlock), toBlock: head }).catch(() => []);
        for (const l of logs) {
          const a = l.args as { id: bigint; isBuy: boolean; amountIn: bigint; amountOut: bigint };
          all.push({ chainId: x.chainId, id: a.id, isBuy: a.isBuy, tokens: num(a.isBuy ? a.amountOut : a.amountIn, decimals), native: num(a.isBuy ? a.amountIn : a.amountOut, 18), tx: l.transactionHash ?? "" });
        }
      }
      if (!stop) setFills(all.sort((a, b) => Number(b.id - a.id)).slice(0, 6));
    };
    void load();
    const id = setInterval(() => void load(), 20_000);
    return () => { stop = true; clearInterval(id); };
  }, [pools, decimals, busy]);

  if (!p) return null;
  const chainName = (id: number) => pools.find((x) => x.chainId === id)?.kind === "starknet" ? (pools.find((x) => x.chainId === id)?.testnet ? "Starknet Sepolia" : "Starknet") : hubChain(id)?.name ?? (id === 5042002 ? "Arc Testnet" : id === 5042 ? "Arc" : remoteChain(id)?.label) ?? String(id);
  const tabs = pools.length > 1 && (
    <div className="flex flex-wrap gap-1.5" role="tablist">
      {pools.map((x) => (
        <button key={x.chainId} type="button" role="tab" aria-selected={x.chainId === p.chainId} onClick={() => setPick(x.chainId)}
          className={`btn-sm rounded-lg px-2 text-[11px] ${x.chainId === p.chainId ? "btn-primary" : "btn-ghost"}`}>{chainName(x.chainId)}</button>
      ))}
    </div>
  );
  if (p.kind === "starknet") return <StarknetOracleTrade e={p} homeToken={homeToken} symbol={symbol} decimals={decimals} homeName={chainName(homeChainId)} tabs={tabs} onPrice={onPrice} />;
  const max = side === "buy" ? bal?.native ?? null : bal?.tokens ?? null;
  const over = max != null && raw > max;
  const feePct = p.kind === "hook" ? (hookFee == null ? null : hookFee / 100) : q ? q.quote.feeBps / 100 : null;

  async function trade() {
    if (!address || !p || raw <= 0n) return;
    trading.current = true;
    setBusy("Getting the price…");
    try {
      const hash = p.kind === "hook"
        ? await (async () => {
            const o = await previewHook(p, side, raw);
            // (confirmed: the viewer's row on the home chart and tape at once; the server's merged row replaces it)
            return tradeHook({ e: p, account: address, side, amountIn: raw, minOut: (o * 9_900n) / 10_000n, onStage: setBusy, onConfirmed: (logs, h) => postHookFill(homeToken, p.chainId, p.pool, logs, address, h, decimals) });
          })()
        : await tradeOracle({ chainId: p.chainId, token: p.copy, account: address, side, amountIn: raw, slippageBps: 100, onStage: setBusy });
      toast({ kind: "ok", text: `${side === "buy" ? "Bought" : "Sold"} $${symbol} on ${chainName(p.chainId)}` });
      setAmount("");
      void hash;
    } catch (e) {
      const m = (e as Error)?.message ?? "";
      if (!isRejection(e)) toast({ kind: "err", text: /impact|TooLarge|NoInventory|0xa16ef664|0x7bc1106b/i.test(m) ? `Too large for ${chainName(p.chainId)} in one trade: try a smaller amount, or trade on ${chainName(homeChainId)}, then move.` : /expired|BadQuote|Slippage|reverted/i.test(m) ? "The price moved before the trade landed: try again." : friendly(e) === m ? m : "The trade didn't go through: try again." });
    } finally {
      trading.current = false;
      setBusy("");
    }
  }

  return (
    <div className="glass space-y-3 p-4" aria-label={`Trade $${symbol} on other chains`}>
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
        <input className="input flex-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)}
          aria-label={side === "buy" ? `${p.native} to spend` : `$${symbol} to sell`} />
        <span className="self-center text-[12px] text-mut">{side === "buy" ? p.native : `$${symbol}`}</span>
        <button type="button" disabled={!max} onClick={() => max && setAmount(unitsToInput(side === "buy" ? (max * 98n) / 100n : max, inDec))} className="btn-ghost btn-sm px-3 text-[12px] disabled:opacity-40">Max</button>
      </div>
      <div className="space-y-0.5 text-[11px] text-mut">
        {/* never blank: the amount, or why there is none yet (lib/tradeFees receiveText); the floor is the 1% the trade sends */}
        <div className="flex justify-between"><span>You get</span><span className="font-mono text-fg" data-you-get={receiveText({ receive: out == null ? null : "x", loading: raw > 0n && !err, error: raw > 0n ? err : null }).kind}>{out != null ? `≈ ${side === "buy" ? `${short(num(out, decimals))} $${symbol}` : `${short(num(out, 18))} ${p.native}`}` : receiveText({ receive: null, loading: raw > 0n && !err, error: raw > 0n ? err : null }).text}</span></div>
        <div className="flex justify-between"><span>Min received (1% slippage)</span><span className="font-mono">{out == null ? DASH : side === "buy" ? `${short(num((out * 9_900n) / 10_000n, decimals))} $${symbol}` : `${short(num((out * 9_900n) / 10_000n, 18))} ${p.native}`}</span></div>
        <div className="flex justify-between"><span>{p.kind === "hook" ? (hookExtra > 0 ? `Fee (the home pool's + ${(hookExtra / 100).toFixed(2)}% on this chain)` : "Fee (the same as on the home pool)") : "Fee (home pool fee + spread)"}</span><span className="font-mono">{feePct == null ? DASH : `${feePct.toFixed(2)}%`}</span></div>
        <div className="flex justify-between"><span>Your balance on {chainName(p.chainId)}</span><span className="font-mono">{bal ? (side === "buy" ? `${short(num(bal.native, 18))} ${p.native}` : `${short(num(bal.tokens, decimals))} $${symbol}`) : DASH}</span></div>
      </div>
      {err && <p className="text-[11px] text-warn">{err}</p>}
      <button type="button" className="btn-primary w-full" onClick={() => void trade()} disabled={!address || raw <= 0n || over || !!busy || !!err}>
        {busy || (!address ? "Connect a wallet" : over ? "Not enough balance" : `${side === "buy" ? "Buy" : "Sell"} on ${chainName(p.chainId)}${walletChain !== p.chainId ? " (switches network)" : ""}`)}
      </button>
      <p className="text-[10px] leading-relaxed text-mut">
        Fills at once on {chainName(p.chainId)}, then lands on {chainName(homeChainId)} within seconds: the price is the same on every chain. A trade bigger than this chain&apos;s pool takes in one go goes on {chainName(homeChainId)}.
      </p>
      {fills.length > 0 && (
        <div className="space-y-0.5 border-t border-white/[0.06] pt-2 text-[11px]" aria-label="Recent trades on other chains">
          {fills.map((f) => (
            <div key={`${f.chainId}-${f.id}`} className="flex justify-between">
              <span className={f.isBuy ? "text-up" : "text-down"}>{f.isBuy ? "buy" : "sell"} · {chainName(f.chainId)}</span>
              <span className="font-mono text-mut">{short(f.tokens)} ${symbol} · {short(f.native)} {pools.find((x) => x.chainId === f.chainId)?.native}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Whether a token has any oracle pool (the panel shows the card + counts the chain in the price strip). */
export const hasOraclePools = (home: number, token: string) => oraclePoolsFor(home, token).length > 0;
