"use client";
import Link from "next/link";
import clsx from "clsx";
import { motion } from "framer-motion";
import { formatEther } from "viem";
import { Avatar, Skeleton } from "@/components/ui";
import { Check, Refresh, ShieldCheck, Users } from "@/components/icons";
import { PayoutCard, QuorumReadout, SeriesThread } from "@/components/DaoPanel";
import { QuorumPlane, quorumState } from "@/components/DaoQuorumPlot";
import { CTO_STAGES } from "@/components/DaoStageRail";
import { shortAddr, timeAgo } from "@/lib/format";
import type { CtoTeamMember, ProposalKind, ProposalView } from "@/lib/client/dao";

/** Card chip + form copy per governance track. The stage numbers are the point: they are
 *  what stops "we need a maintainer" turning into "we voted ourselves the revenue". */
export const KIND: Record<ProposalKind, { chip: string; option: string; cls: string }> = {
  standard: {
    chip: "Proposal",
    option: "Standard proposal",
    cls: "border-white/10 bg-white/[0.03] text-mut",
  },
  cto_elect: {
    chip: "Takeover 1/3 · steward",
    option: "Takeover - stage 1: elect a steward",
    cls: "border-acc/40 bg-acc/10 text-acc",
  },
  cto_fees: {
    chip: "Takeover 2/3 · fees",
    option: "Takeover - stage 2: hand over the fee stream",
    cls: "border-warn/40 bg-warn/10 text-warn",
  },
  cto_dividend: {
    chip: "Takeover 3/3 · split",
    option: "Takeover - stage 3: split the stream with the team",
    cls: "border-warn/40 bg-warn/10 text-warn",
  },
  buyback: {
    chip: "Buyback",
    option: "Buyback - spend retained funds on this token",
    cls: "border-pink/40 bg-pink/10 text-pink",
  },
};

const supplyPct = (raw: string) => (Number(formatEther(BigInt(raw || "0"))) / 1_000_000_000) * 100;

/** Forward-looking counterpart to timeAgo, which clamps a future time to "0s ago". */
export function timeUntil(unixSec: number): string {
  const d = unixSec - Date.now() / 1000;
  if (d <= 0) return "now";
  if (d < 3600) return `${Math.ceil(d / 60)}m`;
  if (d < 86400) return `${Math.ceil(d / 3600)}h`;
  return `${Math.ceil(d / 86400)}d`;
}

export interface DaoProposalCardProps {
  p: ProposalView;
  logo?: string;
  /** The passed stage this one hangs off, when the board has it loaded. */
  dep?: ProposalView;
  baseSymbol: string;
  busy: string;
  index: number;
  focused?: boolean;
  onVote: (p: ProposalView, choice: number) => void;
  onRerun: (p: ProposalView) => void;
  teamOpen: boolean;
  teamRows: CtoTeamMember[] | null;
  teamErr: string;
  onToggleTeam: (id: string) => void;
}

export function DaoProposalCard({
  p,
  logo,
  dep,
  baseSymbol,
  busy,
  index,
  focused,
  onVote,
  onRerun,
  teamOpen,
  teamRows,
  teamErr,
  onToggleTeam,
}: DaoProposalCardProps) {
  const st = quorumState(p);
  const total = BigInt(p.totalWeight || "0");
  const cto = CTO_STAGES.includes(p.kind);
  const ui = KIND[p.kind] ?? KIND.standard; // a row from before `kind` existed
  const open = p.status === "open";
  // A closed round can be asked again: at once if it failed, after the cooldown if it was
  // decided. The server enforces both; the button just stops offering the impossible one.
  const rerunReady = !open && Date.now() / 1000 >= (p.rerunAt ?? p.endsAt);

  return (
    <motion.article
      id={`p-${p.id}`}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index * 0.04, 0.25) }}
      className={clsx("glass relative overflow-hidden p-4 pl-5 transition", focused && "ring-2 ring-acc/70")}
    >
      {/* severity stripe: the state of the vote, before you read a number */}
      <span aria-hidden className="absolute inset-y-3 left-0 w-[3px] rounded-r-full" style={{ background: st.hex, opacity: 0.9 }} />

      <header className="flex items-start gap-3">
        <Avatar address={p.token} symbol={p.symbol} size={38} logo={logo} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/token/${p.token}`} className="font-mono text-xs text-acc hover:underline">${p.symbol}</Link>
            <span className={`chip whitespace-nowrap ${ui.cls}`}>
              {cto && <ShieldCheck size={10} />} {ui.chip}
            </span>
            {(p.round ?? 1) > 1 && <span className="chip-mut">round {p.round}</span>}
            {p.didPass && <span className="chip-ok"><Check size={10} /> passed</span>}
            {!open && !p.didPass && <span className="chip-mut">did not pass</span>}
            <span
              className={clsx("chip whitespace-nowrap sm:ml-auto", open ? "chip-ok" : "chip-mut")}
              title={new Date(p.endsAt * 1000).toLocaleString("en-US")}
            >
              {open && <span className="h-1.5 w-1.5 animate-pulseDot rounded-full bg-up" />}
              {open ? `closes in ${timeUntil(p.endsAt)}` : `closed ${timeAgo(p.endsAt)}`}
            </span>
          </div>
          <h3 className="mt-1.5 break-words font-display font-bold leading-snug">{p.title}</h3>
          <p className="mt-0.5 text-[11px] text-mut">
            by {shortAddr(p.author)} · {timeAgo(p.createdAt)}
          </p>
        </div>
      </header>

      <div className="mt-3 grid gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
        {/* where this vote stands, on both axes at once */}
        <aside className="space-y-3">
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5">
            <QuorumPlane p={p} />
            <QuorumReadout p={p} className="mt-2 border-t border-white/[0.06] pt-2" />
          </div>
          <SeriesThread p={p} />
        </aside>

        <div className="min-w-0 space-y-2.5">
          {p.body && (
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-mut">
              {p.body.slice(0, 400)}
              {p.body.length > 400 ? "…" : ""}
            </p>
          )}

          {p.kind === "buyback" && (
            <p className="rounded-xl border border-warn/30 bg-warn/[0.06] p-2.5 text-[11px] leading-relaxed text-warn">
              Spends <b>{p.amountBase} {baseSymbol}</b> of platform-retained funds. Passing authorises the buyback;{" "}
              <b>we execute it by hand, and no contract forces us to.</b>
            </p>
          )}

          {cto && (
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
              <div className="space-y-1 text-[11px] text-mut">
                {p.steward && (
                  <p>
                    Steward{p.kind === "cto_elect" ? " put forward" : " elected in stage 1"}:{" "}
                    <span className="font-mono text-fg">{shortAddr(p.steward)}</span>
                  </p>
                )}
                {p.requires && (
                  <p>
                    Follows the passed {p.kind === "cto_dividend" ? "fee handover" : "election"}
                    {dep ? <>: {'"'}<span className="text-fg">{dep.title}</span>{'"'}</> : <> (vote {p.requires.slice(0, 8)})</>}
                  </p>
                )}
              </div>

              {/* the load-bearing caveat, on every takeover card, above the vote buttons */}
              <p className="mt-2 border-l-2 border-warn/60 pl-2 text-[11px] leading-relaxed text-warn">
                {p.kind === "cto_elect" ? (
                  <>A mandate, not a transaction: moves no funds, changes no on-chain role. The fee stream is a separate stage-2 vote.</>
                ) : (
                  <>
                    Off-chain tally. Passing this <b>does not move the fee stream</b>: RewardsVault{"'"}s{" "}
                    <span className="font-mono">setCreator</span> is <span className="font-mono">onlyCreator</span>, so only the
                    creator{"'"}s own wallet can hand it over. This vote records what holders want; it cannot execute it.
                  </>
                )}
              </p>

              {p.kind === "cto_elect" && p.didPass && (
                <div className="mt-2.5 border-t border-white/[0.06] pt-2.5">
                  <button className="btn-ghost btn-sm" onClick={() => onToggleTeam(p.id)} aria-expanded={teamOpen}>
                    <Users size={13} /> {teamOpen ? "Hide the CTO team" : "Show the CTO team"}
                  </button>
                  {teamOpen && (
                    <div className="mt-2">
                      {teamErr ? (
                        <p className="text-[11px] text-danger">{teamErr}</p>
                      ) : !teamRows ? (
                        <div className="space-y-1.5">{Array.from({ length: 3 }).map((_, k) => <Skeleton key={k} className="h-7 rounded-lg" />)}</div>
                      ) : teamRows.length === 0 ? (
                        <p className="text-[11px] text-mut">Nobody voted for this election.</p>
                      ) : (
                        <>
                          <p className="mb-1.5 text-[11px] leading-relaxed text-mut">
                            The wallets that voted this takeover through.{" "}
                            <b className="text-fg">{teamRows.filter((m) => m.holding).length} of {teamRows.length}</b> still hold.
                            Holding is re-read from the chain now, not the ballot - selling ends the claim,
                            which is what stage 3 would split on.
                          </p>
                          <div className="space-y-1">
                            {teamRows.slice(0, 100).map((m) => (
                              <div key={m.voter} className="flex items-center gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5 text-[11px]">
                                <span className="font-mono text-fg">{shortAddr(m.voter)}</span>
                                <span className="num text-mut">{supplyPct(m.weight).toFixed(2)}% of supply</span>
                                <span className={clsx("chip ml-auto", m.holding ? "chip-ok" : "chip-bad")}>
                                  {m.holding ? "still holding" : "sold out"}
                                </span>
                              </div>
                            ))}
                          </div>
                          {teamRows.length > 100 && <p className="mt-1.5 text-[11px] text-mut">Showing the 100 largest of {teamRows.length}.</p>}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {p.payout && <PayoutCard payout={p.payout} />}

          {/* the ballot */}
          <div className="space-y-1.5">
            {p.choices.map((c, idx) => {
              const w = BigInt(p.totals[idx] || "0");
              const share = total > 0n ? Number((w * 10000n) / total) / 100 : 0;
              const tag = `${p.id}:${idx}`;
              const mine = p.myChoice === idx;
              const leading = idx === st.leader && total > 0n;
              return (
                <button
                  key={idx}
                  onClick={() => open && !mine && onVote(p, idx)}
                  // only THIS proposal's buttons lock while its ballot signs - a global
                  // `busy` froze every choice on every card
                  disabled={!open || busy.startsWith(`${p.id}:`) || busy === "propose" || mine}
                  title={mine ? "This is the option you voted for" : undefined}
                  className={clsx(
                    "relative w-full overflow-hidden rounded-lg border p-2 text-left text-xs transition",
                    mine ? "border-up/50 bg-up/[0.04]" : open ? "border-white/[0.08] hover:border-acc/50 hover:bg-white/[0.03]" : "border-white/[0.06]",
                    !mine && leading && "border-acc/30",
                  )}
                >
                  <span className="absolute inset-y-0 left-0 bg-acc/10 transition-all" style={{ width: `${share}%` }} />
                  <span className="relative flex items-center justify-between gap-2">
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5 font-semibold">
                      {mine ? <Check size={11} className="text-up" /> : leading ? <Check size={11} className="text-acc" /> : null}
                      <span className="truncate">{busy === tag ? "Signing…" : c}</span>
                      {idx === 0 && (
                        <span className="chip-mut py-0 text-[9px]" title="Counted as approval - must finish clearly ahead to pass.">
                          pass slot
                        </span>
                      )}
                      {mine && <span className="chip-ok py-0 text-[9px]">your vote</span>}
                    </span>
                    <span
                      className="num shrink-0 text-mut"
                      title={`${supplyPct(p.totals[idx] || "0").toFixed(2)}% of total supply voted for this; ${share.toFixed(0)}% of votes cast so far`}
                    >
                      {share.toFixed(0)}% <span className="text-[10px] opacity-70">of votes</span>
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <footer className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/[0.06] pt-2.5 text-[11px] text-mut">
        <span className="num">{p.voters} ballot{p.voters === 1 ? "" : "s"}</span>
        {p.myChoice !== undefined && open && <span className="text-up">you voted - pick another option to change it</span>}
        {p.liveWeighted > 0 && (
          <span
            className="text-warn"
            title="This chain's RPC keeps no snapshot-block state, so ballots used vote-time balance - the same coins can vote again from a second wallet."
          >
            {p.liveWeighted} ballot{p.liveWeighted > 1 ? "s" : ""} weighed on a live balance
          </span>
        )}
        {!open &&
          (rerunReady ? (
            <button className="btn-ghost btn-sm" onClick={() => onRerun(p)}>
              <Refresh size={12} /> Ask again
            </button>
          ) : (
            <span title="A decided vote waits a 7-day cooldown before revisiting.">can be asked again in {timeUntil(p.rerunAt ?? p.endsAt)}</span>
          ))}
        <span className="num ml-auto">snapshot block {p.snapshotBlock}</span>
      </footer>
    </motion.article>
  );
}
