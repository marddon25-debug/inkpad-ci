"use client";
// Shared pieces of STARKPad's Starknet L1 explorer prototype (dark behind NEXT_PUBLIC_STARKNET_L1=1): the polled read
// of /api/starknet/l1, the page frame and nav, hashes with copy, field rows. Read-only: nothing here signs or sends.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { DASH, fmtInt, shortAddr } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { L1_BASE } from "@/lib/starknet/l1/flag";

/** One read of the L1 API, polled. `query` like "m=tip"; null holds off. */
export function useL1<T>(query: string | null, every = 5_000) {
  const q = usePoll<{ data: T }>(query ? withBase(`/api/starknet/l1?${query}`) : null, { every });
  return { data: q.data?.data ?? null, error: q.error, loading: q.loading, refresh: q.refresh };
}

export function L1Shell({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useT();
  return (
    <div className="mx-auto w-full max-w-5xl min-w-0 space-y-4 overflow-x-hidden" data-l1-explorer>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <Link href="/starknet" className="text-sm text-mut transition hover:text-acc">STARKPad</Link>
          <h1 className="font-display text-2xl font-semibold tracking-[-0.03em] text-white sm:text-3xl">{t(title)}</h1>
        </div>
        <nav className="flex items-center gap-1 text-[13px] font-semibold">
          <Link href={L1_BASE} className="rounded-lg border border-white/[0.08] px-2.5 py-1 text-fg hover:border-[#EC796B]/60 hover:text-[#EC796B]">{t("Explorer")}</Link>
          <Link href={`${L1_BASE}/account`} className="rounded-lg border border-white/[0.08] px-2.5 py-1 text-fg hover:border-[#EC796B]/60 hover:text-[#EC796B]">{t("My L1 account")}</Link>
        </nav>
      </div>
      <p className="rounded-lg border border-[#F2C94C]/30 bg-[#F2C94C]/[0.06] px-3 py-2 text-[12.5px] leading-relaxed text-fg/90" data-l1-devnet-note>
        {t("Starknet L1 is a post-quantum proof-of-work base layer for STRK. It runs on development networks only: nothing on it has value, and this page reads it without signing anything.")}
      </p>
      {children}
    </div>
  );
}

/** The node's or the route's error, or a missing node, as one quiet line. */
export function L1Error({ error }: { error: string }) {
  const { t } = useT();
  if (!error) return null;
  return <p className="text-sm text-mut" role="status" data-l1-error>{t(error)}</p>;
}

export function Card({ title, children, right }: { title?: string; children: ReactNode; right?: ReactNode }) {
  const { t } = useT();
  return (
    <section className="glass min-w-0 p-4">
      {title ? (
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="font-display text-base font-semibold text-[#EC796B]">{t(title)}</h2>
          {right}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  const { t } = useT();
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-t border-white/[0.05] py-2 first:border-t-0">
      <span className="text-[12.5px] text-mut">{t(label)}</span>
      <span className="min-w-0 break-all text-right text-[13px] text-fg">{children}</span>
    </div>
  );
}

/** A 32-byte value: shortened (or whole), a link when `href`, and a copy button. */
export function Hash({ value, href, full = false }: { value: string | null | undefined; href?: string; full?: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span className="text-mut">{DASH}</span>;
  const text = full ? value : shortAddr(value);
  const copy = () => { void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 align-middle">
      {href ? <Link href={href} className="break-all font-mono text-[12px] text-acc hover:underline">{text}</Link> : <span className="break-all font-mono text-[12px]">{text}</span>}
      <button type="button" onClick={copy} aria-label="copy" className="shrink-0 rounded border border-white/[0.1] px-1 text-[10px] font-semibold text-mut hover:text-[#EC796B]">{copied ? "ok" : "copy"}</button>
    </span>
  );
}

/** Base units on Starknet L1 (the node defines no decimals): grouped, with the unit named. */
export function Units({ value }: { value: string | null | undefined }) {
  const { t } = useT();
  const v = fmtInt(value);
  if (v === DASH) return <span className="text-mut">{DASH}</span>;
  return <span className="num">{v} <span className="text-[11px] text-mut">{t("base units")}</span></span>;
}
