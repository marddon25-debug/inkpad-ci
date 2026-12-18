// /starknet/l1/tx/<hash> - one Starknet L1 transaction. DARK unless NEXT_PUBLIC_STARKNET_L1=1.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { L1TxView } from "@/components/starknet/l1/L1TxView";
import { STARKNET_L1 } from "@/lib/starknet/l1/flag";
import { normalizeHex32 } from "@/lib/starknet/l1/rpc";

export const metadata: Metadata = { title: { absolute: "Starknet L1 transaction · STARKPad" }, robots: { index: false, follow: false } };

export default async function StarknetL1TxPage({ params }: { params: Promise<{ hash: string }> }) {
  if (!STARKNET_L1) notFound();
  const hash = normalizeHex32((await params).hash);
  if (!hash) notFound();
  return <L1TxView hash={hash} />;
}
