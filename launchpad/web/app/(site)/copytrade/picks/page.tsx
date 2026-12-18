// /copytrade/picks - the owner's watched wallets with live stats (owner-only, like /copytrade/traders).
import type { Metadata } from "next";
import { PicksDesk } from "@/components/copytrade/PicksDesk";

export const metadata: Metadata = { title: "My picks", robots: { index: false, follow: false } };

export default function CopyTradePicksPage() {
  return <PicksDesk />;
}
