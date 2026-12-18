"use client";
import { Meter } from "./ui";
import { Check, Close, Info, ExternalLink } from "./icons";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import type { IndexabilityReport, IndexLevel } from "@/lib/server/indexability";

/**
 * What an aggregator's crawler sees, and what is missing.
 *
 * Same shape as SafetyPanel on purpose - a creator reads both in the same glance. Every
 * failing row carries the COST, never a scolding, and the panel never implies we can get
 * anyone listed: no aggregator takes submissions.
 */
const TONE: Record<IndexLevel, string> = { ok: "text-up", warn: "text-warn", bad: "text-danger", na: "text-mut" };

export function IndexabilityPanel({ address, chain }: { address: string; chain: string }) {
  const url = address && chain ? withBase(`/api/token-info?chain=${chain}&address=${address}&indexability=1`) : null;
  const q = usePoll<{ indexability: IndexabilityReport }>(url, { every: 60000 });
  const r = q.data?.indexability ?? null;

  if (!r) {
    return (
      <div className="glass p-4">
        <span className="label">Indexability</span>
        <p className="hint mt-3">{q.error ? `Unavailable (${q.error})` : "Checking what a crawler would see..."}</p>
      </div>
    );
  }

  const tone = r.score >= r.total ? { text: "text-up", fill: "bg-up" } : r.score >= r.total - 1 ? { text: "text-warn", fill: "bg-warn" } : { text: "text-danger", fill: "bg-danger" };

  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label">Indexability</span>
        <span className="flex items-center gap-2">
          <Meter value={r.score} total={r.total} fill={r.mainnet ? tone.fill : "bg-white/20"} />
          <span className={`num text-sm font-bold ${r.mainnet ? tone.text : "text-mut"}`}>
            {r.score}/{r.total}
          </span>
        </span>
      </div>

      {/* The honesty gate. A green checklist on a testnet launch would mean nothing. */}
      {!r.mainnet && (
        <p className="mt-3 rounded-lg border border-warn/30 bg-warn/[0.07] px-2.5 py-2 text-[11px] leading-snug text-warn">
          {r.chainLabel} is a testnet, so it won’t appear on GMGN, DexScreener or any aggregator. Rows below still
          apply on mainnet.
        </p>
      )}

      <ul className="mt-3 space-y-1.5 text-xs">
        {r.checks.map((c) => {
          const t = TONE[c.level];
          return (
            <li key={c.id}>
              <div className="flex items-center gap-2">
                <span className={`shrink-0 ${t}`}>{c.level === "ok" ? <Check size={13} /> : c.level === "na" ? <Info size={13} /> : <Close size={13} />}</span>
                <span className="text-mut">{c.label}</span>
                <span className={`ml-auto text-right font-semibold ${c.level === "ok" ? "text-fg" : t}`}>{c.value}</span>
              </div>
              {c.cost && <div className={`ml-[21px] text-[11px] leading-snug ${t}`}>{c.cost}</div>}
            </li>
          );
        })}
      </ul>

      <div className="mt-3 border-t border-white/[0.06] pt-2">
        <p className="hint flex items-start gap-1.5">
          <Info size={11} className="mt-px shrink-0" />
          Aggregators crawl DEX activity, take no submissions. This just completes the token on their next crawl.
        </p>
        <div className="mt-2 flex flex-wrap gap-3">
          <a href={r.feeds.tokenInfo} target="_blank" rel="noopener noreferrer" className="hint inline-flex items-center gap-1 hover:text-acc">
            Token JSON <ExternalLink size={10} />
          </a>
          <a href={r.feeds.tokenList} target="_blank" rel="noopener noreferrer" className="hint inline-flex items-center gap-1 hover:text-acc">
            Token list <ExternalLink size={10} />
          </a>
          <a href={r.feeds.ogImage} target="_blank" rel="noopener noreferrer" className="hint inline-flex items-center gap-1 hover:text-acc">
            Share card <ExternalLink size={10} />
          </a>
        </div>
      </div>
    </div>
  );
}
