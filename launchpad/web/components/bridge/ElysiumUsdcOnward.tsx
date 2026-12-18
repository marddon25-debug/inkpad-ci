"use client";
// USDC out of Elysium and on to another chain in one flow, at no UniPad fee (rules: lib/bridge/elysiumOnward.ts).
// One button, then the wallet is asked in order: on Elysium the approval + the exit order; UniPad's reserve pays the same
// amount to the user's own address on HyperEVM within seconds; on HyperEVM the approval + Circle's burn, delivered on the
// chosen chain by Circle (its delivery fee comes out of the amount and is shown as Circle's). Every step is read back
// from the chains: "paid" only when HyperEVM says so, "arrived" only when Circle reports the delivery. The flow is
// saved in this browser, so a refresh resumes it; a payout that is never continued simply stays in the user's wallet on
// HyperEVM. Dark until NEXT_PUBLIC_ELYSIUM_USDC_ONWARD=1 (UnifiedBridge decides when to show it).
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { useAccount } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { TokenAvatar } from "@/components/TokenAvatar";
import { AmountField, Presets, ReceiveBox, DetailRow, ErrorLine } from "@/components/bridge/BridgeCompact";
import { ELYSIUM_ID, ELYSIUM_TOKENS } from "@/lib/bridge/elysium";
import { FAST_EXIT_PAIRS, FAST_EXIT_WINDOW_S, reserveCover } from "@/lib/bridge/fastExit";
import { ONWARD_HOP_CHAIN, ONWARD_MIN_HOP_GAS_WEI, onwardDone, onwardLine, onwardQuote, type OnwardFlow, type OnwardQuote } from "@/lib/bridge/elysiumOnward";
import { bridgeTokenLogo } from "@/lib/bridge/route";
import { fmtBridgeAmount } from "@/lib/bridge/txStatus";
import { forwardPhase, formatUsdc, parseUsdc, typicalSeconds, type FeeSchedule } from "@/lib/cctp";
import { burnUsdc, fetchFees, fetchStatus, laneById, loadTransfers, nativeBalance, newTransfer, saveTransfers, txUrl } from "@/lib/client/cctpBridge";
import { elysiumBalance } from "@/lib/client/elysiumBridge";
import { myOrders, openFastExit, orderAsset, orderStatus } from "@/lib/client/fastExit";
import { useFastExitStatus } from "@/lib/client/useFastExit";
import { bumpLiveTick, useLiveTick } from "@/lib/client/useLiveTick";
import { shortAddr } from "@/lib/format";

const KEY = "unipad.elysium.onward.v1";
const loadFlows = (): OnwardFlow[] => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
const saveFlows = (v: OnwardFlow[]) => { try { localStorage.setItem(KEY, JSON.stringify(v.slice(-20))); } catch { /* private mode: the flow still runs, it just won't survive a refresh */ } };
const msg = (e: unknown) => (e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "Failed";

export function ElysiumUsdcOnward({ toChainId, toName }: { toChainId: number; toName: string }) {
  const { address, isConnected } = useAccount();
  const pair = FAST_EXIT_PAIRS.USDC, t = ELYSIUM_TOKENS.USDC;
  const hop = laneById(ONWARD_HOP_CHAIN), dst = laneById(toChainId);
  const fx = useFastExitStatus();
  const tick = useLiveTick();
  const [amount, setAmount] = useState("");
  const [bal, setBal] = useState<bigint | null>(null);
  const [hopGas, setHopGas] = useState<bigint | null>(null);
  const [fees, setFees] = useState<FeeSchedule | null>(null);
  const [flow, setFlowState] = useState<OnwardFlow | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const flowRef = useRef<OnwardFlow | null>(null);

  const setFlow = useCallback((f: OnwardFlow | null) => {
    flowRef.current = f;
    setFlowState(f);
    if (f) saveFlows([...loadFlows().filter((x) => x.id !== f.id), f]);
  }, []);
  // pick up an unfinished flow of this wallet to this chain (a refresh, or the tab came back)
  useEffect(() => {
    if (!address) { flowRef.current = null; setFlowState(null); return; }
    const mine = loadFlows().filter((f) => f.owner.toLowerCase() === address.toLowerCase() && f.toChainId === toChainId && !onwardDone(f.step));
    // a flow that never got past signing step 1 left nothing on chain
    const started = mine.filter((f) => f.step !== "opening");
    const last = started.length ? started[started.length - 1] : null;
    flowRef.current = last; setFlowState(last);
  }, [address, toChainId]);

  const load = useCallback(async () => {
    if (!address) { setBal(null); setHopGas(null); return; }
    const [b, g] = await Promise.all([elysiumBalance("USDC", "l2", address).catch(() => null), nativeBalance(ONWARD_HOP_CHAIN, address).catch(() => null)]);
    setBal(b); setHopGas(g);
  }, [address]);
  useEffect(() => { void load(); }, [load, tick]);
  useEffect(() => {
    if (!hop || !dst) return;
    let dead = false;
    const read = () => fetchFees(hop.domain, dst.domain).then((f) => { if (!dead) setFees(f); }).catch(() => { if (!dead) setFees(null); });
    void read();
    const i = setInterval(read, 60_000);
    return () => { dead = true; clearInterval(i); };
  }, [hop, dst]);

  const amountRaw = parseUsdc(amount) ?? 0n;
  const over = bal !== null && amountRaw > bal;
  const cover = reserveCover(amountRaw, pair, fx.USDC);
  const quote: OnwardQuote | null = onwardQuote(amountRaw, fees);
  const gasOk = hopGas !== null && hopGas >= ONWARD_MIN_HOP_GAS_WEI;
  const usd = (v: bigint) => fmtBridgeAmount(formatUnits(v, 6), "USDC");
  const active = flow && !onwardDone(flow.step) ? flow : null;

  // ── step 2: Circle's burn on HyperEVM for exactly what step 1 paid ──
  const sendOn = useCallback(async (f: OnwardFlow) => {
    if (!address || !hop || !dst) return;
    setBusy(true); setErr("");
    try {
      const amt = BigInt(f.amount);
      // Circle's price at the moment of signing, not the one on screen a minute ago
      const q = onwardQuote(amt, await fetchFees(hop.domain, dst.domain, true));
      if (!q) throw new Error(`Circle isn't delivering to ${f.toName} right now. Your ${usd(amt)} USDC is in your wallet on HyperEVM; try again in a minute.`);
      setFlow({ ...f, step: "burning" });
      const out = await burnUsdc({
        src: hop, dst, amount: amt, recipient: address as Address, mode: q.mode, maxFee: q.maxFee, approval: "exact", forward: true,
        // UniPad takes no fee on this route (owner 2026-11-12: "bridge from elysium to other chains for zero fees")
        skipPlatformFee: true,
        onHash: (h: Hex) => setFlow({ ...flowRef.current!, step: "burning", burnTx: h }),
      });
      // the ordinary CCTP history tracks it too (it can finish a delivery Circle gives up on)
      saveTransfers([newTransfer(hop, dst, out.hash, amt, address as Address, q.mode, "submitted", true), ...loadTransfers().filter((x) => x.burnTx.toLowerCase() !== out.hash.toLowerCase())]);
      setFlow({ ...flowRef.current!, step: "delivering", burnTx: out.hash, received: q.receive.toString() });
      bumpLiveTick();
    } catch (e) {
      // nothing left HyperEVM unless a burn hash exists: with one, keep watching it; without, step 2 can be signed again
      const cur = flowRef.current;
      if (cur?.burnTx) setFlow({ ...cur, step: "delivering" }); else if (cur) setFlow({ ...cur, step: "paid" });
      setErr(msg(e));
    } finally { setBusy(false); }
  }, [address, hop, dst, setFlow]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── watch the chains for the step that is waiting on them ──
  useEffect(() => {
    if (!active || (active.step !== "waiting" && active.step !== "delivering")) return;
    let dead = false;
    const poll = async () => {
      const f = flowRef.current;
      if (dead || !f) return;
      try {
        if (f.step === "waiting") {
          const o = myOrders().find((x) => x.id === f.orderId && orderAsset(x) === "USDC");
          if (!o) return;
          const s = await orderStatus(o);
          if (dead) return;
          if (s.phase === "paid") { setFlow({ ...f, step: "paid" }); bumpLiveTick(); }
          else if (s.phase === "refunded") setFlow({ ...f, step: "refunded" });
        } else if (f.burnTx && hop) {
          const s = await fetchStatus(hop.domain, f.burnTx);
          if (dead) return;
          if (s.minted === true || forwardPhase(s.forwardState) === "delivered" || s.forwardTxHash) { setFlow({ ...f, step: "arrived" }); bumpLiveTick(); }
          else if (forwardPhase(s.forwardState) === "failed") setFlow({ ...f, note: `Circle reports it could not deliver this one. Your USDC is not lost: the burn can still be completed on ${f.toName} from the Arc bridge's history.` });
        }
      } catch { /* a read that didn't answer is asked again */ }
    };
    void poll();
    const i = setInterval(poll, active.step === "waiting" ? 3_000 : 6_000);
    return () => { dead = true; clearInterval(i); };
  }, [active?.id, active?.step, hop, setFlow]); // eslint-disable-line react-hooks/exhaustive-deps

  // step 1 landed while this page is open: ask for step 2 straight away, once
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (active?.step === "paid" && asked.current !== active.id && !busy) { asked.current = active.id; void sendOn(active); }
  }, [active?.id, active?.step, busy, sendOn]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── step 1: the zero-fee exit order, paid to the user's own address on HyperEVM ──
  async function start() {
    if (!address || !quote || cover.cover !== "instant" || !gasOk) return;
    setBusy(true); setErr("");
    const f: OnwardFlow = { id: `onward:${Date.now().toString(36)}`, at: Date.now(), owner: address, amount: amountRaw.toString(), toChainId, toName, step: "opening" };
    setFlow(f);
    try {
      const o = await openFastExit(amountRaw, address, (h) => setFlow({ ...f, openHash: h }), FAST_EXIT_WINDOW_S, "USDC");
      setFlow({ ...f, step: "waiting", orderId: o.id, openHash: o.openHash });
      setAmount(""); bumpLiveTick();
    } catch (e) {
      flowRef.current = null; setFlowState(null);
      saveFlows(loadFlows().filter((x) => x.id !== f.id)); // nothing was locked
      setErr(msg(e));
    } finally { setBusy(false); }
  }

  if (!hop || !dst) return null;
  const [lo, hi] = typicalSeconds(hop.domain, quote?.mode ?? "standard");
  const blocked = amountRaw <= 0n ? "Enter an amount" : over ? "Not enough USDC" : cover.cover !== "instant" ? "Not covered right now" : !quote ? "Not available right now" : !gasOk ? "HYPE needed on HyperEVM" : null;
  return (
    <div className="space-y-2.5">
      {!active && (
        <>
          <AmountField value={amount} onChange={setAmount} bad={over} label="Amount of USDC"
            token={<><TokenAvatar src={bridgeTokenLogo({ chainId: ELYSIUM_ID, symbol: "USDC", currency: t.l2 })} symbol="USDC" size={18} />USDC</>}
            foot={<>
              {isConnected && bal !== null ? <span>Balance <b className="text-fg">{usd(bal)}</b> on Elysium</span> : <span>Connect to see your balance</span>}
              {over && <span className="text-warn">more than you hold</span>}
              {isConnected && bal !== null && bal > 0n && <Presets onPct={(p) => setAmount(formatUnits(p >= 100 ? bal : (bal * BigInt(p)) / 100n, 6))} />}
            </>} />
          <p className="rounded-lg border border-acc/25 bg-acc/[0.06] px-2.5 py-2 text-[11px] text-fg">
            Elysium to {toName} in one go, with no UniPad fee. Step 1: UniPad&apos;s reserve pays your USDC to your own address on HyperEVM within seconds, exactly the amount you send. Step 2: Circle moves it to {toName} and delivers it there; Circle&apos;s delivery fee comes out of the amount{quote ? ` (${formatUsdc(quote.circleDelivery + quote.circleTransferFee)} USDC right now, Circle's price)` : ""}. Your wallet asks you on Elysium first, then on HyperEVM.
            {amountRaw > 0n && cover.cover !== "instant" && <b className="mt-1 block text-warn">UniPad&apos;s reserve can&apos;t pay this right now{cover.max > 0n ? `: it pays up to ${usd(cover.max)} USDC in seconds` : ""}. Lower the amount, or pick Instant above (Relay&apos;s own live cost).</b>}
            {amountRaw > 0n && cover.cover === "instant" && !quote && <b className="mt-1 block text-warn">{fees ? `Circle isn't delivering to ${toName} for this amount right now (its fee would take all of it).` : "Circle's price couldn't be read just now, so this route isn't offered until it can."}</b>}
            {isConnected && hopGas !== null && !gasOk && <b className="mt-1 block text-warn">Step 2 is signed on HyperEVM and needs a little HYPE there for gas (about 0.0001). This wallet has {Number(formatUnits(hopGas, 18)).toFixed(5)} HYPE on HyperEVM. Add some first; otherwise your USDC would wait on HyperEVM until you do.</b>}
          </p>
          <ReceiveBox amount={amountRaw > 0n && quote ? formatUsdc(quote.receive) : null} symbol="USDC"
            state={{ kind: "idle", text: "Enter an amount" }}
            fee={amountRaw > 0n && quote ? `UniPad 0 · Circle ${formatUsdc(quote.maxFee)} USDC (delivery on ${toName})` : null}
            time={amountRaw > 0n && quote ? `seconds, then about ${lo}-${hi} s` : null}
            via={amountRaw > 0n ? "UniPad reserve, then Circle CCTP" : null}
            details={amountRaw > 0n && quote && <>
              <DetailRow k="Route" v={`Elysium → HyperEVM (UniPad's zero-fee exit) → ${toName} (Circle CCTP, delivered by Circle)`} />
              <DetailRow k="Arrives at" v={address ? <span className="font-mono">{shortAddr(address)}</span> : "-"} />
              <DetailRow k="Circle's fee" v={`${formatUsdc(quote.circleTransferFee)} transfer + ${formatUsdc(quote.circleDelivery)} delivery (USDC)`} />
              <DetailRow k="Your gas" v="HYPE on Elysium (2 transactions) and on HyperEVM (2 transactions)" />
              <DetailRow k="Custody" v="none - an ownerless contract until HyperEVM, then your own wallet, then Circle's burn and mint" />
            </>} />
          {!isConnected ? <ConnectWallet fullWidth /> : (
            <button type="button" onClick={() => void start()} disabled={busy || !!blocked} className="btn-primary w-full">
              {busy ? "Working…" : blocked ?? `Send to ${toName}: receive ${quote ? formatUsdc(quote.receive) : "-"} USDC`}
            </button>
          )}
        </>
      )}

      {flow && (
        <div className="space-y-1.5 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 py-2 text-[11px]" role="status">
          <div className="text-fg"><b>{usd(BigInt(flow.amount))} USDC</b> · {onwardLine(flow)}{flow.step === "arrived" && flow.received ? ` You received ${formatUsdc(BigInt(flow.received))} USDC (Circle's fee taken, none by UniPad).` : ""}</div>
          {flow.note && <p className="text-warn">{flow.note}</p>}
          {flow.burnTx && <a className="text-mut underline" href={txUrl(hop, flow.burnTx)} target="_blank" rel="noreferrer">Step 2 on HyperEVM</a>}
          {flow.step === "paid" && !busy && (
            <button type="button" onClick={() => void sendOn(flow)} className="btn-primary btn-sm">Send {usd(BigInt(flow.amount))} USDC on to {flow.toName}</button>
          )}
          {onwardDone(flow.step) && <button type="button" onClick={() => { flowRef.current = null; setFlowState(null); }} className="tap ml-2 text-mut hover:text-fg">Start another</button>}
        </div>
      )}
      {busy && <p className="text-[11px] text-mut" role="status">Confirm in your wallet…</p>}
      {err && !busy && <ErrorLine text={err} onDismiss={() => setErr("")} />}
    </div>
  );
}
