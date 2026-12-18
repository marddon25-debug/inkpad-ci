import type { Metadata } from "next";
import { NearCreateRoute } from "@/components/near/NearRoutes";

export const metadata: Metadata = { title: "Launch on NEAR", description: "Launch a token on NEAR with UniPad: one account is the token and its curve; liquidity locked forever at graduation." };

/** /near/create?chain=near-testnet|near-mainnet: the launch form. */
export default async function NearCreatePage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const { chain } = await searchParams;
  return <NearCreateRoute chain={typeof chain === "string" ? chain : undefined} />;
}
