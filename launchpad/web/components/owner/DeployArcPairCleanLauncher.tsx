"use client";
// Owner card: deploy the SCANNER-CLEAN pair launcher (ArcV4LauncherPairClean) from the owner's own wallet, in the
// browser - no server key. It mints the scanner-plain immutable UniPadToken (no transfer hook / owner / setters /
// limits, so MetaMask/Blockaid stop flagging it) paired with USDC or an owner-allow-listed Uni stock. It REPLACES the
// old pair launcher: the card registers it under the SAME "arc-pair-launcher" kind, so arcPairLauncherFor switches new
// pair launches to it with no env var / redeploy; the old pair launcher's tokens keep trading (read via the legacy
// list). A fresh launcher allows no stocks, so after deploy the card runs the same allowQuote-per-stock step the pair
// card uses. lib/client/arcPairCleanDeploy.ts runs the deploy one wallet confirm at a time, resumable.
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

export function DeployArcPairCleanLauncher() {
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
      const owner = getAddress(acct);
      const { deployArcPairCleanLauncher } = await import("@/lib/client/arcPairCleanDeploy");
      const r = await deployArcPairCleanLauncher(owner, setStep);
      setResult(r);
      // AUTO-REGISTER under the pair-launcher kind so new pair launches switch to the clean launcher with no env var /
      // redeploy: the registry read (arcContractsClient) feeds this to setArcPairLauncherRuntime, which arcPairLauncherFor prefers.
      setStep("Registering the launcher");
      const at = Date.now();
      const signature = await signMessage(wagmiConfig, { account: owner, message: arcContractMessage({ address: r.launcher, at, kind: "arc-pair-launcher" }) });
      const res = await fetch(withBase("/api/arc/contracts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "arc-pair-launcher", address: r.launcher, at, signature }) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d?.error || "Deployed, but registering the launcher failed, retry to register."); }
      // A fresh launcher allows no Uni-stock quotes: enable every stock the oracle prices now (owner-signed setQuote each).
      setStep("Allowing Uni stocks as pairs");
      const { allowArcPairQuotes } = await import("@/lib/client/arcPairDeploy");
      const { quotes, skipped } = await allowArcPairQuotes(owner, r.launcher, setStep);
      setStep("");
      toast({ kind: "ok", text: `Clean pair launcher live for new launches, ${quotes.length} stocks allowed${skipped.length ? `, ${skipped.length} skipped (no fresh price)` : ""}` });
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
        <h3 className="font-display font-bold">Clean pair launcher</h3>
        {result && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Deployed</span>}
      </div>
      <p className="mb-3 text-[12px] text-mut">
        The scanner-plain pair launcher: an immutable token (no transfer hook, owner, setters or limits) paired with USDC
        or a Uni stock, so wallets stop flagging it. Registers as the pair launcher, so new stock-pair launches use it;
        old pair tokens keep trading. Deploys the whole stack and allows every priced Uni stock, one confirm per step.
      </p>
      {result ? (
        <div className="space-y-1 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
          <Row label="Launcher" addr={result.launcher} />
          <Row label="Venue" addr={result.venue} />
          <Row label="Hook" addr={result.hook} />
          <Row label="Fee router" addr={result.feeRouter} />
          <p className="pt-1 text-[11px] text-mut">Registered as the pair launcher; new stock-pair launches route here.</p>
        </div>
      ) : !isConnected ? (
        <ConnectWallet />
      ) : !isOwner ? (
        <p className="text-[12px] text-mut">Connect the owner wallet ({shortAddr(OWNER)}) to deploy.</p>
      ) : (
        <button type="button" disabled={busy} onClick={deploy} className="btn btn-primary w-full disabled:opacity-50">
          {busy ? "Deploying… confirm in your wallet" : step ? "Continue the deploy" : "Deploy clean pair launcher"}
        </button>
      )}
      {step && <p className="mt-2 text-[12px] text-mut">{step}</p>}
    </div>
  );
}
