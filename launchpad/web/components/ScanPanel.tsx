"use client";
import { useState } from "react";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Meter, Skeleton, InfoTip } from "./ui";
import { Check, Close, Info, Users, ExternalLink } from "./icons";
import { shortAddr } from "@/lib/format";
import type { ScanReport, ScanRow, Verdict } from "@/lib/server/scanner";

/**
 * Per-token risk scan.
 *
 * Same reading model as SafetyPanel: state is carried by shape AND colour so the risky
 * rows are findable without reading, and a row only carries prose when it costs money to
 * ignore. Everything below the checklist is EVIDENCE - the counts and addresses the
 * verdicts were derived from - so a reader can disagree with the call.
 */

const TONE: Record<Verdict, { text: string; fill: string; dot: string }> = {
  ok: { text: "text-up", fill: "bg-up", dot: "bg-up" },
  warn: { text: "text-warn", fill: "bg-warn", dot: "bg-warn" },
  bad: { text: "text-danger", fill: "bg-danger", dot: "bg-danger" },
  unknown: { text: "text-mut", fill: "bg-white/20", dot: "bg-white/25" },
};

function Row({ r }: { r: ScanRow }) {
  const tone = TONE[r.verdict];
  return (
    <li title={r.detail}>
      <div className="flex items-center gap-2">
        <span className={clsx("shrink-0", tone.text)}>
          {r.verdict === "ok" ? <Check size={13} /> : r.verdict === "unknown" ? <Info size={12} /> : <Close size={13} />}
        </span>
        <span className="text-mut">{r.label}</span>
        {r.detail && <InfoTip text={r.detail} />}
        <span className={clsx("ml-auto text-right font-semibold", r.verdict === "ok" ? "text-fg" : tone.text)}>{r.value}</span>
      </div>
      {r.reason && <div className={clsx("ml-[21px] text-[11px] leading-snug", tone.text)}>{r.reason}</div>}
    </li>
  );
}

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="border-t border-white/[0.06] pt-3">
      <div className="flex items-center justify-between">
        <span className="label">{title}</span>
        {right}
      </div>
      <div className="mt-2">{children}</div>
    </div>
  );
}

const Addr = ({ a, explorer }: { a: string; explorer?: string }) =>
  explorer ? (
    <a
      href={`${explorer}/address/${a}`}
      target="_blank"
      rel="noopener noreferrer"
      className="num inline-flex items-center gap-1 text-acc hover:brightness-125"
    >
      {shortAddr(a)}
      <ExternalLink size={10} />
    </a>
  ) : (
    <span className="num">{shortAddr(a)}</span>
  );

export function ScanPanel({ chain, address, explorer }: { chain: string; address: string; explorer?: string }) {
  const [open, setOpen] = useState(true);
  const q = usePoll<{ report: ScanReport }>(withBase(`/api/scan?chain=${chain}&address=${address}`), {
    every: 30000,
    enabled: !!chain && /^0x[0-9a-fA-F]{40}$/.test(address),
  });

  if (q.error && !q.data) {
    return <div className="glass border-danger/40 p-4 text-sm text-danger">Scan unavailable: {q.error}</div>;
  }
  if (!q.data) {
    return (
      <div className="glass space-y-2 p-4">
        <Skeleton className="h-4 w-24" />
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-4 w-full" />
        ))}
      </div>
    );
  }

  const r = q.data.report;
  const bad = r.rows.filter((x) => x.verdict === "bad").length;
  const warn = r.rows.filter((x) => x.verdict === "warn").length;
  const tone = bad > 0 ? TONE.bad : warn > 1 ? TONE.warn : TONE.ok;
  const b = r.bundle;
  const p = r.presale;
  const a = r.authorities;

  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-baseline gap-2">
          <span className="label">Scan</span>
          <span className="num text-xs text-mut">{r.symbol}</span>
        </div>
        <span className="flex items-center gap-2">
          <Meter value={r.score.ok} total={r.score.total} fill={tone.fill} />
          <span className={clsx("num text-sm font-bold", tone.text)}>
            {r.score.ok}/{r.score.total}
          </span>
          {/* HOW MUCH OF THE PICTURE IS MISSING. An undecided row leaves the denominator, so a
              chain whose holder data cannot be read scores 8/11 where the same launch reads
              8/13 elsewhere - and the rows that drop out there are the two likeliest to have
              come back bad. Without this figure the score silently flatters a token for the
              checks nobody could run. */}
          {r.score.unknown > 0 && (
            <span
              className="num text-[11px] text-mut"
              title={`${r.score.unknown} of ${r.score.total + r.score.unknown} checks could not be run, so they are not in the score either way. They are the grey rows below.`}
            >
              +{r.score.unknown} undecided
            </span>
          )}
        </span>
      </div>

      <ul className="mt-3 space-y-1.5 text-xs">
        {r.rows.map((row) => (
          <Row key={row.key} r={row} />
        ))}
      </ul>

      <button onClick={() => setOpen((v) => !v)} className="btn-ghost btn-sm mt-3 w-full">
        {open ? "Hide evidence" : "Show evidence"}
      </button>

      {open && (
        <div className="mt-3 space-y-3 text-xs">
          {/* ── bundling ── */}
          <Section
            title="Launch buys"
            right={
              <span className={clsx("chip", b.confidence === "high" ? "chip-bad" : b.confidence === "none" ? "chip-mut" : "chip-warn")}>
                {b.checked ? (b.confidence === "none" ? "no clusters" : `${b.confidence} confidence`) : "no history"}
              </span>
            }
          >
            {!b.checked ? (
              <p className="hint">No decoded trades yet.</p>
            ) : b.clusters.length === 0 ? (
              <p className="hint">
                {b.trades} buys in the first {b.windowSec / 60} min. No block carried two or more distinct buyers.
              </p>
            ) : (
              <>
                <div className="space-y-1">
                  {b.clusters.map((cl) => (
                    <div key={cl.at} className="tile flex items-center gap-2">
                      <span className={clsx("h-1.5 w-1.5 shrink-0 rounded-full", cl.sameTx ? "bg-danger" : "bg-warn")} />
                      <span className="num text-mut">{new Date(cl.at * 1000).toLocaleTimeString()}</span>
                      <span className="text-mut">
                        {cl.wallets.length} wallets, {cl.txs} tx{cl.sameTx ? ", one tx funded several" : ""}
                      </span>
                      <span className="num ml-auto font-semibold">{cl.supplyPct.toFixed(2)}%</span>
                    </div>
                  ))}
                </div>
                {b.funding.length > 0 && (
                  <div className="mt-2 space-y-1">
                    {b.funding.map((f) => (
                      <div key={f.funder} className="tile flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Users size={11} className="shrink-0 text-mut" />
                        <span className="text-mut">{f.wallets.length} first funded by</span>
                        <Addr a={f.funder} explorer={explorer} />
                      </div>
                    ))}
                  </div>
                )}
                <p className="hint mt-2">
                  Consistent with bundling. {b.fundingChecked} of {b.wallets} wallets had their funding traced. Shared timing and a shared funder are
                  evidence, not proof of intent.
                </p>
              </>
            )}
          </Section>

          {/* ── presale ── */}
          {p.found && (
            <Section title="Presale" right={<span className="chip-mut">#{p.id}</span>}>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                <Fact k="Reserved" v={`${(p.reservedPct ?? 0).toFixed(1)}%`} />
                <Fact k="Wallets" v={String(p.contributors ?? p.whitelistCount ?? 0)} />
                <Fact k="Raised" v={(p.totalRaised ?? 0).toFixed(3)} />
                <Fact k="Access" v={p.whitelistOnly ? `allowlist ${p.whitelistCount}` : "open"} />
              </div>
              {p.dev && (
                <p className="hint mt-2">
                  Run by <Addr a={p.dev} explorer={explorer} />
                </p>
              )}
            </Section>
          )}

          {/* ── authorities ── */}
          <Section title="Authorities" right={<span className="chip-mut">{a.codeSize} bytes</span>}>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              <Fact k="Mint" v={a.mint ? "present" : "none"} bad={a.mint} />
              <Fact k="Pause" v={a.pause ? "present" : "none"} bad={a.pause} />
              <Fact k="Blacklist" v={a.blacklist ? "present" : "none"} bad={a.blacklist} />
              <Fact k="Proxy" v={a.proxy ? "yes" : "no"} bad={a.proxy && !a.proxyKind?.includes("1167")} />
            </div>
            {a.implementation && (
              <p className="hint mt-2">
                {a.proxyKind} to <Addr a={a.implementation} explorer={explorer} />
                {a.admin ? (
                  <>
                    , admin <Addr a={a.admin} explorer={explorer} />
                  </>
                ) : null}
              </p>
            )}
            {a.owner && (
              <p className="hint mt-1">
                owner() answers <Addr a={a.owner} explorer={explorer} />
              </p>
            )}
            {!a.taxRouted && <p className="mt-1 text-[11px] text-warn">Taxed pair is not wired - the posted tax is not being charged.</p>}
            {a.onCurve && <p className="hint mt-1">Still on the bonding curve. The pool pair is wired at graduation.</p>}
          </Section>

          {/* ── holders ── */}
          {r.holders.top.length > 0 && (
            <Section title="Top holders" right={<span className="chip-mut">{r.holders.total} total</span>}>
              <div className="space-y-1">
                {r.holders.top.map((h) => (
                  <div key={h.address} className="tile flex items-center gap-2">
                    <Addr a={h.address} explorer={explorer} />
                    <span className="hint ml-auto">{h.ageDays > 0 ? `${Math.round(h.ageDays)}d old` : "age unknown"}</span>
                    <span className="num w-14 text-right font-semibold">{h.pct.toFixed(2)}%</span>
                  </div>
                ))}
              </div>
            </Section>
          )}
        </div>
      )}

      <p className="hint mt-3 flex items-start gap-1.5 border-t border-white/[0.06] pt-2">
        <Info size={11} className="mt-px shrink-0" />
        Evidence, not advice. Unknown rows are excluded from the score. DYOR.
      </p>
    </div>
  );
}

function Fact({ k, v, bad }: { k: string; v: string; bad?: boolean }) {
  return (
    <div className="tile">
      <div className="label text-[10px]">{k}</div>
      <div className={clsx("num mt-0.5 text-xs font-semibold", bad ? "text-danger" : "text-fg")}>{v}</div>
    </div>
  );
}
