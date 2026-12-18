"use client";
// Owner: the Base relay's ETH float. It pays the second CCIP hop of every Uni-stock move (Robinhood ->
// Base -> Arc for a mint, Arc -> Base -> Robinhood for a release). The owner can take it back
// (MirrorRelay.withdrawFloat, owner only) and refund it (a plain ETH send; the relay accepts ETH).
// Without it, deposits and redeems still lock on the first chain but stall at Base until it's refunded.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { encodeFunctionData, formatEther, getAddress, parseEther, type PublicClient } from "viem";
import { getPublicClient, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { errText, isRejection } from "@/lib/client/walletBatch";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";

type Engine = typeof import("@/lib/mirrorsDeploy");
/** The v1 relay (2026-10-28), retired by the v2 fast-mint stack: its float can only come back out. */
const RELAY_V1 = "0x990FdC4584DCaE2A1D8064925043A8faac08f135" as const;
const relayAbi = [{ type: "function", name: "withdrawFloat", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] }] as const;

export function OwnerMirrorsRelay() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const show = cfg.chainId === 5042;
  const [eng, setEng] = useState<Engine | null>(null);
  const [float, setFloat] = useState<bigint | null>(null);
  const [out, setOut] = useState("");
  const [inn, setInn] = useState("0.01");
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState("");
  const [which, setWhich] = useState<"v2" | "v1">("v2");
  // the LIVE relay's float is what every Robinhood <-> Arc move pays its Base hop with: withdrawing it
  // is hidden behind an explicit unlock (2026-10-29: it was withdrawn by mistake instead of v1's)
  const [unlock, setUnlock] = useState(false);

  useEffect(() => { if (show) void import("@/lib/mirrorsDeploy").then(setEng); }, [show]);
  const relay = useMemo(() => (which === "v1" ? RELAY_V1 : eng?.mirrorsPlan().relay.robinhood.address ?? null), [eng, which]);
  const load = useCallback(async () => {
    if (!eng || !relay) return;
    const c = getPublicClient(wagmiConfig, { chainId: eng.CHAIN.base.id }) as unknown as PublicClient;
    const b = await c.getBalance({ address: relay }).catch(() => null);
    setFloat(b);
    setOut(b !== null ? formatEther(b) : "");
  }, [eng, relay]);
  useEffect(() => { void load(); }, [load]);

  if (!show || !eng || !relay) return null;
  const isOwner = !!address && getAddress(address) === eng.OWNER;
  const base: number = eng.CHAIN.base.id; // widened: a literal id narrows wagmi's chain union to never
  const parse = (s: string) => { try { return s ? parseEther(s) : 0n; } catch { return 0n; } };
  const outWei = parse(out), inWei = parse(inn);

  async function send(kind: "withdraw" | "refund") {
    if (!eng || !relay) return;
    setBusy(kind);
    try {
      await switchChain(wagmiConfig, { chainId: base });
      const h = kind === "withdraw"
        ? await sendTransaction(wagmiConfig, { chainId: base, to: relay, data: encodeFunctionData({ abi: relayAbi, functionName: "withdrawFloat", args: [eng.OWNER, outWei] }) })
        : await sendTransaction(wagmiConfig, { chainId: base, to: relay, value: inWei });
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: base, hash: h });
      if (rc.status !== "success") throw new Error(`reverted on chain: ${h}`);
      toast({ kind: "ok", text: kind === "withdraw" ? `${formatEther(outWei)} ETH back to the owner wallet on Base.` : `${formatEther(inWei)} ETH added to the relay float.` });
      setOut("");
      setOk(false);
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: `Relay float: ${errText(e)}` });
    } finally {
      setBusy("");
      void load();
    }
  }

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Base relay float</h2>
        <span className="flex gap-1 text-[11px]">
          {(["v2", "v1"] as const).map((k) => (
            <button key={k} type="button" disabled={!!busy} onClick={() => { setWhich(k); setUnlock(false); setOk(false); }} className={which === k ? "rounded bg-white/10 px-2 py-0.5 text-white" : "px-2 py-0.5 text-mut"}>
              {k === "v2" ? "current" : "v1 (retired)"}
            </button>
          ))}
        </span>
        <span className="font-mono text-[12px] text-mut">{float === null ? "reading…" : `${formatEther(float)} ETH`}</span>
      </div>
      <p className="hint">
        The relay on Base (<span className="font-mono">{relay.slice(0, 6)}…{relay.slice(-4)}</span>) pays the Base → Arc hop of every Robinhood deposit and the
        Base → Robinhood hop of every redeem from this ETH (the CCIP fee of each hop).
      </p>
      {which === "v2" && float !== null && float < 3_000_000_000_000_000n && (
        <p className="rounded-lg border border-amber-400/20 bg-amber-500/[0.06] p-2 text-[12px] text-amber-100">
          The live relay&apos;s float is {formatEther(float)} ETH: Robinhood → Arc deposits and Arc → Robinhood redeems stall at Base until it&apos;s refunded. Refund 0.01 ETH below.
        </p>
      )}
      {which === "v2" && !unlock ? (
        <button type="button" className="btn-sm text-[11px] text-mut underline" onClick={() => setUnlock(true)}>
          Withdraw the LIVE relay&apos;s float (stops bridging)…
        </button>
      ) : (
      <div className="flex flex-wrap items-end gap-2 text-[12px]">
        <label className="flex flex-col gap-1">
          <span className="text-mut">Withdraw (ETH)</span>
          <input value={out} onChange={(e) => { setOut(e.target.value.replace(/[^0-9.]/g, "")); setOk(false); }} className="input w-32 text-sm font-mono" inputMode="decimal" />
        </label>
        <button type="button" onClick={() => float !== null && setOut(formatEther(float))} className="btn-sm text-mut underline">All</button>
        <button type="button" disabled={!isOwner || !!busy || outWei === 0n || (float !== null && outWei > float) || !ok} onClick={() => void send("withdraw")} className="btn-primary btn-sm disabled:opacity-40">
          {busy === "withdraw" ? "Withdrawing…" : which === "v1" ? "Withdraw v1 float to owner" : "Withdraw LIVE float to owner"}
        </button>
      </div>
      )}
      {outWei > 0n && (which === "v1" || unlock) && (
        <label className="flex items-start gap-2 text-[12px] text-warn">
          <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} className="mt-0.5" />
          <span>
            I understand: with the float {float !== null && outWei >= float ? "empty" : "lower"}, Robinhood → Arc minting and Arc → Robinhood redeems stop at Base
            (the first leg still locks or burns) until it&apos;s refunded. A move that stalls there fails at Base and has to be re-run by hand from the CCIP explorer (manual execution) after the refund.
          </span>
        </label>
      )}
      {which === "v1" && <p className="text-[12px] text-mut">The v1 stack was replaced by the fast-mint v2 one before anything was deposited: withdraw this float and use it for the new relay.</p>}
      {which === "v2" && <div className="flex flex-wrap items-end gap-2 text-[12px]">
        <label className="flex flex-col gap-1">
          <span className="text-mut">Refund (ETH)</span>
          <input value={inn} onChange={(e) => setInn(e.target.value.replace(/[^0-9.]/g, ""))} className="input w-32 text-sm font-mono" inputMode="decimal" />
        </label>
        <button type="button" disabled={!isOwner || !!busy || inWei === 0n} onClick={() => void send("refund")} className="btn-primary btn-sm disabled:opacity-40">
          {busy === "refund" ? "Sending…" : "Refund the float"}
        </button>
      </div>}
      {!isOwner && <p className="text-[12px] text-mut">Owner wallet only.</p>}
    </div>
  );
}
