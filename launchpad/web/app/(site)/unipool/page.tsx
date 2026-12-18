// /unipool - UniPad's own Uniswap v4 pools (fees the owner and the platform set, from zero) and their shared,
// self-running order books (components/unipool).
import type { Metadata } from "next";
import { Suspense } from "react";
import { UniPoolStudio } from "@/components/unipool/UniPoolStudio";

export const metadata: Metadata = {
  title: "UniPool",
  description: "UniPad's own Uniswap v4 pools on Arc with fees you set, plus an order book anyone can supply. Trades fill from the book and the pool, whichever pays more.",
};

export default function UniPoolPage() {
  return (
    <Suspense>
      <UniPoolStudio />
    </Suspense>
  );
}
