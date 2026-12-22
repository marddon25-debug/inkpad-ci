import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTerminal } from "@/components/inkpad/InkTerminal";

export const metadata: Metadata = { title: "Terminal" };

/** INK Launcher's trading terminal: every token in a list beside the chart, the trades and the trade box. */
export default function InkTerminalRoute() {
  return <InkGate><div className="space-y-4"><InkPageHead compact kicker="Terminal" title="Trade every" accent="Ink token." /><InkTerminal /></div></InkGate>;
}
