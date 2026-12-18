import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTokenPage } from "@/components/inkpad/InkTokenPage";

// The tab shows the token's own ticker once it has been read (components/inkpad/InkpadTheme.tsx setInkpadTitle).
export const metadata: Metadata = { title: "Token" };

export default async function InkTokenRoute({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  return <InkGate><InkTokenPage address={address} /></InkGate>;
}
