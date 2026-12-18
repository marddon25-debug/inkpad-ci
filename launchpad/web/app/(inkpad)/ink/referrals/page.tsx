import type { Metadata } from "next";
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
      <h1 className="font-display text-[26px] font-bold leading-tight tracking-tight text-fg sm:text-[32px]">Referrals</h1>
      <InkReferrals />
    </div>
  );
}
