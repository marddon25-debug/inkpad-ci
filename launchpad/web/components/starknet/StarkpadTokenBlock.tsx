"use client";
// The official $STARKPAD facts, where listing reviewers (CoinGecko, GeckoTerminal, wallets) and people look for them:
// the contract address (copy + Voyager), the official X and Telegram, and the logo. `compact` = one line for the
// featured strip; the default is the footer block.
import { useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { STARKPAD_TG, STARKPAD_TOKEN, STARKPAD_VOYAGER, STARKPAD_X } from "@/lib/starknet/starkpadToken";

function XMark() {
  return <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden fill="currentColor"><path d="M18.9 2H22l-7.6 8.7L23 22h-6.8l-5.3-6.9L4.8 22H1.7l8.1-9.3L1 2h7l4.8 6.3L18.9 2Zm-1.2 18h1.9L7.4 4H5.4l12.3 16Z" /></svg>;
}
function TgMark() {
  return <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden fill="currentColor"><path d="M21.9 4.3 18.7 19.6c-.2 1-.9 1.3-1.8.8l-4.9-3.6-2.4 2.3c-.3.3-.5.5-1 .5l.3-5 9.1-8.2c.4-.4-.1-.6-.6-.2L6.2 13.3l-4.8-1.5c-1-.3-1-1 .2-1.5L20.5 3c.9-.3 1.6.2 1.4 1.3Z" /></svg>;
}

export function StarkpadTokenBlock({ compact = false, className }: { compact?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(STARKPAD_TOKEN).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  const short = `${STARKPAD_TOKEN.slice(0, 8)}…${STARKPAD_TOKEN.slice(-6)}`;
  const link = "inline-flex items-center gap-1 rounded-md border border-white/[0.1] px-1.5 py-0.5 text-[11px] font-semibold text-fg hover:border-[#EC796B]/60 hover:text-[#EC796B]";
  return (
    <div className={clsx("flex flex-wrap items-center gap-x-2 gap-y-1.5", !compact && "rounded-xl border border-white/[0.07] px-3 py-2", className)} data-starkpad-token itemScope itemType="https://schema.org/Organization">
      {/* A 24 px mark below the fold: the 32 px file, loaded lazily (an eager <img> of the 512 px file was preloaded at
          high priority on every STARKPad page). Listing crawlers still read the full-size logo: the link is not fetched. */}
      {!compact && <link itemProp="logo" href={withBase("/starkpad-512.png")} />}
      {!compact && <img src={withBase("/starkpad-32.png")} alt="$STARKPAD logo" width={24} height={24} loading="lazy" decoding="async" className="rounded-md" />}
      {!compact && <span className="text-[12px] font-bold" itemProp="name">$STARKPAD</span>}
      <span className="text-[10.5px] uppercase tracking-wide text-mut">Contract</span>
      <button type="button" onClick={copy} title={`Copy ${STARKPAD_TOKEN}`} aria-label="Copy the $STARKPAD contract address" className="rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-fg hover:bg-white/[0.1]" data-copy-contract>
        <bdi dir="ltr">{compact ? short : STARKPAD_TOKEN.slice(0, 14) + "…" + STARKPAD_TOKEN.slice(-10)}</bdi> <span className="text-mut">{copied ? "copied" : "copy"}</span>
      </button>
      <a href={STARKPAD_VOYAGER} target="_blank" rel="noreferrer" className={link}>Voyager</a>
      <a href={STARKPAD_X} target="_blank" rel="noreferrer" className={link} itemProp="sameAs" aria-label="STARKPad on X"><XMark />X</a>
      <a href={STARKPAD_TG} target="_blank" rel="noreferrer" className={link} itemProp="sameAs" aria-label="STARKPad on Telegram"><TgMark />Telegram</a>
      {!compact && <a href={withBase("/starknet/docs")} className={link}>Docs and contracts</a>}
    </div>
  );
}
