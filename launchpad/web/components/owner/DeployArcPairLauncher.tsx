"use client";
// Owner card: deploy the Arc pair launcher (launches paired with a Uni stock such as UniTSLA) from the owner's own wallet
// in the browser - lib/client/arcPairDeploy.ts runs DeployArcV4Pair.s.sol's steps one wallet confirm at a time - then
// register the launcher owner-signed so the create page and token pages pick it up with NO redeploy.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, signMessage, switchChain } from "wagmi/actions";
import { getAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { arcContractMessage } from "@/lib/arcContracts";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";

const EXPLORER = getChain("arc-mainnet").explorer;
const OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";

export function DeployArcPairLauncher() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [addr, setAddr] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [pairs, setPairs] = useState<{ quotes: string[]; skipped: string[] } | null>(null);
  // Live launcher: which Uni stocks are pairs already, which can be allowed now, which the oracle doesn't price yet.
  const [qs, setQs] = useState<{ enabled: string[]; ready: string[]; unpriced: string[] } | null>(null);

  useEffect(() => {
    fetch(withBase(`/api/arc/contracts?_=${Date.now()}`), { cache: "no-store" }).then((r) => r.json())
      .then((d) => { setAddr(d?.pairLauncher || ""); setLoaded(true); }).catch(() => setLoaded(true));
  }, []);
  const loadQs = useCallback(() => {
    if (!addr) return;
    void import("@/lib/client/arcPairDeploy").then((m) => m.arcPairQuoteStatus(getAddress(addr))).then(setQs).catch(() => setQs(null));
  }, [addr]);
  useEffect(loadQs, [loadQs]);

  const allowMore = useCallback(async () => {
    const acct = getAccount(wagmiConfig).address;
    if (!acct || !addr) return;
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== ARC_MAINNET_CHAIN_ID) await switchChain(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID });
      const { allowArcPairQuotes } = await import("@/lib/client/arcPairDeploy");
      const r = await allowArcPairQuotes(getAddress(acct), getAddress(addr), setStep);
      setStep("");
      toast({ kind: "ok", text: `${r.quotes.length} Uni stocks open as pairs` });
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 160) ?? "Stopped." });
    } finally { setBusy(false); loadQs(); }
  }, [addr, toast, loadQs]);

  const isOwner = !!address && address.toLowerCase() === OWNER.toLowerCase();

  const deploy = useCallback(async () => {
    const acct = getAccount(wagmiConfig).address;
    if (!acct) return;
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== ARC_MAINNET_CHAIN_ID) await switchChain(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID });
      const { deployArcPairLauncher } = await import("@/lib/client/arcPairDeploy");
      const r = await deployArcPairLauncher(getAddress(acct), setStep);
      setPairs({ quotes: r.quotes, skipped: r.skipped });
      setStep("Registering the launcher");
      const at = Date.now();
      const signature = await signMessage(wagmiConfig, { account: getAddress(acct), message: arcContractMessage({ address: r.launcher, at, kind: "arc-pair-launcher" }) });
      const res = await fetch(withBase("/api/arc/contracts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "arc-pair-launcher", address: r.launcher, at, signature }) });
      const d = await res.json();
      if (!res.ok) throw new Error(d?.error || "Could not register the launcher.");
      setAddr(d.pairLauncher || r.launcher);
      setStep("");
      toast({ kind: "ok", text: `Pair launcher live: ${r.quotes.length} Uni stocks open as pairs` });
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 160) ?? "Deploy failed." });
      setStep((s) => (s ? `Stopped at: ${s}` : ""));
    } finally { setBusy(false); }
  }, [toast]);

  return (
    <div className="glass mb-4 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">Pair launcher</h3>
        {addr && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Live</span>}
      </div>
      {!loaded ? (
        <p className="text-[12px] text-mut">Checking…</p>
      ) : addr ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2 text-[12px]">
          <span className="text-mut">Launcher</span>
          <span className="font-mono text-fg">{shortAddr(addr)}</span>
          {EXPLORER && <a href={`${EXPLORER}/address/${addr}`} target="_blank" rel="noreferrer" className="text-acc hover:underline">explorer ↗</a>}
          {qs && <span className="ml-auto text-mut">{qs.enabled.length} stocks open as pairs{qs.unpriced.length > 0 && ` · ${qs.unpriced.length} not priced yet`}</span>}
          {qs && qs.ready.length > 0 && isOwner && (
            <button type="button" disabled={busy} onClick={() => void allowMore()} className="btn btn-primary mt-2 w-full disabled:opacity-50">
              {busy ? "Confirm in your wallet…" : `Allow ${qs.ready.length} more stock${qs.ready.length === 1 ? "" : "s"} as pairs`}
            </button>
          )}
        </div>
      ) : !isConnected ? (
        <ConnectWallet />
      ) : !isOwner ? (
        <p className="text-[12px] text-mut">Connect the owner wallet ({shortAddr(OWNER)}) to deploy.</p>
      ) : (
        <button type="button" disabled={busy} onClick={deploy} className="btn btn-primary w-full disabled:opacity-50">
          {busy ? "Deploying… confirm in your wallet" : step ? "Continue the deploy" : "Deploy pair launcher"}
        </button>
      )}
      {step && <p className="mt-2 text-[12px] text-mut">{step}</p>}
      {pairs && (
        <p className="mt-2 text-[12px] text-mut">
          Pairs open: {pairs.quotes.join(", ") || "-"}
          {pairs.skipped.length > 0 && <> · not priced right now, allow later: {pairs.skipped.join(", ")}</>}
        </p>
      )}
    </div>
  );
}
