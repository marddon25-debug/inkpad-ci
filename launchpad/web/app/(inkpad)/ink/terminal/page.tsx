import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkTerminal } from "@/components/inkpad/InkTerminal";
import { InkEarly } from "@/components/inkpad/InkEarly";
import { inkApi } from "@/components/inkpad/inkChain";
import { withBase } from "@/lib/basePath";

export const metadata: Metadata = { title: "Terminal" };

/** INK Launcher's trading terminal: every token in a list beside the chart, the trades and the trade box. */
export default function InkTerminalRoute() {
  return <InkGate><InkEarly urls={[withBase("/api/ink-market"), inkApi.token("{t}"), withBase("/api/ink-market/{t}")]} /><div className="space-y-4"><InkPageHead compact title="Trade every" accent="Ink token." /><InkTerminal /></div></InkGate>;
}
