// /starknet/l1 - Starknet L1 explorer prototype (components/starknet/l1, lib/starknet/l1). DARK unless
// NEXT_PUBLIC_STARKNET_L1=1; the node it reads is STARKNET_L1_RPC_URL (server-side), and nothing here signs.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { L1Explorer } from "@/components/starknet/l1/L1Explorer";
import { STARKNET_L1 } from "@/lib/starknet/l1/flag";

export const metadata: Metadata = {
  title: { absolute: "Starknet L1 explorer · STARKPad" },
  description: "Blocks, transactions and accounts of Starknet L1, the post-quantum base layer for STRK, read from a development network.",
  robots: { index: false, follow: false },
};

export default function StarknetL1Page() {
  if (!STARKNET_L1) notFound();
  return <L1Explorer />;
}
