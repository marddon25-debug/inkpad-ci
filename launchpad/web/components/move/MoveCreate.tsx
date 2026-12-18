"use client";
import { useRouter } from "next/navigation";
import type { LaunchpadChain } from "@/lib/chains";
import dynamic from "next/dynamic";
import { NativePairing } from "@/components/PairingPicker";

// One chain's SDK per page: see MoveTrade.tsx.
const loading = () => <div className="glass p-4 text-sm text-mut">Loading the launch form…</div>;
const AptosCreate = dynamic(() => import("./AptosCreate").then((m) => m.AptosCreate), { ssr: false, loading });
const SuiCreate = dynamic(() => import("./SuiCreate").then((m) => m.SuiCreate), { ssr: false, loading });

/** In-app token creation on the UniPad Move launchpads. Dynamically imported (ssr:false) by the
 *  create page, so the wallet SDKs never load on SSR or for EVM chains. */
export function MoveCreate({ cfg }: { cfg: LaunchpadChain }) {
  const router = useRouter();
  const open = (id: string) => router.push(`/token/${id}?chain=${cfg.key}`);
  const form = cfg.move?.vm === "sui" ? <SuiCreate cfg={cfg} onCreated={open} /> : <AptosCreate cfg={cfg} onCreated={open} />;
  return (
    <div className="space-y-4">
      {form}
      <NativePairing chain={cfg.key} chainLabel={cfg.label} symbol={cfg.move?.vm === "sui" ? "SUI" : "APT"} />
    </div>
  );
}
