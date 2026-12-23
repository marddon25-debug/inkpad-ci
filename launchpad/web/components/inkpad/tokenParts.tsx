"use client";
// What a token's page is made of, the same for one launched here (InkTokenPage) and for any other token on Ink
// (InkAnyToken): the coin and the name, the price, the figures, the round buttons, a line of facts.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { ArrowLeft, Check, Copy, Wallet } from "@/components/icons";
import { useToast } from "@/components/Toast";
import type { TokenSummary } from "@/components/TokenCard";
import { inkAddr, inkWhole } from "@/lib/inkpad/address";
import { inkCoinName } from "@/lib/inkpad/coins";
import { inkCopy } from "@/lib/inkpad/copy";
import { INKPAD } from "@/lib/inkpad/site";
import { InkCoin } from "./InkCoin";
import { InkSpin } from "./InkToken";

export function Figure({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <span className="lq-fig" title={title}>
      <span className="text-[12.5px] text-mut">{k}</span>{" "}
      <span key={String(v)} className="lq-num lq-roll">{v}</span>
    </span>
  );
}

// (36 px to look at and 44 px to touch, so a token with links still keeps its buttons in one row on a phone)
export const ICON_BTN = "relative inline-flex h-10 min-w-9 items-center justify-center gap-1.5 rounded-full bg-white/[0.06] px-2.5 max-[389px]:gap-1 max-[389px]:px-2 text-[12px] font-semibold text-mut ring-1 ring-inset ring-white/[0.08] transition-colors before:absolute before:-inset-1 before:content-[''] hover:bg-acc2/40 hover:text-fg sm:h-9 sm:px-3 sm:text-[12.5px]";

/** The price in big figures. A change drops into place, green when it rose and red when it fell, then turns white. */
export function Price({ text, title, value }: { text: string; title?: string; value: number }) {
  const [last, setLast] = useState<{ v: number; dir?: "up" | "down" }>({ v: 0 });
  if (value > 0 && value !== last.v) setLast({ v: value, dir: last.v > 0 ? (value > last.v ? "up" : "down") : undefined });
  return <div key={text} data-dir={last.dir} data-t={text} className="lq-num lq-roll text-[22px] leading-none sm:text-[40px]" title={title || "Price"} data-ink-price data-long={text.length > 8 || undefined}>{text}</div>;
}

/** What never changes about a token. The server writes it into the page (and the terminal's list has it), so its name and
 *  logo are there from the first paint, long before a phone has loaded the scripts and read the figures. */
export type InkKnown = Pick<TokenSummary, "address" | "name" | "symbol" | "logo" | "quote" | "quoteSymbol">;

/** The coin, the name, the ticker and the pair: the first half of the token's header, with whatever chips follow. */
export function Who({ t, inside, children }: { t: InkKnown; /** in the terminal, which has a main heading of its own */ inside?: boolean; children?: React.ReactNode }) {
  const Name = inside ? "h2" : "h1";
  return (<>
    <div className="[grid-area:coin]"><InkSpin address={t.address} symbol={t.symbol} logo={t.logo} size={84} className="lq-tk-coin" /></div>
    <div className="min-w-0 [grid-area:name]">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Name className="lq-h3 line-clamp-2 max-w-full pb-0.5 !text-[19px] [overflow-wrap:anywhere] max-[374px]:!text-[17px] sm:!text-[28px]">{t.name || "-"}</Name>
        {/* (what has no room beside a long ticker goes under it: the pair, then the chips) */}
        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-mut max-[374px]:text-[12px]" data-ink-pairline>
          <bdi dir="ltr" className="num min-w-0 truncate">${t.symbol || "-"}</bdi>
          {t.quoteSymbol ? <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">/ <InkCoin address={t.quote} symbol={t.quoteSymbol} size={14} /> {inkCoinName(t.quoteSymbol)}</span> : null}
          {children}
        </span>
      </div>
    </div>
  </>);
}

export function Fact({ k, children, title }: { k: string; children: React.ReactNode; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[13px]" title={title}>
      <dt className="shrink-0 text-mut">{k}</dt>
      {/* wraps, never cuts: the liquidity line is a disclosure and must be readable in full */}
      <dd className="num min-w-0 break-words text-right font-medium text-fg">{children}</dd>
    </div>
  );
}

export function Back() {
  return <Link href={INKPAD.home} prefetch={false} className="tap inline-flex items-center gap-1.5 text-[13px] font-semibold text-mut hover:text-fg max-sm:-mb-2 max-sm:-mt-3"><ArrowLeft size={14} /> All tokens</Link>;
}

export function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-4">
      <Back />
      <div className="card mx-auto max-w-xl p-6 text-center" role="status">
        <p className="text-[15px] font-semibold text-fg">{title}</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">{children}</p>
      </div>
    </div>
  );
}

/** The token's address, copied by a press. */
export function CopyAddress({ address: given }: { address: string }) {
  const address = inkWhole(given);
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  const copy = async () => {
    if (!(await inkCopy(address))) return toast({ kind: "info", text: address });
    setCopied(true);
    setTimeout(() => setCopied(false), 1_500);
  };
  return (
    <button type="button" onClick={() => void copy()} className={ICON_BTN} aria-label="Copy the token address">
      {copied ? <Check size={14} /> : <Copy size={14} />}<span className="num">{copied ? "Copied" : <><span className="min-[390px]:hidden">{`${address.slice(0, 4)}…${address.slice(-4)}`}</span><span className="max-[389px]:hidden">{inkAddr(address)}</span></>}</span>
    </button>
  );
}

/** Asks the connected wallet to show the token. Nothing is drawn while no wallet is connected. */
export function AddToWallet({ address, symbol, decimals = 18, image }: { address: string; symbol: string; decimals?: number; image?: string }) {
  const { address: me, connector } = useAccount();
  const [asked, setAsked] = useState<"" | "asked" | "added" | "failed">("");
  if (!me || !connector?.getProvider) return null; // (a connection that is still being put back has no wallet to ask yet)
  const ask = async () => {
    setAsked("asked");
    try {
      const wallet = (await connector.getProvider()) as { request: (q: { method: string; params: unknown }) => Promise<unknown> };
      setAsked((await wallet.request({ method: "wallet_watchAsset", params: { type: "ERC20", options: { address, symbol: symbol.slice(0, 11), decimals, image } } })) ? "added" : "failed");
    } catch { setAsked("failed"); }
  };
  return (
    <button type="button" className={ICON_BTN} data-ink-add-wallet title="A wallet does not list a new token by itself. This asks your wallet to show it" onClick={() => void ask()}>
      <span>{asked === "added" ? "Added to your wallet" : asked === "asked" ? "Confirm in your wallet" : asked === "failed" ? "Not added. Try again" : <><span className="lq-w-icon" aria-hidden><Wallet size={14} /></span><span className="lq-w-short sm:hidden" aria-hidden>+ Wallet</span><span className="lq-w-long max-sm:sr-only">Add to wallet</span></>}</span>
    </button>
  );
}

/** Beside the chart, the trade column stays in view while the trades scroll by, on every screen that all of it fits. Give
 *  what comes back to that column as its ref. */
export function useStays(): (el: HTMLElement | null) => void {
  const [side, setSide] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!side || typeof ResizeObserver === "undefined") return;
    const fits = () => side.offsetHeight > 0 && side.offsetHeight + 96 <= window.innerHeight;
    const set = () => { side.dataset.stays = fits() ? "on" : "off"; };
    // it has left its own place on the page: the reader is further down and it is held beside the trades
    const held = () => {
      if (side.dataset.stays !== "on") return false;
      const at = side.getBoundingClientRect().top;
      side.dataset.stays = "off";
      const own = side.getBoundingClientRect().top;
      side.dataset.stays = "on";
      return Math.abs(at - own) > 2;
    };
    // (held, and then too tall because a quote or a card was added: it must not jump out of view mid-trade. It is let go once
    //  the reader is back where it stands anyway; held for good, its lower cards could not be reached)
    let late = false;
    const see = () => { late = !fits() && held(); if (!late) set(); }, back = () => { if (late) see(); };
    const ro = new ResizeObserver(see);
    ro.observe(side); window.addEventListener("resize", set); window.addEventListener("scroll", back, { passive: true });
    return () => { ro.disconnect(); window.removeEventListener("resize", set); window.removeEventListener("scroll", back); };
  }, [side]);
  return setSide;
}
