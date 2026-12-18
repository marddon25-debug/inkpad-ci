import type { Metadata } from "next";
import Link from "next/link";
import manifest from "@/lib/generated/zksync-mainnet.json";
import { ZKSYNC, parseZkSyncDeployment } from "@/lib/zksync/profile";
import { ZkGate } from "@/components/zkpad/ZkGate";
import { ZkPadFactsTable } from "@/components/zkpad/ZkPadFacts";
import { ZKPAD } from "@/lib/zkpad/site";

export const metadata: Metadata = {
  title: "How it works",
  description: `How ${ZKPAD.name} works: one-transaction launches on ${ZKPAD.chainLabel}, the bonding curve, graduation, fees and the contracts.`,
};

const H2 = "font-display text-[18px] font-semibold leading-tight text-fg md:text-[20px]";
const P = "text-[14px] leading-relaxed text-mut";

export default function ZkDocsPage() {
  // The same manifest the app trades through (lib/generated/zksync-mainnet.json), checked field by field when parsed.
  const d = parseZkSyncDeployment(manifest.deployment);
  const contracts: [string, string, string][] = [
    ["Launchpad", d.contracts.launchpad, "Creates tokens, runs the bonding curve, takes the trade fee"],
    ["Curve graduator", d.contracts.curveGraduator ?? "", "Moves a filled curve's liquidity to PancakeSwap v2"],
    ["Liquidity locker", d.contracts.curveV2Locker ?? "", "Holds a graduated market's LP for the lock period"],
    ["Launch router", d.contracts.router, "Trades tokens launched straight into a pool"],
    ["Pool locker", d.contracts.locker, "Holds the LP of pool launches"],
    ["PancakeSwap v2 router", ZKSYNC.v2Router, "Where graduated tokens trade (PancakeSwap's own contract)"],
    ["WETH", ZKSYNC.weth, "The asset every curve is priced in"],
  ].filter((r): r is [string, string, string] => /^0x[0-9a-fA-F]{40}$/.test(r[1]));

  return (
    <article className="mx-auto max-w-3xl space-y-9">
      <header>
        <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-acc">{ZKPAD.chainLabel} launchpad {ZKPAD.lineage}</p>
        <h1 className="mt-3 font-display text-[28px] font-bold leading-tight tracking-tight text-fg sm:text-[34px]">How {ZKPAD.name} works</h1>
        <p className={`mt-3 ${P}`}>
          {ZKPAD.name} is the {ZKPAD.chainLabel} launchpad from the team behind{" "}
          <a href={ZKPAD.starkpadUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-acc hover:underline">STARKPad</a>.
          Anyone can launch a token in one transaction, and anyone can trade it from the first block. The contracts hold the rules: this page states them and shows where to check each one.
        </p>
      </header>

      <section className="space-y-3">
        <h2 className={H2}>Launching</h2>
        <ol className={`list-decimal space-y-2 pl-5 ${P}`}>
          <li>You name the token and pick its starting price. One transaction creates it with a fixed supply of 1,000,000,000 and opens its market. No more can ever be minted.</li>
          <li>The market starts on a bonding curve priced in ETH. The curve holds 800,000,000 tokens: every buy moves the price up, every sell moves it down, and there is always a price to trade at.</li>
          <li>You can buy some yourself in the same transaction as the launch, so nobody can buy before you.</li>
        </ol>
        <p><Link href="/zk/launch" prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Launch a token</Link></p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Graduation</h2>
        <p className={P}>
          When the curve has raised four times its starting liquidity (8 ETH on the standard curve), it is full. The ETH it raised and the remaining 200,000,000 tokens become a PancakeSwap v2 pool, and the pool&apos;s LP tokens go to the locker for 90 days. From then on the token trades on PancakeSwap like any other, here or anywhere else.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Fees and limits</h2>
        <p className={P}>Read from the pad contract as this page opened. A dash means the read did not come back; it is never a guess.</p>
        <ZkGate><div className="card px-5 py-2"><ZkPadFactsTable /></div></ZkGate>
        <p className={P}>
          On the curve a trade pays the pad&apos;s trade fee and the token&apos;s own creator tax, if its creator set one. A creator can also set a higher anti-snipe tax for the first minutes of a launch: the part above the creator tax goes to the platform, and the token page shows the tax a trade pays right now. After graduation the pad&apos;s curve fee no longer applies: a trade pays the pool&apos;s own fee, the small platform fee built into the token, the creator tax, and this app&apos;s swap fee when it is made here. The trade box shows the fees and the least you will receive before you sign.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>What is shown, and when</h2>
        <ul className={`list-disc space-y-2 pl-5 ${P}`}>
          <li>Prices, market caps, liquidity, holders and volume are read from {ZKPAD.chainLabel}. A figure that could not be read is shown as a dash.</li>
          <li>A trade appears in a token&apos;s chart and trade list only after its transaction has landed on chain.</li>
          <li>A token&apos;s name, logo, description and links are written by its creator. {ZKPAD.name} does not check them.</li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Contracts</h2>
        <p className={P}>On {ZKPAD.chainLabel} (chain {ZKPAD.chainId}). Each link opens the contract on the explorer.</p>
        <div className="card divide-y divide-white/[0.06] px-5 py-1">
          {contracts.map(([name, address, what]) => (
            <div key={name} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span className="text-[14px] font-semibold text-fg">{name}</span>
                <a href={`${ZKSYNC.explorer}/address/${address}`} target="_blank" rel="noopener noreferrer" className="num break-all text-[12.5px] text-acc hover:underline">{address}</a>
              </div>
              <p className="mt-0.5 text-[12.5px] text-mut">{what}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Risk</h2>
        <p className={P}>
          Anyone can launch a token here, and most new tokens lose value. Only trade what you can afford to lose. Nothing on {ZKPAD.name} is financial advice.
        </p>
      </section>
    </article>
  );
}
