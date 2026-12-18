"use client";
// "Your creator fees": ONE card for every chain's token page. Presentational: a per-chain mount
// (CreatorFeesEvm / Starknet / Move / Solana / Ton) reads the chain, shapes it with an adapter in
// lib/client/creatorFees/*.ts and hands over the view plus a `run` that sends the claim actions.
// Renders nothing unless the connected wallet is the creator or its creator-fee recipient.
//
// Unknown figures print "-" (lib/format.ts DASH) with a title saying why, never $0.
import { useState } from "react";
import clsx from "clsx";
import { Unknown } from "@/components/ui";
import { fmtUsdCompact, fmtWei } from "@/lib/format";
import {
  SOURCE_LABEL, claimActions, claimableUsd, sumUsdOrNull,
  type ClaimAction, type ClaimResult, type CreatorFeeItem, type CreatorFeesView, type FeeTotal,
} from "@/lib/client/creatorFees/types";

export function amountText(raw: string | null, decimals: number, symbol: string): string | null {
  if (raw === null) return null;
  try {
    return fmtWei(BigInt(raw), decimals, symbol || undefined);
  } catch {
    return null;
  }
}

function Usd({ v, why = "No USD price for this asset right now" }: { v: number | null; why?: string }) {
  return v === null ? <Unknown why={why} /> : <span>{fmtUsdCompact(v)}</span>;
}

function Totals({ label, list, why }: { label: string; list: FeeTotal[] | null; why: string }) {
  const parts = list?.filter((t) => t.amountRaw !== "0") ?? null;
  return (
    <div className="flex items-baseline justify-between gap-3 text-[12px]">
      <span className="text-mut">{label}</span>
      {parts === null ? (
        <Unknown why={why} />
      ) : (
        <span className="num text-right">
          {parts.length === 0 ? "0" : parts.map((t) => amountText(t.amountRaw, t.decimals, t.symbol) ?? "-").join(" + ")}
          {parts.length > 0 && <span className="ml-1.5 text-mut">(<Usd v={sumUsdOrNull(parts.map((t) => t.usd))} />)</span>}
        </span>
      )}
    </div>
  );
}

function ItemRow({ it }: { it: CreatorFeeItem }) {
  const amt = amountText(it.amountRaw, it.decimals, it.symbol);
  return (
    <li className="flex items-baseline justify-between gap-3 py-1 text-[12px]">
      <span className="min-w-0 truncate text-mut">{SOURCE_LABEL[it.source]}</span>
      <span className="num shrink-0 text-right">
        {amt ?? <Unknown why="Only the USD value of this share is known" />}
        <span className="ml-1.5 text-mut">(<Usd v={it.usd} />)</span>
      </span>
    </li>
  );
}

export function ClaimResults({ results, txUrl }: { results: ClaimResult[]; txUrl?: (r: ClaimResult) => string | null }) {
  if (!results.length) return null;
  return (
    <ul className="space-y-1 border-t border-white/[0.07] pt-2 text-[11px]" role="status">
      {results.map((r) => {
        const url = txUrl?.(r) ?? null;
        return (
          <li key={r.id} className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate">
              <span className={r.ok ? "text-up" : "text-down"}>{r.ok ? "Done" : "Not done"}</span> <span className="text-mut">{r.label}</span>
              {r.error && <span className="block text-mut">{r.error}</span>}
            </span>
            {url && <a href={url} target="_blank" rel="noreferrer" className="shrink-0 text-acc hover:underline">{r.hash ? "Transaction" : "View"}</a>}
          </li>
        );
      })}
    </ul>
  );
}

export function CreatorFeesCard({ view, loading, failed, run, txUrl, blocked, onDone }: {
  view: CreatorFeesView | null;
  loading?: boolean;
  /** The read failed outright (nothing to show): the card says so instead of showing nothing. */
  failed?: boolean;
  /** Sends the actions (one flow); resolves with one result per action. */
  run?: (actions: ClaimAction[]) => Promise<ClaimResult[]>;
  txUrl?: (r: ClaimResult) => string | null;
  /** Why the claim cannot be sent from here right now (wrong network...). */
  blocked?: string | null;
  onDone?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ClaimResult[]>([]);
  if (!view?.isRecipient) return null;

  const actions = claimActions(view.items);
  const usd = claimableUsd(view);

  async function claim() {
    if (!run || busy || !actions.length) return;
    setBusy(true);
    setResults([]);
    try {
      setResults(await run(actions));
    } finally {
      setBusy(false);
      onDone?.();
    }
  }

  return (
    <section className="glass space-y-3 p-4" aria-labelledby={`cf-${view.token}`}>
      <div className="flex items-center justify-between gap-2">
        <h2 id={`cf-${view.token}`} className="font-display text-sm font-bold">Your creator fees</h2>
        <span className="text-[10px] text-mut">creator only</span>
      </div>

      <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[12px] text-mut">Claimable now</span>
          <span className="num text-[15px] text-fg">{loading && !view.items.length ? "…" : <Usd v={usd} why="Part of this has no USD price right now" />}</span>
        </div>
        {view.items.length > 0 && (
          <ul className="mt-1 divide-y divide-white/[0.05]">
            {view.items.map((it, i) => <ItemRow key={`${it.source}:${it.asset}:${i}`} it={it} />)}
          </ul>
        )}
        {view.items.length === 0 && view.whyNothing && <p className="mt-1.5 text-[12px] leading-relaxed text-mut">{view.whyNothing}</p>}
        {actions.length > 0 && (
          <button type="button" onClick={claim} disabled={busy || !run || !!blocked} className="btn-primary mt-2.5 w-full py-2 text-[13px] disabled:opacity-40" title={blocked ?? (actions.length > 1 ? `${actions.length} claims in one flow` : actions[0].label)}>
            {busy ? "Confirm in your wallet…" : "Claim"}
          </button>
        )}
        {blocked && actions.length > 0 && <p className="mt-1.5 text-[11px] text-warn">{blocked}</p>}
      </div>

      <div className="space-y-1">
        <Totals label="Earned to date" list={view.earned} why="Not readable for this launch here" />
        <Totals label="Claimed to date" list={view.claimed} why="Not readable for this launch here" />
      </div>

      {!view.readable && view.unread.length > 0 && (
        <p className="text-[11px] text-warn" title="These parts could not be read. They are not zero.">Not read: {view.unread.join(", ")}</p>
      )}
      {failed && <p className="text-[11px] text-warn">Could not read the fees right now. They are not zero.</p>}

      <ClaimResults results={results} txUrl={txUrl} />

      {view.notes.length > 0 && (
        <ul className={clsx("space-y-0.5 text-[10px] leading-relaxed text-mut")}>
          {view.notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}
    </section>
  );
}
