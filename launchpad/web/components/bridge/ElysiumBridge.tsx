"use client";
// Elysium's canonical bridge in the unified card: HyperEVM -> Elysium (deposit, minutes) or Elysium ->
// HyperEVM (withdrawal, then a claim after the rollup's challenge period, read live and stated before signing).
// Compact layout shared with the other engines (components/bridge/BridgeCompact.tsx); the calls are in
// lib/client/elysiumBridge.ts, the rules in lib/bridge/elysium.ts. Withdrawals waiting for their claim
// are listed under the button with a Claim action once the chain allows it.
// Free fast exit (lib/bridge/fastExit.ts, owner 2026-11-12 "build me the bridge from elysium to other chains for zero fees"):
// HYPE or USDC out of Elysium is locked as an order there and paid on HyperEVM, exactly the amount sent, by UniPad's own
// reserve within seconds when it covers the order (the page says so from the reserve's live numbers, and says so when
// it doesn't), or for HYPE up to 10 by a HyperEVM -> Elysium deposit on its way in. Shown only once the server reads
// the pair's contracts on chain (lib/client/useFastExit.ts).
import { useCallback, useEffect, useState } from "react";
import { formatUnits, parseUnits, type Hex } from "viem";
import { useAccount } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { TokenAvatar } from "@/components/TokenAvatar";
import { BridgeTxStatus } from "@/components/BridgeTxStatus";
import { AmountField, Presets, ReceiveBox, DetailRow, ErrorLine } from "@/components/bridge/BridgeCompact";
import { recordBridge, setBridgeState, updateBridge, useBridgeHistory } from "@/lib/client/bridgeHistory";
import { BridgeTxError } from "@/lib/client/bridgeTx";
import { elysiumBalance, elysiumClaim, elysiumDeposit, elysiumDepositFee, elysiumWithdraw } from "@/lib/client/elysiumBridge";
import { DEPOSIT_ETA_S, ELYSIUM_ID, ELYSIUM_TOKENS, HYPEREVM_ID, exitDelayText, exitEtaS, type ElysiumSymbol } from "@/lib/bridge/elysium";
import { useElysiumExitDelay } from "@/lib/client/elysiumExitDelay";
import { bridgeTokenLogo } from "@/lib/bridge/route";
import { fmtBridgeAmount, fmtEta } from "@/lib/bridge/txStatus";
import { useLiveTick, bumpLiveTick } from "@/lib/client/useLiveTick";
import { shortAddr, timeAgo } from "@/lib/format";
import { FAST_EXIT_PAIRS, FAST_EXIT_WINDOWS_S, FAST_EXIT_WINDOW_S, reserveCover, type FillPlan } from "@/lib/bridge/fastExit";
import { useFastExitStatus } from "@/lib/client/useFastExit";
import { depositWithFills, fillCost, openFastExit, planDepositFill } from "@/lib/client/fastExit";
import { FastExitOrders } from "@/components/bridge/FastExitOrders";

export function ElysiumBridge({ dir, symbol }: { dir: "in" | "out"; symbol: ElysiumSymbol }) {
  const { address, isConnected } = useAccount();
  const t = ELYSIUM_TOKENS[symbol];
  const srcChain = dir === "in" ? HYPEREVM_ID : ELYSIUM_ID;
  const [amount, setAmount] = useState("");
  const [bal, setBal] = useState<bigint | null>(null);
  const [hypeFee, setHypeFee] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [sendErr, setSendErr] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const tick = useLiveTick();
  const history = useBridgeHistory();
  // out: "match" = the free fast exit (an order UniPad's reserve pays on HyperEVM), "slow" = Elysium's own withdrawal.
  // Offered only while a reserve is running for this asset: without one nobody is there to pay the order, and the page
  // never opens a wait it can't stand behind. (A deposit paying orders on its way in is off: the reserve pays them
  // within seconds, so a depositor's payout would race it and revert.)
  const fx = useFastExitStatus();
  const pair = FAST_EXIT_PAIRS[symbol];
  const fastOn = dir === "out" && fx[symbol].live && !!fx[symbol].reserve;
  // the native exit's wait, read from the rollup at runtime ("-" while unread)
  const exitDelay = useElysiumExitDelay(dir === "out");
  const exitWait = exitDelayText(exitDelay);
  const [route, setRoute] = useState<"match" | "slow">("match");
  const [waitS, setWaitS] = useState<number>(FAST_EXIT_WINDOW_S);
  const waitLabel = waitS >= 3600 ? `${waitS / 3600} hour` : `${waitS / 60} min`;
  const [plan, setPlan] = useState<FillPlan | null>(null);
  const [planGas, setPlanGas] = useState<bigint | null>(null);
  const [ordersTick, setOrdersTick] = useState(0);

  const amountRaw = (() => { try { return amount ? parseUnits(amount, t.decimals) : 0n; } catch { return 0n; } })();
  // HYPE pays its own gas on both chains: Max keeps a little back.
  const keep = symbol === "HYPE" ? 2n * 10n ** 15n : 0n;
  const spendable = bal !== null && bal > keep ? bal - keep : 0n;
  const over = bal !== null && amountRaw > bal;
  // What UniPad's reserve would do with this amount right now, from its own live numbers.
  const cover = reserveCover(amountRaw, pair, fx[symbol]);
  const matchOut = dir === "out" && fastOn && route === "match" && amountRaw > 0n && cover.cover !== "no";
  // An order the reserve pays only after Elysium's batch is posted needs a wait that outlasts it.
  const effWaitS = cover.cover === "soon" ? 3600 : waitS;
  const maxLabel = fmtBridgeAmount(formatUnits(cover.max, t.decimals), symbol);

  const load = useCallback(async () => {
    if (!address) { setBal(null); return; }
    setBal(await elysiumBalance(symbol, dir === "in" ? "l1" : "l2", address).catch(() => null));
  }, [address, symbol, dir]);
  useEffect(() => { void load(); }, [load, tick]);
  useEffect(() => {
    if (dir !== "in" || symbol !== "USDC" || !address) { setHypeFee(null); return; }
    let dead = false;
    elysiumDepositFee(symbol, address, amountRaw).then((f) => { if (!dead) setHypeFee(f); }).catch(() => { if (!dead) setHypeFee(null); });
    return () => { dead = true; };
  }, [dir, symbol, address, amountRaw]);
  // HYPE in: which waiting exits this deposit would pay out (re-planned right before signing, too)
  useEffect(() => {
    if (dir !== "in" || !fastOn || amountRaw <= 0n) { setPlan(null); setPlanGas(null); return; }
    let dead = false;
    const t = setTimeout(() => {
      planDepositFill(amountRaw).then(async (p) => {
        if (dead) return;
        setPlan(p);
        setPlanGas(p ? await fillCost(p.refs.length).catch(() => null) : null);
      }).catch(() => { if (!dead) setPlan(null); });
    }, 400);
    return () => { dead = true; clearTimeout(t); };
  }, [dir, fastOn, amountRaw, tick]);

  async function go() {
    if (!address || amountRaw <= 0n) return;
    setBusy(true); setSendErr(""); setStage("Confirm in your wallet…");
    const id = `elysium:${Date.now().toString(36)}`;
    const record = (h: string, extra: Record<string, unknown> = {}) => {
      recordBridge({ id, engine: "elysium", fromChain: dir === "in" ? "HyperEVM" : "Elysium", fromSymbol: symbol, toChain: dir === "in" ? "Elysium" : "HyperEVM", toSymbol: symbol,
        amount: fmtBridgeAmount(amount, symbol), status: "pending", srcChainId: srcChain, dstChainId: dir === "in" ? ELYSIUM_ID : HYPEREVM_ID, srcHash: h,
        tool: "Elysium bridge", etaS: dir === "in" ? DEPOSIT_ETA_S : exitEtaS(exitDelay) ?? undefined, ...extra });
      setBridgeState(id, "confirming", { phase: "source" });
      setActiveId(id);
    };
    try {
      if (dir === "in") {
        const before = await elysiumBalance(symbol, "l2", address).catch(() => 0n);
        const onHash = (h: Hex) => record(h, { ely: { kind: "deposit", symbol, to: address, arriveAt: String(before + amountRaw) } });
        // fresh plan at the moment of signing (orders fill or expire by the second); none -> the plain deposit
        const fresh = dir === "in" && fastOn ? await planDepositFill(amountRaw).catch(() => null) : null;
        if (fresh) await depositWithFills(amountRaw, fresh, address, onHash);
        else await elysiumDeposit(symbol, amountRaw, address, onHash);
        setBridgeState(id, "delivering", { phase: "delivery", note: fresh ? `On its way to Elysium. It also paid out ${fresh.refs.length} free exit${fresh.refs.length === 1 ? "" : "s"} on HyperEVM; you get the same HYPE.` : "On its way to Elysium (usually a few minutes)." });
      } else if (matchOut) {
        await openFastExit(amountRaw, address, undefined, effWaitS, symbol);
        setOrdersTick((x) => x + 1);
      } else {
        const { exit } = await elysiumWithdraw(symbol, amountRaw, address, (h) => record(h, { ely: { kind: "withdraw", symbol, to: address, exit: null } }));
        updateBridge(id, { ely: { kind: "withdraw", symbol, to: address, exit, claimable: false } });
        setBridgeState(id, "delivering", { phase: "delivery", note: `Withdrawal started. Claimable on HyperEVM in about ${exitWait} (the challenge period); come back and press Claim.` });
      }
      setAmount("");
      bumpLiveTick();
    } catch (e: any) {
      const m = e?.shortMessage ?? e?.message ?? "Failed";
      if (e instanceof BridgeTxError && e.hash) {
        if (e.kind === "reverted" || e.kind === "cancelled") setBridgeState(id, "failed", { note: m }); else updateBridge(id, { note: m });
      } else setSendErr(m);
    } finally { setBusy(false); setStage(""); }
  }

  // Withdrawals waiting for (or ready for) their claim on HyperEVM.
  const exits = history.filter((e) => e.engine === "elysium" && e.ely?.kind === "withdraw" && e.ely.exit && e.state !== "done" && e.state !== "failed");
  async function claim(id: string) {
    const e = history.find((x) => x.id === id);
    if (!e?.ely?.exit) return;
    setSendErr("");
    try {
      await elysiumClaim(e.ely.exit, (h) => updateBridge(id, { note: `Claim sent (${h.slice(0, 10)}…).` }));
      setBridgeState(id, "done", { note: "Claimed on HyperEVM." });
      bumpLiveTick();
    } catch (err: any) { setSendErr(err?.shortMessage ?? err?.message ?? "Claim failed"); }
  }

  const fee = dir === "in" ? (symbol === "HYPE" ? (plan && planGas !== null ? `network gas only (≤ ${fmtBridgeAmount(formatUnits(planGas, 18), "HYPE")} HYPE, unused part refunded)` : "network gas only") : hypeFee !== null ? `${fmtBridgeAmount(formatUnits(hypeFee, 18), "HYPE")} HYPE (refunded if unused)` : null) : "network gas only";
  return (
    <div className="space-y-2.5">
      <AmountField value={amount} onChange={setAmount} bad={over} label={`Amount of ${symbol}`}
        token={<><TokenAvatar src={bridgeTokenLogo({ chainId: srcChain, symbol, currency: dir === "in" ? t.l1 : t.l2 })} symbol={symbol} size={18} />{symbol}</>}
        foot={<>
          {isConnected && bal !== null ? <span>Balance <b className="text-fg">{fmtBridgeAmount(formatUnits(bal, t.decimals), symbol)}</b> on {dir === "in" ? "HyperEVM" : "Elysium"}</span> : <span>Connect to see your balance</span>}
          {over && <span className="text-warn">more than you hold</span>}
          {isConnected && spendable > 0n && <Presets onPct={(p) => setAmount(formatUnits(p >= 100 ? spendable : (spendable * BigInt(p)) / 100n, t.decimals))} />}
        </>} />

      {dir === "out" && fastOn && (
        <div className="grid grid-cols-2 gap-1.5 text-[11px]" role="radiogroup" aria-label="Free exit route">
          {([["match", "Free fast exit", cover.cover === "soon" ? "zero fee · paid in about 15 min" : "zero fee · paid in seconds"], ["slow", "Free withdrawal", `~${exitWait} + claim`]] as const).map(([v, t, d]) => (
            <button key={v} type="button" role="radio" aria-checked={route === v} onClick={() => setRoute(v)}
              className={"rounded-lg border px-2.5 py-1.5 text-left " + (route === v ? "border-acc/50 bg-acc/[0.08] text-fg" : "border-white/10 text-mut hover:text-fg")}>
              <span className="block font-semibold">{t}</span><span className="block text-[10px] text-mut">{d}</span>
            </button>
          ))}
        </div>
      )}
      {dir === "out" && fastOn && route === "match" && (
        <p className="rounded-lg border border-acc/25 bg-acc/[0.06] px-2.5 py-2 text-[11px] text-fg">
          {amountRaw <= 0n || cover.cover === "instant"
            ? <>Zero fee: you receive on HyperEVM exactly what you send. UniPad&apos;s reserve pays you within seconds{amountRaw <= 0n && cover.max > 0n ? ` (up to ${maxLabel} ${symbol} right now)` : ""}. Until then a contract holds your {symbol} and can only pay you or return it.</>
            : cover.cover === "soon"
              ? <>Zero fee: you receive on HyperEVM exactly what you send. For this size UniPad&apos;s reserve pays in about 15 minutes, once Elysium has posted your order to HyperEVM. Until then a contract holds your {symbol} and can only pay you or return it (after 1 hour at the latest).</>
              : <b className="text-warn">UniPad&apos;s reserve can&apos;t pay this right now{cover.max > 0n ? `: it covers up to ${maxLabel} ${symbol}. Lower the amount, or pick` : ". Pick"} Free withdrawal (~{exitWait}), or Instant above at Relay&apos;s own live cost.</b>}
          {(cover.cover === "instant" || amountRaw <= 0n) && (
            <span className="mt-1.5 flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="How long the order stays open">
              <span className="text-mut">Stays open up to</span>
              {FAST_EXIT_WINDOWS_S.map((w) => (
                <button key={w} type="button" role="radio" aria-checked={waitS === w} onClick={() => setWaitS(w)}
                  className={"tap rounded-md border px-2 py-0.5 " + (waitS === w ? "border-acc/50 bg-acc/[0.12] font-semibold text-fg" : "border-white/15 text-mut hover:text-fg")}>
                  {w >= 3600 ? `${w / 3600} hour` : `${w / 60} min`}
                </button>
              ))}
              <span className="text-mut">If it somehow isn&apos;t paid by then, it comes back to you on Elysium. It can&apos;t be cancelled earlier.</span>
            </span>
          )}
        </p>
      )}
      {dir === "out" && !matchOut && !(fastOn && route === "match") && (
        <p className="rounded-lg border border-warn/30 bg-warn/[0.07] px-2.5 py-2 text-[11px] text-warn">
          Leaving Elysium through its own bridge takes about {exitWait}: the rollup&apos;s challenge period. After that you claim it on HyperEVM here. For seconds instead, pick Instant above (that is Relay&apos;s own fee, quoted live above; UniPad adds nothing).
        </p>
      )}
      {dir === "in" && plan && (
        <p className="rounded-lg border border-acc/25 bg-acc/[0.06] px-2.5 py-2 text-[11px] text-fg">
          This deposit also pays out {plan.refs.length} {plan.refs.length === 1 ? "person" : "people"} leaving Elysium ({fmtBridgeAmount(formatUnits(plan.paid, 18), "HYPE")} HYPE) on HyperEVM, at zero fee. You receive the same {fmtBridgeAmount(amount, symbol)} HYPE on Elysium, just as fast.
        </p>
      )}

      <ReceiveBox amount={amountRaw > 0n ? fmtBridgeAmount(amount, symbol) : null} symbol={symbol}
        state={{ kind: "idle", text: "Enter an amount" }}
        fee={amountRaw > 0n ? fee : null} time={amountRaw > 0n ? (dir === "in" ? `${fmtEta(DEPOSIT_ETA_S)} to Elysium` : matchOut ? (cover.cover === "soon" ? "about 15 min" : `seconds (open ≤ ${waitLabel})`) : `~${exitWait} + claim`) : null}
        via={amountRaw > 0n ? (matchOut ? "UniPad reserve (zero fee)" : "Elysium's bridge") : null}
        details={amountRaw > 0n && <>
          <DetailRow k="Route" v={dir === "in" ? "HyperEVM → Elysium (Orbit canonical deposit)" : "Elysium → HyperEVM (Orbit withdrawal, then a claim)"} />
          <DetailRow k="Arrives at" v={address ? <span className="font-mono">{shortAddr(address)}</span> : "-"} />
          {dir === "in" && symbol === "USDC" && <DetailRow k="On Elysium" v="Elysium's bridged USDC (standard gateway)" />}
          <DetailRow k="Custody" v={matchOut || (dir === "in" && plan) ? "none - Elysium's bridge + UniPad's ownerless fast-exit contracts" : "none - Elysium's own bridge contracts"} />
        </>} />

      <BridgeTxStatus id={activeId} onDismiss={() => setActiveId(null)} />
      {busy && stage && <p className="text-[11px] text-mut" role="status">{stage}</p>}
      {sendErr && !busy && <ErrorLine text={sendErr} onDismiss={() => setSendErr("")} />}

      {!isConnected ? <ConnectWallet fullWidth /> : (
        <button type="button" onClick={() => void go()} disabled={busy || amountRaw <= 0n || over || (dir === "out" && fastOn && route === "match" && !matchOut)} className="btn-primary w-full">
          {busy ? "Working…" : over ? `Not enough ${symbol}` : amountRaw <= 0n ? "Enter an amount" : dir === "in" ? `Deposit to Elysium` : matchOut ? `Leave free: receive ${fmtBridgeAmount(amount, symbol)} ${symbol}` : fastOn && route === "match" ? "Not covered right now" : `Start withdrawal (~${exitWait})`}
        </button>
      )}

      {dir === "out" && fastOn && <FastExitOrders symbol={symbol} refresh={ordersTick} onWithdrawSlow={(w) => { setRoute("slow"); setAmount(formatUnits(w, t.decimals)); }} />}

      {exits.length > 0 && (
        <div className="space-y-1.5">
          <div className="label">Elysium withdrawals</div>
          {exits.map((e) => (
            <div key={e.id} className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 py-2 text-[11px]">
              <span className="min-w-0 flex-1 truncate text-fg">{e.amount} {e.fromSymbol} · {timeAgo(Math.floor(e.at / 1000))}</span>
              {e.ely?.claimable
                ? <button type="button" onClick={() => void claim(e.id)} className="tap shrink-0 rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">Claim on HyperEVM</button>
                : <span className="shrink-0 text-mut">claimable {e.etaS ? `~${new Date(e.at + e.etaS * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : "-"}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
