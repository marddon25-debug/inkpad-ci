// /binary - Up / Down markets: pooled rounds on index, stock and crypto prices (components/binary,
// contracts in pushapp/binary-markets). DARK unless NEXT_PUBLIC_BINARY_MARKETS=1.
import type { Metadata } from "next";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { BinaryMarkets } from "@/components/binary/BinaryMarkets";
import { BINARY_MARKETS_ENABLED } from "@/lib/binary/config";

export const metadata: Metadata = {
  title: "Up / Down markets",
  description: "Pooled Up / Down rounds on the Nasdaq 100, the S&P 500, major US stocks and crypto. Winners split the pool; the platform takes a fixed, disclosed fee and never trades against you.",
  robots: { index: false, follow: false },
};

export default function BinaryPage() {
  if (!BINARY_MARKETS_ENABLED) notFound();
  return (
    <Suspense>
      <BinaryMarkets />
    </Suspense>
  );
}
