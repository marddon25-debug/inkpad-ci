import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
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
      <InkPageHead kicker="Your wallet" title="Your" accent="portfolio." />
      <InkGate><InkPortfolio /></InkGate>
    </div>
  );
}
