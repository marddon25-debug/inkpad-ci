import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkDiscover } from "@/components/inkpad/InkDiscover";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = { title: { absolute: INKPAD.title } };

/** INK Launcher's home: Discover. */
export default function InkHome() {
  return <InkGate><InkDiscover /></InkGate>;
}
