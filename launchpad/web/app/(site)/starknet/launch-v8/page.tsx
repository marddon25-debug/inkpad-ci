// /starknet/launch-v8 - the STARKPad all-in-one launcher (components/starknet/v8/LaunchV8.tsx). DARK (404) unless
// NEXT_PUBLIC_STARKPAD_V8=1 and lib/starknet/v8.json names the deployed locker and token class.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { T } from "@/lib/i18n/client";
import { LaunchV8 } from "@/components/starknet/v8/LaunchV8";
import { V8 } from "@/lib/starknet/launcherV8/config";

export const metadata: Metadata = {
  title: { absolute: "Launch a token · STARKPad" },
  description: "Launch a Starknet token with locked liquidity, holder rewards, buyback, anti-snipe protection and staking, in one transaction.",
  robots: { index: false, follow: false },
};

export default function LaunchV8Page() {
  if (!V8) notFound();
  return (
    <main className="mx-auto w-full max-w-2xl space-y-3 px-3 py-5">
      <h1 className="text-lg font-bold"><T>Launch a token</T></h1>
      <LaunchV8 />
    </main>
  );
}
