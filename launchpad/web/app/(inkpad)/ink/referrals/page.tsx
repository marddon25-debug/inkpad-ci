import type { Metadata } from "next";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkReferrals } from "@/components/inkpad/InkReferrals";
import { notFound } from "next/navigation";
import { INKPAD, inkReferralsOn } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "Referrals",
  description: `Share your ${INKPAD.name} link and earn a share of the fees the traders you bring pay.`,
};

export default function InkReferralsPage() {
  if (!inkReferralsOn()) notFound(); // switched off until an Ink trade can credit a referrer and the shared store is on
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <InkPageHead kicker="Referrals" title="Share and" accent="earn." />
      <InkReferrals />
    </div>
  );
}
