"use client";
// "Earn 20%" in the nav on every page: one click opens the user's referral link (the same
// ?ref link /referrals and every product use), a copy button and what it has earned so far.
// Nothing is fetched until the panel is opened, so it adds no request to any page load.
import { T, Tx } from "@/lib/i18n/client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import clsx from "clsx";
import { Check, Copy, Users } from "./icons";
import { referralLink } from "@/lib/client/referral";
import { withBase } from "@/lib/basePath";
import { REFERRAL_FEE_SHARE_PCT, REFERRAL_HEADLINE, REFERRAL_HOW, referralOwedUsd } from "@/lib/bridge/fee";
import { fmtUsd } from "@/lib/format";

/** Where the 20% is paid today, and where it is coming. Kept in one place for /referrals too. */
export const REFERRAL_PRODUCTS: { name: string; live: boolean }[] = [
  { name: "Trades and launches", live: true },
  { name: "Bridge", live: true },
  { name: "Copytrade", live: true },
  { name: "Bundles", live: true },
  { name: "OTC", live: true },
  { name: "Stocks (Robinhood, Arc)", live: true },
];

/** "pill" = the compact nav button; "strip" = the slim full-width line under the nav on every page. */
export function ReferralPill({ variant = "pill" }: { variant?: "pill" | "strip" }) {
  const { address } = useAccount();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [earned, setEarned] = useState<{ usd: number; referred: number } | null | "error">(null);
  const box = useRef<HTMLDivElement>(null);
  const link = address ? referralLink(address) : "";

  useEffect(() => {
    if (!open) return;
    const off = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", off);
    document.addEventListener("keydown", off);
    return () => { document.removeEventListener("pointerdown", off); document.removeEventListener("keydown", off); };
  }, [open]);

  // earnings: read once per open, only for a connected wallet
  useEffect(() => {
    if (!open || !address) return;
    let on = true;
    setEarned(null);
    fetch(withBase(`/api/referral?address=${address}`))
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => { if (on) setEarned({ usd: referralOwedUsd(d.rewards), referred: Number(d.referredCount) || 0 }); })
      .catch(() => { if (on) setEarned("error"); });
    return () => { on = false; };
  }, [open, address]);

  // On a STARKPad page (StarkpadTheme marks <html data-snpad>): STARKPad's own referrals (a Starknet link, payouts
  // on Starknet), not the EVM link
  const [snpad, setSnpad] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setSnpad(root.hasAttribute("data-snpad"));
    read();
    const mo = new MutationObserver(read);
    mo.observe(root, { attributes: true, attributeFilter: ["data-snpad"] });
    return () => mo.disconnect();
  }, []);
  if (snpad) {
    return variant === "strip" ? (
      <div className="relative mx-auto max-w-7xl">
        <Link href="/starknet/referrals" className="flex h-8 w-full items-center justify-center gap-2 px-3 text-[12px] font-semibold text-fg transition hover:text-white">
          <Users size={13} className="shrink-0 text-acc" />
          <span className="truncate"><Tx parts={{ pct: <span className="text-acc">{REFERRAL_FEE_SHARE_PCT}%</span> }}>{"Earn {pct} of their STARKPad fees"}</Tx><span className="hidden text-mut sm:inline"> <T>when you refer friends</T></span></span>
          <span className="shrink-0 rounded-full bg-acc/15 px-2 py-0.5 text-[11px] text-acc"><T>Get my link</T></span>
        </Link>
      </div>
    ) : (
      <Link href="/starknet/referrals" title="STARKPad referrals" className="nav-control flex h-10 shrink-0 items-center gap-1.5 px-2.5 text-[12px] font-semibold transition hover:border-acc/40">
        <Users size={14} className="text-acc" /><span className="text-acc">{REFERRAL_FEE_SHARE_PCT}%</span><span className="hidden xl:inline text-fg">Earn</span>
      </Link>
    );
  }

  const copy = () => {
    if (!link) return;
    navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});
  };

  const trigger = variant === "strip" ? (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      aria-expanded={open}
      aria-haspopup="dialog"
      className="flex h-8 w-full items-center justify-center gap-2 px-3 text-[12px] font-semibold text-fg transition hover:text-white"
    >
      <Users size={13} className="shrink-0 text-acc" />
      <span className="truncate">Earn <span className="text-acc">{REFERRAL_FEE_SHARE_PCT}%</span> of their fees<span className="hidden text-mut sm:inline"> <T>when you refer friends</T></span></span>
      <span className="shrink-0 rounded-full bg-acc/15 px-2 py-0.5 text-[11px] text-acc"><T>{address ? "Copy my link" : "Get my link"}</T></span>
    </button>
  ) : null;

  return (
    <div ref={box} className={variant === "strip" ? "relative mx-auto max-w-7xl" : "relative"}>
      {trigger ?? <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={REFERRAL_HEADLINE}
        className={clsx("nav-control flex h-10 shrink-0 items-center gap-1.5 px-2.5 text-[12px] font-semibold transition hover:border-acc/40", open && "border-acc/40")}
      >
        <Users size={14} className="text-acc" />
        <span className="text-acc">{REFERRAL_FEE_SHARE_PCT}%</span>
        <span className="hidden xl:inline text-fg">Earn</span>
      </button>}
      {open && (
        <div role="dialog" aria-label="Refer and earn" className={clsx("z-50 rounded-2xl border border-white/10 bg-[rgb(var(--surface-strong-rgb,23_20_54))] p-4 shadow-2xl", variant === "strip" ? "absolute inset-x-3 top-full mt-1 sm:left-auto sm:right-4 sm:w-80" : "fixed inset-x-3 top-[68px] sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80")}>
          <div className="text-[14px] font-semibold text-fg">Earn <span className="text-acc">{REFERRAL_FEE_SHARE_PCT}%</span> of the fees paid by everyone you refer</div>
          <p className="mt-1 text-[11px] leading-snug text-mut">{REFERRAL_HOW}</p>
          <p className="mt-1 text-[12px] text-mut">Paid from our share. They pay nothing extra.</p>

          {address ? (
            <>
              <div className="mt-3 flex items-center gap-1.5">
                <input readOnly value={link} aria-label="Your referral link" onFocus={(e) => e.currentTarget.select()} className="input h-9 min-w-0 flex-1 font-mono text-[11px]" />
                <button type="button" onClick={copy} className="btn-primary h-9 shrink-0 px-3 text-[12px]" aria-label="Copy your referral link">
                  {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
                </button>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-[12px]">
                <div className="rounded-xl bg-white/[0.04] px-3 py-2">
                  <div className="text-mut">Earned</div>
                  <div className="num font-semibold text-fg" title={earned === "error" ? "Could not read your earnings just now" : undefined}>
                    {earned === null ? <span className="skeleton inline-block h-3.5 w-12 rounded align-middle" /> : earned === "error" ? "-" : fmtUsd(earned.usd)}
                  </div>
                </div>
                <div className="rounded-xl bg-white/[0.04] px-3 py-2">
                  <div className="text-mut">Referred</div>
                  <div className="num font-semibold text-fg">{earned === null ? <span className="skeleton inline-block h-3.5 w-8 rounded align-middle" /> : earned === "error" ? "-" : earned.referred}</div>
                </div>
              </div>
            </>
          ) : (
            <p className="mt-3 rounded-xl bg-white/[0.04] px-3 py-2 text-[12px] text-mut">Connect a wallet to get your link.</p>
          )}

          <ul className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
            {REFERRAL_PRODUCTS.map((p) => (
              <li key={p.name} className={clsx("rounded-full border px-2 py-0.5", p.live ? "border-up/30 text-up" : "border-white/10 text-mut")}>
                {p.name}{p.live ? "" : " · coming"}
              </li>
            ))}
          </ul>
          <Link href="/referrals" onClick={() => setOpen(false)} className="mt-3 inline-block text-[12px] font-semibold text-acc hover:underline">Earnings and payouts →</Link>
        </div>
      )}
    </div>
  );
}
