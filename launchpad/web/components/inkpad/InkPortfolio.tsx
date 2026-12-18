"use client";
// INK Launcher's Portfolio: the connected wallet's ETH and the INK Launcher tokens it holds on Ink, from the app's own wallet read
// (/api/wallet?chain=ink-mainnet&address=<the wallet>, one request, nothing signs). A read that did not answer prints
// "-", never 0 (WalletInfo.unread).
import Link from "next/link";
import { useAccount } from "wagmi";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Avatar, Skeleton } from "@/components/ui";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { fmtAmount, fmtUsdCompact, shortAddr } from "@/lib/format";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import { inkPortfolioRows, type InkWallet } from "@/lib/inkpad/portfolio";

export function InkPortfolio() {
  const { address, isConnected } = useAccount();
  const url = isConnected && address ? withBase(`/api/wallet?chain=${encodeURIComponent(INKPAD.chainKey)}&address=${address}`) : null;
  const { data, error } = usePoll<InkWallet>(url, { every: 20_000 });

  if (!isConnected || !address) {
    return (
      <div className="card mx-auto max-w-xl space-y-4 p-6 text-center" data-ink-portfolio-connect>
        <p className="text-[14px] text-mut">Connect a wallet to see your ETH and tokens on {INKPAD.chainLabel}.</p>
        <ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth />
      </div>
    );
  }
  if (!data) {
    return error
      ? <p role="alert" className="py-10 text-center text-sm text-mut">Could not read your wallet on {INKPAD.chainLabel}. Retrying.</p>
      : <div className="space-y-2">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[60px] rounded-xl" />)}</div>;
  }
  const v = inkPortfolioRows(data);
  return (
    <div className="space-y-4" data-ink-portfolio>
      <div className="card grid grid-cols-2 gap-4 p-5">
        <div><div className="text-[11.5px] text-mut">Wallet</div><div className="num mt-1 text-[15px] font-semibold text-fg">{shortAddr(address)}</div></div>
        <div><div className="text-[11.5px] text-mut">ETH on {INKPAD.chainLabel}</div><div className="num mt-1 text-[15px] font-semibold text-fg" data-ink-eth>{v.eth}</div></div>
      </div>
      <section className="card p-4 sm:p-5" aria-labelledby="ink-holdings">
        <h2 id="ink-holdings" className="text-[15px] font-semibold text-fg">Tokens</h2>
        {v.unreadHoldings ? (
          <p className="mt-3 text-[13px] text-mut">Your tokens could not be read just now. Retrying.</p>
        ) : v.rows.length === 0 ? (
          <p className="mt-3 text-[13px] text-mut">You hold no {INKPAD.name} tokens yet. <Link href="/ink" prefetch={false} className="font-semibold text-acc hover:underline">Find one</Link> or <Link href="/ink/launch" prefetch={false} className="font-semibold text-acc hover:underline">launch your own</Link>.</p>
        ) : (
          <ul className="mt-2 divide-y divide-white/[0.06]" data-ink-holdings>
            {v.rows.map((h) => {
              const href = inkTokenHref(h.address);
              const body = (
                <span className="flex min-h-[56px] items-center gap-3 py-2">
                  <Avatar address={h.address} symbol={h.symbol} logo={h.logo} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-semibold text-fg">{h.name || "-"}</span>
                    <span className="block truncate text-[12px] text-mut">${h.symbol || "-"}</span>
                  </span>
                  <span className="text-right">
                    <span className="num block text-[14px] font-semibold text-fg">{fmtAmount(h.balance)}</span>
                    <span className="num block text-[12px] text-mut">{h.valueUsd === null ? "-" : fmtUsdCompact(h.valueUsd)}</span>
                  </span>
                </span>
              );
              return <li key={h.address}>{href ? <Link href={href} prefetch={false} className="block rounded-lg hover:bg-white/[0.03]">{body}</Link> : body}</li>;
            })}
          </ul>
        )}
        {v.more > 0 ? <p className="num mt-2 text-[12px] text-mut">and {v.more} more with a very small balance</p> : null}
      </section>
    </div>
  );
}
