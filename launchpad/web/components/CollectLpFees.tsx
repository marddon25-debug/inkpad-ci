"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { isAddr } from "@/lib/client/lockRead";
import { tokenPad } from "@/lib/client/tokenPad";
import { Coins } from "@/components/icons";
import { LearnMore } from "@/components/LearnMore";

/**
 * COLLECT LP FEES - the one thing a creator can pull from a LOCKED v3 position before its
 * unlock date. The trading fees a Uniswap-v3 position earns are NOT the locked principal:
 * `TimelockLocker.collectFees(token)` pokes the position for 0 liquidity and sweeps only the
 * accrued fees to the beneficiary, leaving the principal untouched under its timelock.
 *
 * Permissionless on the contract (anyone may trigger it), and the SPLIT is enforced on-chain:
 * the locker's immutable creatorFeeBps (5000 on every deployed chain) pays half to the
 * creator and half to the platform's protocolFeeRecipient, no matter who calls. So this
 * button does not gate on being the creator - it just makes the action reachable. The
 * principal itself has no early exit and this component never claims otherwise.
 *
 * Only meaningful for a position held by the launchpad's v3 `TimelockLocker`. A v2-graduated
 * launch keeps its fees inside the pair reserves (there is nothing to collect separately), so
 * the caller only renders this where the locker actually holds a position.
 */
const lockerFeeAbi = [
  {
    type: "function",
    name: "positionOf",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [
      { name: "pool", type: "address" },
      { name: "tickLower", type: "int24" },
      { name: "tickUpper", type: "int24" },
      { name: "creator", type: "address" },
      { name: "unlockTime", type: "uint64" },
      { name: "exists", type: "bool" },
      { name: "withdrawn", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "collectFees",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }],
    outputs: [
      { type: "uint256" },
      { type: "uint256" },
    ],
  },
] as const;

export function CollectLpFees({ token, quoteSymbol }: { token: string; quoteSymbol: string }) {
  const { cfg } = useChain();
  const { isConnected } = useAccount();
  const toast = useToast();
  // THE LOCKER OF THE PAD THAT LAUNCHED THIS TOKEN. A token from a pad a redeploy replaced
  // keeps its position in that pad's own locker; the current one has never heard of it, so
  // asking it hid the collect button on every earlier launch.
  const [locker, setLocker] = useState("");
  const [state, setState] = useState<"loading" | "locked" | "none">("loading");
  const [unlockDate, setUnlockDate] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!isAddr(token)) {
      setState("none");
      return;
    }
    try {
      const owner = await tokenPad(cfg, token);
      const lk = owner?.wiring.locker ?? "";
      setLocker(lk);
      if (!isAddr(lk)) {
        setState("none");
        return;
      }
      const p = (await readContract(wagmiConfig, {
        chainId: cfg.chainId,
        address: lk as Address,
        abi: lockerFeeAbi,
        functionName: "positionOf",
        args: [token as Address],
      })) as readonly [string, number, number, string, bigint, boolean, boolean];
      const [, , , , unlockTime, exists, withdrawn] = p;
      if (!exists || withdrawn) {
        setState("none");
        return;
      }
      setUnlockDate(new Date(Number(unlockTime) * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));
      setState("locked");
    } catch {
      setState("none");
    }
  }, [token, cfg]);

  useEffect(() => {
    load();
  }, [load]);

  async function collect() {
    if (!isConnected) {
      toast({ kind: "err", text: "Connect a wallet first." });
      return;
    }
    if (!isAddr(locker)) return;
    setBusy(true);
    try {
      const hash = await writeContract(wagmiConfig, {
        chainId: cfg.chainId,
        address: locker as Address,
        abi: lockerFeeAbi,
        functionName: "collectFees",
        args: [token as Address],
      });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      toast({ kind: "ok", text: "LP fees collected" });
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? "Nothing to collect, or the transaction failed." });
    } finally {
      setBusy(false);
    }
  }

  if (state !== "locked") return null;

  return (
    <div className="glass p-4">
      <div className="mb-1.5 flex items-center gap-2 text-sm font-bold">
        <Coins size={14} className="text-acc" /> LP trading fees
      </div>
      <p className="text-[11px] text-mut">
        Split 50/50 creator/platform on chain. The liquidity stays locked until {unlockDate}. <LearnMore to="lp-fees" />
      </p>
      <button onClick={collect} disabled={busy} className="btn-primary btn-sm mt-2 w-full">
        {busy ? "Collecting…" : `Collect LP fees (in ${quoteSymbol} + token)`}
      </button>
    </div>
  );
}
