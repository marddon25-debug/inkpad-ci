// /starknet/l1/account/<address> - one Starknet L1 account, read-only. DARK unless NEXT_PUBLIC_STARKNET_L1=1.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { L1AccountView } from "@/components/starknet/l1/L1AccountView";
import { STARKNET_L1 } from "@/lib/starknet/l1/flag";
import { normalizeHex32 } from "@/lib/starknet/l1/rpc";

export const metadata: Metadata = { title: { absolute: "Starknet L1 account · STARKPad" }, robots: { index: false, follow: false } };

export default async function StarknetL1AccountPage({ params }: { params: Promise<{ address: string }> }) {
  if (!STARKNET_L1) notFound();
  const address = normalizeHex32((await params).address);
  if (!address) notFound();
  return <L1AccountView address={address} />;
}
