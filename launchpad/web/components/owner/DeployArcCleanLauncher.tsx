"use client";
// Owner card: deploy the CLEAN Arc launcher (scanner-plain immutable token: no transfer hook / owner / setters / limits,
// so MetaMask/Blockaid stop flagging "Token backdoor") from the owner's own wallet, in the browser - no server key.
// lib/client/arcCleanDeploy.ts runs script/DeployArcV4Clean.s.sol's steps one wallet confirm at a time, resumable.
// After it deploys, set NEXT_PUBLIC_ARC_CLEAN_LAUNCHER to the launcher address (+ register it) to route NEW launches
// to it; tokens of the existing ASX/Dyn launchers keep reading and trading unchanged.
import { useCallback, useState } from "react";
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

export function DeployArcCleanLauncher() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [result, setResult] = useState<{ launcher: Address; venue: Address; hook: Address; feeRouter: Address } | null>(null);

  const isOwner = !!address && address.toLowerCase() === OWNER.toLowerCase();

  const deploy = useCallback(async () => {
    const acct = getAccount(wagmiConfig).address;
    if (!acct) return;
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== ARC_MAINNET_CHAIN_ID) await switchChain(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID });
      const { deployArcCleanLauncher } = await import("@/lib/client/arcCleanDeploy");
      const r = await deployArcCleanLauncher(getAddress(acct), setStep);
      setResult(r);
      // AUTO-REGISTER so new Arc launches switch to the clean launcher with no env var / redeploy: the registry read
      // (arcContractsClient) feeds this address to setArcCleanLauncherRuntime, which arcNewLaunchLauncherFor prefers.
      setStep("Registering the launcher");
      const at = Date.now();
      const signature = await signMessage(wagmiConfig, { account: getAddress(acct), message: arcContractMessage({ address: r.launcher, at, kind: "arc-clean-launcher" }) });
      const res = await fetch(withBase("/api/arc/contracts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "arc-clean-launcher", address: r.launcher, at, signature }) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d?.error || "Deployed, but registering the launcher failed, retry to register."); }
      setStep("");
      toast({ kind: "ok", text: "Clean launcher deployed and live for new launches" });
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 160) ?? "Deploy failed." });
      setStep((s) => (s ? `Stopped at: ${s}` : ""));
    } finally { setBusy(false); }
  }, [toast]);

  const Row = ({ label, addr }: { label: string; addr: Address }) => (
    <div className="flex flex-wrap items-center gap-2 text-[12px]">
      <span className="text-mut">{label}</span>
      <span className="font-mono text-fg">{shortAddr(addr)}</span>
      {EXPLORER && <a href={`${EXPLORER}/address/${addr}`} target="_blank" rel="noreferrer" className="text-acc hover:underline">explorer ↗</a>}
    </div>
  );

  return (
    <div className="glass mb-4 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">Clean launcher</h3>
        {result && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Deployed</span>}
      </div>
      <p className="mb-3 text-[12px] text-mut">
        A scanner-plain immutable token (no transfer hook, owner, setters or limits), so wallets stop flagging it. The
        anti-snipe fee + creator/marketing split live on the hook and the LP still locks 90 days then goes to the
        platform. Deploys the whole stack from your wallet, one confirm per step (resumable).
      </p>
      {result ? (
        <div className="space-y-1 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
          <Row label="Launcher" addr={result.launcher} />
          <Row label="Venue" addr={result.venue} />
          <Row label="Hook" addr={result.hook} />
          <Row label="Fee router" addr={result.feeRouter} />
          <p className="pt-1 text-[11px] text-mut">Set NEXT_PUBLIC_ARC_CLEAN_LAUNCHER to the launcher to route new launches here.</p>
        </div>
      ) : !isConnected ? (
        <ConnectWallet />
      ) : !isOwner ? (
        <p className="text-[12px] text-mut">Connect the owner wallet ({shortAddr(OWNER)}) to deploy.</p>
      ) : (
        <button type="button" disabled={busy} onClick={deploy} className="btn btn-primary w-full disabled:opacity-50">
          {busy ? "Deploying… confirm in your wallet" : step ? "Continue the deploy" : "Deploy clean launcher"}
        </button>
      )}
      {step && <p className="mt-2 text-[12px] text-mut">{step}</p>}
    </div>
  );
}
