import type { Metadata } from "next";
import { NearFeedRoute } from "@/components/near/NearRoutes";

export const metadata: Metadata = { title: "NEAR launches", description: "UniPad on NEAR: bonding-curve launches that graduate into a locked Ref Finance pool." };

/** /near?chain=near-testnet|near-mainnet: the factory's launches, newest first. */
export default async function NearPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const { chain } = await searchParams;
  return <NearFeedRoute chain={typeof chain === "string" ? chain : undefined} />;
}
