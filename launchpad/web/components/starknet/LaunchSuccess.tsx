"use client";
// The screen after a launch lands (both modes): logo, the token's address to copy, and the things people do next:
// open its page, copy its link, share it (X, Telegram), check the transaction; then, for a rewards launch, how holders
// claim, where the creator claims fees, and (STARKPad v7 only) "Run buyback".
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Copy } from "@/components/icons";
import { voyager } from "@/lib/starknet/constants";
import { shortAddr } from "@/lib/format";
import { shareLinks } from "@/lib/starknet/launchRules";
import { V7 } from "@/lib/starknet/v7";
import { BuybackRun } from "./BuybackRun";
import { SplitShown } from "./FeeSplitPicker";

/** A v2 launch's reward terms, as planned: holders' share (%), whether the launch got a buyback share (v7), the pair. */
export type LaunchRewards = { holdersPct: number; buyback: boolean; quote: string };

export function LaunchSuccess({ token, tx, symbol, name, image, href, subtitle, children, onAnother, rewards, split, bundleHref }: {
  token: string; tx: string; symbol: string; name?: string; image?: string; href: string; subtitle: string; children?: ReactNode; onAnother: () => void; rewards?: LaunchRewards;
  /** The bundle desk for this token (both launch modes): buy, sell and collect with many wallets of your own. */
  bundleHref?: string;
  /** v7: the fee split the launch got (holders / buyback / marketing / creator); null = unknown ("-"); absent = not a v7 launch */
  split?: unknown;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<"" | "addr" | "link">("");
  const [pageUrl, setPageUrl] = useState("");
  useEffect(() => {
    setPageUrl(`${window.location.origin}${window.location.pathname}`);
    // on a phone the card can open below the fold
    box.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, []);
  const share = shareLinks({ pageUrl, token, symbol });
  const copy = async (what: "addr" | "link", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied(""), 1600);
    } catch { /* clipboard blocked: the address stays selectable */ }
  };
  return (
    <div ref={box} className="mx-auto max-w-md py-6 text-center" data-launch-success>
      <div className="mx-auto mb-3 grid h-20 w-20 place-items-center overflow-hidden rounded-2xl text-3xl font-black" style={{ background: "rgba(236,121,107,.15)", color: "#EC796B" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {image ? <img src={image} alt={`${symbol} logo`} className="h-full w-full object-cover" /> : symbol.slice(0, 1)}
      </div>
      <p className="font-display text-xl font-bold">${symbol} is live</p>
      {name && <p className="text-sm text-fg/80">{name}</p>}
      <p className="mt-1 text-xs text-mut">{subtitle}</p>
      <div className="mt-3 flex items-center justify-center gap-2">
        <code className="num select-all rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-[12px] text-fg" title={token}>{shortAddr(token)}</code>
        <button type="button" className="btn-ghost btn-sm gap-1" onClick={() => copy("addr", token)} aria-label="Copy token address"><Copy size={14} />{copied === "addr" ? "Copied" : "Copy"}</button>
      </div>
      {children}
      {split !== undefined && <SplitShown split={split} className="mt-3 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3" />}
      <div className="mt-4 grid gap-2">
        <Link prefetch={false} href={href} className="btn-primary justify-center">Open token page</Link>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-share-links>
          <button type="button" className="btn-ghost btn-sm justify-center" disabled={!pageUrl} onClick={() => copy("link", share.link)}>{copied === "link" ? "Copied" : "Copy link"}</button>
          <a href={share.x} target="_blank" rel="noreferrer" className="btn-ghost btn-sm justify-center">Share on X</a>
          <a href={share.telegram} target="_blank" rel="noreferrer" className="btn-ghost btn-sm justify-center">Telegram</a>
          <a href={voyager("tx", tx)} target="_blank" rel="noreferrer" className="btn-ghost btn-sm justify-center">View transaction</a>
        </div>
        {bundleHref && (
          <Link prefetch={false} href={bundleHref} className="btn-ghost btn-sm justify-center" data-launch-bundle>
            Bundle: buy, sell and collect with your own wallets
          </Link>
        )}
      </div>

      {rewards && (
        <div className="mt-4 space-y-2 text-left text-xs">
          {rewards.holdersPct > 0 && (
            <section className="rounded-xl border border-[#3ee08f]/25 bg-[#3ee08f]/[0.04] p-3" aria-label="How holders claim rewards" data-holder-claim>
              <p className="font-semibold text-fg">How holders claim rewards</p>
              <ol className="mt-1 list-decimal space-y-0.5 pl-4 text-mut">
                <li>Hold ${symbol}. {rewards.holdersPct}% of the base trading fee is shared with holders, paid in {rewards.quote}.</li>
                <li>Rewards stream in over 24 hours after fees are collected.</li>
                <li>Open the <Link prefetch={false} href={href} className="text-acc underline">token page</Link> and press Claim rewards, or claim every token at once in <Link prefetch={false} href="/starknet#portfolio" className="text-acc underline">Portfolio</Link>.</li>
              </ol>
              <p className="mt-1 text-[10.5px] text-mut">Share this with your community: no sign-up, just the same wallet that holds the token.</p>
            </section>
          )}
          {rewards.buyback && V7 && (
            <section className="rounded-xl border border-[#E8B93A]/30 bg-[#E8B93A]/[0.05] p-3" aria-label="Run buyback" data-run-buyback>
              <p className="font-semibold text-fg">Run buyback</p>
              <p className="mt-1 text-mut">Part of every trade&apos;s fee buys ${symbol} back in its own pool and burns it. Anyone can run it once fees build up; it pays nobody and moves the price only a little each time.</p>
              <BuybackRun token={token} symbol={symbol} />
            </section>
          )}
        </div>
      )}

      <p className="mt-4 text-xs text-mut" data-creator-tools>What can still change on chain (creator rights, fee claims) is in <Link prefetch={false} href={href} className="text-acc underline">Creator tools on the token page</Link>, with this wallet. Rates, taxes and bot limits are fixed at launch.</p>
      <p className="mt-2 text-xs text-mut" data-claim-hint>Claim creator fees: your share builds up as people trade. Claim it anytime on <Link prefetch={false} href="/starknet/creator" className="text-acc underline">Creator fees</Link> with this wallet.</p>
      <button type="button" className="mt-4 text-xs text-mut underline decoration-dotted hover:text-fg" onClick={onAnother}>Launch another</button>
    </div>
  );
}
