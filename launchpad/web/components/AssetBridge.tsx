"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useChainId, useSwitchChain } from "wagmi";
import { formatUnits, parseUnits, isAddress } from "viem";
import { ASSET_CHAINS, NON_EVM_DESTINATIONS, SOURCE_CHAINS, assetChainById, isValidAddressFor, addressHintFor, type AssetChain, type AssetToken, canSendFrom, NATIVE } from "@/lib/assets";
import { assetTokens, assetQuote, assetBalance, executeAssetBridge, lifiScanUrl, QUOTE_PLACEHOLDER, type AssetQuote } from "@/lib/client/assetBridge";
import { recordBridge, setBridgeState, updateBridge } from "@/lib/client/bridgeHistory";
import { BridgeTxError } from "@/lib/client/bridgeTx";
import { BridgeTxStatus } from "@/components/BridgeTxStatus";
import { fmtBridgeAmount, isSlowRoute } from "@/lib/bridge/txStatus";
import { AmountField, Presets, ReceiveBox, DetailRow, ErrorLine } from "@/components/bridge/BridgeCompact";
import { useLiveTick, bumpLiveTick } from "@/lib/client/useLiveTick";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { LearnMore } from "@/components/LearnMore";
import { Logo, Picker, ChainTrigger, chainTile, tokenRow, useChainList } from "@/components/PickerKit";
import { GAS_TOPUP } from "@/lib/relayBuy";
import { ARC_ID, ARC_USDC_ERC20 } from "@/lib/bridge/route";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";
import { BRIDGE_FEE_WAIVED_LABEL } from "@/lib/bridge/fee";
import { FeeWalletFree } from "@/components/bridge/FeeWalletFree";

const fmtAmt = (raw: bigint, dec: number, max = 6) => {
  const n = Number(formatUnits(raw, dec));
  if (n === 0) return "0";
  if (n < 0.000001) return "<0.000001";
  return n.toLocaleString("en-US", { maximumFractionDigits: max });
};
const usd = (s?: string) => (s && Number(s) > 0 ? `$${Number(s).toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "");
const secs = (s: number) => (!s ? "-" : s < 60 ? `~${s}s` : `~${Math.round(s / 60)} min`);

/** Real-asset mainnet bridge across every EVM mainnet LI.FI routes.
 *
 *  IMPORTANT: the selected asset is tracked as a SYMBOL, and its address is resolved
 *  separately on each side from that chain's own token list. A token address must never
 *  travel across chains - doing so produced "Token <chainId>-<addr> is invalid or in deny
 *  list" when the chains were swapped while a previous chain's address was still selected. */
/** Embedded (default off): the unified bridge owns the From/To chain+token selection, so this
 *  hides its own chain and asset pickers and takes them from props. Stand-alone behaviour (no
 *  props) is unchanged. */
export function AssetBridge({ embedded = false, fromId: fromIdProp, toId: toIdProp, symbol: symbolProp, destSymbol: destSymbolProp, fromTokenOverride, toTokenOverride, defaultRecipient }:
  { embedded?: boolean; fromId?: number; toId?: number; symbol?: string; destSymbol?: string; fromTokenOverride?: AssetToken; toTokenOverride?: AssetToken;
    /** A non-EVM destination's address the card already knows (a connected Solana wallet). */
    defaultRecipient?: string } = {}) {
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const toast = useToast();

  const [fromId, setFromId] = useState(fromIdProp ?? 1);
  const [toId, setToId] = useState(toIdProp ?? 42161);
  const [openPick, setOpenPick] = useState<"from" | "to" | "asset" | "destAsset" | null>(null);
  const [chainQuery, setChainQuery] = useState("");

  // selection is by SYMBOL (never an address - see the note above)
  const [symbol, setSymbol] = useState(symbolProp ?? "USDC");
  const [destSymbol, setDestSymbol] = useState(destSymbolProp ?? "USDC");
  // Controlled by the unified card: mirror each prop onto the state it owns. The amount is reset
  // on a chain change (a number against the old chain's token is meaningless on the new one).
  useEffect(() => { if (embedded && fromIdProp != null && fromIdProp !== fromId) { setFromId(fromIdProp); setSrcQuery(""); setAmount(""); } }, [embedded, fromIdProp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (embedded && toIdProp != null && toIdProp !== toId) { setToId(toIdProp); setDstQuery(""); } }, [embedded, toIdProp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (embedded && symbolProp && symbolProp !== symbol) setSymbol(symbolProp); }, [embedded, symbolProp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (embedded && destSymbolProp && destSymbolProp !== destSymbol) setDestSymbol(destSymbolProp); }, [embedded, destSymbolProp]); // eslint-disable-line react-hooks/exhaustive-deps
  const [sourceList, setSourceList] = useState<AssetToken[] | null>(null);
  const [destList, setDestList] = useState<AssetToken[] | null>(null);
  const [srcQuery, setSrcQuery] = useState("");
  const [dstQuery, setDstQuery] = useState("");
  const [searching, setSearching] = useState(false);

  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [bal, setBal] = useState<bigint | null>(null); // null = not read (yet), shown as "-", never as 0
  const have = bal ?? 0n;
  const [quote, setQuote] = useState<AssetQuote | null>(null);
  // The last real quote's rate for this pair: LI.FI answers in ~1.8 s p50 / ~2.8 s p95 (measured 2026-10-30), so a new
  // amount shows "≈ amount × that rate" at once while the real quote loads. Indicative only; sends use a real quote.
  const lastRate = useRef<{ pair: string; perIn: number } | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteErr, setQuoteErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [txHash, setTxHash] = useState<`0x${string}` | null>(null);
  // The attempt the status panel follows; what the wallet is doing now; why nothing was sent.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [stage, setStage] = useState("");
  const [sendErr, setSendErr] = useState("");
  // Embedded (compact card): the destination address field opens only when asked or required.
  const [toOpen, setToOpen] = useState(false);
  // Bumped when a route fails its pre-flight simulation, to fetch a fresh one.
  const [requote, setRequote] = useState(0);

  const fromChain = assetChainById(fromId)!;
  const toChain = assetChainById(toId)!;
  const wrongChain = isConnected && walletChainId !== fromId;

  const chainList = useChainList(chainQuery);

  // ── per-chain asset lists (each side resolves its OWN addresses) ──
  // Debounced: this is a network round trip per keystroke otherwise, and typing "USDC"
  // fired four searches of which only the last mattered.
  useEffect(() => {
    let dead = false; setSearching(true);
    const t = setTimeout(() => {
      assetTokens(fromId, srcQuery).then((r) => { if (!dead) setSourceList(r); })
        .catch(() => { if (!dead) setSourceList([]); })
        .finally(() => { if (!dead) setSearching(false); });
    }, srcQuery ? 250 : 0);
    return () => { dead = true; clearTimeout(t); };
  }, [fromId, srcQuery]);

  useEffect(() => {
    let dead = false;
    // when not browsing, look the CURRENT destination symbol up on the destination chain
    assetTokens(toId, dstQuery || destSymbol).then((t) => { if (!dead) setDestList(t); }).catch(() => { if (!dead) setDestList([]); });
    return () => { dead = true; };
  }, [toId, dstQuery, destSymbol]);

  // resolve each side's token from ITS OWN chain list, by exact symbol — unless the unified card
  // passed an explicit token (a by-address token it already resolved), which is used as-is so a
  // custom token is never silently matched to a different one sharing its symbol.
  const fromToken = useMemo(() => fromTokenOverride ?? sourceList?.find((t) => t.symbol === symbol) ?? null, [fromTokenOverride, sourceList, symbol]);
  const toToken = useMemo(() => toTokenOverride ?? destList?.find((t) => t.symbol === destSymbol) ?? null, [toTokenOverride, destList, destSymbol]);

  // if the chosen symbol doesn't exist on the (new) source chain, fall back sensibly
  useEffect(() => {
    if (fromTokenOverride || srcQuery || !sourceList?.length) return;
    if (sourceList.some((t) => t.symbol === symbol)) return;
    const next = sourceList.find((t) => t.symbol === "USDC") ?? sourceList.find((t) => t.symbol === fromChain.coin) ?? sourceList[0];
    if (next) { setSymbol(next.symbol); setDestSymbol(next.symbol); }
  }, [sourceList, symbol, srcQuery, fromChain.coin]);

  // Live: read at once, then every live tick (2.5 s while visible, at once on focus / after a send).
  // A failed read keeps the last good balance rather than flashing 0.
  const tick = useLiveTick();
  const balFor = fromToken && address ? `${fromId}:${fromToken.address}:${address}`.toLowerCase() : "";
  useEffect(() => { setBal(null); }, [balFor]);
  const loadBal = useCallback(async () => {
    if (!fromToken || !address) return setBal(null);
    try { setBal(await assetBalance(fromId, fromToken.address, address)); } catch { /* keep the last good read */ }
  }, [fromToken, address, fromId]);
  useEffect(() => { loadBal(); }, [loadBal, tick]);

  // a published-key wallet, burn address or sweeper is refused like an invalid one (lib/recipientSafety.ts; audit r5-ops-2)
  const recipientBlocked = recipient.trim() ? recipientBlockReason(recipient.trim()) ?? solRecipientBlockReason(recipient.trim()) : null;
  const recipientBad = recipient.trim() !== "" && (!isValidAddressFor(toChain.type, recipient.trim()) || !!recipientBlocked);
  // a non-EVM destination has no EVM wallet to default to - the user must paste one
  const effRecipient = (recipientBad ? "" : recipient.trim())
    || (toChain.type === "EVM" ? address || "" : defaultRecipient && isValidAddressFor(toChain.type, defaultRecipient) ? defaultRecipient : "");
  const amountRaw = (() => { try { return fromToken && amount ? parseUnits(amount, fromToken.decimals) : 0n; } catch { return 0n; } })();
  const overBal = isConnected && bal !== null && amountRaw > 0n && amountRaw > bal;
  // 20% / 50% / Max spend what's left after the network fee when the token IS the gas coin (a
  // chain's native coin, or USDC on Arc): spending all of it leaves nothing to pay for the send.
  const gasKeep = (() => {
    const a = fromToken?.address.toLowerCase();
    if (!a) return 0n;
    if (fromId === ARC_ID && a === ARC_USDC_ERC20) return 50_000n; // 0.05 USDC (6-dp)
    if (a !== NATIVE) return 0n;
    return GAS_TOPUP[fromId] ? GAS_TOPUP[fromId] / 2n : have / 50n; // else keep 2%
  })();
  const spendable = have > gasKeep ? have - gasKeep : 0n;

  // LIVE QUOTE - only once BOTH sides resolved on their own chains (no cross-chain address).
  // Keyed on the token ADDRESSES, not the token objects: an object prop rebuilt on a parent
  // re-render must never restart (and so starve) a quote that takes LI.FI several seconds.
  const fromAddr = fromToken?.address ?? "";
  const toAddr = toToken?.address ?? "";
  useEffect(() => {
    setQuote(null); setQuoteErr("");
    if (!fromAddr || !toAddr || amountRaw <= 0n) { setQuoting(false); return; }
    // A non-EVM destination has no stand-in address to price with: wait for the user's own.
    if (toChain.type !== "EVM" && !effRecipient) { setQuoting(false); return; }
    // ARC IS QUOTED LIKE ANY OTHER DESTINATION. This used to refuse every route into Arc on the
    // grounds that LI.FI answered code 1011 there; that stopped being true on 2026-09-16 (see
    // lib/assets.ts) and was re-measured 2026-09-25: Base->Arc 100 USDC -> 99.75 via Polymer,
    // Robinhood->Arc via Across. Robinhood and BNB Chain are not CCTP lanes, so for them this
    // tab is the only in-app way to Arc - the block was cutting the served chains off from it.
    let cancelled = false; setQuoting(true);
    const t = setTimeout(async () => {
      try {
        const who = address || QUOTE_PLACEHOLDER;
        const q = await assetQuote({
          fromChain: fromId, toChain: toId,
          fromToken: fromAddr, toToken: toAddr,
          fromAmount: amountRaw, fromAddress: who, toAddress: effRecipient || who,
        });
        if (!cancelled) {
          setQuote(q);
          if (BigInt(q.toAmount) > 0n) lastRate.current = { pair: `${fromId}|${toId}|${fromAddr}|${toAddr}`, perIn: Number(BigInt(q.toAmount)) / Number(amountRaw) };
        }
      } catch (e: any) {
        if (!cancelled) setQuoteErr(e?.message || "No route found for this pair");
      } finally { if (!cancelled) setQuoting(false); }
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [fromAddr, toAddr, amountRaw, effRecipient, fromId, toId, address, requote]);

  // Swapping chains keeps the SYMBOL, never the address - each side re-resolves.
  const canSwap = canSendFrom(toChain.id); // swap makes the destination the source - it must be signable
  const swap = () => {
    if (!canSwap) return;
    const f = fromId; setFromId(toId); setToId(f); setAmount(""); setSrcQuery(""); setDstQuery("");
  };

  async function send() {
    if (!quote || !fromToken) return;
    setBusy(true); setTxHash(null); setSendErr(""); setStage("");
    // One history entry per attempt, created the moment the bridge tx has a hash, then kept
    // current by lib/client/bridgeWatcher (confirming -> delivering -> delivered / failed / stuck).
    const id = `lifi:${Date.now().toString(36)}`;
    try {
      await executeAssetBridge(quote, fromToken.address, {
        onStage: setStage,
        onHash: (h) => {
          setTxHash(h); setActiveId(id);
          recordBridge({ id, engine: "lifi", fromChain: fromChain.name, fromSymbol: symbol, toChain: toChain.name, toSymbol: destSymbol || symbol, amount: fmtBridgeAmount(amount, symbol), status: "pending", txUrl: lifiScanUrl(h),
            tool: quote.toolName || quote.tool, etaS: quote.executionDuration,
            srcChainId: fromId, dstChainId: toId, srcHash: h });
          setBridgeState(id, "confirming", { phase: "source", srcHash: h, txUrl: lifiScanUrl(h) });
        },
      });
      setBridgeState(id, "delivering", { phase: "delivery" });
      toast({ kind: "ok", text: `Sent ${amount} ${symbol}. Delivering to ${toChain.name}…` });
      setAmount("");
      bumpLiveTick();
    } catch (e: any) {
      const m = e?.shortMessage ?? e?.message ?? "Bridge failed";
      if (e instanceof BridgeTxError && e.hash) {
        // It was sent: the entry carries the outcome (a timeout stays "confirming" and is still watched).
        if (e.kind === "reverted" || e.kind === "cancelled") setBridgeState(id, "failed", { note: m });
        else updateBridge(id, { note: m });
      } else setSendErr(m); // nothing was sent: say why, right here
      toast({ kind: "err", text: m });
      if (e?.requote) setRequote((n) => n + 1);
    } finally { setBusy(false); setStage(""); }
  }


  // ── COMPACT (embedded in the unified card): amount, receive, fee+time on one line, the route's
  //    detail behind a toggle, one button, progress inline. Same state and actions as below.
  if (embedded) {
    const needTo = toChain.type !== "EVM" && !effRecipient; // a non-EVM destination needs its address
    const showTo = needTo || toOpen || recipientBad || recipient.trim() !== "";
    const pair = `${fromId}|${toId}|${fromAddr}|${toAddr}`;
    const recvAmt = quote && toToken ? fmtAmt(BigInt(quote.toAmount), toToken.decimals)
      : quoting && toToken && lastRate.current?.pair === pair && amountRaw > 0n ? `≈ ${fmtAmt(BigInt(Math.floor(Number(amountRaw) * lastRate.current.perIn)), toToken.decimals)}` : null;
    const feeUsd = quote ? (Number(quote.gasCostUSD || 0) + Number(quote.feeCostUSD || 0)) : 0;
    return (
      <div className="space-y-2.5">
        <AmountField value={amount} onChange={setAmount} bad={overBal} label={`Amount of ${symbol}`}
          token={<>{fromToken && <Logo src={fromToken.logoURI} alt={symbol} size={18} />}{symbol}</>}
          foot={<>
            {isConnected && fromToken ? <span>Balance <b className="text-fg">{bal === null ? "-" : fmtAmt(bal, fromToken.decimals)}</b></span> : <span>Connect to see your balance</span>}
            {overBal && <span className="text-warn">more than you hold</span>}
            {sourceList && !fromToken && !searching && <span className="text-warn">{symbol} isn’t on {fromChain.name}</span>}
            {isConnected && fromToken && have > 0n && <Presets onPct={(p) => setAmount(formatUnits((spendable * BigInt(p)) / 100n, fromToken.decimals))} />}
          </>} />

        {showTo && (
          <div>
            <input value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} spellCheck={false} autoFocus={toOpen && !needTo}
              placeholder={toChain.type === "EVM" ? `Address on ${toChain.name} (0x…)` : `${addressHintFor(toChain.type)} on ${toChain.name}`}
              aria-label={`Destination address on ${toChain.name}`} className={`input font-mono text-xs ${recipientBad ? "border-danger/60" : ""}`} />
            {recipientBad && <p className="mt-1 text-[11px] text-danger">{recipientBlocked ?? `Not a valid ${addressHintFor(toChain.type)}.`}</p>}
          </div>
        )}

        <ReceiveBox amount={recvAmt} symbol={destSymbol} usd={quote ? usd(quote.toAmountUSD) || null : null}
          state={quoting ? { kind: "loading", text: "Finding a route…" } : quoteErr ? { kind: "error", text: quoteErr } : needTo && amountRaw > 0n ? { kind: "idle", text: `Add a ${toChain.name} address` } : { kind: "idle", text: "Enter an amount" }}
          fee={quote ? (feeUsd > 0 ? usd(String(feeUsd)) || "<$0.01" : "included") : null} time={quote ? secs(quote.executionDuration) : null} via={quote ? quote.toolName || quote.tool : null}
          details={(quote || amountRaw > 0n) && <>
            {quote && toToken && <DetailRow k="Min received" v={`${fmtAmt(BigInt(quote.toAmountMin), toToken.decimals)} ${destSymbol}`} />}
            {quote?.feeWaived && <DetailRow k="Platform fee" v={BRIDGE_FEE_WAIVED_LABEL} />}
            {quote && (usd(quote.gasCostUSD) || usd(quote.feeCostUSD)) && <DetailRow k="Network + routing" v={`${usd(quote.gasCostUSD) || "-"}${usd(quote.feeCostUSD) ? ` + ${usd(quote.feeCostUSD)}` : ""}`} />}
            <DetailRow k="Arrives at" v={effRecipient ? <span className="font-mono">{shortAddr(effRecipient)}</span> : "-"} />
            {!showTo && <button type="button" onClick={() => setToOpen(true)} className="tap text-acc hover:underline">Send to another address</button>}
            {showTo && !needTo && <button type="button" onClick={() => { setRecipient(""); setToOpen(false); }} className="tap text-acc hover:underline">Send to my wallet</button>}
          </>} />

        {quote && (quote.slow || isSlowRoute(quote.tool, quote.executionDuration)) && (
          <p className="rounded-lg border border-warn/30 bg-warn/[0.07] px-2.5 py-2 text-[11px] text-warn" role="alert">
            Only a slow route is available: {quote.toolName || quote.tool} pays out off-chain and can take well over {secs(quote.executionDuration)}. Send only if you can wait, or try USDC (Circle) for a faster route.
          </p>
        )}
        {quote && <FeeWalletFree waived={quote.feeWaived} onSignedIn={() => setRequote((n) => n + 1)} />}
        <BridgeTxStatus id={activeId} onRetry={() => { setActiveId(null); setTxHash(null); setRequote((n) => n + 1); }} onDismiss={() => { setActiveId(null); setTxHash(null); }} />
        {sendErr && !busy && <ErrorLine text={sendErr} onDismiss={() => setSendErr("")} />}

        {!isConnected ? (
          <ConnectWallet fullWidth />
        ) : wrongChain ? (
          <button onClick={() => switchChain({ chainId: fromId }, { onError: (e: any) => toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Couldn't switch network" }) })}
            className="btn-primary w-full">Switch wallet to {fromChain.name}</button>
        ) : (
          <button onClick={send} disabled={busy || !quote || overBal || recipientBad || !effRecipient} className="btn-primary w-full">
            {busy ? (stage || "Bridging…") : overBal ? `Not enough ${symbol}` : recipientBad ? "Invalid destination address"
              : !effRecipient ? `Add a ${toChain.name} address` : quote ? `Bridge to ${toChain.name}`
              : quoting ? "Finding a route…" : quoteErr ? "No route for this pair" : amountRaw > 0n ? "Finding a route…" : "Enter an amount"}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={embedded ? "space-y-3" : "glass space-y-3 p-4"}>
      {/* FROM · ↕ · TO - hidden when the unified card drives the chain selection. */}
      {!embedded && (<>
      <div className="relative">
        <div className="label mb-1">From</div>
        <ChainTrigger chain={fromChain} open={openPick === "from"} label="From" onClick={() => setOpenPick(openPick === "from" ? null : "from")} />
        <Picker open={openPick === "from"} onClose={() => setOpenPick(null)} items={chainList.filter((c) => c.id !== toId && canSendFrom(c.id))}
          onPick={(c) => { setFromId(c.id); setSrcQuery(""); }} onSearch={setChainQuery}
          placeholder={`Search ${SOURCE_CHAINS.length} chains you can send from…`} render={chainTile} variant="grid" selected={(c) => c.id === fromId || c.id === toId} />
      </div>

      <div className="flex justify-center">
        <button onClick={swap} disabled={!canSwap} title={canSwap ? "Swap direction" : `${toChain.name} can only receive - it needs its own wallet to send`}
          className="grid h-8 w-8 place-items-center rounded-full border border-white/10 bg-white/[0.04] text-mut transition hover:border-acc/40 hover:text-acc disabled:cursor-not-allowed disabled:opacity-40">↕</button>
      </div>

      {/* TO */}
      <div className="relative">
        <div className="label mb-1">To</div>
        <ChainTrigger chain={toChain} open={openPick === "to"} label="To" onClick={() => setOpenPick(openPick === "to" ? null : "to")} />
        <Picker open={openPick === "to"} onClose={() => setOpenPick(null)} items={chainList.filter((c) => c.id !== fromId)}
          onPick={(c) => { setToId(c.id); setDstQuery(""); }} onSearch={setChainQuery}
          placeholder={`Search ${ASSET_CHAINS.length} destination chains…`} render={chainTile} variant="grid" selected={(c) => c.id === fromId || c.id === toId} />
      </div>
      </>)}

      {/* SEND (source asset + amount) */}
      <div className="relative">
        <div className="mb-1 flex items-center justify-between">
          <span className="label">Send</span>
          {isConnected && fromToken && have > 0n && (
            <div className="flex items-center gap-2 text-[11px]">
              {[20, 50].map((p) => (
                <button key={p} onClick={() => setAmount(formatUnits((spendable * BigInt(p)) / 100n, fromToken.decimals))} className="text-acc hover:underline">{p}%</button>
              ))}
              <button onClick={() => setAmount(formatUnits(spendable, fromToken.decimals))} className="font-semibold text-acc hover:underline"
                title={gasKeep > 0n ? "Keeps a little back for the network fee" : undefined}>Max</button>
            </div>
          )}
        </div>
        <div className="flex gap-2">
          <input inputMode="decimal" placeholder="0.0" value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))}
            className="input flex-1 font-mono text-base" />
          {embedded ? (
            <div className="flex shrink-0 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 text-sm font-semibold">
              {fromToken && <Logo src={fromToken.logoURI} alt={symbol} size={18} />}{symbol}
            </div>
          ) : (
            <button onClick={() => setOpenPick(openPick === "asset" ? null : "asset")}
              className="flex shrink-0 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 text-sm font-semibold transition hover:border-white/20">
              {fromToken ? <><Logo src={fromToken.logoURI} alt={symbol} size={18} />{symbol}</> : symbol || "Select"}
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" className="text-mut"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          )}
        </div>
        {!embedded && <Picker open={openPick === "asset"} onClose={() => { setOpenPick(null); setSrcQuery(""); }} items={sourceList ?? []} loading={searching}
          onPick={(t) => { setSymbol(t.symbol); setDestSymbol(t.symbol); }} onSearch={setSrcQuery}
          placeholder="Search name, symbol or paste an address…" render={tokenRow} selected={(t) => t.symbol === symbol} />}
        <div className="mt-1 text-[11px] text-mut">
          {isConnected && fromToken ? <>balance <b className="text-fg">{bal === null ? "-" : fmtAmt(bal, fromToken.decimals)} {symbol}</b> on {fromChain.name}</>
            : <>Connect to see your balance.</>}
          {overBal && <span className="ml-1 text-warn">· more than you hold</span>}
          {sourceList && !fromToken && !searching && <span className="ml-1 text-warn">· {symbol} isn’t on {fromChain.name}</span>}
        </div>
      </div>

      {/* RECEIVE (destination asset - defaults to the same symbol; can differ, LI.FI swaps) */}
      <div className="relative">
        <div className="label mb-1">Receive on {toChain.name}</div>
        {embedded ? (
          <div className="flex w-full items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5">
            {toToken ? <Logo src={toToken.logoURI} alt={destSymbol} size={20} /> : <Logo alt={destSymbol || "?"} size={20} />}
            <span className="flex-1 truncate font-semibold text-fg">{destSymbol}</span>
            {!toToken && <span className="text-[10px] text-warn">not on this chain</span>}
          </div>
        ) : (
          <button onClick={() => setOpenPick(openPick === "destAsset" ? null : "destAsset")}
            className="flex w-full items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5 text-left transition hover:border-white/20">
            {toToken ? <Logo src={toToken.logoURI} alt={destSymbol} size={20} /> : <Logo alt={destSymbol || "?"} size={20} />}
            <span className="flex-1 truncate font-semibold text-fg">{destSymbol}</span>
            {!toToken && <span className="text-[10px] text-warn">not on this chain</span>}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className="shrink-0 text-mut"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        )}
        {!embedded && <Picker open={openPick === "destAsset"} onClose={() => { setOpenPick(null); setDstQuery(""); }} items={destList ?? []}
          onPick={(t) => setDestSymbol(t.symbol)} onSearch={setDstQuery}
          placeholder={`Search assets on ${toChain.name}…`} render={tokenRow} selected={(t) => t.symbol === destSymbol} />}
        {symbol !== destSymbol && (
          <div className="mt-1 text-[11px] text-mut">Cross-asset: {symbol} → {destSymbol} (swapped as part of the bridge).</div>
        )}
      </div>

      {/* DESTINATION ADDRESS */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="label">Destination address</span>
          {recipient.trim() && <button onClick={() => setRecipient("")} className="text-[11px] text-acc hover:underline">use my wallet</button>}
        </div>
        <input value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} spellCheck={false}
          placeholder={toChain.type === "EVM" ? (address ? `${address} (your wallet)` : "0x… recipient on the destination chain") : `${addressHintFor(toChain.type)} - required for ${toChain.name}`}
          className={`input font-mono text-xs ${recipientBad ? "border-danger/60" : ""}`} />
        <div className="mt-1 text-[11px] text-mut">
          {recipientBad ? <span className="text-danger">{recipientBlocked ?? `Not a valid ${addressHintFor(toChain.type)}.`}</span>
            : effRecipient ? <>Arrives at <b className="text-fg">{shortAddr(effRecipient)}</b> on {toChain.name}.</>
            : <>Connect a wallet or paste a destination address.</>}
        </div>
      </div>

      {/* QUOTE */}
      <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-[11px]">
        {quoting && toToken && lastRate.current?.pair === `${fromId}|${toId}|${fromAddr}|${toAddr}` && amountRaw > 0n ? (
            <div className="flex items-center justify-between">
              <span className="text-mut">You receive (updating…)</span>
              <span className="font-mono font-bold text-fg/80">≈ {fmtAmt(BigInt(Math.floor(Number(amountRaw) * lastRate.current.perIn)), toToken.decimals)} {destSymbol}</span>
            </div>
          )
          : quoting ? <span className="text-mut">Finding the best route…</span>
          : quoteErr ? <span className="text-warn/90">{quoteErr}</span>
          : quote ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-mut">You receive</span>
                <span className="font-mono font-bold text-fg">
                  {toToken ? fmtAmt(BigInt(quote.toAmount), toToken.decimals) : "-"} {destSymbol}
                  {usd(quote.toAmountUSD) && <span className="ml-1 font-normal text-mut">≈ {usd(quote.toAmountUSD)}</span>}
                </span>
              </div>
              <div className="flex items-center justify-between text-mut"><span>Route</span><span className="text-fg">{quote.toolName || quote.tool}</span></div>
              <div className="flex items-center justify-between text-mut"><span>Est. time</span><span className="text-fg">{secs(quote.executionDuration)}</span></div>
              {quote.feeWaived && <div className="flex items-center justify-between text-mut"><span>Platform fee</span><span className="text-fg">{BRIDGE_FEE_WAIVED_LABEL}</span></div>}
              {(usd(quote.gasCostUSD) || usd(quote.feeCostUSD)) && (
                <div className="flex items-center justify-between text-mut"><span>Network + routing</span>
                  <span className="text-fg">{usd(quote.gasCostUSD) || "-"}{usd(quote.feeCostUSD) ? ` + ${usd(quote.feeCostUSD)}` : ""}</span></div>
              )}
              <div className="flex items-center justify-between text-mut"><span>Min received</span>
                <span className="text-fg">{toToken ? fmtAmt(BigInt(quote.toAmountMin), toToken.decimals) : "-"} {destSymbol}</span></div>
            </div>
          ) : amountRaw > 0n && toChain.type !== "EVM" && !effRecipient
            ? <span className="text-mut">Paste a {toChain.name} address above for a live route and fees.</span>
            : <span className="text-mut">Enter an amount for a live route and fees.</span>}
      </div>

      {/* The sent transfer's live state, links and retry; or why nothing was sent. */}
      <BridgeTxStatus id={activeId} onRetry={() => { setActiveId(null); setTxHash(null); setRequote((n) => n + 1); }} onDismiss={() => { setActiveId(null); setTxHash(null); }} />
      {busy && stage && <p className="text-[11px] text-mut" role="status">{stage}</p>}
      {sendErr && !busy && (
        <div className="flex items-start gap-2 rounded-lg border border-down/40 bg-down/[0.07] p-2.5 text-[11px]" role="alert">
          <span className="min-w-0 flex-1 text-fg">{sendErr}</span>
          <button type="button" onClick={() => setSendErr("")} className="text-mut hover:text-fg" aria-label="Dismiss">✕</button>
        </div>
      )}

      {!isConnected ? (
        <ConnectWallet />
      ) : wrongChain ? (
        <button onClick={() => switchChain({ chainId: fromId }, { onError: (e: any) => toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Couldn't switch network" }) })}
          className="btn-primary w-full">Switch wallet to {fromChain.name}</button>
      ) : (
        <button onClick={send} disabled={busy || !quote || overBal || recipientBad || !effRecipient} className="btn-primary w-full">
          {busy ? "Bridging…" : overBal ? `Not enough ${symbol}` : recipientBad ? "Invalid destination address"
            : !effRecipient ? `Paste a ${toChain.name} address` : quote ? `Bridge ${symbol} to ${toChain.name}`
            : quoting ? "Finding a route…" : quoteErr ? "No route for this pair" : amountRaw > 0n ? "Finding a route…" : "Enter an amount"}
        </button>
      )}

      {/* Two numbers, because they are genuinely different and the difference is the thing
          people ask about. Calling all of these "EVM mainnets" was wrong: Solana, Bitcoin and
          Sui are in the destination list, and they are exactly the chains someone scans this
          line looking for. They are delivery-only because signing on them needs a wallet this
          app does not connect - so they are named as destinations, not implied to be more. */}
      <p className="text-center text-[10px] leading-relaxed text-mut">
        {/* Embedded, the unified card's picker sets the chain list (it is not this one), so the
            counts would describe chains the user can't pick there. */}
        {!embedded && <>{SOURCE_CHAINS.length} EVM chains to {ASSET_CHAINS.length}, including {NON_EVM_DESTINATIONS}. </>}Your wallet signs; nothing is held for you. <LearnMore to="bridge" />
      </p>
    </div>
  );
}
