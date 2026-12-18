// /starknet/l1/account - "My L1 account": a read-only view of an address this browser remembers (no key is asked
// for or held; v1 signs nothing). DARK unless NEXT_PUBLIC_STARKNET_L1=1.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { L1MyAccount } from "@/components/starknet/l1/L1AccountView";
import { STARKNET_L1 } from "@/lib/starknet/l1/flag";

export const metadata: Metadata = { title: { absolute: "My Starknet L1 account · STARKPad" }, robots: { index: false, follow: false } };

export default function StarknetL1MyAccountPage() {
  if (!STARKNET_L1) notFound();
  return <L1MyAccount />;
}
