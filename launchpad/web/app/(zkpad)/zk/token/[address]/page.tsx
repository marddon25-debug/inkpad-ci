import type { Metadata } from "next";
import { ZkGate } from "@/components/zkpad/ZkGate";
import { ZkTokenPage } from "@/components/zkpad/ZkTokenPage";

// The tab shows the token's own ticker once it has been read (components/zkpad/ZkpadTheme.tsx setZkpadTitle).
export const metadata: Metadata = { title: "Token" };

export default async function ZkTokenRoute({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  return <ZkGate><ZkTokenPage address={address} /></ZkGate>;
}
