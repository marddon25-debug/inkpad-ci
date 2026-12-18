import type { Metadata } from "next";
import Link from "next/link";
import { CURVE } from "@/lib/starknet/curvePad";
import { STARKPAD_TG, STARKPAD_X } from "@/lib/starknet/starkpadToken";
import { starkpadClasses, starkpadContracts, thirdPartyContracts, voyagerClass, voyagerContract, type DocsContract } from "@/lib/starknet/docsContracts";
import { DocsCopy } from "@/components/starknet/DocsCopy";
import { FeeTable } from "@/components/starknet/FeeTable";
import { STARKPAD_FEES_V2_ON } from "@/lib/starknet/feeSchedule";

export const metadata: Metadata = {
  title: { absolute: "Docs and contracts · STARKPad" },
  description: "STARKPad's live Starknet contracts with Voyager links, how its bonding curve and fees work, how graduation to Ekubo works, safety notes and official links.",
  alternates: { canonical: "https://starkpad.fun/launchpad/starknet/docs" },
};

// STARKPad's public docs for users and listing reviewers. Server-rendered from the repo's config
// (lib/starknet/docsContracts.ts): every address and number below is read from curvePad.json / v2.json.

const pct = (bps: number) => `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
const strk = (raw: string) => (BigInt(raw) / 10n ** 18n).toLocaleString("en-US");
/** Ekubo's pool fee is a 0.128 fixed-point fraction. */
const poolFeeBps = Number((BigInt(CURVE.poolFee) * 10_000n + (1n << 127n)) >> 128n);
const SOCIALS = [
  { label: "Website", href: "https://starkpad.fun", text: "starkpad.fun" },
  { label: "X", href: STARKPAD_X, text: "@" + STARKPAD_X.split("/").pop() },
  { label: "Telegram", href: STARKPAD_TG, text: "t.me/" + STARKPAD_TG.split("/").pop() },
];

function Row({ c, href }: { c: DocsContract; href: (a: string) => string }) {
  return (
    <li className="border-t border-white/[0.06] py-3 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="text-sm font-semibold text-fg">{c.label}</span>
        {c.address ? (
          <span className="flex items-center gap-2">
            <a href={href(c.address)} target="_blank" rel="noreferrer" className="text-[12px] font-semibold text-acc hover:underline">Voyager</a>
            <DocsCopy value={c.address} label={c.label} />
          </span>
        ) : null}
      </div>
      <p className="mt-1 break-all font-mono text-[12px] text-fg/90" data-contract={c.key}>{c.address || "-"}</p>
      <p className="mt-1 text-[12.5px] leading-relaxed text-mut">{c.note}</p>
    </li>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24" data-docs-section>
      <h2 className="font-display text-base font-semibold text-[#EC796B]">{title}</h2>
      <div className="mt-2 space-y-2 text-sm leading-relaxed text-fg/85">{children}</div>
    </section>
  );
}

export default function StarkpadDocs() {
  const ours = starkpadContracts();
  return (
    <div className="mx-auto w-full max-w-2xl min-w-0 overflow-x-hidden">
      <Link href="/starknet" className="mb-3 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">← STARKPad</Link>
      <h1 className="font-display text-3xl font-semibold tracking-[-0.03em] text-white">Docs and contracts</h1>
      <p className="mt-2 text-sm text-mut">STARKPad is a token launchpad on Starknet: bonding-curve launches that graduate to Ekubo, direct pool launches, swaps and bridges. Every number below is read from the contracts&apos; deployed configuration.</p>

      <div className="glass mt-5 space-y-7 p-4 sm:p-6" data-docs>
        <Section id="contracts" title="Contracts (Starknet mainnet)">
          <ul>{ours.map((c) => <Row key={c.key} c={c} href={voyagerContract} />)}</ul>
        </Section>

        {STARKPAD_FEES_V2_ON && (
          <Section id="fees" title="Fees">
            <p>Every STARKPad fee on Starknet. Each one is shown again before you sign.</p>
            <FeeTable />
          </Section>
        )}

        <Section id="curve" title="How the bonding curve works">
          <p>Each curve launch creates a token with a fixed supply of 1,000,000,000 (6 decimals), minted once to the curve pad. The token has no owner, no mint function, no pause, no blacklist, no transfer tax and no upgrade path.</p>
          <p>793,100,000 tokens are sold on the curve. Prices follow a constant-product formula on virtual reserves: 1,073,000,000 virtual tokens against a virtual STRK reserve the creator picks, {strk(CURVE.defaultVirtualQuote)} STRK by default and never below {strk(CURVE.virtualQuoteFloor)} STRK. Buying raises the price and selling lowers it; every trade settles against the pad in STRK.</p>
          <p><span className="font-semibold text-fg">Fee split on the curve.</span> Every buy and every sell pays {pct(CURVE.protocolFeeBps)} to the platform fee wallet and {pct(CURVE.creatorFeeBps)} to the token&apos;s creator, {pct(CURVE.protocolFeeBps + CURVE.creatorFeeBps)} in total, counted on the trade&apos;s STRK value: a buy pays it on top of the cost, a sell has it taken from the proceeds. The fees are stamped on each launch when it is created; a later fee change applies only to future launches.</p>
        </Section>

        <Section id="graduation" title="How graduation works">
          <p>The buy that takes the last of the 793,100,000 curve tokens completes the curve. In the same transaction the pad moves the remaining 206,900,000 tokens and every STRK the curve raised into a full-range Ekubo pool, opened at the curve&apos;s final price. There is no graduation fee.</p>
          <p>Only the pad can open a launch&apos;s pool, so nobody can create it first at a different price. The pool position belongs to the curve pad, which has no function that withdraws the liquidity or moves the position: the liquidity is locked forever.</p>
          <p><span className="font-semibold text-fg">After graduation.</span> The token trades on Ekubo with a {pct(poolFeeBps)} pool fee. The pool&apos;s trading fees are collected by the pad and split {pct(CURVE.lpCreatorShareBps)} to the creator and {pct(10_000 - CURVE.lpCreatorShareBps)} to the platform.</p>
        </Section>

        <Section id="safety" title="Safety notes">
          <ul className="list-disc space-y-1.5 pl-5">
            <li>STARKPad never holds your keys or funds. Every transaction is built for you to check and sign in your own wallet.</li>
            <li>Graduated liquidity is locked forever. Only trading fees can be collected, never the liquidity.</li>
            <li>The platform owner can change fees for future launches only, within the pad&apos;s hard caps (2% platform, 1% creator per trade), and can pause new launches. Existing curves keep trading.</li>
            <li>The owner can reassign who earns a launch&apos;s creator rewards, for example after a community takeover, including to the token&apos;s holders. The liquidity never moves.</li>
            <li>Creators can turn on disclosed anti-snipe options for a launch window: a decaying premium, a max buy per wallet, or an allowlist. They are shown before you trade.</li>
            <li>Anyone can launch a token. A listing is not an endorsement. Most memecoins lose most or all of their value. Smart contracts can have bugs. See <Link href="/starknet/terms" className="text-acc hover:underline">terms and risks</Link>.</li>
          </ul>
        </Section>

        <Section id="classes" title="Class hashes">
          <ul>{starkpadClasses().map((c) => <Row key={c.key} c={c} href={voyagerClass} />)}</ul>
        </Section>

        <Section id="third-party" title="Third-party contracts STARKPad uses">
          <ul>{thirdPartyContracts().map((c) => <Row key={c.key} c={c} href={voyagerContract} />)}</ul>
        </Section>

        <Section id="links" title="Official links">
          <ul className="space-y-1.5">
            {SOCIALS.map((s) => (
              <li key={s.label} className="flex flex-wrap gap-x-2">
                <span className="w-20 shrink-0 text-mut">{s.label}</span>
                <a href={s.href} target="_blank" rel="noreferrer" className="break-all text-acc hover:underline">{s.text}</a>
              </li>
            ))}
          </ul>
          <p className="text-mut">More detail: <Link href="/starknet/whitepaper" className="text-acc hover:underline">whitepaper</Link>.</p>
        </Section>
      </div>
    </div>
  );
}
