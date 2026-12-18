"use client";
// Quick buy's open panel (components/relay/QuickBuy.tsx renders it once "Buy" is tapped): its own chunk, so the
// trade engine never weighs on the first load of the pages that list cards (Discover, home, portfolio).
import { useEffect, useState } from "react";
import clsx from "clsx";
import { CHAINS } from "@/lib/chains";
import { DEFAULT_SLIPPAGE_BPS, HIGH_IMPACT_BPS, clampSlippageBps, quoteTrade, tradeClient, type TradeQuote } from "@/lib/client/exec";
import { APP_SWAP_FEE_LABEL, bpsLabel } from "@/lib/appFee";
import { fmtUnits } from "@/lib/client/relay";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { explainWriteError } from "@/lib/client/arcSwap";
import { openWalletSheet } from "@/lib/client/wallets/hub";
import { evmCovers } from "@/lib/client/wallets/core";
import { useHub } from "@/lib/client/wallets/useWallets";
import { originKey, RELAY_ORIGINS } from "@/lib/relayBuy";
import { Close } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { PaySourcePicker, RelayBuyBox, SwitchToChain, useDefaultSource, useRelayServes, type PaySource } from "./RelayBuy";
import type { QuickBuyToken } from "./QuickBuy";

const PRESETS: Record<string, string[]> = { ETH: ["0.001", "0.005", "0.01"], WETH: ["0.001", "0.005", "0.01"], BNB: ["0.01", "0.05", "0.1"], WBNB: ["0.01", "0.05", "0.1"], MON: ["1", "5", "20"], WMON: ["1", "5", "20"], USDC: ["1", "5", "20"] };

export function QuickBuyPanel({ t, onClose }: { t: QuickBuyToken; onClose: () => void }) {
  const cfg = CHAINS.find((c) => c.key === t.chain)!;
  const hub = useHub();
  const toast = useToast();
  const relayOk = useRelayServes(cfg.chainId);
  const def = useDefaultSource(cfg.chainId, relayOk);
  const [picked, setPicked] = useState<PaySource | null>(null);
  const source = picked ?? def;
  const origin = source === "direct" ? null : RELAY_ORIGINS.find((o) => originKey(o) === source) ?? null;
  const payAsset = (t.quoteSymbol && t.quoteSymbol !== cfg.baseSymbol ? t.quoteSymbol : cfg.nativeSymbol) || cfg.nativeSymbol;
  const presets = PRESETS[payAsset.toUpperCase()] ?? PRESETS[(t.quoteSymbol ?? "").toUpperCase()] ?? ["0.01", "0.05", "0.1"];
  const [amount, setAmount] = useState(presets[0]);
  const [busy, setBusy] = useState(false);
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const evm = hub.conns.evm;
  const canDirect = !!evm && evmCovers(evm.brand, cfg.chainId);

  // The direct buy's quote (display only; tradeClient re-reads the binding one before signing).
  const [quote, setQuote] = useState<TradeQuote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteErr, setQuoteErr] = useState("");
  useEffect(() => {
    setQuote(null); setQuoteErr("");
    if (origin || !amount || !(Number(amount) > 0)) { setQuoting(false); return; }
    let dead = false;
    setQuoting(true);
    const id = setTimeout(() => {
      quoteTrade(t.chain, t.address, "buy", amount)
        .then((q) => { if (!dead) setQuote(q); })
        .catch((e) => { if (!dead) setQuoteErr((e as Error)?.message ?? "Could not price this buy."); })
        .finally(() => { if (!dead) setQuoting(false); });
    }, 200);
    return () => { dead = true; clearTimeout(id); };
  }, [origin, amount, t.chain, t.address]);
  const fees: FeePart[] | null = quote ? [
    { label: "Token tax", bps: quote.onchainLevyBps },
    { label: "App fee", bps: quote.appFeeBps, amount: quote.appFeeBps > 0 ? `${fmtUnits(quote.appFee, quote.appFeeDecimals)} ${payAsset}` : undefined },
    { label: "Platform fee", bps: quote.onchainFeeBps },
  ] : null;
  const minOut = quote ? (quote.receiveOut * BigInt(10000 - slippageBps)) / 10000n : 0n;
  const onSlippage = (b: number) => setSlippageBps(clampSlippageBps(b));

  async function direct() {
    setBusy(true);
    try {
      const r = await tradeClient(t.chain, t.address, "buy", amount, { slippageBps });
      toast(r.appFeeError
        ? { kind: "err", text: `Bought $${t.symbol} on ${cfg.label}. The ${APP_SWAP_FEE_LABEL} app fee transfer was not sent: ${r.appFeeError}` }
        : { kind: "ok", text: `Bought $${t.symbol} on ${cfg.label}` });
      onClose();
    } catch (e) {
      toast({ kind: "err", text: explainWriteError(e, t.chain) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="dialog" aria-label={`Quick buy $${t.symbol}`} onClick={(e) => e.stopPropagation()}
      className="popover-panel absolute bottom-full right-0 z-40 mb-2 w-[min(22rem,calc(100vw-2rem))] p-3 text-left">
      <div className="mb-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-display text-[14px] font-semibold text-white">Buy ${t.symbol} <span className="text-[12px] font-medium text-mut">on {cfg.label}</span></span>
        <button type="button" onClick={onClose} aria-label="Close" className="grid h-7 w-7 place-items-center rounded-lg text-mut hover:bg-white/[0.06]"><Close size={13} /></button>
      </div>
      <PaySourcePicker destChainId={cfg.chainId} destLabel={cfg.label} destKey={cfg.key} payAsset={payAsset} value={source} onChange={setPicked} relayOk={relayOk} />
      <div className="amount-box !py-2">
        <input aria-label={`Amount of ${payAsset} to spend`} className="amount-input !text-[18px]" inputMode="decimal" autoComplete="off" value={amount}
          onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
        <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2 py-0.5 font-mono text-[12px] font-semibold text-white">{payAsset}</span>
      </div>
      <div className="mt-1.5 grid grid-cols-3 gap-1.5">
        {presets.map((p) => <button key={p} type="button" onClick={() => setAmount(p)} aria-pressed={amount === p} className={clsx("btn-ghost btn-sm px-0 text-[12px]", amount === p && "!border-acc/50 !text-acc")}>{p}</button>)}
      </div>
      {origin ? (
        <RelayBuyBox compact chainKey={cfg.key} chainLabel={cfg.label} chainId={cfg.chainId} token={t.address} symbol={t.symbol} amount={amount}
          slippageBps={slippageBps} onSlippage={onSlippage} origin={origin} payAsset={payAsset} onDone={onClose} />
      ) : null}
      {!origin && (
        <TradeSummary
          className="!mt-2"
          receive={quote ? `${fmtUnits(quote.receiveOut, quote.outDecimals)} $${t.symbol}` : null}
          loading={quoting}
          fees={fees}
          minReceived={quote ? `${fmtUnits(minOut, quote.outDecimals)} $${t.symbol}` : null}
          details={quote ? [{ label: "Price impact", value: bpsLabel(quote.impactBps), warn: quote.impactBps > HIGH_IMPACT_BPS }] : []}
          slippage={{ bps: slippageBps, onChange: onSlippage }}
          error={!quote && quoteErr ? quoteErr : null}
        >
          {quote && quote.impactBps > HIGH_IMPACT_BPS && <p className="text-[12px] text-warn" role="alert">High impact: {bpsLabel(quote.impactBps)} below the headline price.</p>}
        </TradeSummary>
      )}
      {origin ? null : !evm ? (
        <button type="button" className="btn-primary btn-lg mt-3 w-full" onClick={() => openWalletSheet({ network: "evm", view: "connect" })}>Connect a wallet</button>
      ) : !canDirect ? (
        <SwitchToChain chainId={cfg.chainId} chainLabel={cfg.label} reason="buy" />
      ) : (
        <button type="button" disabled={busy || !Number(amount)} onClick={() => void direct()} className="btn-primary btn-lg mt-3 w-full">
          {busy ? "Confirm in your wallet…" : `Buy $${t.symbol}`}
        </button>
      )}
    </div>
  );
}
