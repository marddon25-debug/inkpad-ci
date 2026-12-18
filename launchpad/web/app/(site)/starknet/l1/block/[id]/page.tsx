// /starknet/l1/block/<height | hash | latest> - one Starknet L1 block. DARK unless NEXT_PUBLIC_STARKNET_L1=1.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { L1BlockView } from "@/components/starknet/l1/L1BlockView";
import { STARKNET_L1 } from "@/lib/starknet/l1/flag";
import { normalizeHex32 } from "@/lib/starknet/l1/rpc";

export const metadata: Metadata = { title: { absolute: "Starknet L1 block · STARKPad" }, robots: { index: false, follow: false } };

export default async function StarknetL1BlockPage({ params }: { params: Promise<{ id: string }> }) {
  if (!STARKNET_L1) notFound();
  const { id } = await params;
  const raw = id;
  const blockId = raw === "latest" || /^[0-9]{1,15}$/.test(raw) ? raw : normalizeHex32(raw);
  if (!blockId) notFound();
  return <L1BlockView id={blockId} />;
}
