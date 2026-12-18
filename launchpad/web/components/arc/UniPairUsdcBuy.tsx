"use client";
// One-click USDC buy of an Arc launcher token paired with a Uni stock (ArcV4LauncherPair): step 1 buys the Uni stock
// with USDC through UniPad's instant route, step 2 buys the token with exactly what arrived (lib/client/uniPairBuy.ts).
// Sell for USDC is the reverse (sellForUsdcViaUni). Renders nothing unless the token's pool is quoted in a Uni stock.
import { useEffect, useState } from "react";
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address } from "viem";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useToast } from "@/components/Toast";
import { ARC_MAINNET_USDC } from "@/lib/chains";
import { unitsToInput } from "@/lib/format";
import { useLiveTick } from "@/lib/client/useLiveTick";
import { clampSlippageBps } from "@/lib/client/exec";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { QuoteLogo } from "@/components/QuoteLogo";
import { UNI_PAIR_MIN_USDC, buyWithUsdcViaUni, quotePairUsdc, sellForUsdcViaUni, uniPairOf, type PairQuote, type UniPair, type UniPairStep } from "@/lib/client/uniPairBuy";

/** USDC (6 dp) a buy's Max leaves behind: USDC is Arc's gas token (same reserve as ArcVenueTrade). */
const BUY_GAS_RESERVE = 50_000n;

/** A chip / Max amount for the input: rounded DOWN (never above the balance), at least 2 decimals, grouped. */
function inputText(wei: bigint, dec: number): string {
  const intDigits = (wei / 10n ** BigInt(dec)).toString().length;
  const [i, f] = unitsToInput(wei, dec, Math.max(8, intDigits + 2)).split(".");
  return `${Number(i).toLocaleString("en-US")}${f ? `.${f}` : ""}`;
}

export function UniPairUsdcBuy({ chainKey, token, symbol, slippageBps, onSlippage, priceUsd, fees, onDone }: {
  chainKey: string; token: string; symbol: string; slippageBps?: number; onSlippage?: (bps: number) => void; priceUsd?: number | null;
  /** The pool's own fee lines (creator tax, trading fee), as on a USDC-paired token. */
  fees?: FeePart[] | null; onDone?: () => void;
}) {
  const { isConnected, address } = useAccount();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const toast = useToast();
  const [pair, setPair] = useState<UniPair | null>(null);
  const [amount, setAmount] = useState("");
  const [step, setStep] = useState<UniPairStep | null>(null);
  const [busy, setBusy] = useState(false);
  // A chip's exact amount: the input shows it rounded down, the trade uses every wei of it.
  const [exact, setExact] = useState<{ text: string; wei: bigint } | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const liveTick = useLiveTick();
  const inDec = side === "buy" ? 6 : 18;
  // The real quote for exactly what's typed, keyed by side + amount: a stale answer never prices a new input, and the
  // box shows a skeleton (not the previous number) until this input's own quote is in.
  const [q, setQ] = useState<{ key: string; r?: PairQuote; err?: string } | null>(null);
  useEffect(() => { setBal(null); }, [address, side, token]);
  useEffect(() => {
    if (!address || !pair) return;
    let dead = false;
    readContract(wagmiConfig, { chainId: pair.dep.chainId, address: side === "buy" ? getAddress(ARC_MAINNET_USDC) : (token as Address), abi: erc20Abi, functionName: "balanceOf", args: [address] })
      .then((b) => { if (!dead) setBal(b); }).catch(() => {});
    return () => { dead = true; };
  }, [address, side, token, pair, busy, liveTick]);

  useEffect(() => {
    let dead = false;
    void uniPairOf(chainKey, token).then((u) => { if (!dead) setPair(u); }).catch(() => {});
    return () => { dead = true; };
  }, [chainKey, token]);
  const typedNow = amount.replace(/,/g, "").trim();
  const weiNow = (() => {
    if (exact && exact.text === amount) return exact.wei;
    try { return typedNow ? parseUnits(typedNow, inDec) : 0n; } catch { return -1n; }
  })();
  const qKey = `${side}|${weiNow}`;
  useEffect(() => {
    if (!pair || weiNow <= 0n) return;
    let dead = false;
    const t = setTimeout(() => {
      quotePairUsdc({ token, pair, side, amount: weiNow, user: address ?? null })
        .then((r) => { if (!dead) setQ({ key: qKey, r }); })
        .catch((e: unknown) => { if (!dead) setQ({ key: qKey, err: plainQuoteError(e) }); });
    }, 200);
    return () => { dead = true; clearTimeout(t); };
    // liveTick: re-quote as the market moves, keeping the shown number until the new one lands
  }, [pair, token, side, qKey, address, liveTick]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!pair) return null;

  const typed = amount.replace(/,/g, "").trim();
  const parse = (dec: number) => {
    if (exact && exact.text === amount) return exact.wei;
    try { return typed ? parseUnits(typed, dec) : 0n; } catch { return -1n; }
  };
  const usdcIn = side === "buy" ? parse(6) : 0n;
  const tokensIn = side === "sell" ? parse(18) : 0n;
  const pick = (wei: bigint) => { const text = inputText(wei, inDec); setExact({ text, wei }); setAmount(text); };

  async function go() {
    if (!pair || busy || (side === "buy" ? usdcIn <= 0n : tokensIn <= 0n)) return;
    setBusy(true);
    try {
      if (side === "sell") {
        const r = await sellForUsdcViaUni({ token, pair, amount: tokensIn, slippageBps, onStep: setStep });
        toast({ kind: "ok", text: r.status === "sold" ? `Sold $${symbol} for USDC` : r.note ?? "" });
        if (r.status === "sold") { setAmount(""); setExact(null); }
        onDone?.();
        return;
      }
      const r = await buyWithUsdcViaUni({ chainKey, token, pair, usdcIn, slippageBps, onStep: setStep });
      if (r.status === "bought") {
        toast({ kind: "ok", text: `Bought $${symbol}` });
        setAmount(""); setExact(null);
        onDone?.();
      } else {
        toast({ kind: "ok", text: r.note });
      }
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
      setStep(null);
    }
  }

  const v = Number(typed);
  const slip = slippageBps ?? 300;
  const tooSmall = side === "buy" && usdcIn > 0n && usdcIn < UNI_PAIR_MIN_USDC;
  const cur = q && q.key === qKey ? q : null;
  const outWei = cur?.r?.out ?? null;
  const outN = outWei === null ? null : Number(formatUnits(outWei, side === "buy" ? 18 : 6));
  const outText = (n: number) => (side === "buy" ? `≈ ${fmtTokens(n)} ${symbol}` : `≈ ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`);
  // against the live price: what the size itself costs (pool depth + both legs' fees)
  const spotOut = !priceUsd || !(v > 0) ? null : side === "buy" ? v / priceUsd : v * priceUsd;
  const impactPct = outN !== null && spotOut ? Math.max(0, (1 - outN / spotOut) * 100) : null;
  const quoteErr = tooSmall ? `Buys start at ${Number(UNI_PAIR_MIN_USDC) / 1e6} USDC.` : weiNow < 0n ? "Enter a valid amount." : cur?.err ?? null;

  return (
    <div className="space-y-3" aria-label={`Trade $${symbol} with USDC`}>
      <div className="grid grid-cols-2 gap-1 rounded-xl bg-white/[0.04] p-1">
        {(["buy", "sell"] as const).map((x) => (
          <button key={x} type="button" onClick={() => { if (x !== side) { setSide(x); setAmount(""); setExact(null); } }} aria-pressed={x === side}
            className={`rounded-lg py-1.5 text-sm font-semibold ${x === side ? "bg-acc/15 text-acc" : "text-mut"}`}>{x === "buy" ? "Buy" : "Sell"}</button>
        ))}
      </div>
      <p className="flex items-center gap-1.5 text-[11px] text-mut"><QuoteLogo address={pair.stock.token} symbol={pair.stock.mirrorSymbol} size={14} />Paired with {pair.stock.mirrorSymbol}. You pay and get USDC.</p>
      <label className="block text-[11px] text-mut">
        <span className="flex justify-between"><span>{side === "buy" ? "Pay · USDC" : `Sell · ${symbol}`}</span>{bal !== null && <span className="font-mono">{inputText(bal, inDec)}</span>}</span>
        <input className="input mt-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={side === "buy" ? "USDC to spend" : `$${symbol} to sell`} />
      </label>
      <div className="grid grid-cols-4 gap-1.5">
        {/* USDC is Arc's gas token: a buy's Max leaves BUY_GAS_RESERVE behind so the trade can still pay its gas. */}
        {[25, 50, 75, 100].map((p) => {
          const usable = bal === null ? 0n : side === "buy" && p === 100 ? (bal > BUY_GAS_RESERVE ? bal - BUY_GAS_RESERVE : 0n) : (bal * BigInt(p)) / 100n;
          return (
            <button key={p} type="button" disabled={!usable} onClick={() => usable && pick(usable)} className="btn-ghost btn-sm px-0 text-[12px] disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
          );
        })}
      </div>
      <TradeSummary
        className="!mt-0"
        receive={outN === null ? null : outText(outN)}
        loading={v > 0 && !quoteErr && !cur}
        error={quoteErr}
        fees={v > 0 ? [...(fees ?? []), ...(cur?.r ? [{ label: `Instant ${pair.stock.mirrorSymbol} ${side === "buy" ? "buy" : "sell"}`, bps: cur.r.costBps }] : [])] : null}
        details={impactPct === null ? [] : [{ label: "Price impact", value: `${impactPct.toFixed(2)}%`, warn: impactPct >= 5 }]}
        minReceived={outN === null ? null : outText((outN * (10_000 - slip)) / 10_000).replace("≈ ", "")}
        slippage={{ bps: slip, onChange: onSlippage ? (b) => onSlippage(clampSlippageBps(b)) : undefined }}
      />
      <button type="button" className="btn-primary w-full" disabled={!isConnected || busy || !!quoteErr || (side === "buy" ? usdcIn < UNI_PAIR_MIN_USDC : tokensIn <= 0n)} onClick={go}>
        {!isConnected ? "Connect a wallet" : busy ? (side === "buy" ? `Buying $${symbol}…` : `Selling $${symbol}…`) : side === "buy" ? `Buy $${symbol}` : `Sell $${symbol}`}
      </button>
    </div>
  );
}

function fmtTokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}M` : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Quote failures in plain words (no RPC dumps). */
function plainQuoteError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/nothing left to pay|can't fill|cannot fill/i.test(m)) return m;
  if (/Buys start at|limit|too (large|small)|above|below/i.test(m) && m.length < 160) return m;
  return "Couldn't get a quote right now. Try again in a moment.";
}
