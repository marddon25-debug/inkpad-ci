"use client";
import { useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { getAddress, parseAbi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useStarknetWallet, connectStarknet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import type { LpFees } from "@/lib/fees";

// Permissionless calls only: `collectFees(token)` on an EVM TimelockLocker, `distribute()` on a
// RewardsVault, a STARKPad locker's `collect(id)` / the curve pad's `collect_lp_fees(token)`. Each
// pays the split the contract fixes, whoever sends it. The CONNECTED wallet signs; this page never does.
const COLLECT_ABI = parseAbi(["function collectFees(address token) returns (uint256, uint256)"]);
const DISTRIBUTE_ABI = parseAbi(["function distribute()"]);

const cancelled = (m: string) => /reject|denied|cancel|abort/i.test(m);

export function CollectButton({ lp, onDone, small = true }: { lp: LpFees; onDone?: () => void; small?: boolean }) {
  const toast = useToast();
  const { isConnected } = useAccount();
  const sn = useStarknetWallet();
  const [busy, setBusy] = useState(false);
  const c = lp.collect;
  if (!c || lp.state !== "ok") return null;
  const nothing = lp.amounts.every((a) => a.raw === "0");
  const cls = small ? "btn-primary btn-sm" : "btn-primary px-3 py-1.5 text-xs";

  async function run() {
    if (busy || !c) return;
    setBusy(true);
    try {
      if (c.kind === "evm") {
        if (!isConnected) { toast({ kind: "err", text: "Connect a wallet first. Anyone can collect; the split pays out the same." }); return; }
        if (getAccount(wagmiConfig).chainId !== c.chainId) await switchChain(wagmiConfig, { chainId: c.chainId });
        const hash = await writeContract(wagmiConfig, { chainId: c.chainId, address: getAddress(c.to) as Address, abi: COLLECT_ABI, functionName: "collectFees", args: [getAddress(c.args[0]) as Address] });
        const rc = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: c.chainId });
        toast(rc.status === "success" ? { kind: "ok", text: "Fees collected and split" } : { kind: "err", text: "Collect reverted" });
      } else {
        let conn = sn.conn;
        if (!conn) {
          const w = sn.wallets[0];
          if (!w) { toast({ kind: "err", text: "No Starknet wallet found. Install Argent or Braavos." }); return; }
          conn = await connectStarknet(w);
        }
        const hash = await executeStarknet(conn, c.calls);
        const res = await waitStarknetTx(hash);
        toast(res.state === "succeeded" ? { kind: "ok", text: "Fees collected and split" } : res.state === "reverted" ? { kind: "err", text: `Reverted${res.reason ? `: ${res.reason}` : ""}` } : { kind: "info", text: "Still pending" });
      }
      onDone?.();
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: cancelled(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" onClick={run} disabled={busy || nothing} className={cls} title={nothing ? "Nothing to collect yet" : "Builds the collect transaction for your wallet to sign. Anyone can send it; the split is fixed on chain."}>
      {busy ? "Confirm in wallet…" : "Collect"}
    </button>
  );
}

export function DistributeButton({ vault, chainId, onDone }: { vault: string; chainId: number; onDone?: () => void }) {
  const toast = useToast();
  const { isConnected } = useAccount();
  const [busy, setBusy] = useState(false);
  async function run() {
    if (busy) return;
    if (!isConnected) { toast({ kind: "err", text: "Connect a wallet first. Anyone can distribute." }); return; }
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== chainId) await switchChain(wagmiConfig, { chainId });
      const hash = await writeContract(wagmiConfig, { chainId, address: getAddress(vault) as Address, abi: DISTRIBUTE_ABI, functionName: "distribute" });
      const rc = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
      toast(rc.status === "success" ? { kind: "ok", text: "Vault distributed" } : { kind: "err", text: "Distribute reverted" });
      onDone?.();
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: cancelled(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" onClick={run} disabled={busy} className="btn-ghost btn-sm" title="Pays the vault's creator tax out to the creator, marketing and holders. Your wallet signs.">
      {busy ? "…" : "Distribute"}
    </button>
  );
}
