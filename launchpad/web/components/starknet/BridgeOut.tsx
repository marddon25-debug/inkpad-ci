"use client";
import { Check, ExternalLink } from "@/components/icons";
import clsx from "clsx";
import { useState } from "react";
import type { Hex } from "viem";
import { useAccount } from "wagmi";
import { getAccount, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { CCTP_V2, messageTransmitterV2Abi } from "@/lib/cctp";
import { useToast } from "@/components/Toast";
import { WalletButton } from "@/components/wallet/WalletButton";
import { walletError } from "@/lib/client/walletError";
import { LiveMark } from "@/components/LiveMark";
import { feeWarning, fmtRaw, fmtReserve } from "@/lib/client/gasReserve";
import { withBase } from "@/lib/basePath";
import { fmtUsd } from "@/lib/format";
import { StarknetConnect } from "./StarknetConnect";
import { TokenPicker, type PickTok } from "./TokenPicker";
import { AMOUNT_CLS, FlipButton, NetPicker, Side, STARKNET_OPT } from "./NetPicker";
import { CostNote, FeeBreakdown } from "./FeeBreakdown";
import { BridgeSecondLeg } from "./BridgeSecondLeg";
import { BridgeError } from "./BridgeError";
import { ADDRESS_HINT, FAILED, QUICK, fmt, fmtT, useBridgeOut, type OutTok } from "./bridgeOutEngine";
export * from "./bridgeOutEngine";

type OutJob = NonNullable<ReturnType<typeof useBridgeOut>["job"]>;

/** A send out of Starknet, step by step to delivery (the Bridge tab and a token page's sell to
 *  another chain). */
export function OutJobView({ job, onReset, again = false }: { job: OutJob; onReset: () => void; again?: boolean }) {
  const order = ["user_transfer_pending", "ls_transfer_pending", "completed"];
  const at = order.indexOf(job.status);
  const [swapped, setSwapped] = useState(false);
  const sec = job.second;
  return (
    <div className="mx-auto max-w-md space-y-4 py-2" aria-live="polite">
      <p className="text-center text-sm">≈ <span className="num font-bold">{fmt(job.receive)} {job.symbol}</span> to {job.network}{sec ? ` (as ${sec.fromSymbol}, then a swap there)` : ""}</p>
      {job.tx === "reverted" && <p className="text-center text-xs text-danger">The Starknet transaction reverted{job.reason ? ` (${job.reason.slice(0, 140)})` : ""}. Nothing was sent - only gas was spent. Try again.</p>}
      <ol className="space-y-2.5">
        {["Sent from Starknet", /Circle CCTP/.test(job.provider ?? "") ? "Circle attests and delivers" : "Bridging", sec ? `${sec.fromSymbol} delivered on ${job.network}` : `Delivered on ${job.network}`].map((label, i) => {
          const state = job.tx === "reverted" ? (i === 0 ? "fail" : "next") : FAILED.has(job.status) ? (i === 0 ? "done" : "fail") : job.status === "completed" || at > i || (i === 0 && job.tx === "succeeded") ? "done" : at === i || (at < 0 && i === 1) ? "now" : "next";
          return (
            <li key={label} className="flex items-center gap-3 text-sm">
              <span className={clsx("grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-bold", state === "done" ? "bg-acc/20 text-acc" : state === "now" ? "animate-pulse bg-acc/20 text-acc" : state === "fail" ? "bg-danger/20 text-danger" : "bg-white/[0.06] text-mut")}>{state === "done" ? <Check size={14} /> : i + 1}</span>
              <span className={state === "next" ? "text-mut" : ""}>{label}</span>
            </li>
          );
        })}
      </ol>
      {FAILED.has(job.status) && <p className="text-center text-xs text-danger">The bridge {job.status}{job.fail ? `: ${job.fail}` : ""}.{job.provider === "Circle CCTP" ? "" : " Funds that didn't cross are returned by Layerswap."}</p>}
      {job.status === "mint_needed" && job.mint && <SelfMint mint={job.mint} note={job.fail} />}
      {job.status === "mint_needed" && !job.mint && job.fail && <p className="text-center text-xs text-warn">{job.fail}</p>}
      {sec && job.status === "completed" && job.destAddress && <BridgeSecondLeg second={sec} destAddress={job.destAddress} onDone={() => setSwapped(true)} />}
      <div className="flex flex-wrap justify-center gap-3 text-[11px]">
        <a href={`https://voyager.online/tx/${job.hash}`} target="_blank" rel="noreferrer" className="text-acc hover:underline">Starknet tx<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>
        {job.txs.filter((t) => t.url && t.type !== "swap_input").map((t) => <a key={t.url} href={t.url} target="_blank" rel="noreferrer" className="text-acc hover:underline">{t.type.replace(/_/g, " ")} tx<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>)}
      </div>
      <button type="button" className="btn-ghost w-full justify-center" onClick={onReset}>
        {(job.status === "completed" && (!sec || swapped)) || FAILED.has(job.status) || job.tx === "reverted" ? (again ? "Bridge again" : "Done") : again ? "New bridge (this one keeps going)" : "Close (this one keeps going)"}
      </button>
    </div>
  );
}

/** Circle refused to deliver a CCTP transfer: the receiver (or anyone) submits Circle's attested message on the
 *  destination. It can only ever mint to the recipient sealed in the message; the row turns "Delivered" once the
 *  server reads the nonce as used on that chain. */
function SelfMint({ mint, note }: { mint: NonNullable<OutJob["mint"]>; note?: string }) {
  const evm = useAccount();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [hash, setHash] = useState("");
  async function go() {
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== mint.chainId) await switchChain(wagmiConfig, { chainId: mint.chainId });
      const h = await writeContract(wagmiConfig, { chainId: mint.chainId, address: CCTP_V2.messageTransmitter, abi: messageTransmitterV2Abi, functionName: "receiveMessage", args: [mint.message as Hex, mint.attestation as Hex] });
      setHash(h);
      const r = await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: mint.chainId });
      toast(r.status === "success" ? { kind: "ok", text: `Minted on ${mint.chain}` } : { kind: "err", text: "The mint reverted - it may already be minted" });
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 rounded-xl border border-warn/30 bg-warn/[0.06] p-3 text-center text-xs" data-self-mint>
      <p className="text-warn">{note}</p>
      {evm.address ? (
        <button type="button" disabled={busy || !!hash} onClick={() => void go()} className="btn btn-primary w-full justify-center disabled:opacity-50">
          {busy ? "Confirm in your wallet…" : hash ? "Mint sent - waiting for it to land" : `Mint my USDC on ${mint.chain}`}
        </button>
      ) : <WalletButton fullWidth />}
    </div>
  );
}

export function BridgeOut({ onDone, onFlip, initialNet, initialToken, initialAmount, initialDest }: { onDone?: () => void; onFlip?: (otherChain?: string) => void; initialNet?: string; initialToken?: string; initialAmount?: string; initialDest?: string }) {
  const { alts, suggest, brand, toast, evm, snAddr, conn, netsQ, snToks, nets, netName, setNetName, inQ, net, tok, setTok, destSym, setDestSym, destExtra, setDestExtra, amount, setAmount, dest, setDest, routes, setRoutes, pick, setPick, err, setErr, loading, setLoading, job, setJob, sending, setSending, seq, bump, setBump, balQ, balances, bal, balRaw, QUOTE_SENDER, req, route, isStrk, spendable, spendRaw, maxAmount, wantRaw, strkReserveRaw, gasNeedRaw, gasShortNow, strkLow, tooMuch, send } = useBridgeOut({ onDone, initialNet, initialToken, initialAmount, initialDest });
  if (job) return <OutJobView job={job} again onReset={() => { setJob(null); setAmount(""); }} />;

  const toPick = (t: { symbol: string; decimals: number; contract: string | null; logo: string; priceUsd: number; chained?: boolean }): PickTok => ({
    // A chained coin is picked by its address (symbols repeat across a chain's routers); listed ones by symbol.
    address: t.chained && t.contract ? t.contract : t.symbol, symbol: t.symbol, name: `${t.symbol} on ${net!.display}${t.chained ? ` · via ${net!.display} USDC, 2 signatures` : ""}`, decimals: t.decimals, logo: t.logo, priceUsd: t.priceUsd,
  });
  const destList: PickTok[] = (net?.tokens ?? []).map(toPick);
  const extra = destExtra && destExtra.net === net?.name ? destExtra.tok : null;
  const destTok = destList.find((t) => t.address === destSym) ?? (extra && extra.address === destSym ? extra : null);
  const searchDest = net && (net.searchable || (net.more ?? 0) > 0)
    ? (q: string) => fetch(withBase(`/api/starknet/bridge?outTokens=${encodeURIComponent(net.name)}&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => ((j.tokens ?? []) as OutTok[]).map(toPick))
    : undefined;
  return (
    <div className="mx-auto max-w-md space-y-3">
      <Side label="You send" net={<NetPicker count={inQ.data?.chains.length} options={[STARKNET_OPT, ...(inQ.data?.chains ?? []).map((c) => ({ key: c.key, name: c.name, logo: c.logo, chainId: c.chainId, note: c.kind === "deposit" ? "address" : undefined }))]} value={STARKNET_OPT.key}
          onChange={(k) => k !== STARKNET_OPT.key && onFlip?.(k)} />}>
        <div className="flex items-center gap-2">
          <input className={AMOUNT_CLS} inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} aria-label="Amount to send" />
          <TokenPicker list={snToks.data?.tokens ?? []} value={tok} onChange={setTok} quick={QUICK} balances={balances}
            search={(q) => fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => j.tokens as PickTok[])} />
        </div>
        <div className="mt-1 flex justify-between text-[11px] text-mut">
          <span>{route && route.inputUsd > 0 ? fmtUsd(route.inputUsd) : ""}</span>
          {conn && tok && (balRaw !== undefined ? (
            <button type="button" className="hover:text-fg" data-testid="bridge-out-balance" title={isStrk ? `Keeps ${fmtReserve(strkReserveRaw, 18)} STRK for network fees` : undefined}
              onClick={() => maxAmount && setAmount(maxAmount)}>
              Balance <span className="num" data-testid="bridge-out-balance-value">{fmtRaw(BigInt(balRaw), tok.decimals)}</span><LiveMark refreshing={balQ.refreshing} stale={balQ.stale} error={balQ.error} /> · <span className="text-acc">Max</span>
            </button>
          ) : <span>{balQ.error && !balQ.value ? <span className="text-warn">Balance unavailable - retrying…</span> : "Reading balance…"}</span>)}
        </div>
        {strkLow && <p className="mt-0.5 text-right text-[11px] text-warn" role="status">{feeWarning(fmtReserve(strkReserveRaw, 18), "STRK", true)}</p>}
        {conn && isStrk && balRaw !== undefined && !tooMuch && !strkLow && <p className="mt-0.5 text-right text-[11px] text-mut" data-testid="bridge-out-reserve">Max leaves ~{fmtReserve(strkReserveRaw, 18)} STRK for fees</p>}
        {gasShortNow && <p className="mt-0.5 text-right text-[11px] text-warn" role="status">{feeWarning(fmtReserve(gasNeedRaw, 18), "STRK", true)} · <button type="button" className="underline hover:text-fg" onClick={() => onFlip?.()}>bridge STRK in</button></p>}
      </Side>

      {onFlip && <FlipButton onClick={() => onFlip(net?.name)} />}

      <Side label="You receive" net={<NetPicker count={nets.length} options={[STARKNET_OPT, ...nets.map((n) => ({ key: n.name, name: n.display, logo: n.logo }))]} value={net?.name ?? ""}
          onChange={(k) => (k === STARKNET_OPT.key ? onFlip?.(net?.name) : setNetName(k))} />}>
        <div className="flex items-center gap-2">
          <div className={clsx(AMOUNT_CLS, "truncate", loading ? "animate-pulse text-white/40" : route ? "" : "text-white/25")} aria-live="polite">{loading ? "…" : route ? fmt(route.receive) : "0"}</div>
          <TokenPicker list={destList} value={destTok} search={searchDest} title={net?.more ? `${net.tokens.length} shown, search ${net.more} more by ticker or address` : undefined}
            onChange={(t) => { if (!destList.some((x) => x.address === t.address) && net) setDestExtra({ net: net.name, tok: t }); setDestSym(t.address); }} />
        </div>
        <div className="mt-1 flex justify-between text-[11px] text-mut">
          <span>{route && route.outputUsd > 0 ? fmtUsd(route.outputUsd) : loading ? "Finding the cheapest route…" : ""}</span>
          {route && <span>{route.minReceive !== undefined && route.minReceive < route.receive ? `min ${fmt(route.minReceive)} · ` : ""}{fmtT(route.seconds)}</span>}
        </div>
        <div className="mt-2 flex gap-2">
          <input className="input min-w-0 flex-1 font-mono text-xs" placeholder={`${net?.display ?? ""} address to receive (${ADDRESS_HINT[net?.type ?? ""] ?? "address"})`} value={dest} onChange={(e) => setDest(e.target.value.trim())} aria-label={`${net?.display ?? "Destination"} address to receive`} />
          {net?.type === "evm" && evm.address && dest !== evm.address && <button type="button" className="btn-ghost btn-sm shrink-0" onClick={() => setDest(evm.address!)}>My wallet</button>}
        </div>
      </Side>

      {routes && routes.length > 0 && (
        <div className="space-y-1.5" role="radiogroup" aria-label="Routes">
          {routes.map((r, i) => (
            <button key={r.id} type="button" role="radio" aria-checked={pick === i} onClick={() => setPick(i)}
              className={clsx("w-full rounded-xl border px-3 py-2 text-left transition", pick === i ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.07] hover:border-white/20")}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="num text-sm font-bold">{fmt(r.receive)} {r.receiveSymbol}</span>
                <span className="flex gap-1">{(r.tags ?? []).map((t) => <span key={t} className={clsx("rounded-full px-1.5 py-0.5 text-[10px] font-semibold", t === "Recommended" ? "bg-acc/15 text-acc" : "bg-white/[0.06] text-mut")}>{t}</span>)}</span>
              </div>
              <div className="mt-0.5 flex justify-between text-[11px] text-mut">
                <span>{r.via}{r.provider === "Circle CCTP" ? " · no gas needed there" : ""}</span>
                <span className="num">{r.feeUsd > 0 ? `fee ${fmtUsd(r.feeUsd)} · ` : ""}{fmtT(r.seconds)}</span>
              </div>
            </button>
          ))}
        </div>
      )}
      {route?.breakdown && <FeeBreakdown lines={route.breakdown} inputUsd={route.inputUsd} outputUsd={route.outputUsd} receiveText={`${fmt(route.receive)} ${route.receiveSymbol}`} />}
      {route && <CostNote inputUsd={route.inputUsd} lines={route.breakdown} className="text-center" />}
      {(err || suggest) && <BridgeError message={err} suggest={suggest} onSuggest={(x) => { setDestExtra(null); setDestSym(x); }} className={err ? "text-center text-xs text-danger" : "text-center text-xs text-mut"}
        alternatives={err ? alts : undefined} onAlternative={(a) => { setDestExtra(null); if (a.type !== net?.type) setDest(""); setNetName(a.network); setDestSym(a.destToken); }} />}

      {!conn ? <StarknetConnect /> : (
        <button type="button" disabled={!route || sending || tooMuch || !dest} onClick={send}
          className="w-full rounded-xl py-3 text-sm font-bold text-[var(--cta-ink)] transition enabled:hover:brightness-110 disabled:opacity-40" style={{ background: "linear-gradient(90deg,var(--cta-a),var(--cta-b))" }}>
          {sending ? "Confirm in your wallet…" : tooMuch ? `Not enough ${tok?.symbol}` : !dest ? `Add a ${net?.display ?? ""} address` : route ? `Send ${amount} ${tok?.symbol} to ${net?.display}` : "Enter an amount"}
        </button>
      )}
      {route?.swap && <p className="text-center text-[11px] text-mut">The swap keeps a 1% safety margin: any extra {route.swap.buySymbol} it returns stays in your Starknet wallet.</p>}
      {route?.signatures === 2 && route.note && <p className="rounded-lg border border-warn/30 bg-warn/[0.06] px-3 py-2 text-center text-[11px] text-warn" role="note" data-second-sign>{route.note}</p>}
      {route && <p className="text-center text-[11px] text-mut">{route.signatures === 2 ? "2 signatures" : "1 signature"} · via {route.via}{route.platformFee ? ` · includes ${brand}'s ${route.platformFee} fee` : ""}</p>}
    </div>
  );
}

