"use client";
// One-tap buy / sell through UniRouter (Banana-Gun-style presets, auto-slippage), inside the trade panels. Dark
// unless NEXT_PUBLIC_FAST_ROUTER=1 AND a router is known (build env, or on Arc the owner's /owner registration).
// Two engines, same buttons:
//   pool  - Arc launcher tokens: the tap quotes from the pool state the panel already streams (no read);
//   venue - UniPad pad tokens: routed THROUGH the token's own venue (creator tax and venue fee unchanged), priced
//           from quotes refreshed in the background; a tap signs from one no older than 10 s, or refuses.
// Either way the tx's gas, fees and nonce were read ahead of time, and the wallet still signs every trade.
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import type { ArcPoolLive } from "@/lib/client/arcPoolLive";
import { fastRouterFor, FAST_ROUTER_ON } from "@/lib/fastRouter/config";
import { getUniRouter } from "@/lib/client/arcContractsClient";
import { BUY_PRESETS_USDC, SELL_PRESETS_PCT, applySlippage, autoSlippageBps, launcherRoute, launcherRouteExactOut, quoteLauncherBuyExactOut, quoteLauncherPool, restateFee, sellAmount, venueRoute, type ExactOut, type Route } from "@/lib/fastRouter/route";
import { loadExec } from "@/lib/client/tradeConsts"; // exec loads on first need, not with the page
import { ARC_MAINNET_USDC } from "@/lib/chains";
import { prepareFast, sendFast, sendFastExactOut, type FastPrep } from "@/lib/client/fastTrade";
import { fmtBps, fmtWei } from "@/lib/format";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { Bolt } from "@/components/icons";

const STALE_POOL_MS = 15_000;
const VENUE_QUOTE_MS = 10_000;
type VenueQuote = { out: bigint; impactBps: number; at: number };

/** The build-env router, else (Arc) the one the owner registered from /owner. Null while the flag is off. */
function useFastRouter(chainKey: string): Address | null {
  const env = fastRouterFor(chainKey);
  const [reg, setReg] = useState<Address | null>(null);
  useEffect(() => {
    if (!FAST_ROUTER_ON || env || chainKey !== "arc-mainnet") return;
    let dead = false;
    getUniRouter().then((a) => { if (!dead && /^0x[0-9a-fA-F]{40}$/.test(a)) setReg(getAddress(a)); }).catch(() => {});
    return () => { dead = true; };
  }, [env, chainKey]);
  return env ?? (FAST_ROUTER_ON ? reg : null);
}

export function FastTradeBar(props: {
  chainKey: string; chainId: number; usdc?: Address; token: Address; symbol: string;
  /** pool engine: the launcher venue (its keyOf gives the v4 key) and the streamed pool state */
  venue?: Address | null; pool?: ArcPoolLive | null;
  /** venue engine: route through the token's own UniPad venue (pad v3 / v3.2 tokens) */
  engine?: "pool" | "venue";
  className?: string;
  onDone?: () => void;
}) {
  const engine = props.engine ?? "pool";
  const router = useFastRouter(props.chainKey);
  const { address } = useAccount();
  const toast = useToast();
  const [prepBuy, setPrepBuy] = useState<FastPrep | null>(null);
  const [prepSell, setPrepSell] = useState<FastPrep | null>(null);
  const [usdcBal, setUsdcBal] = useState<bigint | null>(null);
  const [tokBal, setTokBal] = useState<bigint | null>(null);
  const [busy, setBusy] = useState("");
  const [last, setLast] = useState("");
  const [tick, setTick] = useState(0);
  // venue engine: the token's venue + quote asset, and the presets' quotes keyed `${side}:${amountIn}`
  const [ven, setVen] = useState<{ venue: Address; quote: Address; qdec: number } | null>(null);
  const quotes = useRef(new Map<string, VenueQuote>());
  const quoteAsset = engine === "venue" ? ven?.quote ?? null : props.usdc ?? null;
  const qdec = engine === "venue" ? ven?.qdec ?? 6 : 6;

  useEffect(() => {
    if (engine !== "venue" || !router) return;
    let dead = false;
    loadExec().then((ex) => ex.fastVenueOf(props.chainKey, props.token)).then((v) => { if (!dead) setVen(v); }).catch(() => {});
    return () => { dead = true; };
  }, [engine, router, props.chainKey, props.token]);

  // Ahead of the click: fee, allowances, nonce, fee market and both balances (and, on the venue engine, every
  // preset's quote), refreshed every 6 s while a wallet is connected.
  useEffect(() => {
    if (!router || !address || !quoteAsset) return;
    let dead = false;
    const run = () => {
      const base = { chainId: props.chainId, router, venue: engine === "pool" ? props.venue ?? null : null, token: props.token, owner: address };
      prepareFast({ ...base, spend: quoteAsset }).then((p) => { if (!dead) setPrepBuy(p); }).catch(() => {});
      prepareFast({ ...base, spend: props.token }).then((p) => { if (!dead) setPrepSell(p); }).catch(() => {});
      readContract(wagmiConfig, { chainId: props.chainId, address: quoteAsset, abi: erc20Abi, functionName: "balanceOf", args: [address] }).then((b) => { if (!dead) setUsdcBal(b); }).catch(() => {});
      readContract(wagmiConfig, { chainId: props.chainId, address: props.token, abi: erc20Abi, functionName: "balanceOf", args: [address] })
        .then((b) => {
          if (dead) return;
          setTokBal(b);
          if (engine !== "venue") return;
          const legs: ["buy" | "sell", bigint][] = [
            ...BUY_PRESETS_USDC.map((v) => ["buy", parseUnits(v, qdec)] as ["buy", bigint]),
            ...(b > 0n ? SELL_PRESETS_PCT.map((pct) => ["sell", sellAmount(b, pct)] as ["sell", bigint]) : []),
          ];
          for (const [side, amt] of legs) {
            if (amt <= 0n) continue;
            loadExec().then((ex) => ex.quoteTrade(props.chainKey, props.token, side, formatUnits(amt, side === "buy" ? qdec : 18), true))
              .then((q) => {
                // priced at the venue's fee router rate: restate at UniRouter's (both take it on the quote leg)
                const ours = prepBuy?.feeBps;
                const out = ours == null ? q.receiveOut : restateFee(q.receiveOut, q.appFeeBps, ours);
                quotes.current.set(`${side}:${amt}`, { out, impactBps: q.impactBps, at: Date.now() });
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    };
    run();
    const t = setInterval(run, 6_000);
    return () => { dead = true; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router, address, engine, quoteAsset, qdec, props.chainId, props.venue, props.token, props.chainKey, tick]);

  if (!router || (engine === "venue" && !ven)) return null;
  const pool = props.pool ?? null;
  const ready = !!address && (engine === "venue" ? !!prepBuy : !!pool && Date.now() - pool.at < STALE_POOL_MS);

  /** Price + route for a tap, from state already in hand (no read), or a reason it cannot be signed. */
  function plan(side: "buy" | "sell", amountIn: bigint, prep: FastPrep, to: Address): Route | ExactOut | string {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 60);
    if (engine === "venue") {
      const q = quotes.current.get(`${side}:${amountIn}`);
      if (!q || Date.now() - q.at > VENUE_QUOTE_MS) return "The price is refreshing. Tap again in a second.";
      const slip = autoSlippageBps(q.impactBps);
      if (q.out <= 0n || slip >= 1_000) return "This trade would move the price too far for a one-tap fill. Use the regular trade to review it.";
      return venueRoute({ quote: ven!.quote, token: props.token, venue: ven!.venue, side, amountIn, minOut: applySlippage(q.out, slip), to, deadline });
    }
    // The quote is local and instant; a stale pool (no push for 15 s) is refused rather than signed off old state.
    if (!pool || Date.now() - pool.at > STALE_POOL_MS) return "The live price paused. Use the regular trade, or tap again once it updates.";
    if (!prep.key || prep.feeBps == null) return "Quick trade is still loading this market. Try again in a second.";
    // BUY as exact-OUTPUT so the platform+creator hook fee is taken on the USDC input (lands in USDC), not in the token.
    // SELL stays exact-input - its fee is already taken on the USDC output.
    // GATE on quote == USDC: a stock-PAIR pool is token/<Uni-stock>, so exact-output there would take the fee in the
    // STOCK. Those pools keep the exact-input buy - the fee stays in the stock by the owner's design.
    if (side === "buy") {
      const quoteIsUsdc = !!quoteAsset && getAddress(quoteAsset) === getAddress(ARC_MAINNET_USDC);
      if (quoteIsUsdc) {
        const eo = quoteLauncherBuyExactOut(pool.state, amountIn, pool.feeBps, prep.feeBps);
        if (eo.partial) return "Too big for this pool's range. Use a smaller size.";
        if (eo.amountOut <= 0n || eo.slippageBps >= 1_000) return "This trade would move the price too far for a one-tap fill. Use the regular trade to review it.";
        return launcherRouteExactOut({ usdc: quoteAsset!, token: props.token, amountOut: eo.amountOut, maxIn: eo.maxIn, to, deadline, key: prep.key });
      }
      const qb = quoteLauncherPool(pool.state, "buy", amountIn, pool.feeBps, prep.feeBps);
      if (qb.partial) return "Too big for this pool's range. Use a smaller size.";
      if (qb.out <= 0n || qb.slippageBps >= 1_000) return "This trade would move the price too far for a one-tap fill. Use the regular trade to review it.";
      return launcherRoute({ usdc: quoteAsset!, token: props.token, side: "buy", amountIn, minOut: qb.minOut, to, deadline, key: prep.key });
    }
    const q = quoteLauncherPool(pool.state, "sell", amountIn, pool.feeBps, prep.feeBps);
    if (q.partial) return "Too big for this pool's range. Use a smaller size.";
    if (q.out <= 0n || q.slippageBps >= 1_000) return "This trade would move the price too far for a one-tap fill. Use the regular trade to review it.";
    return launcherRoute({ usdc: quoteAsset!, token: props.token, side: "sell", amountIn, minOut: q.minOut, to, deadline, key: prep.key });
  }

  async function tap(side: "buy" | "sell", amountIn: bigint) {
    if (busy || !router || !address || amountIn <= 0n) return;
    const prep = side === "buy" ? prepBuy : prepSell;
    if (!prep || prep.feeBps == null) { toast({ kind: "err", text: "Quick trade is still loading this market. Try again in a second." }); return; }
    const route = plan(side, amountIn, prep, address);
    if (typeof route === "string") { toast({ kind: "err", text: route }); return; }
    setBusy(side === "buy" ? "Buying…" : "Selling…");
    try {
      const r = "maxIn" in route
        ? await sendFastExactOut({ chainId: props.chainId, router, exactOut: route, prep, onStage: setBusy })
        : await sendFast({ chainId: props.chainId, router, route, prep, onStage: setBusy });
      setLast(`Filled. ${r.timings.clickToPromptMs} ms to your wallet, ${r.timings.confirmMs} ms to confirm.`);
      toast({ kind: "ok", text: side === "buy" ? `Bought $${props.symbol}` : `Sold $${props.symbol}` });
      props.onDone?.();
    } catch (e) {
      toast({ kind: "err", text: explainTradeError(e) });
    } finally {
      setBusy("");
      setTick((n) => n + 1);
    }
  }

  const p25 = (() => {
    const amt = parseUnits(BUY_PRESETS_USDC[1], qdec);
    if (engine === "venue") { const q = quotes.current.get(`buy:${amt}`); return q ? { slippageBps: autoSlippageBps(q.impactBps) } : null; }
    if (!pool || prepBuy?.feeBps == null) return null;
    try { return quoteLauncherPool(pool.state, "buy", amt, pool.feeBps, prepBuy.feeBps); } catch { return null; }
  })();

  return (
    <div className={`rounded-lg border border-acc/30 bg-acc/[0.05] p-2.5 space-y-2 ${props.className ?? ""}`} aria-label="Quick trade">
      <div className="flex items-center justify-between text-[11px] text-mut">
        <span className="inline-flex items-center gap-1 font-semibold text-acc"><Bolt size={13} aria-hidden />Quick trade</span>
        <span>{!address ? "connect a wallet to trade in one tap" : p25 ? `auto-slippage ${fmtBps(p25.slippageBps)} · fee ${fmtBps(prepBuy?.feeBps ?? null)}` : "getting prices…"}</span>
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        {BUY_PRESETS_USDC.map((v) => {
          const amt = parseUnits(v, qdec);
          return (
            <button key={v} type="button" className="btn-ghost btn-sm px-0 text-[12px] disabled:opacity-40" disabled={!ready || !!busy || (usdcBal !== null && usdcBal < amt)} onClick={() => tap("buy", amt)}>
              Buy ${v}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        {SELL_PRESETS_PCT.map((pct) => (
          <button key={pct} type="button" className="btn-ghost btn-sm px-0 text-[12px] disabled:opacity-40" disabled={!ready || !!busy || !tokBal} onClick={() => tokBal && tap("sell", sellAmount(tokBal, pct))}>
            Sell {pct}%
          </button>
        ))}
      </div>
      <p className="text-[11px] text-mut" role="status">
        {busy || last || (tokBal ? `You hold ${fmtWei(tokBal, 18, props.symbol)}.` : "")}
      </p>
    </div>
  );
}
