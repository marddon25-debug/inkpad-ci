// /copytrade/traders - the ranked top-traders snapshot, for the platform owner only (the list is
// served by app/api/copytrade/traders against an owner signature; it is not in any public bundle).
import type { Metadata } from "next";
import { TradersDesk } from "@/components/copytrade/TradersDesk";

export const metadata: Metadata = { title: "Copytrade traders", robots: { index: false, follow: false } };

export default function CopyTradeTradersPage() {
  return <TradersDesk />;
}
