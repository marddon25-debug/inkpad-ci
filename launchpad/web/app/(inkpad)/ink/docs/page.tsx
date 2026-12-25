import type { Metadata } from "next";
import Link from "next/link";
import { InkContractRow } from "@/components/inkpad/InkContractRow";
import { InkGate } from "@/components/inkpad/InkGate";
import { InkHookRow } from "@/components/inkpad/InkHookRow";
import { InkPageHead } from "@/components/inkpad/InkPageHead";
import { InkPadFactsTable } from "@/components/inkpad/InkPadFacts";
import { inkChain } from "@/components/inkpad/inkChain";
import { inkAirdropAddress } from "@/lib/inkpad/airdrop";
import { INK_POOL_WALLETS_MAX } from "@/lib/inkpad/pool";
import { inkPadKeepsDevShare } from "@/lib/inkpad/devShare";
import { PERMIT2, SWAP_PROXY, UNI_ROUTER } from "@/lib/inkpad/oneStep";
import { HOUSES } from "@/lib/inkpad/swap/houses";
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
  const contracts: [string, string | null | undefined, string][] = [
    ["Launchpad", c.launchpad, "Creates tokens and sets their rules. The first tokens trade on it"],
    ["Pool venue", c.router, "Opens each token's Uniswap v4 pool at launch, holds its liquidity, and trades it"],
    ["Fee router", c.padFeeRouter, "Sets the site fee, and carries a trade in any pair but ETH"],
    ["Uniswap router", c.router && UNI_ROUTER, "Uniswap's own router. A pool token paired with ETH is bought and sold through it in one transaction, with the same fees. You pay in ETH and are paid in ETH"],
    ["Calamari router", c.router && HOUSES.calamari.router, "The router of Calamari, another exchange on Ink. A token whose pool is there is bought and sold through it, with the same site fee. You pay in ETH and are paid in ETH"],
    ["Uniswap sales", c.router && SWAP_PROXY, "Uniswap's contract that takes the tokens you sell to the router they are sold through. Your wallet allows it once for each token, at your first sale of it. After that a sale is one confirmation"],
    ["Permit2", c.router && PERMIT2, "Uniswap's allowance contract. Only for the few tokens that cannot be sold the short way"],
    ["Creator tax", c.locker, "Keeps whom each token's creator tax is paid to, and the platform's share of it"],
    ["Platform supply", c.platformSupply, "Hands the platform its share of each new token's supply"],
    ["Multisender", inkAirdropAddress(), "Sends one token to many wallets. Your wallet allows it exactly what a send needs"],
  ];
  const shown = contracts.filter((r): r is [string, string, string] => isAddr(r[1]));
  const explorer = cfg?.explorer || INKPAD.explorer;

  return (
    <article className="ink-docs mx-auto max-w-3xl space-y-4 sm:space-y-5">
      <InkPageHead icon="page" title={`How ${INKPAD.name}`} accent="works." />

      <section className="space-y-3">
        <h2 className={H2}>Launching</h2>
        <ol className={P}>
          <li>You name the token, give it a logo and a link, and pick the coin it trades against (ETH, USDC or another listed coin) and its opening market cap. One transaction creates it with a fixed supply of 1,000,000,000 and opens its market. No more can ever be minted.</li>
          <li>The supply goes into the token&apos;s own Uniswap v4 pool on {INKPAD.chainLabel}. You add no liquidity, and it trades from the first block.</li>
          <li>You can buy some yourself in the same transaction as the launch, so nobody can buy before you. That same buy can cover an airdrop to up to {INK_POOL_WALLETS_MAX} wallets: right after the launch lands, your wallet sends each one its tokens.</li>
          <li>A small share of every new token&apos;s supply goes to the platform at launch. The exact share is in the table below, read from the contract.</li>
          {inkPadKeepsDevShare(c.launchpad) && <li>A token launched by {INKPAD.name}&apos;s own wallet keeps 30% of its supply in that wallet, sent in the launch transaction. The rest goes into the pool. No other launch keeps a share back.</li>}
        </ol>
        <p><Link href="/ink/launch" prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Launch a token</Link></p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>The pool</h2>
        <p className={P}>
          A token launched now trades in its own Uniswap v4 pool on {INKPAD.chainLabel}. The first ones trade on the launchpad contract instead. The pool&apos;s own fee is 0%. A trade pays the platform fee in the table below and the token&apos;s creator tax where one is set, both taken by the pad&apos;s contract on the pool. A trade made on this site also pays a 0.3% site fee, the rate set in the site&apos;s fee router (read from that contract on 18 December 2026). The trade box lists each fee before you sign.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Fees and limits</h2>
        <p className={P}>Read from the pad contract as this page opened. A dash means the read did not come back; it is never a guess.</p>
        <InkGate><div className="ink-docs-well px-4 py-1 sm:px-5"><InkPadFactsTable /></div></InkGate>
        <p className={P}>
          A creator sets the creator tax at launch, up to the cap in the table. The token page shows the tax a trade pays.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Getting ETH onto {INKPAD.chainLabel}</h2>
        <p className={P}>
          A token trades against the coin its creator picked: ETH, USDC or another listed coin on {INKPAD.chainLabel}. The <Link href="/ink/bridge" prefetch={false} className="font-semibold text-acc hover:underline">Bridge</Link> page moves ETH, USDC and other coins between {INKPAD.chainLabel} and other networks. It shows the route, the time and every fee before you sign.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Every token on {INKPAD.chainLabel}</h2>
        <p className={P}>
          The <Link href="/ink/terminal" prefetch={false} className="font-semibold text-acc hover:underline">Terminal</Link> lists the tokens that trade on {INKPAD.chainLabel}, not only the ones launched here. One launched elsewhere trades in its own pools, by its creator&apos;s rules, and {INKPAD.name} does not check it. Its page tries a buy and a sale before you do, and says so when the sale is turned back or pays far less. The site fee is the same 0.3%; a trade through InkySwap or DyorSwap pays none.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Bundle wallets</h2>
        <p className={P}>
          The <Link href="/ink/bundle" prefetch={false} className="font-semibold text-acc hover:underline">Bundler</Link> makes its wallets from a signature of your own wallet, so the same wallet opens them on every device. You can also import wallets you have by their private keys: they are tied to the address that imported them and kept encrypted in that browser only, so keep your own copy of the keys. Wallets you miss there may come from an earlier signature: <Link href="/ink/bundle?old=1" prefetch={false} className="font-semibold text-acc hover:underline">open the earlier ones</Link>.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>What is shown, and when</h2>
        <ul className={P}>
          <li>Prices, market caps, liquidity, holders and volume are read from {INKPAD.chainLabel}. A figure that could not be read is shown as a dash.</li>
          <li>A trade appears in a token&apos;s chart and trade list only after its transaction has landed on chain.</li>
          <li>A token&apos;s name, logo, description and links are written by its creator. {INKPAD.name} does not check them.</li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className={H2}>Contracts</h2>
        <p className={P}>On {INKPAD.chainLabel} (chain {INKPAD.chainId}). Each link opens the contract on the explorer.</p>
        {shown.length ? (
          <div className="ink-docs-well divide-y divide-white/[0.06] px-4 py-1 sm:px-5" data-ink-contracts>
            {shown.map(([name, address, what]) => <InkContractRow key={name} name={name} address={address} what={what} explorer={explorer} />)}
            <InkHookRow explorer={explorer} />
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
