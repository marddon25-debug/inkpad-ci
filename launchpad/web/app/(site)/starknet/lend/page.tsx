// /starknet/lend: the friends lending pool (cairo/friends_lend). A 404 until NEXT_PUBLIC_STARKPAD_LEND holds the
// deployed address, and never indexed: it is an internal, friends-only page reached by its link.
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { friendsLendOn } from "@/lib/starknet/friendsLend";
import { LendPanel } from "@/components/starknet/LendPanel";

export const metadata: Metadata = {
  title: { absolute: "Lend · STARKPad" },
  description: "Friends lending pool on Starknet: lock USDC, borrow tokens, repay the same amount and get the USDC back. No interest.",
  robots: { index: false, follow: false },
};

export default function LendPage() {
  if (!friendsLendOn()) notFound();
  return (
    <div className="mx-auto max-w-[560px] space-y-4">
      <div>
        <Link href="/starknet" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← STARKPad</Link>
        <h1 className="font-display text-xl font-semibold">Lend</h1>
        <p className="text-[12px] text-mut">Friends only. Lock USDC, borrow tokens, repay the same amount and get your USDC back. No interest, no liquidation.</p>
      </div>
      <LendPanel />
    </div>
  );
}
