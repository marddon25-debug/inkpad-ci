"use client";
// "Add Elysium to wallet": the network entry any wallet needs before an Elysium transaction. Works before connecting
// too (the browser's injected wallet), so a visitor can set the network up first. Shown on the Elysium chain page, the
// Elysium swap page and ElysPad's footer.
//
// Pressed on purpose, so it always ASKS the wallet to add Elysium (lib/elysium/network.ts addElysiumNetwork): a wallet
// that saved 99901 earlier under another name or RPC is offered ElysPad's RPC instead of being silently switched onto
// its old entry. The tick shows only while the wallet really is on Elysium (it used to stay "added" after the wallet
// moved away, or when nothing had been added at all).
import { useState } from "react";
import { useAccount } from "wagmi";
import { getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { addElysiumNetwork, ELYSIUM_ADD_PARAMS, isUserRejection, type Eip1193 } from "@/lib/elysium/network";

export function AddElysiumButton({ className = "btn-ghost btn-sm" }: { className?: string }) {
  const [state, setState] = useState<"" | "busy" | "ok" | string>("");
  const { isConnected, chainId } = useAccount();
  const add = async () => {
    setState("busy");
    try {
      const a = getAccount(wagmiConfig);
      const p = ((await a.connector?.getProvider()) ?? (globalThis as { ethereum?: Eip1193 }).ethereum) as Eip1193 | undefined;
      if (!p?.request) throw new Error("No browser wallet found: install one, or connect first.");
      await addElysiumNetwork(p);
      setState("ok");
    } catch (e) {
      // a "no" in the wallet is a choice, not a fault: back to the button, no red text
      setState(isUserRejection(e) ? "" : String((e as Error).message ?? e).slice(0, 140));
    }
  };
  const done = state === "ok" && (!isConnected || chainId === 99901);
  return (
    <span className="inline-flex max-w-full flex-col gap-1">
      <button
        type="button"
        className={className}
        disabled={state === "busy"}
        onClick={add}
        title={`Elysium · chain ID 99901 · HYPE · RPC ${ELYSIUM_ADD_PARAMS.rpcUrls[0]}`}
      >
        {done ? "On Elysium ✓" : state === "busy" ? "Check your wallet…" : "Add Elysium to wallet"}
      </button>
      {state && state !== "ok" && state !== "busy" && <span role="alert" className="break-words text-[11px] text-danger">{state}</span>}
    </span>
  );
}
