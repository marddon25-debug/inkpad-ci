import type { Metadata } from "next";
import { NearTokenRoute } from "@/components/near/NearRoutes";

export const metadata: Metadata = { title: "NEAR market", description: "An UniPad token on NEAR: price, curve, trades, holders and trading." };

const safeDecode = (s: string) => {
  try { return decodeURIComponent(s); } catch { return s; }
};

/** /near/<token account>?chain=near-testnet|near-mainnet: one market. */
export default async function NearTokenPage({ params, searchParams }: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ [k: string]: string | string[] | undefined }>;
}) {
  const [{ token }, { chain }] = await Promise.all([params, searchParams]);
  return <NearTokenRoute chain={typeof chain === "string" ? chain : undefined} token={safeDecode(token)} />;
}
