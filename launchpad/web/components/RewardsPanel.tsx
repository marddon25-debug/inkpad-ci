"use client";
import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { part } from "@/lib/inkpad/parts";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { rewardsVaultAbi } from "@/lib/generated/rewardsVault.abi";
import { useChain } from "./ChainProvider";
import { useToast } from "./Toast";
import { fmtBase } from "@/lib/format";
import { SplitBar, InfoTip } from "./ui";
import { Coins } from "./icons";

/// Rewards panel: shows the fee split + lets holders claim their dividends and
/// anyone realize the pending split. Writes are signed by the connected wallet.
const erc20BalanceAbi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;

type Props = { vault: string; quoteSymbol: string; quoteDecimals?: number; onDone?: () => void };
// (INK Launcher's own card: there the tax of buys waits in the pool's hook, and holders have a second purse in the token)
const InkRewards = dynamic(() => part(() => import("./inkpad/InkRewards")).then((m) => m.InkRewards), { ssr: false });
export function RewardsPanel(p: Props) {
  return useChain().cfg.key === "ink-mainnet" ? <InkRewards {...p} /> : <Rewards {...p} />;
}

function Rewards({ vault, quoteSymbol, quoteDecimals = 18, onDone }: Props) {
  const { cfg } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [split, setSplit] = useState<{ holders: number; marketing: number } | null>(null);
  const [claimable, setClaimable] = useState(0);
  const [busy, setBusy] = useState("");

  // The split is read once per vault (its creator can change it, with setSplit) - only the claimable
  // balance is polled. That is 1 RPC call per tick instead of 3.
  const loadSplit = useCallback(async () => {
    try {
      const [h, m] = (await Promise.all([
        readContract(wagmiConfig, { chainId: cfg.chainId, address: vault as Address, abi: rewardsVaultAbi, functionName: "holdersBps" }),
        readContract(wagmiConfig, { chainId: cfg.chainId, address: vault as Address, abi: rewardsVaultAbi, functionName: "marketingBps" }),
      ])) as [number, number];
      setSplit({ holders: Number(h) / 100, marketing: Number(m) / 100 });
    } catch {
      /* ignore */
    }
  }, [vault, cfg.chainId]);

  const load = useCallback(async () => {
    if (!address) {
      setClaimable(0);
      return;
    }
    try {
      const w = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: vault as Address, abi: rewardsVaultAbi, functionName: "withdrawableOf", args: [address] })) as bigint;
      setClaimable(Number(w) / 10 ** quoteDecimals);
    } catch {
      /* ignore */
    }
  }, [vault, cfg.chainId, address, quoteDecimals]);

  useEffect(() => { loadSplit(); }, [loadSplit]);

  useEffect(() => {
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 12000); // every other poller skips hidden tabs
    return () => clearInterval(t);
  }, [load]);

  // Is there collected tax sitting in the vault that distribute() has not split yet? A holder
  // should never have to know to push the split before claiming, so Claim does it for them when
  // there is something to push. Read-only and best-effort: if the check itself fails we just
  // claim, which is what the button said it would do.
  async function hasPending(): Promise<boolean> {
    try {
      const [quote, reserved] = (await Promise.all([
        readContract(wagmiConfig, { chainId: cfg.chainId, address: vault as Address, abi: rewardsVaultAbi, functionName: "quote" }),
        readContract(wagmiConfig, { chainId: cfg.chainId, address: vault as Address, abi: rewardsVaultAbi, functionName: "reservedQuote" }),
      ])) as [Address, bigint];
      const bal = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: quote, abi: erc20BalanceAbi, functionName: "balanceOf", args: [vault as Address] })) as bigint;
      return bal > reserved;
    } catch {
      return false;
    }
  }

  async function tx(fn: "claim" | "distribute") {
    const hash = await writeContract(wagmiConfig, { chainId: cfg.chainId, address: vault as Address, abi: rewardsVaultAbi, functionName: fn });
    await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
  }

  async function run(fn: "claim" | "distribute") {
    if (!isConnected) {
      toast({ kind: "err", text: "Connect a wallet first." });
      return;
    }
    setBusy(fn);
    try {
      // ONE TAP. If Claim is pressed and tax is pending, sweep it first so the holder is paid
      // the full amount rather than only what a previous distribute happened to reserve.
      if (fn === "claim" && (await hasPending())) await tx("distribute");
      await tx(fn);
      toast({ kind: "ok", text: fn === "claim" ? "Dividends claimed" : "Fees distributed" });
      load();
      onDone?.();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? "Transaction failed" });
    } finally {
      setBusy("");
    }
  }

  if (!split) return null;
  const creator = Math.max(0, 100 - split.holders - split.marketing);

  return (
    <div className="glass p-4">
      <div className="mb-3 flex items-center gap-2">
        <Coins size={14} className="text-acc" />
        <span className="label">Tax split</span>
        <InfoTip className="ml-auto" text={`Trading tax is split on-chain and paid in ${quoteSymbol}. Anyone can push the pending split; holders then claim their share.`} />
      </div>

      {/* one bar instead of three tiles: the shares are a whole, so show them as one */}
      <SplitBar
        parts={[
          { label: "creator", pct: creator, color: "rgb(var(--acc-rgb))" },
          { label: "holders", pct: split.holders, color: "rgb(var(--acc2-rgb))" },
          { label: "marketing", pct: split.marketing, color: "#ffb020" },
        ]}
      />

      {split.holders > 0 && (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-acc2/30 bg-acc2/5 px-3 py-2">
          <div className="min-w-0">
            <div className="label">Your dividends</div>
            <div className="num truncate text-sm font-bold text-acc2">{fmtBase(claimable, quoteSymbol)}</div>
          </div>
          <button onClick={() => run("claim")} disabled={busy !== "" || claimable <= 0} className="btn-primary btn-sm shrink-0">
            {busy === "claim" ? "…" : "Claim"}
          </button>
        </div>
      )}
      <button onClick={() => run("distribute")} disabled={busy !== ""} className="btn-ghost btn-sm mt-2 w-full">
        {busy === "distribute" ? "Distributing…" : "Distribute fees"}
      </button>
    </div>
  );
}
