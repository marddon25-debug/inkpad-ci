import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import Link from "next/link";
import { stocksBHost } from "@/components/starknet/stocks/flag";
import { STOCKS_B_ON, gateOffAction, requestHost, stocksBConfig } from "@/components/starknet/stocks/gate";
import { STATUS_WORDS, backingView, type BackingRow } from "@/components/starknet/stocks/backing";
import { BACKED_TTL_MS, readBackingCached } from "@/lib/server/starknet/sStocksBacked";
import { voyager } from "@/lib/starknet/constants";
import { STOCK_CHAINS } from "@/lib/stocks";
import { shortAddr } from "@/lib/format";
import StarknetHome from "../../page";

// /starknet/stocks/backed: the live "1:1 backed" proof. For each S- token, its total supply on Starknet next to the
// real stock token locked in its collateral router on Robinhood Chain, read on the server (cached BACKED_TTL_MS).
// A read that fails shows "-", never 0. Behind components/starknet/stocks/gate.ts, like /starknet/stocks: while off,
// STARKPad's home on starkpad.fun and a 404 elsewhere, exactly as before this route existed.
export const dynamic = "force-dynamic";

const RH = STOCK_CHAINS.robinhood.explorer;

export async function generateMetadata(): Promise<Metadata> {
  if (!STOCKS_B_ON || !stocksBHost(requestHost(await headers()))) return {};
  return {
    title: { absolute: "1:1 backed · STARKPad Stocks" },
    description: "Live proof: each S- stock token on Starknet next to the real tokenized stock locked for it.",
    alternates: { canonical: "https://starkpad.fun/launchpad/starknet/stocks/backed" },
  };
}

export default async function StarkpadStocksBacked() {
  const config = stocksBConfig();
  // on only on starkpad.fun (owner: stocks within starkpad.fun only); any other host answers as before this route existed
  const host = requestHost(await headers());
  if (!STOCKS_B_ON || !config || !stocksBHost(host)) {
    if (gateOffAction(host) === "home") return <StarknetHome />;
    notFound();
  }
  let rows: BackingRow[] = [];
  let failed = false;
  try {
    rows = await readBackingCached(config);
  } catch {
    failed = true;
  }
  const readAt = new Date().toISOString().slice(11, 19);

  return (
    <div className="mx-auto w-full max-w-[1080px] space-y-4" data-testid="sn-stocks-b-backed">
      <nav className="text-[12px] text-mut">
        <Link href="/starknet" className="hover:text-fg">STARKPad</Link> / <Link href="/starknet/stocks" className="hover:text-fg">Stocks</Link> / 1:1 backed
      </nav>

      <section className="glass min-w-0 space-y-3 p-4 sm:p-6">
        <h1 className="text-[20px] font-bold">1:1 backed</h1>
        <p className="text-[13px] text-mut">
          Every S- token on Starknet has one real stock token locked for it on the stock chain. Below, each S- token&apos;s
          supply is read from Starknet and the locked stock from the stock chain, live, so you can check it yourself.
          Read at {readAt} UTC, refreshed every {Math.round(BACKED_TTL_MS / 1000)} seconds.
        </p>
        {failed && <p className="rounded-xl border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2 text-[12px] text-amber-200">Couldn&apos;t read the chains just now. Reload in a few seconds.</p>}

        <div className="overflow-x-auto rounded-2xl border border-white/[0.07]">
          <table className="w-full min-w-[720px] text-[12.5px]">
            <thead>
              <tr className="border-b border-white/[0.06] text-left text-[10px] font-semibold uppercase tracking-[0.12em] text-mut">
                <th className="px-3 py-2">Token</th>
                <th className="px-3 py-2 text-right">Supply on Starknet</th>
                <th className="px-3 py-2 text-right">Locked on the stock chain</th>
                <th className="px-3 py-2 text-right">Ratio</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Explorers</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const v = backingView(r);
                return (
                  <tr key={r.ticker} className="border-b border-white/[0.04] last:border-0" data-testid="sn-stocks-b-backed-row" data-status={v.status}>
                    <td className="px-3 py-2.5"><span className="font-semibold">{r.symbol}</span> <span className="text-mut">{r.name}</span></td>
                    <td className="num px-3 py-2.5 text-right">{v.supply}</td>
                    <td className="num px-3 py-2.5 text-right">{v.locked}</td>
                    <td className="num px-3 py-2.5 text-right">{v.ratio}</td>
                    <td className={`px-3 py-2.5 ${v.status === "backed" ? "text-emerald-300" : v.status === "short" ? "text-red-300" : "text-mut"}`}>{STATUS_WORDS[v.status]}</td>
                    <td className="px-3 py-2.5 text-[11.5px]">
                      <a href={voyager("contract", r.sToken)} target="_blank" rel="noreferrer" className="text-acc hover:underline" title={r.sToken}>Starknet {shortAddr(r.sToken)}</a>
                      <span className="text-mut"> · </span>
                      <a href={`${RH}/address/${r.router}?tab=tokens`} target="_blank" rel="noreferrer" className="text-acc hover:underline" title={`${r.token} held by ${r.router}`}>Locked {shortAddr(r.router)}</a>
                    </td>
                  </tr>
                );
              })}
              {!rows.length && <tr><td colSpan={6} className="px-3 py-6 text-center text-mut">-</td></tr>}
            </tbody>
          </table>
        </div>
        <p className="text-[11.5px] text-mut">More locked than issued is normal for a few seconds while a transfer is on its way. Under 1:1 for longer means something is wrong, and the watchdog pauses sales until it is checked.</p>
      </section>

      <section className="glass min-w-0 space-y-2 p-4 text-[13px] sm:p-6">
        <h2 className="text-[15px] font-semibold">How the backing works</h2>
        <ol className="list-decimal space-y-1 pl-5 text-mut">
          <li>When you buy, your USDC becomes the real stock token on the stock chain, bought on KyberSwap.</li>
          <li>That stock token is locked in its collateral router, a Hyperlane contract on the stock chain. Only then does Hyperlane create the same amount of S- tokens on Starknet for you.</li>
          <li>When you sell, your S- tokens are destroyed on Starknet first. Only then does the router release the same amount of real stock on the stock chain to be sold for USDC.</li>
          <li>So the locked stock can only leave when S- tokens are destroyed, and S- tokens can only appear when stock is locked. The table above is that rule, read live.</li>
        </ol>
      </section>

      <section className="glass min-w-0 space-y-2 p-4 text-[13px] sm:p-6" data-testid="sn-stocks-b-risks">
        <h2 className="text-[15px] font-semibold">What you still trust</h2>
        <ul className="list-disc space-y-1 pl-5 text-mut">
          <li><span className="text-fg">Hyperlane&apos;s validators.</span> Messages between the chains are signed by Hyperlane&apos;s validator sets (3 of 4 on the stock chain, 2 of 3 on Starknet). None are run by STARKPad. If enough of them collude they could forge a message; rate limits cap how much can be released in a window, and the watchdog pauses on any supply above the locked amount.</li>
          <li><span className="text-fg">Rate limits.</span> Each router releases at most a set amount per time window, so a forged message can&apos;t empty it at once. A very large sale may wait for the next window.</li>
          <li><span className="text-fg">Guardian pause.</span> A guardian can pause sales (up to 3 days per call) or tighten limits. It can&apos;t move, mint or redirect funds; a pause only delays.</li>
          <li><span className="text-fg">Hyperlane governance.</span> Hyperlane&apos;s owners could upgrade a mailbox and skip every check. This applies to every Hyperlane route and can&apos;t be removed.</li>
          <li><span className="text-fg">The stock issuer.</span> The stock token&apos;s issuer can pause or block it, including the locked one. The same is true when you hold the token directly.</li>
          <li><span className="text-fg">Layerswap.</span> Holds your dollars for about 14 seconds per leg while it moves them between the chains.</li>
        </ul>
        <p className="text-[11.5px] text-mut">STARKPad&apos;s owner key can add stocks and keepers, and loosen limits only after 2 days. It cannot mint, release, redirect or upgrade anything that holds your funds.</p>
      </section>
    </div>
  );
}
