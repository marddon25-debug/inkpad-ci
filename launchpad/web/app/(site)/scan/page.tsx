"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useChain } from "@/components/ChainProvider";
import { ScanPanel } from "@/components/ScanPanel";
import { Avatar, Skeleton } from "@/components/ui";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { shortAddr } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import type { TokenSummary } from "@/components/TokenCard";

/** The market cap of one launch, in whichever unit it was actually read in. One doctrine for
 *  every dollar figure in the app - see lib/usd.ts. */
const mcapOf = (t: TokenSummary, baseSymbol: string) =>
  readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol || baseSymbol });

/**
 * Token scanner. Pick a launch (or paste an address) and get the full risk read-out.
 *
 * The picker is the whole navigation: a scan is only meaningful for a token this
 * launchpad deployed, so there is nothing to type in the common case.
 */
export default function ScanPage() {
  const { chain, cfg, chains, setChain } = useChain();
  const [addr, setAddr] = useState("");
  const [q, setQ] = useState("");

  // Deep link: /scan?chain=&address= so the token page and the feed can hand off here.
  // The chain rides along, because an address means nothing without one - and adopting it
  // here is what stops ChainProvider's saved-chain restore from landing on the wrong
  // network one effect later.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const a = (p.get("address") ?? "").trim();
    const c = (p.get("chain") ?? "").trim();
    if (c && chains.some((x) => x.key === c)) setChain(c);
    if (/^0x[0-9a-fA-F]{40}$/.test(a)) setAddr(a);
    // Mount only: re-running this on every chain change would fight the picker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const feed = usePoll<{ tokens: TokenSummary[] }>(withBase(`/api/tokens?chain=${chain}&listed=1`), { every: 30000, persist: true });
  const tokens = useMemo(() => feed.data?.tokens ?? [], [feed.data?.tokens]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = needle
      ? tokens.filter((t) => t.symbol.toLowerCase().includes(needle) || t.name.toLowerCase().includes(needle) || t.address.toLowerCase().includes(needle))
      : tokens;
    return list.slice(0, 40);
  }, [tokens, q]);

  // Deliberately NOT cleared when the chain changes. That effect ran on mount and again
  // when ChainProvider restored the saved chain, which wiped every deep link before it was
  // ever drawn. A carried-over address that is not a launch on the new chain surfaces the
  // API's own "not a token launched here" instead, which says more than a blank panel.
  const selected = tokens.find((t) => t.address.toLowerCase() === addr.toLowerCase());
  const valid = /^0x[0-9a-fA-F]{40}$/.test(addr);

  // Move chains hand back 0x+64-hex addresses, which never clear the EVM `valid` gate above,
  // so the picker could take a selection that can never render a scan. Say so plainly instead
  // of drawing a list that leads nowhere.
  const isMove = cfg.kind === "move";

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Scan</h1>
          <p className="hint mt-1">Everything on-chain about a launch.</p>
        </div>
        <Link href="/dapps" className="btn-ghost btn-sm">
          dApp monitor
        </Link>
      </header>

      {isMove ? (
        <div className="glass p-8 text-center">
          <p className="text-sm font-semibold">On-chain scan isn&apos;t available on {cfg.label} yet</p>
          <p className="hint mx-auto mt-1 max-w-sm">
            This scanner reads EVM launches. {cfg.label} tokens use a different address format, so there is
            nothing to scan here for now.
          </p>
        </div>
      ) : (
      <div className="grid gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        <div className="glass space-y-3 p-4">
          <div>
            <label htmlFor="scan-q" className="label">
              Token
            </label>
            <input
              id="scan-q"
              className="input mt-1.5"
              placeholder={`Search ${cfg.label} launches`}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>

          <div className="max-h-[26rem] space-y-1 overflow-y-auto">
            {feed.loading && !tokens.length ? (
              Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-12 w-full" />)
            ) : shown.length === 0 ? (
              <p className="hint py-6 text-center">{tokens.length === 0 ? `Nothing launched on ${cfg.label} yet.` : "No launches match."}</p>
            ) : (
              shown.map((t) => {
                const on = t.address.toLowerCase() === addr.toLowerCase();
                const mcap = mcapOf(t, cfg.baseSymbol);
                return (
                  <button
                    key={t.address}
                    onClick={() => setAddr(t.address)}
                    aria-pressed={on}
                    className={`flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition ${
                      on ? "border-acc/50 bg-acc/10" : "border-white/[0.06] bg-white/[0.02] hover:border-white/20"
                    }`}
                  >
                    <Avatar address={t.address} symbol={t.symbol} size={28} logo={t.logo} />
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-semibold">{t.symbol}</span>
                      <span className="hint block truncate">{t.name}</span>
                    </span>
                    <span className="num ml-auto shrink-0 text-[11px] text-mut" title={mcap.title || undefined}>
                      {mcap.text}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="scan-addr" className="label">
                Or paste an address
              </label>
              {addr && (
                <button className="hint hover:text-fg" onClick={() => setAddr("")}>
                  clear
                </button>
              )}
            </div>
            <input
              id="scan-addr"
              className="input mt-1.5 font-mono text-xs"
              placeholder="0x..."
              value={addr}
              onChange={(e) => setAddr(e.target.value.trim())}
              spellCheck={false}
            />
          </div>
        </div>

        <div className="space-y-3">
          {!valid ? (
            <div className="glass p-8 text-center">
              <p className="text-sm font-semibold">Pick a launch</p>
              <p className="hint mx-auto mt-1 max-w-sm">
                Source, LP state, authorities, holder concentration, presale provenance and launch-block bundling.
              </p>
            </div>
          ) : (
            <>
              {selected && (
                <div className="glass flex items-center gap-3 p-4">
                  <Avatar address={selected.address} symbol={selected.symbol} size={40} logo={selected.logo} />
                  <div className="min-w-0">
                    <div className="truncate font-display text-lg font-bold">{selected.symbol}</div>
                    <div className="hint truncate">{selected.name}</div>
                  </div>
                  <div className="ml-auto text-right">
                    <div className="num text-sm font-semibold" title={mcapOf(selected, cfg.baseSymbol).title || undefined}>
                      {mcapOf(selected, cfg.baseSymbol).text}
                    </div>
                    <div className="hint num">{shortAddr(selected.address)}</div>
                  </div>
                  <Link href={`/token/${selected.address}?chain=${chain}`} className="btn-ghost btn-sm shrink-0">
                    Open
                  </Link>
                </div>
              )}
              <ScanPanel chain={chain} address={addr} explorer={cfg.explorer} />
            </>
          )}
        </div>
      </div>
      )}
    </div>
  );
}
