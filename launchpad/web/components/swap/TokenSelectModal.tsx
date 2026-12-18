"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { erc20Abi, formatUnits, isAddress, type Address } from "viem";
import { multicall } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { Avatar } from "@/components/ui";
import { Close, Search } from "@/components/icons";
import type { SwapToken } from "@/lib/client/arcSwap";

/** A token the picker can offer, plus whatever we know about the holder's position in it. */
export type PickerToken = SwapToken & { name?: string; logo?: string; balance?: bigint; /** "stock": a Uni stock (own tab + section) */ group?: "stock"; /** a display price, e.g. "$402.30" */ price?: string };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmtBal = (v: bigint, d: number) => {
  const n = Number(formatUnits(v, d));
  if (n === 0) return "0";
  if (n < 0.0001) return "<0.0001";
  return n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 4 });
};

/** Raw calldata bytes per Multicall3 request in the picker's balance read. viem counts only the calls' own calldata, but
 *  each one goes out aggregate3-encoded and hex-written: a 4-byte decimals() is ~320 hex chars, a balanceOf ~450 (the
 *  714-call list was 298 KB for ~14 KB of calldata). 2 KB stays far under the RPC doors' 256 KiB, at ~100 calls a request. */
export const PICKER_BATCH_BYTES = 2_048;

export function TokenSelectModal({
  open,
  onClose,
  onPick,
  tokens,
  chainId,
  owner,
  exclude,
  resolveUnknown,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (t: PickerToken) => void;
  tokens: PickerToken[];
  chainId: number;
  owner?: Address;
  exclude?: string;
  resolveUnknown: (addr: string) => Promise<SwapToken | null>;
}) {
  const [q, setQ] = useState("");
  const [tab, setTab] = useState<"all" | "stocks">("all");
  const [readings, setReadings] = useState<{ context: string; balances: Record<string, bigint>; decimals: Record<string, number> } | null>(null);
  const [lookup, setLookup] = useState<{ context: string; status: "loading" | "done" | "error"; token: SwapToken | null } | null>(null);
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const titleId = useId();
  const [mounted, setMounted] = useState(false);
  const readContext = `${chainId}:${owner?.toLowerCase() ?? "disconnected"}`;
  const lookupContext = `${chainId}:${q.trim().toLowerCase()}`;
  const currentLookup = lookup?.context === lookupContext ? lookup : null;
  const excludedQuery = !!exclude && q.trim().toLowerCase() === exclude.toLowerCase();
  const pasted = !excludedQuery && currentLookup?.status === "done" ? currentLookup.token : null;
  const resolving = !excludedQuery && currentLookup?.status === "loading";

  useEffect(() => setMounted(true), []);
  useEffect(() => { if (open) { setQ(""); setLookup(null); } }, [open, chainId]);

  useEffect(() => {
    if (!open || !mounted) return;
    const opener = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); closeRef.current(); return; }
      if (e.key !== "Tab") return;
      const controls = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [href], [tabindex="0"]',
      ) ?? []);
      const first = controls[0], last = controls.at(-1);
      const outside = !panelRef.current?.contains(document.activeElement);
      if ((e.shiftKey && (document.activeElement === first || outside)) || (!e.shiftKey && (document.activeElement === last || outside))) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      if (opener?.isConnected) opener.focus();
    };
  }, [open, mounted]);

  // Balances AND decimals for the whole list in ONE request. Two reasons they are together:
  // without batching this is N sequential calls on a rate-limited RPC and the numbers paint
  // in over several seconds, and decimals must be READ rather than assumed. Every UniPad
  // launch is 18-dp today, so assuming it would be correct and still wrong: the base asset on
  // this very chain is 6, a 6-dp token entering the list would be priced a million-fold out,
  // and nothing about the feed guarantees 18 forever.
  useEffect(() => {
    setReadings(null);
    if (!open || tokens.length === 0) return;
    let dead = false;
    const calls: any[] = [];
    for (const t of tokens) {
      calls.push({ address: t.address, abi: erc20Abi, functionName: "decimals" as const });
      if (owner) calls.push({ address: t.address, abi: erc20Abi, functionName: "balanceOf" as const, args: [owner] });
    }
    const stride = owner ? 2 : 1;
    // batchSize (bytes of calldata per aggregate3): without it wagmi sent the WHOLE list as one eth_call, and a list that
    // includes the wallet's held tokens (357 tokens, 714 calls: 298 KB) was refused by the site's RPC doors ("Request
    // exceeds 256 KiB"), so the picker showed no balance at all (2026-11-11, Elysium swap). See PICKER_BATCH_BYTES.
    multicall(wagmiConfig, { chainId, allowFailure: true, contracts: calls, batchSize: PICKER_BATCH_BYTES })
      .then((rows) => {
        if (dead) return;
        const bal: Record<string, bigint> = {};
        const dec: Record<string, number> = {};
        tokens.forEach((t, i) => {
          const k = t.address.toLowerCase();
          const d = rows[i * stride];
          if (d?.status === "success") dec[k] = Number(d.result);
          if (owner) {
            const b = rows[i * stride + 1];
            if (b?.status === "success") bal[k] = b.result as bigint;
          }
        });
        setReadings({ context: readContext, balances: bal, decimals: dec });
      })
      .catch(() => {});
    return () => { dead = true; };
  }, [open, owner, tokens, chainId, readContext]);

  // A pasted address that is not in the list is still tradeable - resolve it so the picker
  // never becomes the reason someone cannot trade a token that exists.
  useEffect(() => {
    const v = q.trim();
    if (!open || !isAddress(v) || excludedQuery || tokens.some((t) => t.address.toLowerCase() === v.toLowerCase())) {
      setLookup(null);
      return;
    }
    let dead = false;
    setLookup({ context: lookupContext, status: "loading", token: null });
    Promise.resolve().then(() => resolveUnknown(v))
      .then((token) => { if (!dead) setLookup({ context: lookupContext, status: "done", token }); })
      .catch(() => { if (!dead) setLookup({ context: lookupContext, status: "error", token: null }); });
    return () => { dead = true; };
  }, [q, tokens, resolveUnknown, open, excludedQuery, lookupContext, lookupAttempt]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const ex = exclude?.toLowerCase();
    const list = tokens
      .filter((t) => t.address.toLowerCase() !== ex)
      .filter((t) => tab === "all" || t.group === "stock")
      .filter((t) =>
        !needle ||
        t.symbol.toLowerCase().includes(needle) ||
        (t.name ?? "").toLowerCase().includes(needle) ||
        t.address.toLowerCase().includes(needle),
      )
      .map((t) => {
        const k = t.address.toLowerCase();
        // The read wins over whatever the feed implied. A token is only offered with decimals
        // we actually asked the chain for.
        const current = readings?.context === readContext ? readings : null;
        return { ...t, decimals: current?.decimals[k] ?? t.decimals, balance: current?.balances[k] };
      });
    // Held tokens first: the one you want is nearly always one you already have.
    list.sort((a, b) => {
      const av = a.balance && a.balance > 0n ? 1 : 0;
      const bv = b.balance && b.balance > 0n ? 1 : 0;
      return bv - av;
    });
    return list;
  }, [tokens, q, readings, readContext, exclude, tab]);
  const hasStocks = useMemo(() => tokens.some((t) => t.group === "stock"), [tokens]);
  // "All": everything else first, then the Uni stocks under their own heading
  const others = shown.filter((t) => t.group !== "stock");
  const stocks = shown.filter((t) => t.group === "stock");

  // Two tokens with one symbol (Arc lists two "PAD", same name and logo): each row then names
  // its address, so the one you pick is never a guess.
  const dupSymbols = useMemo(() => {
    const seen = new Set<string>();
    const dup = new Set<string>();
    for (const t of shown) {
      const k = t.symbol.toLowerCase();
      if (seen.has(k)) dup.add(k);
      seen.add(k);
    }
    return dup;
  }, [shown]);

  const pick = useCallback((t: PickerToken) => { onPick(t); onClose(); }, [onPick, onClose]);

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button type="button" tabIndex={-1} aria-label="Close token picker" onClick={onClose} className="absolute inset-0 bg-black/75" />
      <div ref={panelRef} className="relative flex max-h-[85dvh] w-full flex-col overflow-hidden rounded-t-[22px] border border-white/[0.08] bg-[rgb(var(--surface-strong-rgb))] shadow-2xl sm:max-h-[72dvh] sm:w-[420px] sm:rounded-[22px]">
        <div className="flex items-center justify-between px-5 pb-3 pt-4">
          <h2 id={titleId} className="text-[15px] font-semibold text-white">Select a token</h2>
          <button type="button" onClick={onClose} className="grid h-8 w-8 place-items-center rounded-lg text-mut transition hover:bg-white/5 hover:text-white" aria-label="Close">
            <Close size={15} />
          </button>
        </div>

        <div className="px-5 pb-3">
          <div className="flex items-center gap-2 rounded-xl border border-white/[0.09] bg-black/30 px-3 py-2.5 focus-within:border-acc/50">
            <Search size={14} className="shrink-0 text-mut" />
            <input
              ref={inputRef}
              aria-label="Search name, symbol or token address"
              autoComplete="off"
              spellCheck={false}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search name, symbol or paste address"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-mut/70"
            />
          </div>
          {hasStocks && (
            <div className="mt-2.5 flex gap-1.5" role="tablist" aria-label="Token list">
              {(["all", "stocks"] as const).map((x) => (
                <button key={x} type="button" role="tab" aria-selected={tab === x} onClick={() => setTab(x)}
                  className={`rounded-lg px-3 py-1 text-[12px] font-semibold transition ${tab === x ? "bg-acc/15 text-acc" : "text-mut hover:text-white"}`}>
                  {x === "all" ? "All" : "Stocks"}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2" aria-busy={resolving}>
          {pasted && (
            <Row t={{ ...pasted, balance: undefined }} onPick={pick} badge="Pasted address" />
          )}
          {resolving && !pasted && <p role="status" className="px-5 py-3 text-[12px] text-mut">Looking up that address…</p>}
          {currentLookup?.status === "error" && !excludedQuery && (
            <div role="alert" className="px-5 py-4 text-center text-[12px] text-mut">
              <p>Could not look up this token. The network may be unavailable.</p>
              <button type="button" className="btn-ghost mt-2 text-xs" onClick={() => setLookupAttempt((value) => value + 1)}>Try again</button>
            </div>
          )}
          {!resolving && !pasted && currentLookup?.status !== "error" && shown.length === 0 && (
            <p role="status" className="px-5 py-6 text-center text-[12px] text-mut">
              {excludedQuery ? "This token is already selected on the other side." : isAddress(q.trim()) ? "No token details were found on this network." : "No token matches that."}
            </p>
          )}
          {others.map((t) => <Row key={t.address} t={t} onPick={pick} dup={dupSymbols.has(t.symbol.toLowerCase())} />)}
          {stocks.length > 0 && tab === "all" && others.length > 0 && <p className="px-5 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-mut">Stocks</p>}
          {stocks.map((t) => <Row key={t.address} t={t} onPick={pick} dup={dupSymbols.has(t.symbol.toLowerCase())} />)}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Row({ t, onPick, badge, dup }: { t: PickerToken; onPick: (t: PickerToken) => void; badge?: string; dup?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => onPick(t)}
      className="flex w-full items-center gap-3 px-5 py-2.5 text-left transition hover:bg-white/[0.04]"
    >
      <Avatar address={t.address} symbol={t.symbol} size={32} logo={t.logo} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-white">{t.symbol}</span>
        <span className="block truncate text-[11px] text-mut">{badge ?? (dup ? `${t.name ? `${t.name} · ` : ""}${short(t.address)}` : t.name ?? short(t.address))}</span>
      </span>
      {t.balance !== undefined && t.balance > 0n ? (
        <span className="shrink-0 font-mono text-[12px] text-white/70">{fmtBal(t.balance, t.decimals)}</span>
      ) : t.price ? (
        <span className="shrink-0 font-mono text-[12px] text-white/70">{t.price}</span>
      ) : null}
    </button>
  );
}
