import type { Metadata } from "next";
import Link from "next/link";
import { FeesDashboard } from "@/components/fees/FeesDashboard";

export const metadata: Metadata = {
  title: "Fees",
  description: "Creator fees pending and paid to date, LP fees and the platform share, per token, per creator and per chain.",
  alternates: { canonical: "/dev/fees" },
  robots: { index: false, follow: false },
};

/** Owner view: every launch's unclaimed fees. All figures are public chain reads; the only
 *  actions are permissionless collect / distribute calls the connected wallet signs. */
export default function FeesPage() {
  return (
    <div className="mx-auto max-w-5xl space-y-3">
      <Link href="/dev/admin" className="text-xs text-mut hover:text-fg">Back to admin</Link>
      <FeesDashboard />
    </div>
  );
}
