"use client";
// INK Launcher's Portfolio: the connected wallet's ETH and the tokens it holds on Ink, those launched here and all others
// (./useInkHeld.ts). ETH that was paid out to it and is not in its balance yet is counted, and collected with one confirmation;
// nothing else signs here. A read that did not answer prints "-", never 0.
import { useRef } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { Skeleton } from "@/components/ui";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { fmtAmount, fmtUsdCompact, shortAddr } from "@/lib/format";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import { InkEth } from "./InkBrand";
import { InkPageHead } from "./InkPageHead";
import { InkPick } from "./InkPick";
import { InkScene } from "./InkStage";
import { InkFace } from "./InkToken";
import { part } from "@/lib/inkpad/parts";
import { useInkHeld } from "./useInkHeld";

/** (only for a wallet that has some to collect: a creator's tax, rewards) */
const InkUnwrap = dynamic(() => part(() => import("./InkUnwrap")).then((m) => m.InkUnwrap), { ssr: false });

/** The wallet as drops of ink: ETH and each token it holds, each as large as its share of the total, with its own logo. */
function Held({ parts }: { parts: { key: string; usd: number; face: React.ReactNode }[] }) {
  const w = useRef<number[]>([]);
  w.current = parts.map((p) => p.usd);
  return (
    <div className="lq-held" data-ink-held>
      <InkScene eager make={(e) => e.holdScene(() => w.current)}>
        {parts.map((p, i) => <span key={i} data-pin={`h${i}`} className="grid h-10 w-10 place-items-center text-white">{p.face}</span>)}
      </InkScene>
    </div>
  );
}

export function InkPortfolio() {
  const { address, isConnected } = useAccount();
  const { held: v, error, late } = useInkHeld(isConnected ? address : null), collects = useRef(false);
  if (v && v.waits >= 1e-4) collects.current = true; // (from then on it stays: its last word is that the ETH has arrived)
  const parts = [
    ...(v?.ethUsd ? [{ key: "eth", usd: v.ethUsd, face: <InkEth size={26} /> }] : []),
    ...(v?.rows ?? []).filter((h) => (h.valueUsd ?? 0) > 0).map((h) => ({ key: h.address, usd: h.valueUsd ?? 0, face: <InkFace address={h.address} symbol={h.symbol} logo={h.logo} size={36} /> })),
  ].sort((a, b) => b.usd - a.usd).slice(0, 10);
  const head = <InkPageHead title="Your" accent="portfolio." icon="wallet" chips={["Your tokens", "Their value"]} />;

  if (!isConnected || !address) {
    return (
      <div className="space-y-4">
        {head}
        <div className="card space-y-4 p-6 text-center sm:flex sm:items-center sm:justify-between sm:gap-6 sm:space-y-0 sm:text-left" data-ink-portfolio-connect>
          <p className="text-[14px] text-mut [text-wrap:balance]">Connect a wallet to see your ETH and tokens on {INKPAD.chainLabel}.</p>
          <div className="shrink-0 sm:w-[240px]"><ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth /></div>
        </div>
        <InkPick title={`Trading on ${INKPAD.chainLabel}`} href={inkTokenHref} max={6} />
      </div>
    );
  }
  if (!v) {
    return (
      <div className="space-y-4">
        {head}
        {error
          ? <p role="alert" className="py-10 text-center text-sm text-mut">Could not read your wallet on {INKPAD.chainLabel}. Retrying.</p>
          : <div className="space-y-2">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[68px] !rounded-[34px]" />)}</div>}
      </div>
    );
  }
  const usd = (n: number | null) => (n === null ? "-" : fmtUsdCompact(n));
  const total = v.ethUsd !== null && v.tokensUsd !== null ? fmtUsdCompact(v.ethUsd + v.tokensUsd) : v.unreadOthers && !late ? "" : "-"; // ("": still being read)
  return (
    <div className="space-y-4" data-ink-portfolio>
      {head}
      <div className={clsx("card lq-sum overflow-hidden p-5 sm:p-6", parts.length > 1 && "lq-sum-held")}>
        <div className="grid grid-cols-[1.2fr_1fr] gap-x-4 gap-y-5 sm:grid-cols-3">
        <div className="col-span-2 sm:col-span-1"><div className="text-[12.5px] text-mut">Total value</div><div key={total} className="lq-num lq-roll mt-1 text-[40px] leading-none" data-ink-total>{total || <Skeleton className="h-[40px] w-[150px] !rounded-full" />}</div><div className="num mt-2 text-[12.5px] text-mut">{shortAddr(address)}</div></div>
        <div><div className="text-[12.5px] text-mut">ETH on {INKPAD.chainLabel}</div><div className="lq-num mt-1.5 whitespace-nowrap text-[20px] leading-tight" data-ink-eth>{v.eth.split(" ")[0]}<span className="text-[13px] tracking-normal"> {v.eth.split(" ")[1] ?? ""}</span></div><div className="num mt-0.5 text-[12px] text-mut">{usd(v.ethUsd)}</div></div>
        <div><div className="text-[12.5px] text-mut">Tokens</div><div className="lq-num mt-1.5 text-[20px] leading-tight">{usd(v.tokensUsd)}</div><div className="num mt-0.5 text-[12px] text-mut">{v.unreadHoldings || v.unreadOthers ? "-" : `${v.rows.length} held`}</div></div>
        </div>
        {parts.length > 1 ? <Held parts={parts} /> : null}
        {collects.current ? <div data-ink-collect><InkUnwrap held={BigInt(Math.round(v.waits * 1e18))} again={() => {}} /></div> : null}
      </div>
      <section className="card p-4 sm:p-5" aria-labelledby="ink-holdings">
        <h2 id="ink-holdings" className="lq-h3 px-1 !text-[21px]">Tokens</h2>
        {v.unreadHoldings ? (
          <p className="mt-3 text-[13px] text-mut">Your tokens could not be read just now. Retrying.</p>
        ) : v.rows.length === 0 && v.unreadOthers ? null : v.rows.length === 0 ? (
          <p className="mt-3 text-[13px] text-mut">You hold no tokens on {INKPAD.chainLabel} yet. <Link href="/ink" prefetch={false} className="font-semibold text-acc hover:underline">Find one</Link> or <Link href="/ink/launch" prefetch={false} className="font-semibold text-acc hover:underline">launch your own</Link>.</p>
        ) : (
          <ul className="mt-2" data-ink-holdings>
            {v.rows.map((h) => {
              const href = inkTokenHref(h.address);
              const body = (
                <span className="flex min-h-[68px] items-center gap-3.5">
                  <InkFace address={h.address} symbol={h.symbol} logo={h.logo} size={42} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[16px] font-bold leading-tight text-fg">{h.name || "-"}</span>
                    <span className="mt-0.5 block truncate text-[13px] text-mut">${h.symbol || "-"}</span>
                  </span>
                  <span className="text-right">
                    <span className="lq-num block text-[18px] leading-tight">{usd(h.valueUsd)}</span>
                    <span className="num mt-0.5 block text-[13px] text-mut">{fmtAmount(h.balance)}</span>
                  </span>
                </span>
              );
              return <li key={h.address}>{href ? <Link href={href} prefetch={false} className="lq-own block" data-fill>{body}</Link> : body}</li>;
            })}
          </ul>
        )}
        {v.unreadHoldings || !v.unreadOthers ? null : late ? <p role="status" className="mt-3 px-1 text-[13px] text-mut">{v.rows.length ? "The other tokens" : "Your tokens"} could not be read just now. Retrying.</p> : <Skeleton className="mt-2 h-[68px] !rounded-[34px]" />}
        {v.more > 0 ? <p className="num mt-2 text-[12px] text-mut">and {v.more} more with a very small balance</p> : null}
      </section>
    </div>
  );
}
