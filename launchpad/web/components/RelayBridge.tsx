"use client";
// Universal bridge (any chain ⇄ Arc, BOTH directions), powered by Relay. Arc is always one side;
// the other side is any chain+token a live Relay quote fills both ways with Arc (RELAY_ORIGINS,
// verified) - every EVM major plus Solana. The user signs ONE deposit on the origin (EVM via
// wagmi, Solana via the Wallet Standard - signOrigin handles both); Relay's solver delivers on
// the destination to the user's own address. Non-custodial, reuses lib/client/relay.ts +
// lib/relayBuy.ts (the engine RelayBuy uses). NOT CCTP: for USDC between an EVM chain and Arc,
// CCTP is cheaper - the "Arc ⇄" tab does that - so this box points there for that one case.
import { useLiveTick, bumpLiveTick } from "@/lib/client/useLiveTick";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { formatUnits, getAddress, isAddress, parseUnits } from "viem";
import { ChainLogo } from "@/components/ChainLogo";
import { bridgeChainLogo, bridgeTokenLogo } from "@/lib/bridge/route";
import { TokenAvatar } from "@/components/TokenAvatar";
import { ArrowUpDown, Check, Info } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { shortAddr } from "@/lib/format";
import { agreedTo, lostLine, lostPress, type Lost } from "@/lib/inkpad/bridge/lost";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { tooSoon } from "@/lib/inkpad/twice";
import { openWalletSheet } from "@/lib/client/wallets/hub";
import { useHub } from "@/lib/client/wallets/useWallets";
import { NETWORK_META } from "@/lib/client/wallets/core";
import {
  evmRecipient, fmtUnits, patient, payerFor, quoteTransfer, RelayError, signOrigin, solanaAddress, waitFill,
  type FillState, type RelayOrigin, type RelayQuote,
} from "@/lib/client/relay";
import { arcBridgeOrigin, nonArcBridgeOrigins, originKey, RELAY_SOLANA } from "@/lib/relayBuy";
import { fetchBridgeBalances } from "@/lib/client/assetBridge";
import { SOL_RESERVE_LAMPORTS } from "@/lib/client/gasReserve";
import { reportRelayBridge } from "@/lib/client/referral";
import { BRIDGE_FEE_FREE_ROUTE_LABEL, BRIDGE_FEE_WAIVED_LABEL } from "@/lib/bridge/fee";
import { FeeWalletFree } from "@/components/bridge/FeeWalletFree";
const SOL_NATIVE = "11111111111111111111111111111111";
const SOL_FEE_MIN = 2_000_000n; // 0.002 SOL: the deposit's network + priority fee with margin
import { GAS_TOPUP } from "@/lib/relayBuy";
import { BridgeAmountPresets } from "@/components/BridgeAmountPresets";
import { loadBridgeHistory, recordBridge, setBridgeState, updateBridge } from "@/lib/client/bridgeHistory";
import { BridgeTxStatus } from "@/components/BridgeTxStatus";
import { fmtBridgeAmount, isFinal } from "@/lib/bridge/txStatus";
import { AmountField, Presets, ReceiveBox, DetailRow, ErrorLine } from "@/components/bridge/BridgeCompact";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";

const usd = (v: number | null | undefined) => (typeof v === "number" ? (v < 0.01 ? "<$0.01" : `$${v.toFixed(v < 10 ? 2 : 0)}`) : "-");
const STATE_TEXT: Record<FillState, string> = {
  waiting: "Waiting for your deposit to confirm…",
  pending: "Relay is delivering…",
  success: "Done",
  failure: "The bridge failed - Relay refunds you",
  refund: "Refunded on the source chain",
  unknown: "Checking with Relay…",
};

function OLogo({ o, size = 18 }: { o: RelayOrigin; size?: number }) {
  return o.chainId === RELAY_SOLANA
    ? <ChainLogo bare chainKey="solana-mainnet" label="Solana" size={size} src={bridgeChainLogo(o.chainId)} />
    : <ChainLogo bare provider chainKey={`relay:${o.chainId}`} chainId={o.chainId} label={o.chain} size={size} src={bridgeChainLogo(o.chainId)} />;
}

/** Embedded (default off): the unified bridge owns the From/To selection and ⇅, so this hides
 *  its own chain/token picker + direction swap and takes them from props. Stand-alone behaviour
 *  (no props) is unchanged. */
export function RelayBridge({ embedded = false, other: otherProp, dir: dirProp, fromOrigin, toOrigin, weigh }: { embedded?: boolean; other?: RelayOrigin; dir?: "in" | "out"; fromOrigin?: RelayOrigin; toOrigin?: RelayOrigin; /** what of the money is gone on the way: one that loses a good part of it is asked for twice, or not made */ weigh?: (q: RelayQuote) => Lost } = {}) {
  const hub = useHub();
  const toast = useToast();
  const arc = useMemo(arcBridgeOrigin, []);
  const others = useMemo(nonArcBridgeOrigins, []);
  const [dir, setDir] = useState<"in" | "out">(dirProp ?? "in"); // in = to Arc, out = from Arc
  const [other, setOther] = useState<RelayOrigin>(() => otherProp ?? others.find((o) => o.chainId === 8453 && o.symbol === "USDC") ?? others[0]);
  // Controlled by the unified card: a change to either prop resets the amount, exactly as the
  // in-component picker/⇅ do (keeping a stale number against a new token would be wrong).
  useEffect(() => { if (embedded && otherProp && originKey(otherProp) !== originKey(other)) { setOther(otherProp); setAmount(""); } }, [embedded, otherProp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (embedded && dirProp && dirProp !== dir) { setDir(dirProp); setAmount(""); } }, [embedded, dirProp]); // eslint-disable-line react-hooks/exhaustive-deps
  const [amount, setAmount] = useState("");
  const [manualTo, setManualTo] = useState("");
  const [q, setQ] = useState<RelayQuote | null>(null);
  // The last real quote's rate for this route: while a new amount is quoted (Relay p95 ~5 s, measured 2026-10-30) the
  // panel shows "≈ amount × that rate" at once instead of a spinner. Indicative only; the send uses a real quote.
  const lastRate = useRef<{ pair: string; perIn: number; decimals: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [fill, setFill] = useState<FillState | null>(null);
  // The sent transfer the status panel follows; why nothing was sent (when nothing was).
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sendErr, setSendErr] = useState("");
  const [nonce, setNonce] = useState(0);
  const [pick, setPick] = useState(false);
  const [query, setQuery] = useState("");
  const pickRef = useRef<HTMLDivElement>(null);

  // GLOBAL mode: when the unified card hands us an explicit from/to pair (any two Relay origins,
  // Arc or not - e.g. Solana -> Base), use them directly. Otherwise the Arc-anchored arc/other.
  const pairMode = !!(fromOrigin && toOrigin);
  const pairKey = pairMode ? `${originKey(fromOrigin!)}>${originKey(toOrigin!)}` : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (embedded && pairMode) { setAmount(""); } }, [embedded, pairKey]);
  const origin = pairMode ? fromOrigin! : dir === "in" ? other : arc;
  const dest = pairMode ? toOrigin! : dir === "in" ? arc : other;
  const payer = payerFor(origin);
  // The connected wallet's live balance of the origin token (EVM via the wagmi owner, Solana via
  // the Solana owner), for the balance line + the 20/50/Max quick-amounts.
  const [bal, setBal] = useState<bigint | null>(null);
  // Solana pays its network fee in SOL. Without it Phantom fails its simulation and shows "you don't have
  // enough SOL" plus a red "this dApp could be malicious" banner (2026-10-25): check BEFORE opening the wallet.
  const [solGas, setSolGas] = useState<bigint | null>(null);
  const live = Math.floor(useLiveTick() / (INKPAD_SITE ? 4 : 1)); // (INK: every 10 s, and at once after a send; each read is a call to its host)
  useEffect(() => { setBal(null); setSolGas(null); }, [payer, origin.chainId, origin.currency]);
  useEffect(() => {
    if (!payer) return;
    let dead = false;
    const isSol = origin.vm === "svm";
    fetchBridgeBalances({ owner: isSol ? undefined : payer, solOwner: isSol ? payer : undefined, chains: [origin.chainId] })
      .then((b) => {
        if (dead) return;
        // A chain that did not answer comes back empty, a token that did not read is left out of its rows: the last figure
        // then stays (the first time "-"). It showed as a balance of 0.
        const rows = b[origin.chainId] || [];
        const row = rows.find((x) => x.currency.toLowerCase() === origin.currency.toLowerCase()); if (row) setBal(BigInt(row.raw));
        if (isSol) { const sol = rows.find((x) => x.currency === SOL_NATIVE); if (sol) setSolGas(BigInt(sol.raw)); }
      })
      .catch(() => { if (!dead) setBal(null); });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payer, origin.chainId, origin.currency, nonce, live]);
  const connectedTo = dest.vm === "evm" ? evmRecipient() : solanaAddress();
  const manual = manualTo.trim();
  const manualBlocked = manual ? recipientBlockReason(manual) ?? solRecipientBlockReason(manual) : null;
  const manualOk = !manualBlocked && (dest.vm === "evm" ? isAddress(manual) : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(manual));
  const recipient = connectedTo ?? (manualOk ? (dest.vm === "evm" ? getAddress(manual) : manual) : null);
  const amountRaw = (() => { try { return amount ? parseUnits(amount, origin.decimals) : 0n; } catch { return 0n; } })();
  void hub; // re-render on wallet connect/disconnect

  useEffect(() => {
    if (!pick) return;
    const off = (e: MouseEvent) => { if (!pickRef.current?.contains(e.target as Node)) setPick(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setPick(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", key); };
  }, [pick]);

  // The transfer as it stands on the page: what is pressed is this one, also after a wait.
  const deal = `${pairKey}|${originKey(origin)}|${originKey(dest)}|${amountRaw}|${payer}|${recipient}`, standing = useRef<string | null>(deal);
  standing.current = deal;
  useEffect(() => () => { standing.current = null; }, []);
  // One that loses a good part of the money: for which one, and for how much of it, the person pressed once.
  const taps = useRef(0), [yes, setYes] = useState<{ deal: string; bps: number | null; at: number } | null>(null);
  const lost = q && weigh ? weigh(q) : null, sure = !!yes && !!lost && yes.deal === deal && lost.verdict === "ask" && agreedTo(yes.bps, lost);
  const unread = useRef(false); // the last question got no answer (as against a "no")
  const take = (quote: RelayQuote) => {
    setQ(quote); setErr(null);
    if (amountRaw > 0n && BigInt(quote.out.amount) > 0n) lastRate.current = { pair: pairKey, perIn: Number(BigInt(quote.out.amount)) / Number(amountRaw), decimals: quote.out.decimals };
  };
  // Live, debounced quote.
  useEffect(() => {
    setQ(null); setErr(null);
    if (amountRaw <= 0n || !payer || !recipient) { setLoading(false); return; }
    let dead = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const quote = await quoteTransfer({ origin, dest, user: payer, recipient, amount: amountRaw, look: INKPAD_SITE });
        if (!dead) take(quote);
      } catch (e) {
        if (!dead) { unread.current = e instanceof RelayError && e.busy; setErr((e as Error).message); }
      } finally {
        if (!dead) setLoading(false);
      }
    }, 300); // the ≈ line answers at once; every quote is a keyless Relay call from our server IP, so not per keystroke
    return () => { dead = true; clearTimeout(t); };
  }, [amount, dir, other, payer, recipient, nonce, pairKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Quotes go stale in ~30 s: asked again while somebody looks, and once when they come back. The last figure stays up
  // meanwhile, two minutes at most when no answer comes (nothing is signed without a fresh one anyway).
  useEffect(() => {
    if (busy || loading || !payer || !recipient || !(q || (err && unread.current))) return;
    let dead = false, open = false, last = Date.now(), t = setTimeout(ask, 25_000);
    function ask() {
      clearTimeout(t);
      if (dead || open || document.visibilityState !== "visible") return;
      open = true; last = Date.now();
      quoteTransfer({ origin, dest, user: payer!, recipient: recipient!, amount: amountRaw, look: INKPAD_SITE }).then((quote) => { if (!dead) take(quote); }, (e) => {
        open = false;
        if (dead) return;
        if (q && Date.now() - q.quotedAt > 120_000) { unread.current = e instanceof RelayError && e.busy; setQ(null); setErr((e as Error).message); } else t = setTimeout(ask, 25_000);
      });
    }
    const back = () => { if (Date.now() - last > 20_000) ask(); };
    document.addEventListener("visibilitychange", back);
    return () => { dead = true; clearTimeout(t); document.removeEventListener("visibilitychange", back); };
  }, [q, err, busy, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function bridge() {
    if (!q || !payer || !recipient || amountRaw <= 0n || lost?.verdict === "stop") return;
    if (lost?.verdict === "ask" && !sure) { setYes({ deal, bps: lost.bps, at: Date.now() }); return; }
    if (lost?.verdict === "ask" && tooSoon(taps, yes!.at)) return;
    setBusy("Re-checking the route…"); setFill(null); setSendErr(""); setYes(null);
    let hid = "";
    const still = () => standing.current === deal;
    try {
      const floor = (BigInt(q.out.amount) * 995n) / 1000n; // refuse if delivery now drops >0.5%
      const ask = () => quoteTransfer({ origin, dest, user: payer, recipient, amount: amountRaw, minDeliver: floor });
      const fresh = await (INKPAD_SITE ? patient(ask, () => setBusy("Relay is busy. Asking again…"), still) : ask());
      if (!still()) throw new RelayError("The transfer was changed, so nothing was sent.");
      hid = `relay:${fresh.requestId}`;
      const id = hid;
      // Recorded the moment the deposit has a hash (not after it confirms), then kept current by
      // lib/client/bridgeWatcher, so a revert / drop / slow fill is never left reading "sending".
      const tx = await signOrigin(fresh, setBusy, origin.vm === "evm" ? payer : undefined, (h) => {
        recordBridge({ id, engine: "relay", fromChain: origin.chain, fromSymbol: origin.symbol, toChain: dest.chain, toSymbol: dest.symbol, amount: fmtBridgeAmount(amount, origin.symbol), status: "pending", txUrl: `https://relay.link/transaction/${fresh.requestId}`,
          tool: "Relay", etaS: Math.max(1, Math.round(fresh.seconds)),
          srcChainId: origin.chainId, dstChainId: dest.chainId, srcHash: h, requestId: fresh.requestId, ...(fresh.steps.kind === "svm" ? { lastValid: fresh.steps.lastValidBlockHeight } : {}) });
        setBridgeState(id, "confirming", { phase: "source", srcHash: h });
        setActiveId(id);
      });
      // An EVM deposit has its receipt here. On Solana this is only a signature: it is paid once Relay has seen it.
      const paid = () => { setBridgeState(hid, "delivering", { phase: "delivery" }); setBusy("Paid. Relay is delivering…"); };
      if (origin.vm === "svm") {
        setBusy("Waiting for Solana…");
        toast({ kind: "info", text: `Signed. Waiting for Solana to take your ${amount} ${origin.symbol}…` });
      } else {
        paid();
        toast({ kind: "ok", text: `Sent ${amount} ${origin.symbol} on ${origin.chain} (${tx.slice(0, 8)}…). Delivering on ${dest.chain}…` });
      }
      const now = () => loadBridgeHistory().find((x) => x.id === id)?.state;
      const r = await waitFill(fresh.requestId, (s) => {
        const at = now();
        setFill(s);
        if (s === "pending" && at !== "delivering" && !isFinal(at)) paid();
        return s !== "waiting" || !isFinal(at); // Solana refused it or never took it (lib/client/bridgeWatcher)
      });
      if (r.status === "success") {
        setBridgeState(hid, "done", { outTx: r.outTx });
        // Referral credit for this bridge: the EVM side (payer on an EVM origin, else the EVM recipient).
        const evmSide = origin.vm === "evm" ? payer : dest.vm === "evm" ? recipient : null;
        if (evmSide) void reportRelayBridge({ trader: evmSide, requestId: fresh.requestId });
        toast({ kind: "ok", text: `Bridged to ${dest.chain} · ${fmtUnits(fresh.out.amount, fresh.out.decimals)} ${dest.symbol} to ${shortAddr(recipient)}` });
        setAmount("");
      } else if (r.status === "refund" || r.status === "failure") {
        setBridgeState(hid, r.status === "refund" ? "refunded" : "failed", { note: r.status === "refund" ? "Relay couldn't fill it and refunded you on the source chain." : "Relay reported the transfer as failed." });
        toast({ kind: "err", text: `The bridge didn't complete (${r.status}). Relay refunds you on ${origin.chain}.` });
      } else if (isFinal(now())) {
        setFill(null);
      } else {
        setAmount("");
        toast({ kind: "info", text: origin.vm === "svm" && r.status === "waiting" ? "Solana has not confirmed your payment so far. It is still being checked." : `Still delivering. Track request ${fresh.requestId.slice(0, 10)}… on relay.link.` });
      }
      setNonce((n) => n + 1);
    } catch (e) {
      // ("busy" is said only by a question for the route: the wallet was not asked yet)
      const sent = e instanceof RelayError && !!e.hash, wait = INKPAD_SITE && e instanceof RelayError && e.busy;
      const m = wait ? (still() ? "Relay is busy just now. Nothing was sent. Try again in a minute." : "The transfer was changed, so nothing was sent.") : (e as Error)?.message ?? "failed";
      // Sent: the entry carries the outcome (a timeout stays "confirming" and is still watched).
      if (sent && hid && (e.kind === "reverted" || e.kind === "cancelled")) setBridgeState(hid, "failed", { note: m });
      else if (sent && hid) updateBridge(hid, { note: m });
      else setSendErr(/reject|denied|4001/i.test(m) && !/approval went through/.test(m) ? "Cancelled in your wallet - nothing was sent." : m);
      toast({ kind: "err", text: /reject|denied|4001/i.test(m) ? "Cancelled in your wallet - nothing was sent." : m });
      if (e instanceof RelayError && e.requote) setNonce((n) => n + 1);
    } finally {
      setBusy("");
    }
  }

  // "Max" keeps the network's gas back when paying in the gas coin itself (Arc USDC, ETH, SOL…): spending all
  // of it made the wallet refuse the deposit (audit 2026-10-24).
  const gasKeep = origin.vm === "svm"
    ? (origin.currency === SOL_NATIVE ? SOL_RESERVE_LAMPORTS : 0n)
    : origin.currency === "0x0000000000000000000000000000000000000000"
      ? (origin.chainId === 5042 ? 5n * 10n ** 16n : GAS_TOPUP[origin.chainId] ? GAS_TOPUP[origin.chainId] / 2n : (bal ?? 0n) / 50n) // no top-up figure: keep 2%
      : 0n;
  const needSol = origin.vm === "svm" && solGas !== null && solGas < SOL_FEE_MIN + (origin.currency === SOL_NATIVE ? amountRaw : 0n);
  const noFigure = amountRaw <= 0n ? "Enter an amount" : loading ? "Finding a route…" : INKPAD_SITE && err && unread.current ? "Relay is busy. Asking again" : "No route right now";
  const relayUsd = q && (q.fees.relayerUsd !== null || q.fees.gasUsd !== null) ? usd((q.fees.relayerUsd ?? 0) + (q.fees.gasUsd ?? 0)) : null;
  // USDC between an EVM chain and Arc is cheaper on CCTP (the "Arc ⇄" tab).
  const cctpCheaper = other.vm === "evm" && other.symbol === "USDC";
  const filtered = others.filter((o) => !query || `${o.symbol} ${o.chain}`.toLowerCase().includes(query.toLowerCase()));
  const sideBox = (label: string, o: RelayOrigin, pickable: boolean) => (
    <div className="flex-1">
      <div className="label mb-1">{label}</div>
      {pickable ? (
        <button type="button" onClick={() => setPick((v) => !v)} aria-haspopup="listbox" aria-expanded={pick}
          className="flex min-h-[46px] w-full items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 text-left text-sm font-semibold transition hover:border-white/20">
          <OLogo o={o} size={18} />
          <span className="min-w-0 flex-1 truncate">{o.symbol}<span className="ml-1 font-normal text-mut">· {o.chain}</span></span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" className="shrink-0 text-mut"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      ) : (
        <div className="flex min-h-[46px] w-full items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 text-sm font-semibold">
          <OLogo o={o} size={18} /><span className="truncate">{o.symbol}<span className="ml-1 font-normal text-mut">· {o.chain}</span></span>
        </div>
      )}
    </div>
  );

  // ── COMPACT (embedded in the unified card): amount, receive, fee+time on one line, detail behind a
  //    toggle, one button, progress inline. Same state and actions as the full layout below.
  if (embedded) {
    const fmtIn = (v: bigint) => Number(formatUnits(v, origin.decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });
    const spend = bal !== null && bal > gasKeep ? bal - gasKeep : 0n;
    const recvAmt = q ? fmtUnits(q.out.amount, q.out.decimals)
      : loading && lastRate.current?.pair === pairKey && amountRaw > 0n ? `≈ ${fmtUnits(String(BigInt(Math.floor(Number(amountRaw) * lastRate.current.perIn))), lastRate.current.decimals)}` : null;
    const noWallet = !payer;
    const least = INKPAD_SITE && q?.minOut ? fmtUnits(q.minOut, q.out.decimals) : null;
    return (
      <div className="space-y-2.5">
        <AmountField value={amount} onChange={setAmount} label={`Amount of ${origin.symbol}`}
          token={<><TokenAvatar src={bridgeTokenLogo(origin)} symbol={origin.symbol} address={origin.currency} size={18} />{origin.symbol}</>}
          foot={<>
            {payer && bal !== null ? <span>Balance <b className="text-fg">{fmtIn(bal)}</b></span> : !payer ? <span>Connect to see your balance</span> : <span>Balance <b className="text-fg">-</b></span>}
            {payer && bal !== null && spend > 0n && <Presets onPct={(p) => setAmount(formatUnits(p >= 100 ? spend : (spend * BigInt(p)) / 100n, origin.decimals))} />}
          </>} />

        {/* Where it lands: the connected wallet on the destination, else an address (required). */}
        {!connectedTo && payer && (<>
          <div className="flex items-center gap-2">
            <input value={manualTo} onChange={(e) => setManualTo(e.target.value.trim())} spellCheck={false} autoCapitalize="none"
              placeholder={dest.vm === "svm" ? "Your Solana address" : `Your address on ${dest.chain} (0x…)`} aria-label={`Your address on ${dest.chain}`}
              className={clsx("input min-w-0 flex-1 font-mono text-xs", manual && !manualOk && "border-danger/60")} />
            <button type="button" className="tap shrink-0 text-[11px] text-acc hover:underline" onClick={() => openWalletSheet({ network: dest.vm === "svm" ? "solana" : "evm", view: "connect" })}>connect</button>
          </div>
          {manualBlocked && <p className="mt-1 text-[11px] text-danger">{manualBlocked}</p>}
        </>)}

        <ReceiveBox amount={recvAmt} symbol={dest.symbol} usd={q && q.out.usd !== null ? usd(q.out.usd) : null}
          state={noWallet ? { kind: "idle", text: "Connect a wallet for a quote" }
            : !recipient ? { kind: "idle", text: `Add your ${dest.chain} address` }
            : loading ? { kind: "loading", text: "Finding a route…" }
            : err ? { kind: "error", text: err, onRetry: () => setNonce((n) => n + 1) }
            : { kind: "idle", text: "Enter an amount" }}
          fee={q ? relayUsd ?? "included" : null} time={q ? `~${Math.max(1, Math.round(q.seconds))}s${least && least !== recvAmt ? ` · at least ${least}` : ""}` : null} via={q ? "Relay" : null}
          details={(q || amountRaw > 0n) && <>
            <DetailRow k="Arrives at" v={recipient ? <span className="font-mono">{shortAddr(recipient)} · {dest.chain}</span> : "-"} />
            {(q?.feeWaived || q?.routeFree) && <DetailRow k="Platform fee" v={q.routeFree ? BRIDGE_FEE_FREE_ROUTE_LABEL : BRIDGE_FEE_WAIVED_LABEL} />}
            {q && <DetailRow k="Network + routing" v={relayUsd ?? "included"} />}
            <DetailRow k="Custody" v="none - one deposit, Relay fills" />
          </>} />

        {q && <FeeWalletFree waived={q.feeWaived || q.routeFree} onSignedIn={() => setNonce((n) => n + 1)} />}
        {needSol && <ErrorLine text={`Your Solana wallet needs at least ${(Number(SOL_FEE_MIN) / 1e9).toFixed(3)} SOL for the network fee (it has ${(Number(solGas ?? 0n) / 1e9).toFixed(4)}).`} />}
        {fill && <p className="text-[11px] text-acc" role="status">{STATE_TEXT[fill]}</p>}
        <BridgeTxStatus id={activeId} onRetry={() => { setActiveId(null); setNonce((n) => n + 1); }} onDismiss={() => setActiveId(null)} />
        {sendErr && !busy && <ErrorLine text={sendErr} onDismiss={() => setSendErr("")} />}
        {lost && lost.verdict !== "fine" && !busy && <p id="relay-lost" className={clsx("ink-told", lost.verdict === "stop" && "ink-told-no")} role="note" data-ink-lost={lost.verdict}><Info size={14} aria-hidden className="mt-0.5 shrink-0" /><span>{lostLine(lost, (v) => usd(v))}</span></p>}

        {noWallet ? (
          <button type="button" className="btn-primary w-full" onClick={() => openWalletSheet({ network: origin.vm === "svm" ? "solana" : "evm", view: "connect" })}>
            Connect {origin.vm === "svm" ? NETWORK_META.solana.label : "EVM"} wallet
          </button>
        ) : (
          <button type="button" onClick={() => void bridge()} disabled={!q || !!busy || loading || !recipient || needSol || lost?.verdict === "stop"} aria-describedby={lost && lost.verdict !== "fine" ? "relay-lost" : undefined} className="btn-primary w-full">
            {busy ? <span className="flex items-center justify-center gap-2"><span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> {busy}</span>
              : !recipient ? `Add your ${dest.chain} address` : needSol ? "Add SOL for the network fee" : lost?.verdict === "stop" ? "This transfer is blocked" : sure ? lostPress(lost!, "Bridge") : q ? `Bridge to ${dest.chain}` : noFigure}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={embedded ? "space-y-3" : "glass space-y-3 p-4"}>
      {/* FROM · ⇅ · TO (Arc is always one side; ⇅ flips the direction). Hidden when the unified
          card drives the selection. */}
      {!embedded && <div className="relative" ref={pickRef}>
        <div className="flex items-end gap-2">
          {dir === "in" ? sideBox("From", other, true) : sideBox("From", arc, false)}
          <button type="button" aria-label="Swap direction" title="Swap direction" onClick={() => { setDir((d) => (d === "in" ? "out" : "in")); setAmount(""); }}
            className="mb-[3px] grid h-9 w-9 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.04] text-mut transition hover:border-acc/40 hover:text-acc">
            <ArrowUpDown size={15} />
          </button>
          {dir === "in" ? sideBox("To", arc, false) : sideBox("To", other, true)}
        </div>
        {pick && (
          <div role="listbox" aria-label="Chain and token" className="popover-panel absolute inset-x-0 top-full z-30 mt-1 max-h-[20rem] overflow-y-auto p-1.5">
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chain or token…"
              className="input mb-1.5 h-9 text-[13px]" aria-label="Search chain or token" />
            {filtered.map((o) => (
              <button key={originKey(o)} type="button" role="option" aria-selected={originKey(o) === originKey(other)}
                onClick={() => { setOther(o); setPick(false); setQuery(""); }}
                className={clsx("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/[0.05]", originKey(o) === originKey(other) && "bg-acc/[0.08]")}>
                <OLogo o={o} size={16} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-semibold text-white">{o.symbol}</span>
                  <span className="block truncate text-[11px] text-mut">on {o.chain}</span>
                </span>
                {originKey(o) === originKey(other) && <Check size={13} className="shrink-0 text-acc" />}
              </button>
            ))}
            {filtered.length === 0 && <p className="px-2 py-2 text-[12px] text-mut">No chain matches.</p>}
          </div>
        )}
      </div>}

      {/* AMOUNT (in the source token) */}
      <div>
        <div className="label mb-1">Send</div>
        <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3">
          <input inputMode="decimal" placeholder="0.0" value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))}
            className="h-[46px] flex-1 bg-transparent font-mono text-base outline-none" aria-label={`Amount of ${origin.symbol} to send`} />
          <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold text-mut"><OLogo o={origin} size={16} />{origin.symbol}</span>
        </div>
        <BridgeAmountPresets balance={payer ? bal : null} decimals={origin.decimals} symbol={origin.symbol} reserve={gasKeep} onAmount={setAmount} />
      </div>

      {/* RECIPIENT (the user's own wallet on the destination) */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="label">Receive on {dest.chain}</span>
          {!connectedTo && <button type="button" className="text-[11px] text-acc hover:underline" onClick={() => openWalletSheet({ network: dest.vm === "svm" ? "solana" : "evm", view: "connect" })}>connect wallet</button>}
        </div>
        {connectedTo ? (
          <div className="flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12px]">
            <OLogo o={dest} size={16} /><span className="font-mono text-fg">{shortAddr(connectedTo)}</span>
            <span className="text-mut">· {dest.symbol} on {dest.chain}</span>
          </div>
        ) : (<>
          <input value={manualTo} onChange={(e) => setManualTo(e.target.value.trim())} spellCheck={false} autoCapitalize="none"
            placeholder={dest.vm === "svm" ? "Your Solana address" : `Your wallet on ${dest.chain} (0x…)`} aria-label={`Your address on ${dest.chain}`}
            className={clsx("input font-mono text-xs", manual && !manualOk && "border-danger/60")} />
            {manualBlocked && <p className="mt-1 text-[11px] text-danger">{manualBlocked}</p>}
        </>)}
        <div className="mt-1 text-[11px] text-mut">
          {recipient ? <>Arrives as <b className="text-fg">{dest.symbol}</b> at <b className="text-fg">{shortAddr(recipient)}</b> on {dest.chain}.</>
            : <>Connect your {dest.chain} wallet or paste an address you control.</>}
        </div>
      </div>

      {/* QUOTE */}
      <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-[11px]">
        {!payer ? <span className="text-mut">{origin.vm === "evm" && hub.conns.evm
          ? <>{hub.conns.evm.name ?? "This wallet"} can&apos;t sign on {origin.chain}. Connect MetaMask, Rabby or another EVM wallet that supports {origin.chain}.</>
          : <>Connect {origin.vm === "svm" ? `a ${NETWORK_META.solana.label}` : `${/^[aeiou]/i.test(origin.chain) ? "an" : "a"} ${origin.chain}`} wallet to get a quote.</>}</span>
          : !recipient ? <span className="text-mut">Add your {dest.chain} address for a live quote.</span>
          : loading && lastRate.current?.pair === pairKey && amountRaw > 0n ? (
            <div className="flex items-center justify-between">
              <span className="text-mut">You receive (updating…)</span>
              <span className="font-mono font-bold text-fg/80">≈ {fmtUnits(String(BigInt(Math.floor(Number(amountRaw) * lastRate.current.perIn))), lastRate.current.decimals)} {dest.symbol}</span>
            </div>
          )
          : loading ? <span className="text-mut">Finding the best route…</span>
          : err ? (
            <span className="flex items-start gap-1.5 text-warn/90" role="alert">
              <Info size={13} className="mt-0.5 shrink-0" /> <span className="min-w-0 flex-1">{err}</span>
              <button type="button" onClick={() => setNonce((n) => n + 1)} className="shrink-0 font-semibold text-acc hover:underline">Retry</button>
            </span>
          )
          : q ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-mut">You receive</span>
                <span className="font-mono font-bold text-fg">{fmtUnits(q.out.amount, q.out.decimals)} {dest.symbol}{q.out.usd !== null && <span className="ml-1 font-normal text-mut">≈ {usd(q.out.usd)}</span>}</span>
              </div>
              {(q.feeWaived || q.routeFree) && <div className="flex items-center justify-between text-mut"><span>Platform fee</span><span className="text-fg">{q.routeFree ? BRIDGE_FEE_FREE_ROUTE_LABEL : BRIDGE_FEE_WAIVED_LABEL}</span></div>}
              <div className="flex items-center justify-between text-mut"><span>Network + routing</span><span className="text-fg">{relayUsd ?? "included"}</span></div>
              <div className="flex items-center justify-between text-mut"><span>Est. time</span><span className="text-fg">~{Math.max(1, Math.round(q.seconds))}s</span></div>
            </div>
          ) : <span className="text-mut">Enter an amount for a live route and fees.</span>}
        {fill && <p className="mt-1 text-acc">{STATE_TEXT[fill]}</p>}
      </div>

      {!embedded && cctpCheaper && (
        <p className="text-[11px] text-mut">USDC between {other.chain} and Arc is cheapest on the <a href={withBase("/bridge#arc")} className="text-acc hover:underline">Arc ⇄ tab</a> (CCTP).</p>
      )}

      {!payer ? (
        <button type="button" className="btn-primary w-full" onClick={() => openWalletSheet({ network: origin.vm === "svm" ? "solana" : "evm", view: "connect" })}>
          Connect {origin.vm === "svm" ? NETWORK_META.solana.label : "EVM"} wallet
        </button>
      ) : (<>
        {needSol && (
          <p className="rounded-lg border border-warn/30 bg-warn/[0.07] px-3 py-2 text-[12px] text-warn">
            Your Solana wallet needs a little SOL for the network fee (it has {(Number(solGas ?? 0n) / 1e9).toFixed(4)} SOL). Add at least {(Number(SOL_FEE_MIN) / 1e9).toFixed(3)} SOL, then bridge.
          </p>
        )}
        <button type="button" onClick={() => void bridge()} disabled={!q || !!busy || loading || !recipient || needSol} className="btn-primary w-full">
          {busy ? <span className="flex items-center justify-center gap-2"><span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> {busy}</span>
            : !recipient ? `Add your ${dest.chain} address` : needSol ? "Add SOL for the network fee" : q ? `Bridge ${origin.symbol} → ${dest.chain}` : noFigure}
        </button>
      </>)}

      <BridgeTxStatus id={activeId} onRetry={() => { setActiveId(null); setNonce((n) => n + 1); }} onDismiss={() => setActiveId(null)} />
      {sendErr && !busy && (
        <div className="flex items-start gap-2 rounded-lg border border-down/40 bg-down/[0.07] p-2.5 text-[11px]" role="alert">
          <span className="min-w-0 flex-1 text-fg">{sendErr}</span>
          <button type="button" onClick={() => setSendErr("")} className="text-mut hover:text-fg" aria-label="Dismiss">✕</button>
        </div>
      )}

      <p className="text-center text-[10px] leading-relaxed text-mut">Powered by Relay. One deposit, non-custodial.</p>
    </div>
  );
}
