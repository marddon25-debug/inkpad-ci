import type { Metadata } from "next";
import Link from "next/link";
import { feePct, STARKPAD_FEES, STARKPAD_FEES_V2_ON } from "@/lib/starknet/feeSchedule";

export const metadata: Metadata = {
  title: { absolute: "Terms and risks · STARKPad" },
  description: "What STARKPad does, what it charges, and the risks of launching, trading and bridging tokens on Starknet.",
  alternates: { canonical: "https://starkpad.fun/launchpad/starknet/terms" },
};

// STARKPad's own terms (the site's /terms page is UniPad's, and starkpad.fun sends /terms home).
// Short on purpose: each line is a plain fact about what the code does.
// With the V2 fee schedule (NEXT_PUBLIC_STARKPAD_FEES_V2) the fee line is built from lib/starknet/feeSchedule.ts.
const F2 = STARKPAD_FEES;
const V2_FEES_TEXT = `STARKPad's fees are shown before you sign: an app fee of ${feePct(F2.swapBps)} on swaps and a direct launch's opening buy made through this app, and none on tokens that already pay STARKPad an on-chain fee. A trade on a bonding curve pays only the curve's fees (${feePct(F2.curve.protocolBps)} platform and ${feePct(F2.curve.creatorBps)} creator on launches made now). Curve bundles and Bulk buy pay ${feePct(F2.launchBundleBps ?? F2.swapBps)} on top; the bundle page ${feePct(F2.deskBundleBps)} per wallet trade. Bridges ${feePct(F2.bridgeBps)}. Launching is free. Direct pool launches carry STARKPad's on-chain fee (${feePct(F2.onchainPlatform.defaultBps)} on launches made now) inside the pool fee.`;
const SECTIONS: { h: string; p: string[] }[] = [
  {
    h: "What STARKPad is",
    p: [
      "Software that builds Starknet transactions for you to check and sign in your own wallet: token launches, swaps, bridges, burns and locks.",
      "STARKPad never holds your keys or your funds. Every transaction is signed by you and runs on Starknet and the third-party protocols it uses (Ekubo, AVNU, Layerswap, LI.FI, Relay, KyberSwap, Jupiter, Circle CCTP).",
    ],
  },
  {
    h: "Fees",
    p: [
      STARKPAD_FEES_V2_ON ? V2_FEES_TEXT : "STARKPad's fees are shown before you sign: an app fee of 1% on swaps, bundle buys and a direct launch's opening buy made through this app, on top of any on-chain fee the token itself charges. Curve bundle buys pay both the app fee and the curve's own fees; a single trade on a bonding curve, including your own dev buy, pays only the curve's fees. Also 1% on bridges, 1% of the supply of each direct pool launch (curve launches pay no supply fee), and a share of the trading fees of STARKPad launch pools.",
      "Network gas, pool fees, bridge fees and any creator tax are on top, also shown before you sign.",
    ],
  },
  {
    h: "Risks",
    p: [
      "Tokens launched here are made by anyone. Most memecoins lose most or all of their value. Only use money you can afford to lose.",
      "Prices move between the quote and the fill. Thin pools mean high price impact. A transaction can revert and still cost gas.",
      "Bridges and swaps depend on outside protocols, which can be slow, paused or fail. Smart contracts can have bugs.",
      "Locked liquidity and locks cannot be undone, by you or by STARKPad. Burns are permanent.",
      "For curve launches and for launches on locker v5 or the fee locker, STARKPad may reassign a launch's creator rewards (its share of pool fees) and tax receiver, for example after a community takeover, including to the token's holders. Its liquidity always stays locked.",
    ],
  },
  {
    h: "Listings and badges",
    p: [
      "A token on the board is not an endorsement. \"Official\" marks STARKPad's own launches. \"KYC verified\" means STARKPad checked the creator's identity; it is not a promise about the token.",
    ],
  },
  {
    h: "Your responsibility",
    p: [
      "You are responsible for what you sign, for the addresses you send to, and for following the laws where you live. Don't use STARKPad where it is not allowed.",
      "STARKPad is provided as is, with no warranty. It is not financial advice.",
    ],
  },
];

export default function StarkpadTerms() {
  return (
    <div className="mx-auto max-w-2xl">
      <Link href="/starknet" className="mb-3 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">← STARKPad</Link>
      <h1 className="font-display text-3xl font-semibold tracking-[-0.03em] text-white">Terms and risks</h1>
      <div className="glass mt-5 space-y-6 p-5 sm:p-6">
        {SECTIONS.map((s) => (
          <section key={s.h}>
            <h2 className="font-display text-base font-semibold text-[#EC796B]">{s.h}</h2>
            <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-fg/85">
              {s.p.map((t) => <li key={t}>{t}</li>)}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
