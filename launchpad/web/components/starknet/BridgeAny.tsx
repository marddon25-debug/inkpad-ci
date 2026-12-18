"use client";
import { autoAccountNote } from "@/lib/starknet/autoAccount";
import { Check } from "@/components/icons";
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import Link from "next/link";
import { LiveMark } from "@/components/LiveMark";
import { feeWarning, fmtRaw, fmtReserve } from "@/lib/client/gasReserve";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { fmtUsd } from "@/lib/format";
import { etaText } from "@/lib/starknet/bridgeRank";
import { StarknetConnect } from "./StarknetConnect";
import { BridgeError } from "./BridgeError";
import { AMOUNT_CLS, FlipButton, NetPicker, Side, STARKNET_OPT } from "./NetPicker";
import { CostNote, FeeBreakdown } from "./FeeBreakdown";
import { TokenPicker } from "./TokenPicker";
import { CoinLogo, LogoImg } from "@/components/CoinLogo";
import { fmtN, fmtT, PROVIDER, rawToDec, useBridgeIn, type Route, type Tok } from "./bridgeInEngine";
import { payStage, STAGE_TEXT } from "@/lib/starknet/payCross";

/** The platform fee rate a route carries, from its own fee leg or breakdown label (never assumed). */
function routeFeePct(route: { legs: { kind: string; bps?: number }[]; breakdown?: { label: string }[] }): string {
  const leg = route.legs.find((l) => (l.kind === "fee" || l.kind === "snfee") && l.bps);
  if (leg?.bps) return `${leg.bps / 100}%`;
  const m = route.breakdown?.map((b) => /^Platform fee \(([\d.]+%)\)/.exec(b.label)).find(Boolean);
  return m ? m[1] : "platform";
}

export * from "./bridgeInEngine";

type Coin = { src?: string; address?: string; chain?: string };

/** The bridge in flight: what is moving, for how long, and the usual wait. */
function RunHeader({ route, amount, symbol, done, failed, from, to }: { route: Route; amount: string; symbol: string; done: boolean; failed: boolean; from?: Coin; to?: Coin }) {
  const [start] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (done || failed) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [done, failed]);
  const sec = Math.floor((now - start) / 1000);
  const clock = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  return (
    <div className="text-center">
      <p className="num flex flex-wrap items-center justify-center gap-x-1.5 font-display text-xl font-semibold">
        {from && <CoinLogo {...from} symbol={symbol} size={22} />}{amount} {symbol} → {to && <CoinLogo {...to} symbol={route.receiveSymbol} size={22} />}≈ {fmtN(Number(route.receive) / 10 ** route.receiveDecimals)} {route.receiveSymbol}
      </p>
      <p className="num mt-0.5 text-xs text-mut">{done ? `done in ${clock}` : failed ? "stopped" : `${clock} · usually ${fmtT(route.seconds)}`}</p>
    </div>
  );
}

/** `lockTo` (a token page's "Pay from another chain"): the token received is fixed, the route
 *  ends in it on Starknet (an arrival swap when the bridge lands USDC / STRK / ETH). */
export function BridgeAny({ onDone, onFlip, initialChain, lockTo, initialTokenSymbol, initialToken, strkReserve, compact = false }: { onDone?: () => void; onFlip?: (otherChain?: string) => void; initialChain?: string; lockTo?: Tok; initialTokenSymbol?: string; initialToken?: Tok; strkReserve?: bigint; /** the swap box's slim form: amount, you receive, one line (from · time · fee), Buy */ compact?: boolean }) {
  const { auto, opening, openAndBuy, brand, toast, evm, snAddr, conn, chainsQ, chains, fromKey, setFromKey, chain, fromTok, setFromTok, toTok, setToTok, amount, setAmount, refuel, setRefuel, refuelTouched, pasted, setPasted, routes, setRoutes, pick, setPick, err, setErr, loading, setLoading, run, setRun, seq, starknetTo, quoteTo, abort, pending, setPending, finishing, setFinishing, finish, solWallets, sol, connectSol, srcToks, snToks, route, needsSn, noSignerRoute, needsEvm, needsSol, owner, balQ, balRaw, reserveRaw, spendRaw, wantRaw, short, shortForGas, allGas, gasCoin, gasReserveRaw, gasShortNow, gasEmptyNow, gasSymbol, gasDecimals, step, go, chooseMoved } = useBridgeIn({ onDone, initialChain, lockTo, initialTokenSymbol, initialToken, strkReserve });
  // Compact (token page / Trade): the gas top-up follows the wallet's STRK (the engine: on under 1 STRK). The 2 STRK
  // reserve never switches it off: the reserve is bought INSIDE the arrival swap, which a wallet with no STRK can't
  // pay for (2026-12-08: a first buy from Solana stopped there). With STRK already in the wallet the top-up is off and
  // the reserve does the topping up, as before.
  if (run)
    return (
      <div className="mx-auto max-w-md space-y-4">
        <RunHeader route={run.route} amount={amount} symbol={fromTok?.symbol ?? ""} done={!!run.done} failed={!!run.error}
          from={{ src: fromTok?.logo, address: fromTok?.address, chain: chain?.key }} to={{ src: toTok?.logo, address: toTok?.address, chain: "STARKNET" }} />
        {/* A status until the last leg's receipt: never shown as a trade before it lands (owner rule). */}
        {!run.done && !run.error && !run.kept && <p className="text-center text-[11px] text-mut" role="status" data-pay-stage>{STAGE_TEXT[run.priceMoved ? "moved" : payStage(run.steps, run.route.legs, false)]}</p>}
        {/* Price protection (audit M2): the arrival swap would now give less than planned; the user decides. */}
        {run.priceMoved && (
          <div className="rounded-2xl border border-warn/40 bg-warn/[0.06] p-4 text-center" role="alert" data-price-moved>
            <p className="font-semibold text-fg">Price moved</p>
            <p className="mt-1 text-xs text-mut">
              While bridging, {run.priceMoved.buySymbol}&apos;s price moved: the swap now guarantees at least {fmtN(Number(run.priceMoved.minimum) / 10 ** run.priceMoved.decimals)} {run.priceMoved.buySymbol}, under the planned {fmtN(Number(run.priceMoved.planned) / 10 ** run.priceMoved.decimals)}{run.priceMoved.movedPct > 0 ? ` (${run.priceMoved.movedPct.toFixed(1)}% less)` : ""}. Your {run.priceMoved.sellSymbol} is in your Starknet wallet either way.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button type="button" className="btn-primary justify-center" onClick={() => chooseMoved(true)} data-moved-swap>Swap now</button>
              <button type="button" className="btn-ghost justify-center" onClick={() => chooseMoved(false)} data-moved-keep>Keep {run.priceMoved.sellSymbol}</button>
            </div>
          </div>
        )}
        {run.kept && <p className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 text-center text-xs text-mut" role="status" data-kept>Kept: your {run.kept} is in your Starknet wallet and nothing was swapped. Swap it any time on the Trade tab.</p>}
        {run.deposit && (
          <div className="rounded-2xl border border-acc/40 bg-acc/[0.06] p-4 text-center">
            <p className="text-xs text-mut">Send exactly</p>
            <p className="num font-display text-2xl font-bold">{run.deposit.amount} {run.deposit.symbol}</p>
            <p className="mt-1 text-xs text-mut">on {run.deposit.network}, from any wallet or exchange, to</p>
            <button type="button" className="mt-2 w-full break-all rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs hover:border-white/30" onClick={() => { navigator.clipboard?.writeText(run.deposit!.to); toast({ kind: "ok", text: "Address copied" }); }}>{run.deposit.to}</button>
          </div>
        )}
        <ol className="space-y-2.5">
          {run.steps.map((s, i) => (
            <li key={i} className="flex items-start gap-3 text-sm">
              <span className={clsx("grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-bold", s.state === "done" ? "bg-acc/20 text-acc" : s.state === "now" ? "animate-pulse bg-acc/20 text-acc" : s.state === "fail" ? "bg-danger/20 text-danger" : "bg-white/[0.06] text-mut")}>{s.state === "done" ? <Check size={14} /> : i + 1}</span>
              <span className="min-w-0 pt-1">
                <span className={clsx("block", s.state === "next" && "text-mut")}>{s.label}</span>
                {s.note && s.state === "now" && <span className="block text-[11px] text-mut">{s.note}</span>}
              </span>
            </li>
          ))}
        </ol>
        {run.done && (
          <div className="rounded-2xl border border-acc/30 bg-acc/[0.06] p-4 text-center">
            <p className="font-display text-lg font-semibold text-acc">Arrived</p>
            <p className="num mt-0.5 flex items-center justify-center gap-1.5 text-sm"><CoinLogo src={toTok?.logo} address={toTok?.address} symbol={run.route.receiveSymbol} chain="STARKNET" size={18} /> ≈ {fmtN(Number(run.route.receive) / 10 ** run.route.receiveDecimals)} {run.route.receiveSymbol} in your Starknet wallet</p>
          </div>
        )}
        {run.error && <p className="text-center text-xs text-danger">{run.error}</p>}
        {(run.done || run.error || run.kept) ? (
          <button type="button" className="btn-ghost w-full justify-center" onClick={() => { setRun(null); setAmount(""); }}>New bridge</button>
        ) : (
          <div className="space-y-1.5 text-center text-[11px] text-mut">
            <p>Keep this page open until the last step. If it closes, anything already sent still arrives in your Starknet wallet{run.route.legs.some((l) => l.kind === "avnu") ? ", as the in-between token (swap it on the Trade tab)" : ""}.</p>
            <button type="button" className="underline decoration-dotted hover:text-fg" onClick={() => { if (confirm("Stop here? Steps not started yet are skipped; anything already sent still arrives.")) { abort.current = true; chooseMoved(false); setRun(null); } }}>
              Stop after this step
            </button>
          </div>
        )}
      </div>
    );

  // the connect / Buy part, shared by both forms
  const action = (
    <>{needsSol ? (
        solWallets.length ? (
          <div className="flex flex-wrap justify-center gap-2">
            {solWallets.map((w) => (
              <button key={w.id} type="button" className="btn-ghost btn-sm flex items-center gap-2" onClick={async () => { try { await connectSol(w); } catch (e) { setErr((e as Error).message); } }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {w.icon && <img src={w.icon} alt="" className="h-4 w-4 rounded" />} Connect {w.name}
              </button>
            ))}
          </div>
        ) : <p className="text-center text-xs text-mut">Install a Solana wallet (Phantom, Solflare or Backpack) to bridge from Solana.</p>
      ) : needsEvm ? <ConnectWallet fullWidth /> : needsSn ? (
        <div className="space-y-2 text-center">
          <p className="text-[11px] text-mut">{noSignerRoute && !route?.legs.some((l) => l.kind === "cctpMint") ? `Receiving ${toTok?.symbol} needs a swap on Starknet, signed by a Starknet wallet (MetaMask can't sign there for new accounts). Connect Ready or Braavos, or open your STARKPad account with the wallet you pay from${lockTo ? "" : ", or receive USDC, USDT or ETH instead"}.` : route?.legs.some((l) => l.kind === "cctpMint") ? "This route finishes with a one-signature claim on Starknet: connect a Starknet wallet (Ready or Braavos), or pick another route above." : "This route ends with a swap on Starknet: connect a Starknet wallet, or pick another route above."}</p>
          <StarknetConnect />
        </div>
      ) : (
        <>
        {/* No Starknet wallet: Buy opens the payer's STARKPad account first (lib/starknet/autoAccount.ts) */}
        <button type="button" disabled={!route || short || gasEmptyNow || opening || (starknetTo ? route.quotedFor !== starknetTo : !auto)} onClick={!starknetTo && auto ? openAndBuy : go} className="w-full rounded-xl py-3 text-sm font-bold text-[var(--cta-ink)] transition enabled:hover:brightness-110 disabled:opacity-40" style={{ background: "linear-gradient(90deg,var(--cta-a),var(--cta-b))" }} data-auto-account={!starknetTo && auto ? auto : undefined}>
          {opening ? "Opening your STARKPad account: check your wallet…" : !starknetTo && !auto ? (route ? "Connect or paste a Starknet address to bridge" : "Enter an amount") : short ? (allGas ? `Leave some ${gasSymbol} for network fees` : `Not enough ${fromTok?.symbol}`) : gasEmptyNow ? `No ${gasSymbol} for network fees` : route ? (compact ? `Buy ${route.receiveSymbol}` : `Bridge ${amount} ${fromTok?.symbol ?? ""} → ${route.receiveSymbol}`) : "Enter an amount"}
        </button>
        {!starknetTo && auto && route && <p className="px-1 pt-1 text-center text-[11px] text-mut" data-auto-account-note>{autoAccountNote(auto, auto === "solana" ? sol?.wallet.name : undefined)}</p>}
        </>
      )}</>
  );
  if (compact)
    return (
      <div className="space-y-1" data-pay-cross-compact>
        <div className="rounded-2xl border border-white/[0.07] bg-white/[0.03] p-3">
          <div className="mb-1 flex justify-between text-[11px] text-mut">
            <span>You pay</span>
            {fromTok && owner && balRaw !== null && (
              <button type="button" className="hover:text-fg" onClick={() => spendRaw !== null && setAmount(rawToDec(spendRaw, fromTok.decimals))} data-testid="bridge-in-balance">
                Balance <span className="num">{fmtRaw(balRaw, fromTok.decimals)}</span> · <span className="text-acc">Max</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input className={AMOUNT_CLS} inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} aria-label="Amount to pay" />
            <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold">{fromTok && <CoinLogo src={fromTok.logo} address={fromTok.address} symbol={fromTok.symbol} chain={chain?.key} size={22} />}{fromTok?.symbol ?? ""}</span>
          </div>
        </div>
        <div className="rounded-2xl border border-white/[0.07] bg-white/[0.03] p-3">
          <div className="mb-1 text-[11px] text-mut">You receive</div>
          <div className="flex items-center gap-2">
            <div className={clsx(AMOUNT_CLS, "truncate", loading ? "animate-pulse text-white/40" : route ? "" : "text-white/25")} aria-live="polite">{loading && !route ? "…" : route ? fmtN(Number(route.receive) / 10 ** route.receiveDecimals) : "0"}</div>
            <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold"><CoinLogo src={toTok?.logo ?? lockTo?.logo} address={toTok?.address ?? lockTo?.address} symbol={toTok?.symbol ?? lockTo?.symbol ?? ""} size={22} /> {toTok?.symbol ?? lockTo?.symbol}</span>
          </div>
        </div>
        {/* the one line about the other chain: where from, how long, what it costs */}
        <p className="num flex flex-wrap items-center gap-x-1 px-1 pt-0.5 text-[11px] text-mut" data-pay-cross-line>
          {chain && <LogoImg chain={chain.key} src={chain.logo} size={12} />}From {chain?.name ?? "…"}{route ? ` · about ${fmtT(route.seconds)} · fee ${fmtUsd(route.feeUsd)}` : loading ? " · finding the fastest route…" : ""}
        </p>
        {(gasShortNow || shortForGas) && <p className="px-1 text-[11px] text-warn" role="status">{feeWarning(fmtReserve(gasReserveRaw, gasDecimals), gasSymbol)}</p>}
        {route && <CostNote inputUsd={route.inputUsd} lines={route.breakdown} className="px-1" />}
        {err && <BridgeError message={err} className="px-1 text-[11px] text-danger" />}
        {!snAddr && route && <input className="input mt-1 font-mono text-xs" placeholder="Starknet address to receive (or connect a wallet)" value={pasted} onChange={(e) => setPasted(e.target.value.trim())} />}
        <div className="pt-1.5">{action}</div>
      </div>
    );

  return (
    <div className="mx-auto max-w-md space-y-3">
      {pending.length > 0 && (
        <div className="rounded-xl border border-acc/40 bg-acc/[0.07] px-3 py-2 text-[11px]">
          <p className="font-semibold text-fg">{pending.length === 1 ? "A USDC transfer is waiting" : `${pending.length} USDC transfers are waiting`} to be claimed on Starknet</p>
          <p className="text-mut">Your USDC was sent with Circle CCTP; one Starknet signature mints it into your wallet. It can&apos;t go anywhere else.</p>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {pending.map((x) => (
              <button key={x.tx} type="button" disabled={!!finishing} onClick={() => finish(x)} className="btn-ghost btn-sm">
                {finishing === x.tx ? "Finishing…" : `Finish (${new Date(x.at).toLocaleDateString()})`}
              </button>
            ))}
          </div>
        </div>
      )}
      {/* Starknet is on the list too: picking it flips the bridge to "out of Starknet". */}
      <Side label="You send" net={<NetPicker count={chains.length} options={[...(lockTo ? [] : [STARKNET_OPT]), ...chains.map((c) => ({ key: c.key, name: c.name, logo: c.logo, chainId: c.chainId, note: c.kind === "deposit" ? "address" : undefined }))]} value={chain?.key ?? ""}
          onChange={(k) => (k === STARKNET_OPT.key ? onFlip?.(chain?.key) : (setFromKey(k), setFromTok(null)))} />}>
        <div className="flex items-center gap-2">
          <input className={AMOUNT_CLS} inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} aria-label="Amount to send" />
          <TokenPicker chain={chain?.key} list={srcToks.data?.tokens ?? []} value={fromTok} onChange={(t) => setFromTok(t as Tok)} quick={["USDT", "USDC", "ETH", "BNB", "WBTC"]} search={chain ? (q) => fetch(withBase(`/api/starknet/route?tokens=${chain.key}&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => j.tokens as Tok[]) : undefined} />
        </div>
        <div className="mt-1 flex justify-between text-[11px] text-mut">
          <span>{fromTok && Number(amount) > 0 && fromTok.priceUsd > 0 ? fmtUsd(Number(amount) * fromTok.priceUsd) : ""}</span>
          {fromTok && owner && chain?.kind !== "deposit" && (balRaw !== null ? (
            <button type="button" className="hover:text-fg" data-testid="bridge-in-balance" title={reserveRaw > 0n ? `Keeps ${rawToDec(reserveRaw, fromTok.decimals)} ${fromTok.symbol} for network fees` : undefined}
              onClick={() => spendRaw !== null && setAmount(rawToDec(spendRaw, fromTok.decimals))}>
              Balance <span className="num" data-testid="bridge-in-balance-value">{fmtRaw(balRaw, fromTok.decimals)}</span><LiveMark refreshing={balQ.refreshing} stale={balQ.stale} error={balQ.error} /> · <span className="text-acc">Max</span>
            </button>
          ) : <span>{balQ.error ? <span className="text-warn">Balance unavailable - retrying…</span> : "Reading balance…"}</span>)}
        </div>
        {fromTok && balRaw !== null && gasCoin && reserveRaw > 0n && !short && (
          <p className="mt-0.5 text-right text-[11px] text-mut" data-testid="bridge-in-reserve">Max leaves ~{fmtReserve(reserveRaw, gasDecimals)} {gasSymbol} for fees</p>
        )}
        {(gasShortNow || shortForGas) && (
          <p className="mt-0.5 text-right text-[11px] text-warn" role="status">{feeWarning(fmtReserve(gasReserveRaw, gasDecimals), gasSymbol)}{gasShortNow ? <> · <Link href="/bridge" className="underline hover:text-fg">top up {gasSymbol}</Link></> : null}</p>
        )}
      </Side>

      {onFlip && <FlipButton onClick={() => onFlip(chain?.key)} />}

      {/* Picking another network here means sending FROM Starknet to it: flip. */}
      <Side label="You receive" net={<NetPicker count={chains.length} options={[STARKNET_OPT, ...(lockTo ? [] : chains).filter((c) => c.lsNetwork).map((c) => ({ key: c.key, name: c.name, logo: c.logo, chainId: c.chainId }))]} value={STARKNET_OPT.key}
          onChange={(k) => k !== STARKNET_OPT.key && onFlip?.(k)} />}>
        <div className="flex items-center gap-2">
          <div className={clsx(AMOUNT_CLS, "truncate", loading ? "animate-pulse text-white/40" : route ? "" : "text-white/25")} aria-live="polite">{loading ? "…" : route ? fmtN(Number(route.receive) / 10 ** route.receiveDecimals) : "0"}</div>
          {lockTo ? (
            <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.06] py-1.5 pl-1.5 pr-3 text-sm font-semibold" data-pay-locked><CoinLogo src={toTok?.logo ?? lockTo.logo} address={toTok?.address ?? lockTo.address} symbol={toTok?.symbol ?? lockTo.symbol} size={24} /> {toTok?.symbol ?? lockTo.symbol}</span>
          ) : (
            <TokenPicker list={snToks.data?.tokens ?? []} value={toTok} onChange={(t) => setToTok(t as Tok)} quick={["STRK", "USDC", "ETH", "USDT", "WBTC"]} search={(q) => fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => j.tokens as Tok[])} />
          )}
        </div>
        <div className="mt-1 flex justify-between text-[11px] text-mut">
          <span>{route && route.outputUsd > 0 ? fmtUsd(route.outputUsd) : loading ? "Finding the cheapest route…" : ""}</span>
          {route && <span>{fmtT(route.seconds)}</span>}
        </div>
        {route && !loading && <p className="num mt-1 text-xs font-semibold" data-testid="bridge-eta">You receive {fmtN(Number(route.receive) / 10 ** route.receiveDecimals)} {route.receiveSymbol} in {etaText(route.seconds)}</p>}
        {!snAddr && <input className="input mt-2 font-mono text-xs" placeholder="Starknet address to receive (or connect a wallet)" value={pasted} onChange={(e) => setPasted(e.target.value.trim())} />}
      </Side>

      <label className="flex items-center justify-between rounded-xl border border-white/[0.07] px-3 py-2 text-xs">
        <span>Add gas on arrival (~$0.50 as STRK){starknetTo && !refuel && !refuelTouched.current ? " - off: that wallet already has STRK" : ""}</span>
        <input type="checkbox" checked={refuel} onChange={(e) => { refuelTouched.current = true; setRefuel(e.target.checked); }} className="accent-acc" />
      </label>

      {routes && routes.length > 0 && (
        <div className="space-y-1.5" role="radiogroup" aria-label="Routes">
          {routes.map((r, i) => (
            <button key={r.id} type="button" role="radio" aria-checked={pick === i} onClick={() => setPick(i)}
              className={clsx("w-full rounded-xl border px-3 py-2 text-left transition", pick === i ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.07] hover:border-white/20")}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="num flex items-center gap-1.5 text-sm font-bold"><CoinLogo src={toTok?.logo} address={toTok?.address} symbol={r.receiveSymbol} size={16} /> {fmtN(Number(r.receive) / 10 ** r.receiveDecimals)} {r.receiveSymbol}</span>
                <span className="flex gap-1">{r.tags.map((t) => <span key={t} className="rounded-full bg-acc/15 px-1.5 py-0.5 text-[10px] font-semibold text-acc">{t}</span>)}</span>
              </div>
              <div className="mt-0.5 flex justify-between text-[11px] text-mut">
                <span>{r.legs.filter((l) => l.kind !== "fee" && l.kind !== "snfee").map((l) => (l.kind === "src" ? (l.fromChainId === l.toChainId ? `Swap → ${l.toSymbol} (${PROVIDER[l.provider]})` : `Hop → ${chains.find((c) => c.chainId === l.toChainId)?.name ?? "hub"} (${PROVIDER[l.provider]})`) : l.kind === "layerswap" ? "Bridge" : l.kind === "cctp" ? `Circle CCTP${l.mode === "standard" ? " (no fee)" : ""}` : l.kind === "cctpMint" ? "Mint" : `Swap → ${l.buySymbol} (AVNU)`)).join(" → ")}</span>
                <span className="num">{r.feeUsd > 0 ? `fee ${fmtUsd(r.feeUsd)} · ` : ""}{fmtT(r.seconds)}</span>
              </div>
            </button>
          ))}
        </div>
      )}
      {route?.breakdown && <FeeBreakdown lines={route.breakdown} inputUsd={route.inputUsd} outputUsd={route.outputUsd} receiveText={`${fmtN(Number(route.receive) / 10 ** route.receiveDecimals)} ${route.receiveSymbol}`} />}
      {route && <CostNote inputUsd={route.inputUsd} lines={route.breakdown} className="text-center" />}
      {err && <BridgeError message={err} className="text-center text-xs text-danger" />}

      {action}
      {route && <p className="text-center text-[11px] text-mut">{route.signatures} {route.signatures === 1 ? "signature" : "signatures"} · via {[...new Set(route.legs.filter((l) => l.kind !== "fee" && l.kind !== "snfee").filter((l) => l.kind !== "cctpMint").map((l) => (l.kind === "src" ? PROVIDER[l.provider] : l.kind === "layerswap" ? "Layerswap" : l.kind === "cctp" ? "Circle CCTP" : "AVNU")))].join(" + ")}{(route.legs.some((l) => l.kind === "fee" || l.kind === "snfee") || !!route.breakdown?.some((b) => /^Platform fee/.test(b.label))) && ` · includes ${brand}'s ${routeFeePct(route)} fee`}</p>}
    </div>
  );
}
