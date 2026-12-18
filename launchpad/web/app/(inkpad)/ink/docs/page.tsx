import type { Metadata } from "next";
import Link from "next/link";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkPadFactsTable } from "@/components/inkpad/InkPadFacts";
import { inkChain } from "@/components/inkpad/inkChain";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = {
  title: "How it works",
  description: `How ${INKPAD.name} works: one-transaction launches on ${INKPAD.chainLabel}, the bonding curve, graduation, fees and the contracts.`,
};

const H2 = "font-display text-[18px] font-semibold leading-tight text-fg md:text-[20px]";
const P = "text-[14px] leading-relaxed text-mut";
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

export default function InkDocsPage() {
  // The same chain row the app trades through (lib/chains.ts "ink-mainnet"). Empty until the pad is deployed.
  const cfg = inkChain();
  const c = (cfg?.contracts ?? {}) as Record<string, string | undefined>;
  const contracts: [string, string | undefined, string][] = [
    ["Launchpad", c.launchpad, "Creates tokens, runs the bonding curve, takes the trade fee"],
    ["Pool venue", c.router, "Opens each token's Uniswap v4 pool when its curve fills, holds the locked liquidity, and trades it"],
    ["Fee router", c.padFeeRouter, "Adds the app fee to a trade made here"],
    ["Bundler", c.bundler, "Buys for several wallets in the launch transaction"],
    ["WETH", c.weth, "The asset every curve is priced in"],
  ];
  const shown = contracts.filter((r): r is [string, string, string] => isAddr(r[1]));
  const explorer = cfg?.explorer || INKPAD.explorer;

  return (
    <article className="mx-auto max-w-3xl space-y-9">
      <header>
        <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-acc">The {INKPAD.chainLabel} launchpad</p>
        <h1 className="mt-3 font-display text-[28px] font-bold leading-tight tracking-tight text-fg sm:text-[34px]">How {INKPAD.name} works</h1>
        <p className={`mt-3 ${P}`}>
          Anyone can launch a token on {INKPAD.chainLabel} in one transaction, and anyone can trade it from the first block. The contracts hold the rules: this page states them and shows where to check each one.
        </p>
      </header>

      <section className="space-y-3">
        <h2 className={H2}>Launching</h2>
        <ol className={`list-decimal space-y-2 pl-5 ${P}`}>
          <li>You name the token and pick its starting price. One transaction creates it with a fixed supply of 1,000,000,000 and opens its market. No more can ever be minted.</li>
          <li>The market starts on a bonding curve priced in ETH. The curve holds 800,000,000 tokens: every buy moves the price up, every sell moves it down, and there is always a price to trade at.</li>
          <li>You can buy some yourself in the same transaction as the launch, and buy for up to 20 other wallets too (a bundle), so nobody can buy before you.</li>
          <li>A small share of every new token&apos;s supply goes to the platform at launch. The exact share is in the table below, read from the contract.</li>
        </ol>
        <p><Link href="/ink/launch" prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Launch a token</Link></p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Graduation</h2>
        <p className={P}>
          When the curve has raised four times its starting liquidity (8 ETH on the standard curve), it is full. The ETH it raised and the tokens set aside for the pool become the token&apos;s own Uniswap v4 pool on {INKPAD.chainLabel}. The pool&apos;s own fee is 0%: the only fees on a trade are the platform fee and the creator tax in the table below, taken by the pad&apos;s contract on the pool, whichever app or router the trade comes through. The liquidity is held by the pad&apos;s venue contract and cannot be withdrawn by anyone for 90 days. After that the platform can withdraw all of it, both the ETH side and the token side; a pool whose liquidity was withdrawn has nothing left to trade against unless liquidity is added again.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Fees and limits</h2>
        <p className={P}>Read from the pad contract as this page opened. A dash means the read did not come back; it is never a guess.</p>
        <InkGate><div className="card px-5 py-2"><InkPadFactsTable /></div></InkGate>
        <p className={P}>
          On the curve a trade pays the pad&apos;s trade fee and the token&apos;s own creator tax, if its creator set one. A creator can also set a higher anti-snipe tax for the first minutes of a launch: the part above the creator tax goes to the platform, and the token page shows the tax a trade pays right now. After graduation the pad&apos;s curve fee no longer applies: a trade pays the pool&apos;s own fee, the platform fee, the creator tax, and this app&apos;s swap fee when it is made here. The creator tax is paid to the token&apos;s creator; the platform can take a share of it, at most half (the table shows the share now). The trade box shows the fees and the least you will receive before you sign.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Getting ETH onto {INKPAD.chainLabel}</h2>
        <p className={P}>
          Curve launches and their trades are paid in ETH on {INKPAD.chainLabel}; a pool launch can pair with USDC or another listed coin instead. The <Link href="/ink/bridge" prefetch={false} className="font-semibold text-acc hover:underline">Bridge</Link> page moves ETH or USDC in from another chain and back out again. It shows the route, the time and every fee before you sign.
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
                  <a href={`${explorer}/address/${address}`} target="_blank" rel="noopener noreferrer" className="num break-all text-[12.5px] text-acc hover:underline">{address}</a>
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
