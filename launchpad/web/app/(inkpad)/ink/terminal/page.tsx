import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTerminal } from "@/components/inkpad/InkTerminal";

export const metadata: Metadata = { title: "Terminal" };

/** INK Launcher's trading terminal: every token in a list beside the chart, the trades and the trade box. */
export default function InkTerminalRoute() {
  return <InkGate><InkTerminal /></InkGate>;
}
