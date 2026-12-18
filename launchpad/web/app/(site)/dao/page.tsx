"use client";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { motion } from "framer-motion";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { formatEther } from "viem";
import { Skeleton } from "@/components/ui";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { fmtCompact, shortAddr, timeAgo } from "@/lib/format";
import { Bolt, ArrowLeft, ShieldCheck } from "@/components/icons";
import {
  listProposalsClient,
  proposeClient,
  voteClient,
  ctoTeamClient,
  type ProposalView,
  type ProposalKind,
  type CtoTeamMember,
} from "@/lib/client/dao";
import {
  LimitsPanel,
  MultisigFields,
  PROPOSE_MIN_BPS,
  RetentionNotice,
  draftToPayout,
  emptyPayout,
  type PayoutDraft,
} from "@/components/DaoPanel";
import { BoardPlane, quorumState } from "@/components/DaoQuorumPlot";
import { DaoProposalCard, KIND } from "@/components/DaoProposalCard";
import { TakeoverRail, takeoverStages, takeoverTokens } from "@/components/DaoStageRail";
import type { TokenSummary } from "@/components/TokenCard";
import { ChainLogo } from "@/components/ChainLogo";

// Every token launched here gets a governance space. Holders raise proposals and vote;
// weight is their on-chain balance, snapshotted when the proposal opened.
//
// The board is built to be SCANNED: the summary plane and the counts answer "what needs
// attention" before any card is read, and every card carries its own position on the same
// two axes so the two views are the same picture at two zoom levels.

const DURATIONS = [
  { label: "1 day", secs: 86400 },
  { label: "3 days", secs: 3 * 86400 },
  { label: "7 days", secs: 7 * 86400 },
  { label: "14 days", secs: 14 * 86400 },
];
const CTO_QUORUM_BPS = 1000; // mirrors lib/server/dao.ts - 10% of supply must have voted

function DaoBoard() {
  const { chain, cfg } = useChain();
  // ?token=0x… scopes the board to ONE token's governance space, so a token page can
  // deep-link straight into its own proposals instead of dumping the whole chain.
  const params = useSearchParams();
  const scoped = (params.get("token") || "").toLowerCase();
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [proposals, setProposals] = useState<ProposalView[] | null>(null);
  const [tokens, setTokens] = useState<TokenSummary[]>([]);
  const [err, setErr] = useState("");        // page-level: the board failed to load
  const [formErr, setFormErr] = useState(""); // form-level: your proposal was rejected
  const [filter, setFilter] = useState<"open" | "closed" | "all">("open");
  const [busy, setBusy] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);

  // new-proposal form
  const [token, setToken] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [choices, setChoices] = useState<string[]>(["For", "Against"]);
  const [duration, setDuration] = useState(3 * 86400);
  const [kind, setKind] = useState<ProposalKind>("standard");
  const [steward, setSteward] = useState("");
  const [requires, setRequires] = useState("");
  // The community-supplied payout target, and the closed round this one re-runs.
  const [payout, setPayout] = useState<PayoutDraft>(emptyPayout);
  const [wantPayout, setWantPayout] = useState(false);
  const [amountBase, setAmountBase] = useState("");
  const [rerun, setRerun] = useState<ProposalView | null>(null);

  // CTO team panel - one open at a time, so this never accumulates
  const [teamOpen, setTeamOpen] = useState<string | null>(null);
  const [teamRows, setTeamRows] = useState<CtoTeamMember[] | null>(null);
  const [teamErr, setTeamErr] = useState("");

  // A chain switch must not let the previous chain's slower response land afterwards and
  // render another network's proposals. `reqId` is the latest-wins token.
  const reqId = useRef(0);
  const load = () => {
    const mine = ++reqId.current;
    return listProposalsClient(chain, undefined, address)
      .then((p) => {
        if (mine !== reqId.current) return; // superseded by a newer chain/account
        setProposals(p);
        setErr(""); // a good poll clears a stale failure banner
      })
      .catch((e) => {
        if (mine === reqId.current) setErr(String(e?.message ?? e));
      });
  };

  useEffect(() => {
    setProposals(null);
    setErr("");
    load();
    fetch(withBase(`/api/tokens?chain=${chain}`), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setTokens(d.tokens ?? []))
      .catch(() => setTokens([]));
    const t = setInterval(() => { if (!document.hidden) load(); }, 15000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, address]);

  /** Everything in scope, before the open/closed filter - the counts and the takeover
   *  pipeline describe the whole space, not the tab you happen to be on. */
  const inScope = useMemo(() => {
    const list = proposals ?? [];
    return scoped ? list.filter((p) => p.token.toLowerCase() === scoped) : list;
  }, [proposals, scoped]);

  const shown = useMemo(() => {
    if (filter === "all") return inScope;
    return inScope.filter((p) => (filter === "open" ? p.status === "open" : p.status === "closed"));
  }, [inScope, filter]);

  const counts = useMemo(() => {
    let open = 0, onTrack = 0, short = 0, passed = 0, failed = 0;
    for (const p of inScope) {
      if (p.status === "open") {
        open++;
        if (quorumState(p).wouldPass) onTrack++;
        else short++;
      } else if (p.didPass) passed++;
      else failed++;
    }
    return { open, onTrack, short, passed, failed, decided: passed + failed };
  }, [inScope]);

  const takeovers = useMemo(() => takeoverTokens(inScope).slice(0, 3), [inScope]);

  const scopedToken = scoped ? tokens.find((t) => t.address.toLowerCase() === scoped) : undefined;
  const tokenMeta = (addr: string) => tokens.find((t) => t.address.toLowerCase() === addr.toLowerCase());
  const byId = (id?: string) => (id ? (proposals ?? []).find((x) => x.id === id) : undefined);

  // Jump from the summary plane (or a takeover stage) to the card it stands for. The card
  // may be behind the other tab, so widen the filter rather than scrolling to nothing.
  const flash = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (flash.current) clearTimeout(flash.current); }, []);
  function focusProposal(id: string) {
    if (!shown.some((x) => x.id === id)) setFilter("all");
    setFocusId(id);
    if (flash.current) clearTimeout(flash.current);
    flash.current = setTimeout(() => setFocusId(null), 2600);
    setTimeout(() => document.getElementById(`p-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
  }

  // The stages a follow-up vote may attach to: the PASSED proposal of the previous stage
  // for the same token. The server enforces this too - it is the whole safety property -
  // but offering an impossible option and failing on submit is a bad way to teach it.
  const eligible = useMemo(() => {
    if (kind !== "cto_fees" && kind !== "cto_dividend") return [];
    const need: ProposalKind = kind === "cto_fees" ? "cto_elect" : "cto_fees";
    const t = token.toLowerCase();
    return (proposals ?? []).filter((p) => p.kind === need && p.didPass && p.token.toLowerCase() === t);
  }, [proposals, kind, token]);

  // Drop a dependency that the last poll (or a token switch) made invalid.
  useEffect(() => {
    setRequires((prev) => (prev && eligible.some((p) => p.id === prev) ? prev : ""));
  }, [eligible]);

  function pickKind(k: ProposalKind) {
    setKind(k);
    setFormErr("");
    // The tally reads position 0 as approval, so a takeover ballot's first option must be
    // "For" - the server rewrites it anyway; showing it locked is more honest than a
    // silent correction.
    if (k !== "standard") setChoices((c) => ["For", ...c.slice(1)]);
    if (k === "buyback") setWantPayout(true); // a buyback has to name where the funds go
  }

  function resetForm() {
    setTitle(""); setBody(""); setChoices(["For", "Against"]);
    setKind("standard"); setSteward(""); setRequires("");
    setPayout(emptyPayout()); setWantPayout(false); setAmountBase(""); setRerun(null);
  }

  /** Ask the same question again. Prefills from the closed round and carries `rerunOf`, so
   *  the server keeps them in one series and the board keeps showing the earlier answer. */
  function startRerun(p: ProposalView) {
    setRerun(p);
    setToken(p.token);
    setKind(p.kind);
    setTitle(p.title);
    setBody(p.body);
    setChoices(p.choices.length >= 2 ? [...p.choices] : ["For", "Against"]);
    setSteward(p.steward ?? "");
    setRequires(p.requires ?? "");
    setAmountBase(p.amountBase ?? "");
    if (p.payout) {
      setWantPayout(true);
      setPayout({
        address: p.payout.address,
        signers: p.payout.signers.join("\n"),
        threshold: String(p.payout.threshold),
        label: p.payout.label,
        delayHours: String(p.payout.delayHours),
      });
    } else {
      setWantPayout(false);
      setPayout(emptyPayout());
    }
    setFormErr("");
    setShowForm(true);
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // Latest-wins, same reason as the board: a slow team fetch must not paint over a newer one.
  const teamReq = useRef(0);
  async function toggleTeam(id: string) {
    if (teamOpen === id) return setTeamOpen(null);
    const mine = ++teamReq.current;
    setTeamOpen(id);
    setTeamRows(null);
    setTeamErr("");
    try {
      const rows = await ctoTeamClient(id);
      if (mine !== teamReq.current) return;
      setTeamRows(
        [...rows].sort((a, b) => {
          const d = BigInt(b.weight) - BigInt(a.weight);
          return d > 0n ? 1 : d < 0n ? -1 : 0;
        }),
      );
    } catch (e: any) {
      if (mine === teamReq.current) setTeamErr(e?.message ?? "Could not load the team.");
    }
  }

  // Arriving from a token page: preselect that token in the form. Must use the CANONICAL
  // (checksummed) address - the <select> options are keyed on it, so the lowercased query
  // value would silently match nothing.
  useEffect(() => {
    if (scopedToken) setToken((prev) => prev || scopedToken.address);
  }, [scopedToken]);

  async function submit() {
    if (!isConnected || !address) return setFormErr("Connect the wallet that holds the token.");
    if (!token) return setFormErr("Pick the token whose holders will vote.");
    if (title.trim().length < 4) return setFormErr("Give the proposal a title.");
    const clean = choices.map((c) => c.trim()).filter(Boolean);
    if (clean.length < 2) return setFormErr("At least two choices.");
    if (kind === "cto_elect" && !/^0x[0-9a-fA-F]{40}$/.test(steward.trim())) {
      return setFormErr("Name the wallet you want elected as steward.");
    }
    if ((kind === "cto_fees" || kind === "cto_dividend") && !requires) {
      return setFormErr(
        kind === "cto_fees"
          ? "Pick the election this follows. A steward has to be elected first."
          : "Pick the fee vote this follows. The handover has to pass first.",
      );
    }
    const target = wantPayout ? draftToPayout(payout) : undefined;
    if (kind === "buyback") {
      if (!target) return setFormErr("Name the multisig that receives the funds.");
      if (!(Number(amountBase) > 0)) return setFormErr(`Say how much ${cfg.baseSymbol} to spend.`);
    }
    setFormErr("");
    setBusy("propose");
    try {
      await proposeClient({
        chain, token, author: address, title, body, choices: clean, durationSec: duration,
        kind,
        steward: kind === "cto_elect" ? steward.trim() : undefined,
        requires: kind === "cto_fees" || kind === "cto_dividend" ? requires : undefined,
        rerunOf: rerun?.id,
        payout: target,
        amountBase: kind === "buyback" ? amountBase.trim() : undefined,
      });
      toast({ kind: "ok", text: rerun ? "Re-run is live." : "Proposal is live." });
      resetForm();
      setShowForm(false);
      await load();
    } catch (e: any) {
      setFormErr(e?.shortMessage ?? e?.message ?? "Failed to raise the proposal.");
    } finally {
      setBusy("");
    }
  }

  async function vote(p: ProposalView, choice: number) {
    if (!isConnected || !address) return toast({ kind: "err", text: "Connect a wallet to vote." });
    setBusy(`${p.id}:${choice}`);
    try {
      const r = await voteClient(p.id, address, choice);
      toast({
        kind: "ok",
        text: r.historical
          ? `Voted with ${fmtCompact(Number(formatEther(BigInt(r.weight))))} $${p.symbol}.`
          : `Voted with ${fmtCompact(Number(formatEther(BigInt(r.weight))))} $${p.symbol} (live balance - this RPC has no archive data).`,
      });
      await load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Vote failed" });
    } finally {
      setBusy("");
    }
  }

  const tile = (label: string, value: React.ReactNode, sub: string, tone?: string) => (
    <div className="tile">
      <div className="label">{label}</div>
      <div className={clsx("num mt-0.5 text-lg font-bold leading-none", tone ?? "text-fg")}>{value}</div>
      <div className="mt-1 text-[11px] leading-snug text-mut">{sub}</div>
    </div>
  );

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          {scoped ? (
            <>
              <Link href="/dao" className="mb-1 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">
                <ArrowLeft size={14} /> All proposals
              </Link>
              <h1 className="page-title">
                {scopedToken ? `$${scopedToken.symbol}` : shortAddr(scoped)} governance
              </h1>
            </>
          ) : (
            <h1 className="page-title">DAO</h1>
          )}
        </div>
        <button className="btn-primary" onClick={() => { setFormErr(""); setShowForm((v) => !v); }}>
          <Bolt size={15} /> {showForm ? "Close" : "New proposal"}
        </button>
      </div>

      {/* ── the board at a glance: counts, the rules, and every proposal on one plane ── */}
      <section className="glass mb-3 grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_336px]">
        <div className="min-w-0">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {tile("Open", counts.open, "accepting ballots")}
            {tile("On track", counts.onTrack, "both bars + ahead", counts.onTrack > 0 ? "text-up" : undefined)}
            {tile("Short", counts.short, "needs supply or holders", counts.short > 0 ? "text-warn" : undefined)}
            {tile("Decided", counts.decided, `${counts.passed} passed · ${counts.failed} did not`)}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-mut">
            <span>Raise: hold <b className="text-fg">{PROPOSE_MIN_BPS / 100}%</b> of supply</span>
            <span>Vote: any balance at the snapshot</span>
            <span>Counts as a holder: <b className="text-fg">0.01%</b> of supply</span>
            <span>Pass: <b className="text-fg">both</b> bars, then a clear lead</span>
          </div>

          <div className="mt-3 flex items-center gap-2">
            <div className="flex rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
              {(["open", "closed", "all"] as const).map((f) => (
                <button key={f} onClick={() => setFilter(f)} aria-pressed={filter === f} className="relative rounded-lg px-3.5 py-1.5 text-xs font-semibold capitalize transition">
                  {filter === f && <motion.span layoutId="dao-pill" className="absolute inset-0 rounded-lg bg-acc" transition={{ type: "spring", stiffness: 400, damping: 32 }} />}
                  <span className={clsx("relative", filter === f ? "text-ink" : "text-mut hover:text-fg")}>{f}</span>
                </button>
              ))}
            </div>
            <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-mut"><ChainLogo bare chainKey={cfg.key} color={cfg.color} label={cfg.label} size={13} />{cfg.label}</span>
          </div>
        </div>

        <div className="min-w-0 lg:border-l lg:border-white/[0.06] lg:pl-4">
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <span className="label">Both axes at once</span>
            <span className="text-[11px] text-mut">{shown.length} shown</span>
          </div>
          {shown.length > 0 ? (
            <BoardPlane items={shown} activeId={focusId} onPick={focusProposal} />
          ) : (
            <p className="text-[11px] text-mut">Nothing to plot yet.</p>
          )}
        </div>
      </section>

      {/* ── what a vote here can and cannot do. None of it collapses. ── */}
      <LimitsPanel className="mb-3" />
      <RetentionNotice className="mb-3" compact />

      {/* ── the takeover pipeline: where a takeover actually is ── */}
      <section className="glass mb-4 p-4">
        <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
          <ShieldCheck size={14} className="shrink-0 text-acc" />
          <h2 className="text-xs font-semibold text-fg">Community takeover: three votes, never one</h2>
          <span className="text-[11px] text-mut">Each stage opens when the one before it passes.</span>
        </div>
        {takeovers.length === 0 ? (
          <TakeoverRail stages={takeoverStages([])} />
        ) : (
          <div className="space-y-4">
            {takeovers.map((t) => (
              <TakeoverRail key={t.token} symbol={t.symbol} stages={t.stages} onPick={focusProposal} />
            ))}
          </div>
        )}
      </section>

      {showForm && (
        <div className="glass mb-5 space-y-3 p-5">
          {rerun && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-acc/30 bg-acc/[0.06] p-2.5 text-[11px] text-mut">
              <span className="chip border-acc/40 bg-acc/10 text-acc">round {(rerun.round ?? 1) + 1}</span>
              <span>
                Re-running {'"'}<b className="text-fg">{rerun.title}</b>{'"'}, which{" "}
                <b className={rerun.didPass ? "text-up" : "text-down"}>{rerun.didPass ? "passed" : "failed"}</b>{" "}
                {timeAgo(rerun.endsAt)}. The earlier round stays on the board.
              </span>
              <button className="btn-ghost ml-auto text-xs" onClick={() => setRerun(null)}>Not a re-run</button>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="label">Token (its holders vote)</span>
              <select className="input mt-1" value={token} onChange={(e) => setToken(e.target.value)}>
                <option value="">Select a token…</option>
                {tokens.map((t) => (
                  <option key={t.address} value={t.address}>${t.symbol} - {t.name}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="label">Voting window</span>
              <select className="input mt-1" value={duration} onChange={(e) => setDuration(+e.target.value)}>
                {DURATIONS.map((d) => <option key={d.secs} value={d.secs}>{d.label}</option>)}
              </select>
            </label>
          </div>

          <label className="block">
            <span className="label">What kind of vote</span>
            <select className="input mt-1" value={kind} onChange={(e) => pickKind(e.target.value as ProposalKind)}>
              {(Object.keys(KIND) as ProposalKind[]).map((k) => (
                <option key={k} value={k}>{KIND[k].option}</option>
              ))}
            </select>
          </label>

          {kind === "buyback" && (
            <div className="space-y-3 rounded-xl border border-pink/25 bg-pink/[0.04] p-3.5">
              <p className="text-[11px] leading-relaxed text-mut">
                <b className="text-fg">Spend retained funds.</b> Bought with money the platform kept, and sent to the
                multisig below.
              </p>
              <label className="block">
                <span className="label">Amount to spend ({cfg.baseSymbol})</span>
                <input className="input mt-1" inputMode="decimal" maxLength={30} placeholder="0.5" value={amountBase} onChange={(e) => setAmountBase(e.target.value)} />
              </label>
              <RetentionNotice />
            </div>
          )}

          {kind !== "standard" && kind !== "buyback" && (
            <div className="space-y-3 rounded-xl border border-acc/25 bg-acc/[0.04] p-3.5">
              <p className="text-[11px] leading-relaxed text-mut">
                {kind === "cto_elect" ? (
                  <>
                    <b className="text-fg">Stage 1 of 3.</b> Names a steward for an abandoned token. If it passes, that
                    wallet has a <b className="text-fg">mandate and nothing else</b>: no fees move and no on-chain role
                    changes.
                  </>
                ) : kind === "cto_fees" ? (
                  <>
                    <b className="text-fg">Stage 2 of 3.</b> Asks whether the creator fee stream should follow the elected
                    steward. It can only attach to an <b className="text-fg">election that has passed</b> for this token.
                  </>
                ) : (
                  <>
                    <b className="text-fg">Stage 3 of 3.</b> Splits the fee stream among the wallets that voted the
                    takeover through and still hold. It can only attach to a{" "}
                    <b className="text-fg">fee handover that has passed</b> for this token.
                  </>
                )}
              </p>

              {kind === "cto_elect" ? (
                <label className="block">
                  <span className="label">Steward wallet</span>
                  <input
                    className="input mt-1 font-mono text-xs"
                    maxLength={42}
                    spellCheck={false}
                    value={steward}
                    onChange={(e) => setSteward(e.target.value)}
                    placeholder="0x…"
                  />
                </label>
              ) : (
                <label className="block">
                  <span className="label">{kind === "cto_fees" ? "The election this follows" : "The fee vote this follows"}</span>
                  <select className="input mt-1" value={requires} onChange={(e) => setRequires(e.target.value)} disabled={!token || eligible.length === 0}>
                    <option value="">
                      {!token
                        ? "Pick the token first…"
                        : eligible.length === 0
                          ? `No passed ${kind === "cto_fees" ? "election" : "fee vote"} for this token`
                          : "Select…"}
                    </option>
                    {eligible.map((p) => (
                      <option key={p.id} value={p.id}>{p.title} · closed {timeAgo(p.endsAt)}</option>
                    ))}
                  </select>
                  {token && eligible.length === 0 && (
                    <span className="mt-1 block text-[11px] text-warn">
                      {kind === "cto_fees"
                        ? "Nothing to attach to yet. A stage-1 election has to close with 10% of the supply voted and \"For\" ahead before the fees can even be put to a vote."
                        : "Nothing to attach to yet. A stage-2 fee handover has to pass first."}
                    </span>
                  )}
                </label>
              )}

              <p className="text-[11px] leading-relaxed text-mut">
                Passes only with <b className="text-fg">{CTO_QUORUM_BPS / 100}% of supply</b> AND{" "}
                <b className="text-fg">10 holders</b> voted, then {'"'}For{'"'} ahead.
              </p>
              <p className="rounded-lg border border-warn/30 bg-warn/[0.06] p-2.5 text-[11px] leading-relaxed text-warn">
                This is <b>not a transaction</b>. RewardsVault{"'"}s <span className="font-mono">setCreator</span> is{" "}
                <span className="font-mono">onlyCreator</span>, so even a unanimous stage-2 result{" "}
                <b>cannot move the fees from here</b>.
              </p>
            </div>
          )}

          {/* Community-supplied payout target. Optional everywhere, required on a buyback. */}
          {kind === "buyback" ? (
            <MultisigFields chain={chain} draft={payout} onChange={setPayout} />
          ) : (
            <div>
              <button className="btn-ghost text-xs" onClick={() => setWantPayout((v) => !v)} aria-expanded={wantPayout}>
                {wantPayout ? "Remove the payout target" : "+ Name a multisig payout target"}
              </button>
              {wantPayout && <MultisigFields chain={chain} draft={payout} onChange={setPayout} />}
            </div>
          )}

          <label className="block">
            <span className="label">Title</span>
            <input
              className="input mt-1"
              maxLength={140}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                kind === "cto_elect"
                  ? "Elect 0x… as steward of this token"
                  : kind === "cto_fees"
                    ? "Hand the creator fee stream to the elected steward"
                    : kind === "cto_dividend"
                      ? "Split the fee stream among the takeover team"
                      : kind === "buyback"
                        ? "Buy this token back with the retained funds"
                        : "Fund a market-maker for the first 30 days"
              }
            />
          </label>
          <label className="block">
            <span className="label">Details</span>
            <textarea className="input mt-1 min-h-[110px]" maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What should happen, why, and what it costs." />
          </label>
          <div>
            <span className="label">Choices</span>
            <div className="mt-1 space-y-2">
              {choices.map((c, i) => {
                // On a takeover ballot position 0 IS the approval slot, so it is neither
                // editable nor removable - the server would rewrite it regardless.
                const pinned = kind !== "standard" && i === 0;
                return (
                  <div key={i} className="flex items-center gap-2">
                    <input className="input flex-1" maxLength={60} value={c} disabled={pinned} onChange={(e) => setChoices(choices.map((x, j) => (j === i ? e.target.value : x)))} placeholder={`Choice ${i + 1}`} />
                    {pinned && <span className="chip border-acc/30 bg-acc/10 text-acc">counts as approval</span>}
                    {choices.length > 2 && !pinned && (
                      <button className="btn-ghost text-xs text-danger" onClick={() => setChoices(choices.filter((_, j) => j !== i))}>Remove</button>
                    )}
                  </div>
                );
              })}
              {choices.length < 6 && (
                <button className="btn-ghost text-xs" onClick={() => setChoices([...choices, ""])}>+ Add choice</button>
              )}
            </div>
          </div>
          {formErr && <p className="text-sm text-danger">{formErr}</p>}
          {isConnected ? (
            <button className="btn-primary w-full" onClick={submit} disabled={!!busy}>
              {busy === "propose" ? "Signing…" : "Raise proposal"}
            </button>
          ) : <ConnectWallet />}
          <p className="text-[11px] text-mut">Free - a wallet signature, no gas.</p>
        </div>
      )}

      {err && <div className="glass border-danger/40 p-4 text-sm text-danger">Couldn’t load proposals: {err}</div>}

      {!proposals && !err && <div className="space-y-3">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-56 rounded-2xl" />)}</div>}

      {proposals && shown.length === 0 && (
        <div className="glass p-12 text-center">
          <p className="text-mut">
            No {filter === "all" ? "" : filter} proposals {scoped ? `for ${scopedToken ? "$" + scopedToken.symbol : "this token"}` : `on ${cfg.label}`} yet.
          </p>
          <button className="btn-primary mt-4" onClick={() => setShowForm(true)}><Bolt size={15} /> Raise the first one</button>
        </div>
      )}

      <div className="space-y-3">
        {shown.map((p, i) => (
          <DaoProposalCard
            key={p.id}
            p={p}
            index={i}
            logo={tokenMeta(p.token)?.logo}
            dep={byId(p.requires)}
            baseSymbol={cfg.baseSymbol}
            busy={busy}
            focused={focusId === p.id}
            onVote={vote}
            onRerun={startRerun}
            teamOpen={teamOpen === p.id}
            teamRows={teamRows}
            teamErr={teamErr}
            onToggleTeam={toggleTeam}
          />
        ))}
      </div>
    </div>
  );
}

// useSearchParams opts the tree out of static rendering, so it needs a Suspense boundary
// (Next.js build error otherwise). The fallback matches the loaded layout's first paint.
export default function Dao() {
  return (
    <Suspense fallback={<div className="space-y-3">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-56 rounded-2xl" />)}</div>}>
      <DaoBoard />
    </Suspense>
  );
}
