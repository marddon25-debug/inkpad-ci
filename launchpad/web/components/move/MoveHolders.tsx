"use client";
import { useEffect, useState } from "react";
import { Users } from "@/components/icons";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtCompact, shortAddr } from "@/lib/format";
import type { LaunchpadChain } from "@/lib/chains";

interface HoldersView {
  status: "ok" | "unavailable";
  count: number;
  capped: boolean;
  top: { address: string; amount: string; pct: number; label?: string }[];
  note?: string;
  reason?: string;
  asOf: number;
}

/** The holders of an UniPad Sui/Aptos market (lib/server/moveRead.ts moveHolders): the count and the
 *  largest holders with their share of the 1,000,000,000 supply. Read slowly (the server caches for
 *  a minute or two; Aptos history and holders share one metered per-IP budget), and an unanswered
 *  read says "holders unavailable" instead of showing an empty list. */
export function MoveHolders({ cfg, id, creator, bump, labels }: { cfg: LaunchpadChain; id: string; creator?: string; bump?: string; labels?: Record<string, string> }) {
  const m = cfg.move;
  const url = m ? withBase(`/api/move/holders?chain=${encodeURIComponent(cfg.key)}&id=${encodeURIComponent(id)}`) : null;
  const q = usePoll<HoldersView>(url, { every: 60_000, persist: true });
  // A new trade on the page's tape (`bump`, anyone's): re-read the holders ~1 s later, past the cache.
  const [fresh, setFresh] = useState<HoldersView | null>(null);
  useEffect(() => {
    if (!bump || !url) return;
    let live = true;
    const t = setTimeout(() => {
      fetch(`${url}&fresh=1`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d: HoldersView | null) => { if (live && d?.status === "ok") setFresh(d); }, () => undefined);
    }, 1_000);
    return () => { live = false; clearTimeout(t); };
  }, [bump, url]);
  if (!m) return null;
  const v = fresh && (!q.data || fresh.asOf >= q.data.asOf) ? fresh : q.data;
  const link = (a: string) => (m.vm === "sui" ? `${m.explorer}/account/${a}` : `${m.explorer}/account/${a}${m.explorerSuffix ?? ""}`);
  const unavailable = !v || v.status !== "ok";
  const norm = (a: string) => a.toLowerCase().replace(/^0x0*/, "");
  const labelOf = (a: string) => (labels ? Object.entries(labels).find(([k]) => norm(k) === norm(a))?.[1] ?? "" : "");
  const same = (a: string, b?: string) => !!b && a.toLowerCase().replace(/^0x0*/, "") === b.toLowerCase().replace(/^0x0*/, "");
  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label flex items-center gap-1.5"><Users size={12} /> Holders</span>
        <span className={`num text-sm font-bold ${unavailable ? "text-mut" : "text-fg"}`}>
          {unavailable ? "-" : `${fmtCompact(v.count)}${v.capped ? "+" : ""}`}
        </span>
      </div>
      {!v ? (
        <p className="mt-2 text-[11px] text-mut">{q.error ? "Holders unavailable right now. Retrying." : "Reading holders…"}</p>
      ) : v.status !== "ok" ? (
        <p className="mt-2 text-[11px] text-mut">Holders unavailable right now{v.reason ? ` (${v.reason})` : ""}. Retrying.</p>
      ) : (
        <>
          {v.top.length > 0 ? (
            <ol className="mt-2 space-y-1 text-[11px]">
              {v.top.slice(0, 10).map((h, i) => (
                <li key={h.address} className="flex items-center justify-between gap-2">
                  <a href={link(h.address)} target="_blank" rel="noreferrer" className="truncate font-mono text-mut hover:text-fg">
                    {i + 1}. {shortAddr(h.address)}{same(h.address, creator) ? " · DEV" : ""}{h.label ? ` · ${h.label}` : ""}{labelOf(h.address) ? ` · ${labelOf(h.address)}` : ""}
                  </a>
                  <span className="num shrink-0">{h.pct < 0.01 ? "<0.01" : h.pct.toFixed(2)}%</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-2 text-[11px] text-mut">Nobody holds this token outside the market yet.</p>
          )}
          {v.note && <p className="mt-2 text-[10px] leading-relaxed text-mut">{v.note}{v.capped ? " Large holder sets are read up to a cap." : ""}</p>}
        </>
      )}
    </div>
  );
}
