import type { Metadata } from "next";
import Link from "next/link";
import { SimLaunch } from "@/components/SimLaunch";

export const metadata: Metadata = {
  title: "Simulate a launch",
  description:
    "A quick, no-transaction dry run of an Arc launch: set your token, taxes and starting market cap, add a bundle, and see the resulting price, market cap, per-wallet supply, fees and what a follow-on buy or sell does - modelled on the live pad.",
  alternates: { canonical: "/simulate" },
};

/**
 * /simulate - an EASY dry run of the real Arc launch page.
 *
 * Thin shell over <SimLaunch/> (client). It computes everything locally from the SAME libraries the live pad uses -
 * lib/arcV4Math (the venue's seeded range + price), lib/arcV4Quote (the v4 single-range exact-in quote with the
 * fee-taking hook) and lib/arcAntiSnipe (the pro-rata bundle split). No chain, no fork, no transaction: it mirrors
 * /create (name, ticker, image, USDC pair, $5k opening mcap, Advanced taxes) plus a bundle step, then shows the
 * resulting numbers so a creator can try a launch before committing. "Launch for real" goes to /create.
 */
export default function SimulatePage() {
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h1 className="font-display text-2xl font-bold">
            Simulate <span className="text-gradient">before you launch</span>
          </h1>
          <p className="hint mt-1">
            Set it up like the real thing, add a bundle, and see the price, market cap, per-wallet supply and fees.
            Nothing is signed or sent - the math is the live pad&apos;s.
          </p>
        </div>
        <Link href="/create" className="btn-ghost btn-sm">
          Launch for real
        </Link>
      </header>

      <SimLaunch />
    </div>
  );
}
