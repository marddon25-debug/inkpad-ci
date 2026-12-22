import type { Metadata } from "next";
import Link from "next/link";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkPadFactsTable } from "@/components/inkpad/InkPadFacts";
import { inkChain } from "@/components/inkpad/inkChain";
import { inkPadKeepsDevShare } from "@/lib/inkpad/devShare";
import { PERMIT2, UNI_ROUTER } from "@/lib/inkpad/oneStep";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "How it works",
  description: `How ${INKPAD.name} works: one-transaction launches on ${INKPAD.chainLabel}, each token's own Uniswap v4 pool, the fees and the contracts.`,
};

const H2 = "lq-h3";
const P = "text-[14px] leading-relaxed text-mut";
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

export default function InkDocsPage() {
  // The same chain row the app trades through (lib/chains.ts "ink-mainnet"). Empty until the pad is deployed.
  const cfg = inkChain();
  const c = (cfg?.contracts ?? {}) as Record<string, string | undefined>;
  const contracts: [string, string | undefined, string][] = [
    ["Launchpad", c.launchpad, "Creates tokens and sets their rules"],
    ["Pool venue", c.router, "Opens each token's Uniswap v4 pool at launch, holds its liquidity, and trades it"],
    ["Fee router", c.padFeeRouter, "Sets the site fee, and carries a trade in any pair but ETH"],
    ["Uniswap router", c.router && UNI_ROUTER, "Uniswap's own router. A pool token paired with ETH is bought and sold through it in one transaction, with the same fees"],
    ["Permit2", c.router && PERMIT2, "Uniswap's allowance contract. The first sell of a token asks your wallet for two allowances: the token to Permit2, and the Uniswap router in it for 30 days. After that a sell is one confirmation"],
    ["WETH", c.weth, "Wrapped ETH, the coin an ETH-paired token trades against"],
  ];
  const shown = contracts.filter((r): r is [string, string, string] => isAddr(r[1]));
  const explorer = cfg?.explorer || INKPAD.explorer;

  return (
    <article className="mx-auto max-w-3xl space-y-9">
      <InkPageHead icon="page" title={`How ${INKPAD.name}`} accent="works." />

      <section className="space-y-3">
        <h2 className={H2}>Launching</h2>
        <ol className={`list-decimal space-y-2 pl-5 ${P}`}>
          <li>You name the token, give it a logo and a link, and pick the coin it trades against (ETH, USDC or another listed coin) and its opening market cap. One transaction creates it with a fixed supply of 1,000,000,000 and opens its market. No more can ever be minted.</li>
          <li>The supply goes into the token&apos;s own Uniswap v4 pool on {INKPAD.chainLabel}. You add no liquidity, and it trades from the first block.</li>
          <li>You can buy some yourself in the same transaction as the launch, so nobody can buy before you. That same buy can cover up to 20 other wallets: right after the launch lands, your wallet sends each one its share.</li>
          <li>A small share of every new token&apos;s supply goes to the platform at launch. The exact share is in the table below, read from the contract.</li>
          {inkPadKeepsDevShare(c.launchpad) && <li>A token launched by {INKPAD.name}&apos;s own wallet keeps 30% of its supply in that wallet, sent in the launch transaction. The rest goes into the pool. No other launch keeps a share back.</li>}
        </ol>
        <p><Link href="/ink/launch" prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Launch a token</Link></p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>The pool</h2>
        <p className={P}>
          Every token trades on its own Uniswap v4 pool on {INKPAD.chainLabel}. The pool&apos;s own fee is 0%. A trade pays the platform fee in the table below and the token&apos;s creator tax where one is set, both taken by the pad&apos;s contract on the pool. A trade made on this site also pays a 0.3% site fee, the rate set in the site&apos;s fee router (read from that contract on 18 December 2026). The trade box lists each fee before you sign.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Fees and limits</h2>
        <p className={P}>Read from the pad contract as this page opened. A dash means the read did not come back; it is never a guess.</p>
        <InkGate><div className="card px-5 py-2"><InkPadFactsTable /></div></InkGate>
        <p className={P}>
          A creator sets the creator tax at launch, up to the cap in the table. The token page shows the tax a trade pays.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Getting ETH onto {INKPAD.chainLabel}</h2>
        <p className={P}>
          A token trades against the coin its creator picked: ETH, USDC or another listed coin on {INKPAD.chainLabel}. The <Link href="/ink/bridge" prefetch={false} className="font-semibold text-acc hover:underline">Bridge</Link> page moves ETH or USDC in from another chain and back out again. It shows the route, the time and every fee before you sign.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>What is shown, and when</h2>
        <ul className={`list-disc space-y-2 pl-5 ${P}`}>
          <li>Prices, market caps, liquidity, holders and volume are read from {INKPAD.chainLabel}. A figure that could not be read is shown as a dash.</li>
          <li>A trade appears in a token&apos;s chart and trade list only after its transaction has landed on chain.</li>
          <li>A token&apos;s name, logo, description and links are written by its creator. {INKPAD.name} does not check them.</li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Contracts</h2>
        <p className={P}>On {INKPAD.chainLabel} (chain {INKPAD.chainId}). Each link opens the contract on the explorer.</p>
        {shown.length ? (
          <div className="card divide-y divide-white/[0.06] px-5 py-1" data-ink-contracts>
            {shown.map(([name, address, what]) => (
              <div key={name} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <span className="text-[14px] font-semibold text-fg">{name}</span>
                  <a href={`${explorer}/address/${address}`} target="_blank" rel="noopener noreferrer" className="tap num break-all text-[12.5px] text-acc hover:underline">{address}</a>
                </div>
                <p className="mt-0.5 text-[12.5px] text-mut">{what}</p>
              </div>
            ))}
          </div>
        ) : (
          <p className={P}>-</p>
        )}
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Risk</h2>
        <p className={P}>
          Anyone can launch a token here, and most new tokens lose value. Only trade what you can afford to lose. Nothing on {INKPAD.name} is financial advice.
        </p>
      </section>
    </article>
  );
}
