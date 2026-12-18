"use client";
import { useState } from "react";
import clsx from "clsx";
import { Check, Close, Info, ShieldCheck, Users, Wallet } from "@/components/icons";
import { SignerDots, fmtPct, quorumState } from "@/components/DaoQuorumPlot";
import { shortAddr, timeAgo } from "@/lib/format";
import { checkMultisigClient, type MissedAxis, type MultisigCheck, type PayoutTarget, type ProposalView, type SeriesRound } from "@/lib/client/dao";

// Shared governance pieces: the pass checklist that sits under the quorum plane, the
// payout-target form and card, the re-run thread, and the disclosures that must not be
// buried. Split out of the page so the retention claim in particular can be dropped
// anywhere a user commits funds.

/** Mirrors lib/server/dao.ts. Shown, not just enforced. */
export const VOTE_MIN_BPS = 1; // 0.01% of supply to count toward the holder axis
export const RETENTION_DAYS = 90;
export const REVISIT_COOLDOWN_DAYS = 7;
export const BUYBACK_QUORUM_BPS = 1500; // THRESHOLDS.buyback
export const BUYBACK_HOLDERS = 15;
export const PROPOSE_MIN_BPS = 10;

const pct = (bps: number) => (bps / 100).toFixed(bps % 100 === 0 ? 0 : 2);

// ---------------------------------------------------------------------------
// Dual quorum - the numbers behind the plane
// ---------------------------------------------------------------------------

/**
 * The three things that have to be true, as a checklist. The plane shows WHERE a proposal
 * is on the two quorum axes; this says exactly how far off each bar it is and carries the
 * third condition - a clear lead - which is not a position on that plane.
 */
export function QuorumReadout({ p, className }: { p: ProposalView; className?: string }) {
  const st = quorumState(p);
  const open = p.status === "open";
  const needSupply = Math.max(0, p.reqQuorumBps - p.quorumBps);
  const needHolders = Math.max(0, p.reqHolders - p.countedVoters);

  /** `bar` is null only on a proposal raised before that axis existed: saying "of 0" reads
   *  like a bug, saying there is no bar is what is actually true. */
  const row = (label: string, ok: boolean, now: string, bar: string | null, hasBar: boolean) => (
    <div className="flex items-center gap-1.5">
      <span className={clsx("shrink-0", ok ? "text-up" : open ? "text-warn" : "text-down")}>{ok ? <Check size={12} /> : <Close size={12} />}</span>
      <span className="text-mut">{label}</span>
      <span className={clsx("num ml-auto text-[11px]", ok ? "text-up" : "text-fg")}>
        {now}
        {hasBar && <span className="text-mut">{bar ? ` of ${bar}` : " · no bar"}</span>}
      </span>
    </div>
  );

  return (
    <div className={clsx("text-[11px]", className)}>
      <div className="space-y-1">
        {row("Supply", st.supplyOk, fmtPct(p.quorumBps), p.reqQuorumBps > 0 ? fmtPct(p.reqQuorumBps) : null, true)}
        {row("Holders", st.holdersOk, String(p.countedVoters), p.reqHolders > 0 ? String(p.reqHolders) : null, true)}
        {row("Lead", st.leadOk, st.leadOk ? `"${p.choices[0]}"` : p.voters === 0 ? "no ballots" : "not clear", null, false)}
      </div>

      <p className={clsx("mt-2 leading-relaxed", open ? (st.wouldPass ? "text-up" : "text-warn") : p.didPass ? "text-up" : "text-down")}>
        {open ? (
          st.wouldPass ? (
            <>On track. It has to still be ahead when it closes.</>
          ) : st.barsOk ? (
            <>Both bars cleared. {'"'}{p.choices[0]}{'"'} has to finish clearly ahead.</>
          ) : (
            <>
              Needs{needSupply > 0 ? ` ${pct(needSupply)}% more supply` : ""}
              {needSupply > 0 && needHolders > 0 ? " and" : ""}
              {needHolders > 0 ? ` ${needHolders} more holder${needHolders === 1 ? "" : "s"}` : ""}.
            </>
          )
        ) : p.didPass ? (
          <>Passed. Both bars cleared and {'"'}{p.choices[0]}{'"'} finished ahead.</>
        ) : (
          <>Did not pass: {missedText(p)}.</>
        )}
      </p>

      {p.dustVoters > 0 && (
        <p className="mt-1 leading-relaxed text-mut">
          {p.dustVoters} ballot{p.dustVoters === 1 ? "" : "s"} under the {pct(VOTE_MIN_BPS)}% floor: weight, not holders.
        </p>
      )}
    </div>
  );
}

/** Which bar failed, in the voter's language. */
export function missedText(p: ProposalView): string {
  const say: Record<MissedAxis, string> = {
    supply: `only ${pct(p.quorumBps)}% of the supply voted, ${pct(p.reqQuorumBps)}% needed`,
    holders: `only ${p.countedVoters} holder${p.countedVoters === 1 ? "" : "s"} voted, ${p.reqHolders} needed`,
    majority: `"${p.choices[0]}" did not finish clearly ahead`,
  };
  return p.missed.map((m) => say[m]).join("; ");
}

// ---------------------------------------------------------------------------
// Payout target (a community-supplied multisig)
// ---------------------------------------------------------------------------

export interface PayoutDraft {
  address: string;
  signers: string;   // one address per line
  threshold: string;
  label: string;
  delayHours: string;
}
export const emptyPayout = (): PayoutDraft => ({ address: "", signers: "", threshold: "", label: "", delayHours: "0" });

/** Turn the textarea into the claim shape the signer normalises. */
export function draftToPayout(d: PayoutDraft): unknown | undefined {
  const signers = d.signers.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (!d.address.trim() && signers.length === 0) return undefined;
  return {
    address: d.address.trim(),
    signers,
    threshold: Number(d.threshold) || 0,
    label: d.label,
    delayHours: Number(d.delayHours) || 0,
  };
}

/** The form half. A named address is checked against the chain here, before signing, so a
 *  "3/5 multisig" that is really one EOA is visible while it can still be changed. */
export function MultisigFields({ chain, draft, onChange }: { chain: string; draft: PayoutDraft; onChange: (d: PayoutDraft) => void }) {
  const [check, setCheck] = useState<MultisigCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k: keyof PayoutDraft, v: string) => { onChange({ ...draft, [k]: v }); setCheck(null); };

  async function verify() {
    setBusy(true); setErr(""); setCheck(null);
    try {
      const r = await checkMultisigClient(chain, draft.address.trim());
      setCheck(r);
      // Read back rather than trust: the chain's owners replace whatever was typed.
      if (r.verified) onChange({ ...draft, signers: r.signers.join("\n"), threshold: String(r.threshold) });
    } catch (e: any) {
      setErr(e?.message ?? "Could not check that address.");
    } finally {
      setBusy(false);
    }
  }

  const signerCount = draft.signers.split(/[\s,]+/).filter(Boolean).length;

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
      <div className="flex items-center gap-2">
        <Wallet size={13} className="text-acc" />
        <span className="label">Payout target (multisig)</span>
      </div>

      <label className="block">
        <span className="label">Deployed multisig address (optional)</span>
        <div className="mt-1 flex gap-2">
          <input
            className="input flex-1 font-mono text-xs"
            maxLength={42}
            spellCheck={false}
            placeholder="0x… Safe"
            value={draft.address}
            onChange={(e) => set("address", e.target.value)}
          />
          <button className="btn-ghost text-xs" onClick={verify} disabled={busy || !/^0x[0-9a-fA-F]{40}$/.test(draft.address.trim())}>
            {busy ? "Reading…" : "Check on-chain"}
          </button>
        </div>
      </label>

      {err && <p className="text-[11px] text-danger">{err}</p>}
      {check && (
        <div className={clsx("rounded-lg border p-2.5 text-[11px] leading-relaxed", check.verified ? "border-up/40 bg-up/[0.06] text-up" : "border-danger/40 bg-danger/[0.06] text-danger")}>
          {check.verified ? (
            <>
              <b>Verified on-chain: {check.threshold} of {check.signers.length}.</b> Owners read from the contract and filled in below.
            </>
          ) : (
            <><b>Not a verifiable multisig.</b> {check.reason}</>
          )}
        </div>
      )}

      <label className="block">
        <span className="label">Signers {draft.address.trim() ? "(read from the chain)" : "(one per line)"}</span>
        <textarea
          className="input mt-1 min-h-[76px] font-mono text-xs"
          spellCheck={false}
          placeholder={"0x…\n0x…\n0x…"}
          value={draft.signers}
          onChange={(e) => set("signers", e.target.value)}
        />
      </label>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block">
          <span className="label">Threshold</span>
          <input className="input mt-1" inputMode="numeric" maxLength={3} placeholder={signerCount ? `1 - ${signerCount}` : "2"} value={draft.threshold} onChange={(e) => set("threshold", e.target.value)} />
        </label>
        <label className="block">
          <span className="label">Label</span>
          <input className="input mt-1" maxLength={40} placeholder="Treasury" value={draft.label} onChange={(e) => set("label", e.target.value)} />
        </label>
        <label className="block">
          <span className="label">Hold delay (h)</span>
          <input className="input mt-1" inputMode="numeric" maxLength={3} placeholder="0" value={draft.delayHours} onChange={(e) => set("delayHours", e.target.value)} />
        </label>
      </div>

      <p className="text-[11px] leading-relaxed text-mut">
        Name a deployed multisig and we read its real owners and threshold from the chain. Leave the address blank and it is
        recorded as a <b className="text-fg">plan only</b>, marked unverified on the proposal. Minimum two signers, threshold
        between 1 and the signer count.
      </p>
    </div>
  );
}

/**
 * The card half. Verified and merely-claimed must not be able to be mistaken for each
 * other, so they differ in FORM as well as colour: a read-from-the-chain target is a solid
 * green panel with a dated read; a claim is a dashed amber one. A claim that disagrees with
 * the contract keeps its own red stripe - the mismatch is information about the proposer.
 */
export function PayoutCard({ payout, className }: { payout: PayoutTarget; className?: string }) {
  const [open, setOpen] = useState(false);
  const ok = payout.verified;
  return (
    <div
      className={clsx(
        "rounded-xl border p-3",
        ok ? "border-up/30 bg-up/[0.04]" : "border-dashed border-warn/45 bg-warn/[0.04]",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={clsx("chip", ok ? "chip-ok" : "chip-warn")}>
          {ok ? <ShieldCheck size={11} /> : <Info size={11} />}
          {ok ? "verified on-chain" : "claim only"}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <SignerDots signers={payout.signers.length} threshold={payout.threshold} ok={ok} />
          <span className="num text-[11px] text-fg">
            {payout.threshold} of {payout.signers.length}
          </span>
        </span>
        {payout.delayHours > 0 && <span className="chip-mut">{payout.delayHours}h hold</span>}
        {payout.label && <span className="text-[11px] text-mut">{payout.label}</span>}
        {/* owners can change after the fact, so the answer is dated rather than eternal */}
        {ok && payout.checkedAt ? <span className="ml-auto text-[11px] text-mut">read {timeAgo(payout.checkedAt)}</span> : null}
      </div>

      {payout.address ? (
        <p className="mt-1.5 break-all font-mono text-[11px] text-fg">{payout.address}</p>
      ) : (
        <p className="mt-1.5 text-[11px] leading-relaxed text-warn">No contract was named. These signers are a claim, checked against nothing.</p>
      )}

      {payout.claimMismatch && (
        <p className="mt-1.5 border-l-2 border-down pl-2 text-[11px] leading-relaxed text-down">
          The proposer typed different owners than the contract holds. The chain{"'"}s answer is shown.
        </p>
      )}

      <button className="btn-ghost btn-sm mt-2" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Users size={12} /> {open ? "Hide signers" : `${payout.signers.length} signer${payout.signers.length === 1 ? "" : "s"}`}
      </button>
      {open && (
        <div className="mt-1.5 space-y-1">
          {payout.signers.map((s) => (
            <div key={s} className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1 font-mono text-[11px] text-mut">{s}</div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Re-run thread
// ---------------------------------------------------------------------------

/**
 * The same question, asked again. Drawn as a real thread with the earlier rounds ABOVE the
 * current one and their outcomes on them, because the failure mode here is a re-run that
 * quietly buries the fact that last time the room answered the other way.
 */
export function SeriesThread({ p, className }: { p: ProposalView; className?: string }) {
  if (!p.history.length) return null;
  const round = p.round ?? 1;
  return (
    <div className={clsx("rounded-xl border border-white/[0.07] bg-white/[0.02] p-3", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="label">Asked before</span>
        <span className="num text-[11px] text-mut">{p.history.length + 1} rounds</span>
      </div>

      <div className="mt-2">
        {p.history.map((h: SeriesRound) => (
          <div key={h.id} className="flex gap-2.5">
            <div className="flex flex-col items-center pt-1">
              <span className={clsx("h-2 w-2 shrink-0 rounded-full", h.didPass ? "bg-up" : "bg-down")} />
              <span className="w-px flex-1 bg-white/[0.18]" style={{ minHeight: 14 }} />
            </div>
            <div className="min-w-0 flex-1 pb-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-mut">round {h.round}</span>
                <span className={clsx("font-semibold", h.didPass ? "text-up" : "text-down")}>{h.didPass ? "passed" : "failed"}</span>
                <span className="ml-auto text-mut">{timeAgo(h.endsAt)}</span>
              </div>
              <div className="num mt-0.5 text-mut">
                {pct(h.quorumBps)}% supply · {h.voters} voted
                {h.missed.length > 0 && <span className="text-down"> · missed {h.missed.join(" + ")}</span>}
              </div>
            </div>
          </div>
        ))}

        <div className="flex gap-2.5">
          <div className="flex flex-col items-center pt-1">
            <span className="h-2 w-2 shrink-0 rounded-full bg-acc ring-2 ring-acc/25" />
          </div>
          <div className="min-w-0 flex-1 text-[11px]">
            <span className="text-fg">round {round}</span> <span className="text-mut">- this one</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The disclosures. None of these collapse.
// ---------------------------------------------------------------------------

const LIMITS: { t: string; d: React.ReactNode }[] = [
  {
    t: "The tally is ours",
    d: (
      <>
        Counted <b className="text-fg">off-chain by our server</b>. A passed vote <b className="text-fg">does not execute</b>.
      </>
    ),
  },
  {
    t: "The same coins can vote twice",
    d: (
      <>
        Weight is usually your <b className="text-fg">live balance</b>, so moved tokens can vote again from another wallet.
      </>
    ),
  },
  {
    t: "Fee votes cannot execute",
    d: (
      <>
        Only the creator{"'"}s wallet can redirect the fee stream. Not a vote, not us.
      </>
    ),
  },
  {
    t: "A holder is not a person",
    d: (
      <>
        Wallets over {pct(VOTE_MIN_BPS)}% of supply count. One person can split a bag across many.
      </>
    ),
  },
];

/**
 * What a vote here actually does, and what it cannot: one line on the board, the four limits a tap away
 * (owner 2026-11-01: less text on every page). The custody notice stays open where funds are committed.
 */
export function LimitsPanel({ className }: { className?: string }) {
  return (
    <details className={clsx("glass group p-4", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-2">
        <ShieldCheck size={14} className="shrink-0 text-warn" />
        <span className="text-xs font-semibold text-fg">Votes here are signals, not transactions</span>
        <span className="ml-auto text-[11px] text-mut group-open:hidden">{LIMITS.length} limits</span>
      </summary>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {LIMITS.map((x) => (
          <div key={x.t} className="rounded-xl border border-warn/25 bg-warn/[0.05] p-2.5">
            <p className="text-[11px] font-semibold text-warn">{x.t}</p>
            <p className="mt-1 text-[11px] leading-relaxed text-mut">{x.d}</p>
          </div>
        ))}
      </div>
    </details>
  );
}

/**
 * The custody claim, in the words it deserves. Exported on its own so it can be dropped at
 * any point a user commits funds, not only on the DAO board.
 */
export function RetentionNotice({ className, compact }: { className?: string; compact?: boolean }) {
  return (
    <div className={clsx("rounded-xl border border-warn/30 bg-warn/[0.06] p-3", className)}>
      <div className={clsx(!compact && "grid gap-x-4 gap-y-1.5 lg:grid-cols-2")}>
        <p className="text-[11px] leading-relaxed text-warn">
          <b>We can keep your money and spend it.</b> Funds left unclaimed for {RETENTION_DAYS} days are retained by us and can be
          redeployed, including for holder-voted buybacks.
        </p>
        {!compact && (
          <p className="text-[11px] leading-relaxed text-mut">
            Buybacks need {pct(BUYBACK_QUORUM_BPS)}% of supply and {BUYBACK_HOLDERS} holders, and we execute them by hand: no
            contract forces us. If that is not acceptable, do not commit funds.
          </p>
        )}
      </div>
    </div>
  );
}
