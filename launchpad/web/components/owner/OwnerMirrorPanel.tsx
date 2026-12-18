"use client";
// Owner: let launches PAIR against Uni mirrors (UniTSLA…) on this chain's pad. The pad keeps its own
// pairing allow-list (`quoteAllowed`); the create page only offers a mirror the pad allows, so this one
// call per mirror is what switches them on. A 7702 smart account sends them all as one batch.
// Proven on a fork of Arc mainnet against the real pad v3 (contracts test/MirrorPairArcFork.t.sol):
// a launch paired against a mirror, router buys and sells in it, and holder rewards paid in it.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { encodeFunctionData, getAddress, type Address } from "viem";
import { multicall } from "wagmi/actions";
import { errText, isRejection, sendWalletCalls } from "@/lib/client/walletBatch";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { hasV3 } from "@/lib/chains";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { MirrorLogo } from "@/components/mirrors/MirrorBits";

export function OwnerMirrorPanel() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const dep = mirrorDeploymentFor(cfg.chainId);
  const pad = hasV3(cfg) ? (getAddress(cfg.contracts.launchpad) as Address) : null;
  const [allowed, setAllowed] = useState<Map<string, boolean> | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");

  const load = useCallback(async () => {
    if (!dep || !pad) return;
    const r = await multicall(wagmiConfig, {
      chainId: cfg.chainId,
      contracts: dep.stocks.map((s) => ({ address: pad, abi: launchpadAbi, functionName: "quoteAllowed", args: [s.token] }) as const),
    }).catch(() => null);
    if (!r) return setAllowed(null);
    setAllowed(new Map(dep.stocks.map((s, i) => [s.token.toLowerCase(), r[i].status === "success" ? Boolean(r[i].result) : false])));
  }, [dep, pad, cfg.chainId]);
  useEffect(() => { void load(); }, [load]);

  if (!dep) return null;
  const todo = dep.stocks.filter((s) => allowed && !allowed.get(s.token.toLowerCase()));

  async function allowAll() {
    if (!address || !pad || !todo.length) return;
    setBusy(true);
    try {
      // ≤10 calls per wallet batch (bigger bundles are refused), one by one where the wallet can't
      // batch; rerunning resumes, since `todo` is re-read from the pad's own quoteAllowed.
      await sendWalletCalls({
        chainId: cfg.chainId,
        calls: todo.map((s) => ({ to: pad, data: encodeFunctionData({ abi: launchpadAbi, functionName: "setQuote", args: [s.token, true] }) })),
        onProgress: (done, total) => setProgress(`${done}/${total}`),
      });
      toast({ kind: "ok", text: `${todo.length} Uni tokens can now pair launches.` });
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: `Allow pairing: ${errText(e)} (run again: it resumes)` });
    } finally {
      setBusy(false);
      setProgress("");
      void load();
    }
  }


  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Uni tokens as pairing assets</h2>
        <span className="text-[12px] text-mut">{allowed ? `${dep.stocks.length - todo.length}/${dep.stocks.length} allowed` : pad ? "reading…" : "no pad on this chain"}</span>
      </div>
      <p className="hint">
        Lets a creator launch against UniTSLA, UniNVDA, UniUSDT and the rest instead of USDC. Buyers pay in the Uni token, and the
        holders&apos; share of the creator tax is paid out in it as well. The create page only offers the ones the pad allows. Admin only:
        one <span className="font-mono">setQuote</span> per token, sent in batches of up to 10 from a smart account (one by one otherwise); it resumes if stopped.
      </p>
      {allowed && todo.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {todo.slice(0, 24).map((s) => (
            <span key={s.token} className="flex items-center gap-1 rounded-full bg-white/[0.05] py-0.5 pl-0.5 pr-2 text-[11px]">
              <MirrorLogo a={s} size={16} badge={false} />{s.mirrorSymbol}
            </span>
          ))}
          {todo.length > 24 && <span className="text-[11px] text-mut">+{todo.length - 24} more</span>}
        </div>
      )}
      {pad && (
        <button type="button" disabled={!address || busy || !allowed || !todo.length} onClick={() => void allowAll()} className="btn-primary btn-sm disabled:opacity-40">
          {busy ? `Allowing… ${progress}` : todo.length ? `Allow ${todo.length} as pairing assets` : "All allowed ✓"}
        </button>
      )}
    </div>
  );
}
