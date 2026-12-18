"use client";
// STARKPad launcher v8: send ONE multicall the page built itself, only when the server dry-ran exactly those calls.
// "Sent" is a status, never a result: callers refresh their reads only on `landed` (the success receipt). The hash of
// a sent transaction is kept in this browser for 30 minutes so a reload resumes waiting for its receipt.
import { useCallback, useEffect, useRef, useState } from "react";
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import type { useStarknetWallet } from "@/lib/client/starknetWallet";
import type { SnCall } from "@/lib/starknet/encode";
import { sameCalls } from "@/lib/starknet/launcherV8/calls";

export type SendStep =
  | { k: "idle" } | { k: "checking" } | { k: "refused"; why: string } | { k: "signing" }
  | { k: "sent"; hash: string; label: string } | { k: "landed"; hash: string; label: string }
  | { k: "reverted"; hash: string; why: string } | { k: "slow"; hash: string };
type Conn = ReturnType<typeof useStarknetWallet>["conn"];
const KEEP_MS = 30 * 60_000;

export function useV8Send(storeKey: string, onLanded: (label: string) => void) {
  const [step, setStep] = useState<SendStep>({ k: "idle" });
  const landed = useRef(onLanded);
  useEffect(() => { landed.current = onLanded; }, [onLanded]);
  const keep = useCallback((v: { hash: string; label: string; at: number } | null) => {
    try { if (v) localStorage.setItem(storeKey, JSON.stringify(v)); else localStorage.removeItem(storeKey); } catch { /* private window */ }
  }, [storeKey]);
  const wait = useCallback(async (hash: string, label: string) => {
    setStep({ k: "sent", hash, label });
    const r = await waitStarknetTx(hash).catch(() => ({ state: "timeout" as const, reason: undefined }));
    if (r.state === "succeeded") { keep(null); setStep({ k: "landed", hash, label }); landed.current(label); }
    else if (r.state === "reverted") { keep(null); setStep({ k: "reverted", hash, why: r.reason ?? "" }); }
    else setStep({ k: "slow", hash });
  }, [keep]);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(storeKey);
      const p = raw ? (JSON.parse(raw) as { hash?: string; label?: string; at?: number }) : null;
      if (p?.hash && typeof p.at === "number" && Date.now() - p.at < KEEP_MS) void wait(p.hash, p.label ?? "");
      else if (raw) localStorage.removeItem(storeKey);
    } catch { /* private window */ }
  }, [storeKey, wait]);
  /** expected: the calls this page built; got: what the server dry-ran; sim: its dry run. */
  const send = useCallback(async (conn: Conn, label: string, expected: SnCall[] | null, got: unknown, sim: { ok: boolean; revertReason?: string } | null) => {
    const bad = sameCalls(expected, got);
    if (bad) { setStep({ k: "refused", why: bad }); return; }
    if (sim && !sim.ok) { setStep({ k: "refused", why: sim.revertReason || "The dry run failed, so nothing was sent." }); return; }
    if (!conn) { setStep({ k: "refused", why: "Connect your wallet first." }); return; }
    setStep({ k: "signing" });
    try {
      const hash = await executeStarknet(conn, expected!);
      keep({ hash, label, at: Date.now() });
      await wait(hash, label);
    } catch (e) {
      setStep({ k: "refused", why: walletError(e) });
    }
  }, [keep, wait]);
  return { step, setStep, send, busy: step.k === "checking" || step.k === "signing" || step.k === "sent" };
}
