import type { Metadata } from "next";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkPortfolio } from "@/components/inkpad/InkPortfolio";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "Portfolio",
  description: `Your ETH and the ${INKPAD.name} tokens you hold on ${INKPAD.chainLabel}.`,
};

export default function InkPortfolioPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <h1 className="font-display text-[26px] font-bold leading-tight tracking-tight text-fg sm:text-[32px]">Portfolio</h1>
      <InkGate><InkPortfolio /></InkGate>
    </div>
  );
}
