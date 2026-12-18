"use client";
// "Creator tools": one panel per STARKPad token for the wallet that is its creator ON CHAIN (lib/starknet/devActions.ts
// has the rules, app/api/starknet/dev the reads and the dry run). It shows which launch contract the token is on, the
// creator-side values the contract holds now, the actions that contract has (with a plain reason when one can't be used),
// and what the contract fixes for good. Each action: type the address, the dry run from this wallet shows the network
// fee, then ONE signature. The browser builds the call itself and sends only when the server dry-ran the same call.
// "Sent" is a status, never a result: the values change only after the receipt landed and the chain was read again.
// A sent action survives a reload (its hash is kept in this browser for 30 minutes) and resumes waiting for its receipt.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { fmtWei, shortAddr } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import {
  checkDevCalls, devActionCall, devPendingKey, devTarget, isCreator, parseDevPending,
  type DevAction, type DevActionId, type DevFact, type DevPending, type DevState,
} from "@/lib/starknet/devActions";
import type { SnCall } from "@/lib/starknet/encode";

interface DevView { state: DevState; label: string; actions: DevAction[]; facts: DevFact[] }
interface Plan { calls: SnCall[]; to: string; sim: { ok: boolean; revertReason: string; feeFri: string } }
type Step =
  | { k: "idle" }
  | { k: "checking" }
  | { k: "ready"; plan: Plan }
  | { k: "refused"; why: string }
  | { k: "signing"; plan: Plan }
  | { k: "sent"; hash: string }
  | { k: "landed"; hash: string }
  | { k: "reverted"; hash: string; why: string }
  | { k: "slow"; hash: string };

const addrLink = (a: string) => (a && !/^0x0*$/.test(a) ? <a href={voyager("contract", a)} target="_blank" rel="noreferrer" className="num hover:text-fg">{shortAddr(a)}</a> : <span>-</span>);

function readPending(token: string, account: string): DevPending | null {
  try { return parseDevPending(localStorage.getItem(devPendingKey(token, account)), Date.now()); } catch { return null; }
}
function writePending(token: string, account: string, p: DevPending | null) {
  try {
    if (p) localStorage.setItem(devPendingKey(token, account), JSON.stringify(p));
    else localStorage.removeItem(devPendingKey(token, account));
  } catch { /* private mode: the wait still runs in this tab */ }
}

export function DevPanel({ token, className }: { token: string; className?: string }) {
  const { conn, address } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  // what this wallet just did here, kept on screen after the chain says it is no longer the creator (a hand-on)
  const [done, setDone] = useState<{ hash: string; to: string; account: string } | null>(null);
  // only a connected wallet asks (the panel is the creator's alone); quiet: every 2 min, and right after an action
  // (fresh=1: the server reads the chain again instead of its 15 s copy)
  const q = usePoll<{ dev: DevView | null }>(address ? withBase(`/api/starknet/dev?token=${token}&account=${address}&r=${bump}${bump ? "&fresh=1" : ""}`) : null, { every: 120_000 });
  const v = q.data?.dev ?? null;
  const onLanded = useCallback((hash: string, action: DevActionId, to: string) => {
    if (action === "handOn" && address) setDone({ hash, to, account: address });
    // read again now, and once more shortly (a read right at the receipt can still see the block before it)
    setBump((b) => b + 1);
    setTimeout(() => setBump((b) => b + 1), 6_000);
  }, [address]);
  if (!address || !v || !isCreator(v.state, address)) {
    if (!done || !address || done.account !== address) return null;
    return (
      <p role="status" className={clsx("glass p-3 text-xs text-[#3ee08f]", className)}>
        Creator rights handed on to {shortAddr(done.to)}, confirmed on chain. <a href={voyager("tx", done.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a>
      </p>
    );
  }
  return <DevPanelBody key={`${token}:${address}`} token={token} account={address} conn={conn} v={v} onLanded={onLanded} className={className} />;
}

function DevPanelBody({ token, account, conn, v, onLanded, className }: { token: string; account: string; conn: ReturnType<typeof useStarknetWallet>["conn"]; v: DevView; onLanded: (hash: string, action: DevActionId, to: string) => void; className?: string }) {
  const l = v.state.launcher;
  const [open, setOpen] = useState<DevActionId | null>(null);
  const [input, setInput] = useState("");
  const [step, setStep] = useState<Step>({ k: "idle" });
  const target = useMemo(() => (open ? devTarget(v.state, open, input) : { to: "", why: "" }), [open, input, v.state]);
  const expected = useMemo(() => (open && target.to ? devActionCall(v.state, open, target.to) : null), [open, target.to, v.state]);
  const seq = useRef(0);

  // Wait for a sent action's receipt (also one found in storage after a reload). Values refresh only after it landed.
  // (the parent's callback through a ref: a new identity per render must not restart the resume below)
  const landedRef = useRef(onLanded);
  useEffect(() => { landedRef.current = onLanded; }, [onLanded]);
  const follow = useCallback(async (hash: string, action: DevActionId, to: string) => {
    setStep({ k: "sent", hash });
    const r = await waitStarknetTx(hash).catch(() => ({ state: "timeout" as const, reason: undefined }));
    if (r.state === "succeeded") { writePending(token, account, null); setStep({ k: "landed", hash }); setInput(""); landedRef.current(hash, action, to); }
    else if (r.state === "reverted") { writePending(token, account, null); setStep({ k: "reverted", hash, why: r.reason ?? "" }); }
    else setStep({ k: "slow", hash }); // kept in storage: a reload asks again
  }, [token, account]);

  // after a reload: a sent action still waiting resumes (once per token and wallet)
  useEffect(() => {
    const p = readPending(token, account);
    if (p) { setOpen(p.action); void follow(p.hash, p.action, p.to); }
  }, [token, account, follow]);

  // The dry run: once per valid address (debounced), from this wallet. The page's own call must match the server's.
  useEffect(() => {
    if (!open || !target.to || !expected) { setStep((s) => (s.k === "ready" || s.k === "refused" || s.k === "checking" ? { k: "idle" } : s)); return; }
    const my = ++seq.current;
    setStep((s) => (s.k === "sent" || s.k === "signing" ? s : { k: "checking" }));
    const t = setTimeout(async () => {
      try {
        const plan = await postJson<Plan>("/api/starknet/dev", { token, account, action: open, to: target.to });
        if (my !== seq.current) return;
        const bad = checkDevCalls(expected, plan.calls);
        if (bad) setStep({ k: "refused", why: bad });
        else if (!plan.sim.ok) setStep({ k: "refused", why: `The chain would refuse this now${plan.sim.revertReason ? `: ${plan.sim.revertReason.slice(0, 160)}` : "."} Nothing was sent.` });
        else setStep({ k: "ready", plan });
      } catch (e) {
        if (my === seq.current) setStep({ k: "refused", why: walletError(e) });
      }
    }, 400);
    return () => clearTimeout(t);
  }, [open, target.to, expected, token, account]);

  async function sign(plan: Plan) {
    if (!conn || !open || !expected || checkDevCalls(expected, plan.calls)) return;
    setStep({ k: "signing", plan });
    try {
      const hash = await executeStarknet(conn, [expected]);
      writePending(token, account, { hash, action: open, to: plan.to, at: Date.now() });
      await follow(hash, open, plan.to);
    } catch (e) {
      const m = walletError(e);
      setStep({ k: "refused", why: /reject|denied|cancel|abort/i.test(m) ? "Cancelled in your wallet. Nothing was sent." : m });
    }
  }

  const busy = step.k === "signing" || step.k === "sent";
  const fee = step.k === "ready" ? BigInt(step.plan.sim.feeFri || "0") : null;

  return (
    <section className={clsx("glass space-y-3 p-4 text-xs", className)} aria-label="Creator tools" data-testid="sn-dev-panel">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-bold text-acc">Creator tools</h3>
        <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10.5px] font-semibold text-mut">{v.label}</span>
      </div>
      <p className="text-[11px] text-mut">You are this token&apos;s creator on chain. Everything below is read from the launch contract.</p>

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        <dt className="text-mut">Creator wallet</dt><dd className="text-right">{addrLink(l.creator)}</dd>
        <dt className="text-mut">Creator share goes to</dt><dd className="text-right">{l.creatorCommunity ? <span className="font-semibold text-[#3ee08f]">Holders</span> : "Creator wallet"}</dd>
        {l.kind === "locker" && l.taxBps > 0 && (<><dt className="text-mut">Tax ({(l.taxBps / 100).toFixed(2).replace(/\.?0+$/, "")}%) goes to</dt><dd className="text-right">{l.taxCommunity ? <span className="font-semibold text-[#3ee08f]">Holders</span> : addrLink(l.taxReceiver)}</dd></>)}
        {l.kind === "curve" && (<><dt className="text-mut">Stage</dt><dd className="text-right">{l.migrated ? "Graduated" : "On the curve"}</dd></>)}
        {l.kind === "curve" && l.migrated && (<><dt className="text-mut">LP creator side to</dt><dd className="text-right">{l.lpCommunity ? <span className="font-semibold text-[#3ee08f]">Holders</span> : addrLink(l.lockBeneficiary)}</dd></>)}
      </dl>

      <div className="space-y-2 border-t border-white/[0.06] pt-2.5">
        {v.actions.map((a) => (
          <div key={a.id} className="space-y-1.5">
            <button type="button" disabled={!a.available || busy} aria-expanded={open === a.id} onClick={() => { setOpen(open === a.id ? null : a.id); setInput(""); setStep({ k: "idle" }); }}
              className={clsx("flex min-h-[40px] w-full items-center justify-between rounded-xl border px-3 text-left font-semibold transition motion-reduce:transition-none disabled:opacity-50", open === a.id ? "border-acc/50 text-fg" : "border-white/[0.08] text-fg hover:border-white/20")}>
              <span>{a.label}</span><span aria-hidden className="text-mut">{open === a.id ? "-" : "+"}</span>
            </button>
            {!a.available && <p className="text-[10.5px] text-mut">{a.reason}</p>}
            {open === a.id && a.available && (
              <div className="space-y-2 rounded-xl border border-white/[0.06] p-3">
                <p className="text-[11px] text-mut">{a.id === "handOn"
                  ? "The new wallet becomes the creator: it earns the creator share from now on and is the only one that can hand it on again. You can't take it back."
                  : "Where this launch's tax is paid from now on. 0x0 sends it back to the creator wallet."}</p>
                <label className="block">
                  <span className="sr-only">{a.id === "handOn" ? "New creator wallet" : "New tax receiver"}</span>
                  <input className={clsx("input py-1.5 font-mono text-xs", target.why && "border-danger/60")} placeholder={a.id === "handOn" ? "New creator wallet (0x…)" : "New tax receiver (0x…, or 0x0)"}
                    value={input} onChange={(e) => setInput(e.target.value.trim())} disabled={busy} spellCheck={false} autoComplete="off" />
                </label>
                {target.why && <p role="alert" className="text-[11px] text-danger">{target.why}</p>}
                <div aria-live="polite" className="space-y-1.5">
                  {step.k === "checking" && <p className="text-[11px] text-mut">Checking with a dry run from your wallet…</p>}
                  {step.k === "refused" && <p role="alert" className="text-[11px] text-danger">{step.why}</p>}
                  {step.k === "ready" && (
                    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-lg bg-white/[0.03] p-2">
                      <dt className="text-mut">Changes to</dt><dd className="text-right">{addrLink(step.plan.to)}</dd>
                      <dt className="text-mut">Network fee (dry run)</dt><dd className="num text-right">{fee !== null && fee > 0n ? `about ${fmtWei(fee, 18, "STRK")}` : "-"}</dd>
                      <dt className="text-mut">STARKPad fee</dt><dd className="num text-right">None</dd>
                      <dt className="text-mut">Signatures</dt><dd className="num text-right">1</dd>
                    </dl>
                  )}
                  {(step.k === "sent" || step.k === "slow") && <p className="text-[11px] text-mut">{step.k === "sent" ? "Sent. Waiting for the network to confirm it…" : "Not confirmed yet. It keeps being checked when you come back."} <a href={voyager("tx", step.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a></p>}
                  {step.k === "landed" && <p className="text-[11px] text-[#3ee08f]">Done, confirmed on chain. <a href={voyager("tx", step.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a></p>}
                  {step.k === "reverted" && <p role="alert" className="text-[11px] text-danger">Reverted{step.why ? `: ${step.why.slice(0, 160)}` : ""}. Nothing changed. <a href={voyager("tx", step.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a></p>}
                </div>
                <button type="button" disabled={step.k !== "ready" || !conn} onClick={() => step.k === "ready" && void sign(step.plan)}
                  className="min-h-[44px] w-full rounded-xl bg-acc py-2 text-sm font-bold text-[#1a0b08] transition enabled:hover:brightness-110 motion-reduce:transition-none disabled:opacity-40">
                  {step.k === "signing" ? "Confirm in your wallet…" : step.k === "sent" ? "Waiting for confirmation…" : !conn ? "Connect your wallet" : "Sign · 1 transaction"}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      <dl className="space-y-1 border-t border-white/[0.06] pt-2.5">
        {v.facts.map((f) => (
          <div key={f.label} className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3">
            <dt className="shrink-0 text-mut">{f.label}</dt><dd className="text-[11px] sm:text-right">{f.value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-[10.5px] text-mut">Burn, lock or bulk-send your tokens: <a href={withBase("/starknet#tools")} className="text-acc underline">Tools</a>. All your tokens and their fees: <a href={withBase("/starknet/creator")} className="text-acc underline">Creator page</a>.</p>
    </section>
  );
}
