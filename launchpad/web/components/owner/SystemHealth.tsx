"use client";
// Owner dashboard: every outside service the app depends on, live (/api/health/sources), refreshing every
// 30 s with a visible loading state. Green = working, amber = slow or behind, red = down.
import { useCallback, useEffect, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { withBase } from "@/lib/basePath";
import { Refresh } from "@/components/icons";

type Check = { id: string; group: string; label: string; status: "ok" | "slow" | "down"; ms: number; detail: string };
type Body = { checks: Check[]; at: number; server: { id: string; region: string; uptimeMin: number } };
const DOT = { ok: "bg-up", slow: "bg-warn", down: "bg-down" } as const;
const TXT = { ok: "text-up", slow: "text-warn", down: "text-down" } as const;

export function SystemHealth() {
  const [d, setD] = useState<Body | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch(withBase("/api/health/sources"), { cache: "no-store" });
      if (!r.ok) throw new Error(`health check answered ${r.status}`);
      setD(await r.json()); setErr("");
    } catch (e) { setErr(e instanceof Error ? e.message : "couldn't read health"); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); return visiblePoll(() => void load(), 30_000); }, [load]);

  const down = d?.checks.filter((c) => c.status === "down").length ?? 0;
  const slow = d?.checks.filter((c) => c.status === "slow").length ?? 0;
  const groups = d ? [...new Set(d.checks.map((c) => c.group))] : [];
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={`h-2.5 w-2.5 rounded-full ${!d ? "bg-mut" : down ? "bg-down" : slow ? "bg-warn" : "animate-pulse bg-up"}`} />
        <h2 className="whitespace-nowrap text-sm font-semibold text-fg">System health</h2>
        <span className="whitespace-nowrap text-[11px] text-mut">{!d ? "checking…" : down ? `${down} down` : slow ? `${slow} slow` : "all systems working"}</span>
        <span className="order-last basis-full text-[10px] text-mut sm:order-none sm:ml-auto sm:basis-auto">{d ? `server ${d.server.region} · up ${d.server.uptimeMin} min · ${loading ? "checking…" : `checked ${Math.max(0, Math.round((Date.now() - d.at) / 1000))}s ago`}` : ""}</span>
        <button onClick={() => void load()} disabled={loading} aria-label="Check now" className="ml-auto grid h-7 w-7 place-items-center sm:ml-0 rounded-lg border border-white/10 text-mut hover:text-fg"><Refresh size={12} className={loading ? "animate-spin text-acc" : ""} /></button>
      </div>
      {err && <p className="rounded-lg border border-down/30 bg-down/5 px-3 py-2 text-[11px] text-down">{err}</p>}
      {!d ? (
        <div className="grid gap-2 sm:grid-cols-2">{Array.from({ length: 6 }).map((_, i) => <div key={i} className="skeleton h-12 rounded-xl" />)}</div>
      ) : (
        groups.map((g) => (
          <div key={g} className="space-y-1.5">
            <div className="text-[10px] uppercase tracking-wide text-mut">{g}</div>
            <div className="grid gap-2 sm:grid-cols-2">
              {d.checks.filter((c) => c.group === g).map((c) => (
                <div key={c.id} className="flex items-start gap-2.5 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2">
                  <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${DOT[c.status]}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="truncate font-medium text-fg">{c.label}</span>
                      <span className={`shrink-0 font-mono text-[11px] ${TXT[c.status]}`}>{c.status === "down" ? "down" : `${c.ms} ms`}</span>
                    </div>
                    <div className="truncate text-[11px] text-mut" title={c.detail}>{c.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
