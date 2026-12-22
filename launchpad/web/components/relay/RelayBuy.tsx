"use client";
// "Pay with": the payment-source selector and the cross-chain buy box (Relay). The token page's
// buy panel and the Discover quick-buy both use these; the direct buy stays the panel's own.
//
//   PaySourcePicker  "On <chain>" (direct) or any chain the connected wallet can pay from
//   RelayBuyBox      route + fees + time + minimum received, then ONE deposit signed on the
//                    paying chain; Relay's solver runs our pad's buy on the launch's chain with
//                    the user's EVM address as the recipient. If that call can't run there, the
//                    box offers bridge-then-buy, or "switch to <chain>".
//   SellHelp         the sell side's way home: switch network in one click, or bring gas.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { formatUnits, getAddress, isAddress, parseUnits } from "viem";
import { useAccount, useBalance } from "wagmi";
import { switchChain } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ChainLogo } from "@/components/ChainLogo";
import { CaretDown, Check, Info } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { loadExec } from "@/lib/client/tradeConsts"; // exec loads on first need, not with the page
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { catalogEntry, evmCovers, NETWORK_META } from "@/lib/client/wallets/core";
import { openWalletSheet } from "@/lib/client/wallets/hub";
import { useHub } from "@/lib/client/wallets/useWallets";
import {
  evmRecipient, fmtUnits, payerFor, quoteBridge, quoteBuy, relayPadChains, RelayError, signOrigin, waitFill,
  type FillState, type RelayOrigin, type RelayQuote,
} from "@/lib/client/relay";
import { GAS_TOPUP, originKey, RELAY_ORIGINS, RELAY_SOLANA, NATIVE_EVM } from "@/lib/relayBuy";
import { fmtWei } from "@/lib/format";
import { recipientBlockReason } from "@/lib/recipientSafety";
import { RecipientCheck } from "@/components/RecipientCheck";

export type PaySource = "direct" | string; // originKey

const logoKeyFor = (o: RelayOrigin) => (o.chainId === RELAY_SOLANA ? "solana-mainnet" : `relay:${o.chainId}`);
function OriginLogo({ o, size = 16 }: { o: RelayOrigin; size?: number }) {
  return o.chainId === RELAY_SOLANA
    ? <ChainLogo bare chainKey="solana-mainnet" label="Solana" size={size} />
    : <ChainLogo bare provider chainKey={logoKeyFor(o)} chainId={o.chainId} label={o.chain} size={size} />;
}

/** Does Relay fill on this pad chain? null while unknown. */
export function useRelayServes(chainId: number): boolean | null {
  const [v, setV] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    // (the question did not get through: not known, asked again; it is no "no")
    const ask = (n: number) => { relayPadChains().then((l) => { if (alive) setV(l.some((c) => c.chainId === chainId && c.relay)); }, () => { if (alive && n < 5) again = setTimeout(() => ask(n + 1), 3_000 * n); }); };
    ask(1);
    return () => { alive = false; clearTimeout(again); };
  }, [chainId]);
  return v;
}

/**
 * The default way to pay: direct when the connected EVM wallet can sign on this chain;
 * otherwise the first chain the user CAN pay from (Phantom on a BNB page pays from Base;
 * a Solana-only visitor pays in SOL).
 */
export function useDefaultSource(destChainId: number, relayOk: boolean | null): PaySource {
  const hub = useHub();
  const evm = hub.conns.evm;
  if (evm && evmCovers(evm.brand, destChainId)) return "direct";
  if (!relayOk) return "direct";
  const o = RELAY_ORIGINS.find((x) => x.chainId !== destChainId && !!payerFor(x));
  return o ? originKey(o) : "direct";
}

export function PaySourcePicker({ destChainId, destLabel, destKey, payAsset, value, onChange, relayOk }: {
  destChainId: number; destLabel: string; destKey: string; payAsset: string; value: PaySource; onChange: (v: PaySource) => void; relayOk: boolean | null;
}) {
  const hub = useHub();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", key); };
  }, [open]);
  const cur = value === "direct" ? null : RELAY_ORIGINS.find((o) => originKey(o) === value) ?? null;
  const origins = RELAY_ORIGINS.filter((o) => o.chainId !== destChainId);
  const ready = origins.filter((o) => !!payerFor(o));
  const other = origins.filter((o) => !payerFor(o));
  void hub; // re-render on wallet changes
  return (
    <div ref={ref} className="relative mb-2" data-pay-source={value}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open}
        className="flex min-h-[38px] w-full items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 text-left text-[13px] transition hover:border-white/20">
        <span className="text-mut">Pay with</span>
        <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 font-semibold text-white">
          {cur ? <><OriginLogo o={cur} size={15} /> <span className="truncate">{cur.symbol} on {cur.chain}</span></> : <><ChainLogo bare chainKey={destKey} label={destLabel} size={15} /> <span className="truncate">{payAsset} on {destLabel}</span></>}
        </span>
        <CaretDown size={12} className={clsx("shrink-0 text-mut transition", open && "rotate-180")} />
      </button>
      {open && (
        <div role="listbox" aria-label="Pay with" className="popover-panel absolute inset-x-0 top-full z-30 mt-1 max-h-[22rem] overflow-y-auto p-1.5">
          <SourceRow selected={value === "direct"} onPick={() => { onChange("direct"); setOpen(false); }}
            logo={<ChainLogo bare chainKey={destKey} label={destLabel} size={16} />} title={`${payAsset} on ${destLabel}`} sub="Direct: your wallet signs on this chain" />
          {relayOk === false ? (
            <p className="px-2 py-2 text-[11px] text-mut">Relay doesn&apos;t fill on {destLabel}, so only the direct buy works here.</p>
          ) : (
            <>
              <div className="label px-2 pb-1 pt-2">Pay from another chain · Relay</div>
              {ready.map((o) => (
                <SourceRow key={originKey(o)} selected={value === originKey(o)} onPick={() => { onChange(originKey(o)); setOpen(false); }}
                  logo={<OriginLogo o={o} />} title={`${o.symbol} on ${o.chain}`} sub="Connected" />
              ))}
              {other.length > 0 && <div className="label px-2 pb-1 pt-2">Connect to pay from</div>}
              {other.map((o) => (
                <SourceRow key={originKey(o)} selected={false} dim onPick={() => { setOpen(false); openWalletSheet({ network: o.vm === "svm" ? "solana" : "evm", view: "connect" }); }}
                  logo={<OriginLogo o={o} />} title={`${o.symbol} on ${o.chain}`} sub={o.vm === "svm" ? "Connect a Solana wallet" : "Connect an EVM wallet that signs on " + o.chain} />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SourceRow({ selected, onPick, logo, title, sub, dim }: { selected: boolean; onPick: () => void; logo: React.ReactNode; title: string; sub: string; dim?: boolean }) {
  return (
    <button type="button" role="option" aria-selected={selected} onClick={onPick}
      className={clsx("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/[0.05]", selected && "bg-acc/[0.08]", dim && "opacity-70")}>
      {logo}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-white">{title}</span>
        <span className="block truncate text-[11px] text-mut">{sub}</span>
      </span>
      {selected && <Check size={13} className="shrink-0 text-acc" />}
    </button>
  );
}

const usd = (v: number | null | undefined) => (typeof v === "number" ? (v < 0.01 ? "<$0.01" : `$${v.toFixed(v < 10 ? 2 : 0)}`) : "-");
const STATE_TEXT: Record<FillState, string> = { waiting: "Waiting for your deposit to confirm…", pending: "Relay is filling on the launch's chain…", success: "Done", failure: "The fill failed - Relay refunds you", refund: "Refunded on the paying chain", unknown: "Checking with Relay…" };

/**
 * The cross-chain buy. `amount` is what the user spends IN THE LAUNCH'S QUOTE ASSET (same box as
 * the direct buy), so the minimum-out and the on-chain fees are exactly the direct buy's; the
 * paying chain is charged that plus Relay's fee, shown before signing.
 */
export function RelayBuyBox({ chainKey, chainLabel, chainId, token, symbol, amount, slippageBps, onSlippage, origin, payAsset, onDone, compact = false, held = null }: {
  /** what the paying wallet holds of `origin`'s coin; null = not known, and then nothing is claimed */
  held?: bigint | null;
  chainKey: string; chainLabel: string; chainId: number; token: string; symbol: string; amount: string; slippageBps: number;
  /** Shows the slippage gear; the caller keeps the default and the clamp. */
  onSlippage?: (bps: number) => void;
  origin: RelayOrigin; payAsset: string; onDone?: () => void; compact?: boolean;
}) {
  const hub = useHub();
  const toast = useToast();
  const payer = payerFor(origin);
  const [manualTo, setManualTo] = useState("");
  const manualBlocked = manualTo.trim() ? recipientBlockReason(manualTo.trim()) : null;
  const recipient = evmRecipient() ?? (!manualBlocked && isAddress(manualTo.trim()) ? getAddress(manualTo.trim()) : null);
  const [q, setQ] = useState<RelayQuote | null>(null);
  const [inputs, setInputs] = useState<{ amountIn: bigint; minOut: bigint; expectedOut: bigint; qdec: number; quote: string; impactBps: number; appFee: bigint } | null>(null);
  const [err, setErr] = useState<{ text: string; fallback: boolean } | null>(null);
  // The on-chain rates the destination buy pays (same priceIt read as relayBuyInputs); null = unread.
  const [onchain, setOnchain] = useState<{ platformBps: number; levyBps: number } | null>(null);
  const appFeeLive = useAppFeeBps();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string>("");
  const [fill, setFill] = useState<FillState | null>(null);
  const [nonce, setNonce] = useState(0);
  const evm = hub.conns.evm;
  const canDirect = !!evm && evmCovers(evm.brand, chainId);

  useEffect(() => {
    const amt = Number(amount);
    setQ(null); setErr(null);
    if (!amount || !Number.isFinite(amt) || amt <= 0 || !payer || !recipient) { setLoading(false); return; }
    let dead = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const ex = await loadExec();
        const [i, tq] = await Promise.all([ex.relayBuyInputs(chainKey, token, amount, slippageBps), ex.quoteTrade(chainKey, token, "buy", amount).catch(() => null)]);
        if (dead) return;
        setInputs(i);
        setOnchain(tq ? { platformBps: tq.onchainFeeBps, levyBps: tq.onchainLevyBps } : null);
        const quote = await quoteBuy({ chain: chainKey, token, amountIn: i.amountIn, minOut: i.minOut, origin, user: payer, recipient });
        if (!dead) setQ(quote);
      } catch (e) {
        if (!dead) setErr({ text: (e as Error).message, fallback: e instanceof RelayError && e.fallback });
      } finally {
        if (!dead) setLoading(false);
      }
    }, 250);
    return () => { dead = true; clearTimeout(t); };
  }, [amount, chainKey, token, slippageBps, origin, payer, recipient, nonce]);

  // Quotes go stale in ~30 s: refresh while the box is idle.
  useEffect(() => {
    if (!q || busy) return;
    const t = setTimeout(() => setNonce((n) => n + 1), 25_000);
    return () => clearTimeout(t);
  }, [q, busy]);

  async function buy() {
    if (!q || !inputs || !payer || !recipient) return;
    setBusy("Re-checking the route…"); setFill(null);
    try {
      // Fresh, re-checked quote for signing; refuse if it now costs more than 0.5% over what was shown.
      const maxIn = ((BigInt(q.in.amount) * 1005n) / 1000n).toString();
      const fresh = await quoteBuy({ chain: chainKey, token, amountIn: inputs.amountIn, minOut: inputs.minOut, origin, user: payer, recipient, maxIn });
      const tx = await signOrigin(fresh, setBusy);
      setBusy("Paid. Relay is filling…");
      toast({ kind: "ok", text: `Payment sent on ${origin.chain} (${tx.slice(0, 10)}…). Buying $${symbol} on ${chainLabel}…` });
      const r = await waitFill(fresh.requestId, setFill);
      if (r.status === "success") {
        toast({ kind: "ok", text: `Bought $${symbol} on ${chainLabel} · tokens sent to ${recipient.slice(0, 6)}…${recipient.slice(-4)}` });
        onDone?.();
      } else if (r.status === "refund" || r.status === "failure") {
        toast({ kind: "err", text: `The buy didn't run on ${chainLabel} (price moved past your slippage or the launch changed). Relay refunds you on ${origin.chain}.` });
      } else {
        toast({ kind: "info", text: `Still filling. Track request ${fresh.requestId.slice(0, 10)}… on relay.link.` });
      }
      setNonce((n) => n + 1);
    } catch (e) {
      const m = (e as Error)?.message ?? "failed";
      toast({ kind: "err", text: /reject|denied|4001/i.test(m) ? "Cancelled in your wallet - nothing was sent." : m });
      if (e instanceof RelayError && e.requote) setNonce((n) => n + 1);
    } finally {
      setBusy("");
    }
  }

  // Fallback: bridge the quote asset to the user's own address, then buy there directly.
  async function bridgeThenBuy() {
    if (!inputs || !payer || !recipient) return;
    setBusy("Quoting the bridge…"); setFill(null);
    try {
      // The server adds gas for the buy's own transactions (native: GAS_TOPUP; a token: Relay's topupGas).
      const fresh = await quoteBridge({ chain: chainKey, purpose: "fund", origin, user: payer, recipient, amount: inputs.amountIn, currency: inputs.quote });
      await signOrigin(fresh, setBusy);
      setBusy(`Bridging to ${chainLabel}…`);
      const r = await waitFill(fresh.requestId, setFill);
      if (r.status !== "success") throw new Error(`The bridge didn't complete (${r.status}). Relay refunds failed fills on ${origin.chain}.`);
      setBusy(`Buying on ${chainLabel} - confirm in your wallet…`);
      const tr = await (await loadExec()).tradeClient(chainKey, token, "buy", amount, { slippageBps });
      toast(tr.appFeeError
        ? { kind: "err", text: `Bridged and bought $${symbol} on ${chainLabel}. The ${APP_SWAP_FEE_LABEL} app fee transfer was not sent: ${tr.appFeeError}` }
        : { kind: "ok", text: `Bridged and bought $${symbol} on ${chainLabel}.` });
      onDone?.();
    } catch (e) {
      toast({ kind: "err", text: (e as Error)?.message ?? "failed" });
    } finally {
      setBusy("");
    }
  }

  // The one "Fees" line: token levy + the app fee taken inside the fill + the platform fee, as
  // rates; Relay's own fee is a fixed USD cost, so it is added as an extra, never as a percent.
  const appFeeCharged = !!q && q.venue !== "curve" && !!q.appFee && q.appFee !== "0";
  const fees: FeePart[] | null = q && inputs ? [
    { label: q.venue === "curve" ? "Creator tax" : "Token tax", bps: onchain ? onchain.levyBps : null },
    { label: "App fee", bps: appFeeCharged ? appFeeLive.bps : 0, amount: appFeeCharged ? `${fmtUnits(q.appFee!, inputs.qdec)} ${payAsset}` : undefined },
    { label: "Platform fee", bps: onchain ? onchain.platformBps : null },
  ] : null;
  // (the same coin on both sides: what is typed is what is paid, known before any quote)
  const over = () => { try { return origin.symbol === payAsset && parseUnits(amount, origin.decimals) > held!; } catch { return false; } };
  const lacks = held !== null && (q ? BigInt(q.in.amount) > held : over());
  const relayUsd = q && (q.fees.relayerUsd !== null || q.fees.gasUsd !== null) ? usd((q.fees.relayerUsd ?? 0) + (q.fees.gasUsd ?? 0)) : null;

  if (!payer) {
    return (
      <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-3 text-[12px] text-mut">
        Connect {origin.vm === "svm" ? "a Solana wallet" : `an EVM wallet that signs on ${origin.chain}`} to pay with {origin.symbol} on {origin.chain}.
        <button type="button" className="btn-primary btn-sm mt-2 w-full justify-center" onClick={() => openWalletSheet({ network: origin.vm === "svm" ? "solana" : "evm", view: "connect" })}>
          Connect {origin.vm === "svm" ? NETWORK_META.solana.label : "EVM"} wallet
        </button>
      </div>
    );
  }

  return (
    <div className={clsx(compact ? "mt-2" : "mt-3")} data-relay-box>
      {!evmRecipient() && (
        <label className="mb-2 block rounded-xl border border-warn/30 bg-warn/[0.05] px-3 py-2 text-[12px] text-mut">
          <span className="mb-1 block font-semibold text-fg">Your EVM address on {chainLabel}</span>
          <input value={manualTo} onChange={(e) => setManualTo(e.target.value)} placeholder="0x… (a wallet you control)" spellCheck={false} autoCapitalize="none"
            className="input h-9 font-mono text-[12px]" aria-label={`EVM address that receives the tokens on ${chainLabel}`} />
          {manualBlocked && <span className="mt-1 block text-danger">{manualBlocked}</span>}
          {!manualBlocked && manualTo.trim() ? <RecipientCheck addresses={[manualTo.trim()]} chainId={chainId} /> : null}
          <span className="mt-1 block">The tokens land here. Use a wallet you hold the keys to, or <button type="button" className="text-acc underline" onClick={() => openWalletSheet({ network: "evm", view: "connect" })}>connect one</button>.</span>
        </label>
      )}
      <TradeSummary
        className={compact ? "mt-2" : undefined}
        receive={q && inputs ? `${fmtUnits(inputs.expectedOut, 18)} $${symbol}` : null}
        loading={loading}
        show={!!err || !!fill}
        fees={fees}
        extras={q ? [{ label: "Relay fee", text: relayUsd }] : []}
        minReceived={q && inputs ? `${fmtUnits(inputs.minOut, 18)} $${symbol}` : null}
        details={q ? [
          { label: `Charged on ${origin.chain}`, value: `${fmtUnits(q.in.amount, origin.decimals)} ${origin.symbol}` },
          { label: "Time", value: `~${Math.max(1, Math.round(q.seconds))} s` },
        ] : []}
        slippage={{ bps: slippageBps, onChange: onSlippage }}
        via="Relay"
      >
        {q && inputs && inputs.impactBps > 500 && <p className="text-[12px] text-warn" role="alert">Price impact {(inputs.impactBps / 100).toFixed(2)}%</p>}
        {err && (
          <p className="flex items-start gap-1.5 text-[12px] leading-relaxed text-mut" role="alert">
            <Info size={13} className="mt-0.5 shrink-0 text-warn" /> <span className="min-w-0 flex-1">{err.text}</span>
            {!err.fallback && <button type="button" onClick={() => setNonce((n) => n + 1)} className="shrink-0 font-semibold text-acc hover:underline">Retry</button>}
          </p>
        )}
        {fill && <p className="text-[12px] text-acc">{STATE_TEXT[fill]}</p>}
      </TradeSummary>
      {err?.fallback ? (
        canDirect ? (
          <button type="button" onClick={() => void bridgeThenBuy()} disabled={!!busy || !inputs} className="btn-primary btn-lg mt-3 w-full">
            {busy || `Bridge to ${chainLabel}, then buy`}
          </button>
        ) : (
          <SwitchToChain chainId={chainId} chainLabel={chainLabel} reason="buy" />
        )
      ) : (
        <button type="button" onClick={() => void buy()} disabled={!q || !!busy || loading || lacks} className="btn-primary btn-lg mt-3 w-full">
          {busy ? <span className="flex items-center gap-2"><span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> {busy}</span>
            : lacks ? `Not enough ${origin.symbol} on ${origin.chain}` : `Pay with ${origin.symbol} on ${origin.chain}`}
        </button>
      )}
      <span hidden>{payAsset}</span>
    </div>
  );
}

/** One click to put the EVM wallet on `chainId` (or say why it can't). */
export function SwitchToChain({ chainId, chainLabel, reason }: { chainId: number; chainLabel: string; reason: "buy" | "sell" }) {
  const hub = useHub();
  const { chainId: walletChain, connector } = useAccount();
  const [msg, setMsg] = useState("");
  const evm = hub.conns.evm;
  if (!evm) {
    return (
      <button type="button" className="btn-primary btn-lg mt-3 w-full" onClick={() => openWalletSheet({ network: "evm", view: "connect" })}>
        Connect an EVM wallet to {reason} on {chainLabel}
      </button>
    );
  }
  if (!evmCovers(evm.brand, chainId)) {
    return (
      <p className="mt-3 rounded-xl border border-warn/30 bg-warn/[0.06] px-3 py-2 text-[12px] text-warn">
        {catalogEntry(evm.brand)?.name ?? evm.name} can&apos;t sign on {chainLabel}. To {reason} here, connect a wallet that does (MetaMask, Rabby, OKX, Bitget…).
      </p>
    );
  }
  if (walletChain === chainId) return null;
  return (
    <div className="mt-3">
      <button type="button" className="btn-ghost btn-lg w-full" onClick={() => switchChain(wagmiConfig, { chainId, connector }).then(() => setMsg(""), (e) => setMsg((e as Error).message?.split("\n")[0] ?? "Switch refused"))}>
        Switch to {chainLabel} to {reason}
      </button>
      {msg && <p className="mt-1 text-[12px] text-danger">{msg}</p>}
    </div>
  );
}

/**
 * Selling happens where the tokens are. The way home when the wallet is elsewhere: switch in
 * one click, or - no gas on that chain - bring a little through Relay from a chain the user has.
 */
export function SellHelp({ chainKey, chainId, chainLabel, nativeSymbol }: { chainKey: string; chainId: number; chainLabel: string; nativeSymbol: string }) {
  const hub = useHub();
  const toast = useToast();
  const evm = hub.conns.evm;
  const { address } = useAccount();
  const bal = useBalance({ address: address as `0x${string}` | undefined, chainId, query: { enabled: !!address } });
  const [busy, setBusy] = useState("");
  const origins = useMemo(() => RELAY_ORIGINS.filter((o) => o.chainId !== chainId && !!payerFor(o) && o.currency === (o.vm === "svm" ? o.currency : NATIVE_EVM)), [chainId, hub.conns]); // eslint-disable-line react-hooks/exhaustive-deps
  const noGas = !!address && bal.data && bal.data.value === 0n;
  const recipient = evmRecipient();
  async function getGas(o: RelayOrigin) {
    const payer = payerFor(o);
    if (!payer || !recipient) return;
    setBusy("Quoting gas…");
    try {
      const q = await quoteBridge({ chain: chainKey, purpose: "gas", origin: o, user: payer, recipient });
      await signOrigin(q, setBusy);
      setBusy("Relay is delivering gas…");
      const r = await waitFill(q.requestId);
      toast(r.status === "success" ? { kind: "ok", text: `${fmtWei(GAS_TOPUP[chainId] ?? 0n, 18, nativeSymbol)} gas arrived on ${chainLabel}.` } : { kind: "err", text: `Gas delivery ${r.status}. Relay refunds failed fills.` });
      void bal.refetch();
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy("");
    }
  }
  if (!evm || !evmCovers(evm.brand, chainId)) return <SwitchToChain chainId={chainId} chainLabel={chainLabel} reason="sell" />;
  return (
    <>
      <SwitchToChain chainId={chainId} chainLabel={chainLabel} reason="sell" />
      {noGas && origins.length > 0 && (
        <div className="mt-2 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2 text-[12px] text-mut">
          No {nativeSymbol} for gas on {chainLabel}. Bring {fmtWei(GAS_TOPUP[chainId] ?? 0n, 18, nativeSymbol)} through Relay from:
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {origins.slice(0, 4).map((o) => (
              <button key={originKey(o)} type="button" disabled={!!busy} onClick={() => void getGas(o)} className="btn-ghost btn-sm !min-h-8 gap-1.5 !text-[12px]">
                <OriginLogo o={o} size={13} /> {o.symbol} on {o.chain}
              </button>
            ))}
          </div>
          {busy && <p className="mt-1 text-acc">{busy}</p>}
        </div>
      )}
    </>
  );
}
