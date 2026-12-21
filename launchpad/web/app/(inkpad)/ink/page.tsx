import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkHome as InkLanding } from "@/components/inkpad/InkHome";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = { title: { absolute: INKPAD.title } };

/** INK Launcher's home: the landing sections, then Discover's full board. */
export default function InkHome() {
  return <InkGate><InkLanding /></InkGate>;
}
