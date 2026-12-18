"use client";
// Owner card: the Uni-stock safety limits from the 2026-11-02 review (MetaMask/Blockaid flagged the tokens). Each step
// was proven on an Arc fork (fast mint, CCIP mint/confirm, transfer, redeem, instant sell and the oracle still work):
//   1. every live-hub stock's instant (fast, not-yet-CCIP-confirmed) cap cut to ~$50k (owner chose $50k);
//   2. fast minting off on the retired v4 hub (its tokens have zero supply).
// Status is read on chain; a step that is already in place is skipped. The owner wallet signs; nothing else can.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, readContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { parseAbi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { UNI_SAFETY_CAPS, UNI_SAFETY_HUB, UNI_SAFETY_RETIRED_HUB } from "@/lib/generated/uniStockSafetySteps";

const OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";
const HUB = parseAbi([
  "function fastCap(address) view returns (uint256)",
  "function fastSigner() view returns (address)",
  "function setFastCap(address token, uint256 cap)",
  "function setFastSigner(address signer)",
]);
const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;

type Status = { capsLeft: string[]; retiredOn: boolean };

export function OwnerUniStockSafety() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [st, setSt] = useState<Status | null>(null);
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const caps = await Promise.all(UNI_SAFETY_CAPS.map((c) =>
        readContract(wagmiConfig, { chainId: CHAIN_ID, address: UNI_SAFETY_HUB, abi: HUB, functionName: "fastCap", args: [c.token] })));
      const signer = await readContract(wagmiConfig, { chainId: CHAIN_ID, address: UNI_SAFETY_RETIRED_HUB, abi: HUB, functionName: "fastSigner" });
      setSt({ capsLeft: UNI_SAFETY_CAPS.filter((c, i) => caps[i] > BigInt(c.cap)).map((c) => c.sym), retiredOn: !/^0x0{40}$/i.test(signer) });
    } catch { setSt(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const isOwner = !!address && address.toLowerCase() === OWNER.toLowerCase();

  async function run() {
    const acct = getAccount(wagmiConfig).address;
    if (!acct || !st) return;
    try {
      if (getAccount(wagmiConfig).chainId !== CHAIN_ID) await switchChain(wagmiConfig, { chainId: CHAIN_ID });
      for (const c of UNI_SAFETY_CAPS.filter((x) => st.capsLeft.includes(x.sym))) {
        setBusy(`Lowering ${c.sym}…`);
        const h = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: acct, address: UNI_SAFETY_HUB, abi: HUB, functionName: "setFastCap", args: [c.token as Address, BigInt(c.cap)] });
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash: h });
        if (rc.status !== "success") throw new Error(`${c.sym}: the cap change reverted`);
      }
      if (st.retiredOn) {
        setBusy("Turning off the retired hub…");
        const h = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: acct, address: UNI_SAFETY_RETIRED_HUB, abi: HUB, functionName: "setFastSigner", args: ["0x0000000000000000000000000000000000000000"] });
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash: h });
        if (rc.status !== "success") throw new Error("The retired hub change reverted");
      }
      toast({ kind: "ok", text: "Uni stock safety limits are in place" });
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 160) ?? "Stopped." });
    } finally {
      setBusy("");
      void load();
    }
  }

  const left = st ? st.capsLeft.length + (st.retiredOn ? 1 : 0) : null;
  return (
    <div className="glass mb-4 p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">Uni stock safety limits</h3>
        {left === 0 && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Done</span>}
      </div>
      <ul className="mb-3 space-y-1 text-[12px] text-mut">
        <li>Instant-buy cap per stock: about $50k ({st ? (st.capsLeft.length ? `${st.capsLeft.length} of ${UNI_SAFETY_CAPS.length} to lower` : "all set") : "checking…"})</li>
        <li>Retired hub fast minting: {st ? (st.retiredOn ? "on, turn off" : "off") : "checking…"}</li>
      </ul>
      {!isConnected ? <ConnectWallet /> : !isOwner ? (
        <p className="text-[12px] text-mut">Connect the owner wallet to sign.</p>
      ) : left ? (
        <button type="button" disabled={!!busy} onClick={() => void run()} className="btn-primary w-full disabled:opacity-50">
          {busy || `Sign ${left} step${left === 1 ? "" : "s"}`}
        </button>
      ) : null}
    </div>
  );
}
