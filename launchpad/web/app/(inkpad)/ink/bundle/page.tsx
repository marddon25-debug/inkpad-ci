import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkBundle } from "@/components/inkpad/InkBundle";

export const metadata: Metadata = { title: "Bundler" };

/** INK Launcher's bundler: one token bought and sold from many wallets, each wallet its own trader. */
export default async function InkBundleRoute({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  const t = /^0x[0-9a-fA-F]{40}$/.test(String(token ?? "")) ? String(token) : undefined;
  return <InkGate><InkBundle initialToken={t} /></InkGate>;
}
