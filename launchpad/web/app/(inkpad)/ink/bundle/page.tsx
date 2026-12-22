import type { Metadata } from "next";
import { Suspense } from "react";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkBundle } from "@/components/inkpad/InkBundle";

export const metadata: Metadata = { title: "Bundler" };

/** INK Launcher's bundler: one token bought and sold from many wallets, each wallet its own trader. (?token= is read in the
 *  browser, so every visitor gets the same kept page.) */
export default function InkBundleRoute() {
  return <InkGate><Suspense><InkBundle /></Suspense></InkGate>;
}
