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
    <div className="mx-auto max-w-4xl"><InkGate><InkPortfolio /></InkGate></div>
  );
}
