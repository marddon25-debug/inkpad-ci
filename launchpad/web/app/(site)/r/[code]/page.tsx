import { redirect } from "next/navigation";
import { decodeRef } from "@/lib/referralCode";

// Short referral link: /r/<base62> decodes straight back to the referrer address and lands with
// ?ref=<address>, which ReferralCapture (site layout) stores first-touch and strips. Destination
// is the BRIDGE by default; `?to=app` lands on the launchpad home (for buyer/deployer referrals).
export default async function RefRedirect({ params, searchParams }: { params: Promise<{ code: string }>; searchParams: Promise<{ to?: string }> }) {
  const { code } = await params;
  const { to } = await searchParams;
  const addr = decodeRef(code);
  const dest = to === "app" ? "/" : "/bridge";
  redirect(addr ? `${dest}${dest.includes("?") ? "&" : "?"}ref=${addr}` : dest);
}
