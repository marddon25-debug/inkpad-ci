"use client";
// Proposals & votes for a token's opt-in community treasury (flag NEXT_PUBLIC_ARC_COMMUNITY_TREASURY=1).
// Lock tokens to vote (vote weight = what was locked at each proposal's snapshot), vote FOR / AGAINST,
// execute a passed proposal after its timelock (anyone can; proceeds go only to the fixed payee), cancel,
// propose (creator, or holders with the threshold locked), and claim the dividends earned while locked.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { useAccount } from "wagmi";
import { formatUnits, getAddress, isAddress, parseUnits, type Address } from "viem";
import { CT_KIND, CT_ON, ctDescribe, ctDuration, ctNextDeadline, ctState, ctTally, type CtKind, type CtProposal } from "@/lib/communityTreasury";
import {
  castVote, cancelProposal, claimTreasuryRewards, executeAtLive, lockTokens, propose, readDescriptions, readMine, readProposals,
  readTreasury, treasuryOf, unlockTokens, type CtMine, type CtSummary,
} from "@/lib/client/communityTreasury";
import { useToast } from "@/components/Toast";
import { ArrowLeft } from "@/components/icons";
import { recipientBlockReason } from "@/lib/recipientSafety";

const tok = (v: bigint) => Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const usdc = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 6 });
const when = (t: number) => new Date(t * 1000).toLocaleString("en-US");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function TreasuryPage() {
  const { address: tokenParam } = useParams<{ address: string }>();
  const { address: me } = useAccount();
  const toast = useToast();
  const [s, setS] = useState<CtSummary | null | undefined>(undefined);
  const [props, setProps] = useState<CtProposal[]>([]);
  const [desc, setDesc] = useState<Record<number, string>>({});
  const [mine, setMine] = useState<CtMine | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const load = useCallback(async () => {
    if (!CT_ON || !isAddress(tokenParam)) { setS(null); return; }
    try {
      const t = await treasuryOf(getAddress(tokenParam));
      if (!t) { setS(null); return; }
      const sum = await readTreasury(t);
      const ps = await readProposals(t, sum.proposalCount);
      setS(sum);
      setProps(ps);
      if (me) setMine(await readMine(sum, getAddress(me), ps.map((p) => p.id)));
      void readDescriptions(t).then(setDesc);
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? "Could not read the treasury." });
      setS((x) => x ?? null);
    }
  }, [tokenParam, me, toast]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 15_000); return () => clearInterval(id); }, []);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    try { await f(); toast({ kind: "ok", text: `${label}: done` }); await load(); }
    catch (e: any) { toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 160) ?? `${label} failed.` }); }
    finally { setBusy(null); }
  };

  if (!CT_ON) return <Shell token={tokenParam}><p className="text-mut">Community treasuries are not enabled on this site.</p></Shell>;
  if (s === undefined) return <Shell token={tokenParam}><div className="skeleton h-40 rounded-xl" /></Shell>;
  if (s === null) return <Shell token={tokenParam}><p className="text-mut">This token has no community treasury.</p></Shell>;

  const isCreator = !!me && getAddress(me) === getAddress(s.creator);
  return (
    <Shell token={tokenParam}>
      <section className="glass p-4 text-[12px]">
        <h1 className="text-[16px] font-semibold text-fg">Community treasury</h1>
        <p className="mt-1 text-mut">
          Holds {tok(s.ownedTokens)} tokens and ${usdc(s.ownedUsdc)} USDC, funded by the creator at launch. Rules (fixed on-chain):
          voting opens {ctDuration(s.config.votingDelay)} after a proposal, runs {ctDuration(s.config.votingPeriod)}, needs {s.config.quorumBps / 100}% of supply FOR
          and more FOR than AGAINST, then waits a {ctDuration(s.config.timelock)} timelock and must execute within {ctDuration(s.config.executionWindow)}.
          At most {s.config.maxSpendBps / 100}% of the treasury per proposal. Votes count only tokens locked by each proposal&apos;s snapshot; locks
          stay put for {ctDuration(s.config.votingDelay + s.config.votingPeriod)} after the last top-up.
        </p>
        <p className="mt-1 text-mut">
          Cannot vote: the creator and {s.insiders.length - 1} declared bundle wallet{s.insiders.length === 2 ? "" : "s"}
          {" "}(<span className="font-mono">{s.insiders.map(short).join(", ")}</span>). Wallets the creator did not declare can&apos;t be detected on-chain.
        </p>
        <p className="mt-1 font-mono text-[10px] text-mut">treasury {s.treasury}</p>
      </section>

      {me && mine && <LockPanel s={s} mine={mine} now={now} busy={busy} run={run} />}
      {me && mine && (isCreator || mine.locked > 0n) && <ProposeForm s={s} isCreator={isCreator} busy={busy} run={run} />}

      <section className="mt-4 space-y-3">
        <h2 className="text-[14px] font-semibold text-fg">Proposals</h2>
        {props.length === 0 && <p className="text-[12px] text-mut">No proposals yet.</p>}
        {props.map((p) => {
          const st = ctState(p, now);
          const dl = ctNextDeadline(p, now);
          const t = ctTally(p);
          const voted = mine?.voted[p.id];
          const canCancel = !!me && getAddress(me) === getAddress(p.proposer) && !["Executed", "Canceled", "Expired", "Defeated"].includes(st);
          return (
            <article key={p.id} className="glass p-3.5 text-[12px]" data-testid={`ct-proposal-${p.id}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-fg">#{p.id} · {CT_KIND[p.kind]}</span>
                <span className="chip text-[10px]">{st}</span>
                {dl && <span className="text-[11px] text-mut">{dl.label} {when(dl.at)}</span>}
              </div>
              <p className="mt-1 text-fg/90">{ctDescribe(p, `$${s.symbol}`, s.creator, tok, usdc)}</p>
              {desc[p.id] && <p className="mt-1 whitespace-pre-wrap text-mut">&ldquo;{desc[p.id]}&rdquo;</p>}
              <p className="mt-1 text-[11px] text-mut">Proposed by {short(p.proposer)}{getAddress(p.proposer) === getAddress(s.creator) ? " (creator)" : ""}</p>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded bg-white/10"><div className="h-full bg-acc" style={{ width: `${t.quorum * 100}%` }} /></div>
              <p className="mt-1 text-[11px] text-mut">
                FOR {tok(p.forVotes)} · AGAINST {tok(p.againstVotes)} · quorum {tok(p.quorumVotes)} ({Math.round(t.quorum * 100)}% reached) · {t.passing ? "passing" : "not passing"}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {st === "Active" && me && !voted && !mine?.insider && (
                  <>
                    <button type="button" className="btn-primary px-3 py-1 text-[12px]" disabled={!!busy} onClick={() => run("Vote FOR", () => castVote(s, p.id, true))}>Vote FOR</button>
                    <button type="button" className="btn px-3 py-1 text-[12px]" disabled={!!busy} onClick={() => run("Vote AGAINST", () => castVote(s, p.id, false))}>Vote AGAINST</button>
                  </>
                )}
                {st === "Active" && voted && <span className="text-[11px] text-ok">You voted.</span>}
                {st === "Executable" && me && (
                  <button type="button" className="btn-primary px-3 py-1 text-[12px]" disabled={!!busy} onClick={() => run("Execute", () => executeAtLive(s, p))}>Execute (pays {short(p.payee)})</button>
                )}
                {canCancel && <button type="button" className="btn px-3 py-1 text-[12px]" disabled={!!busy} onClick={() => run("Cancel", () => cancelProposal(s, p.id))}>Cancel</button>}
              </div>
            </article>
          );
        })}
      </section>
    </Shell>
  );
}

function Shell({ token, children }: { token: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href={`/token/${token}`} className="mb-3 inline-flex items-center gap-1 text-[12px] text-mut hover:text-fg"><ArrowLeft size={14} /> Back to token</Link>
      {children}
    </main>
  );
}

function LockPanel({ s, mine, now, busy, run }: { s: CtSummary; mine: CtMine; now: number; busy: string | null; run: (l: string, f: () => Promise<unknown>) => Promise<void> }) {
  const [amt, setAmt] = useState("");
  const wei = useMemo(() => { try { return amt.trim() ? parseUnits(amt.trim(), 18) : 0n; } catch { return -1n; } }, [amt]);
  const unlockable = now >= mine.unlockableAt;
  if (mine.insider) {
    return <section className="glass mt-4 p-4 text-[12px] text-mut">This wallet is the creator or a declared bundle wallet, so it cannot lock or vote.</section>;
  }
  return (
    <section className="glass mt-4 p-4 text-[12px]">
      <h2 className="text-[14px] font-semibold text-fg">Your voting lock</h2>
      <p className="mt-1 text-mut">
        Locked {tok(mine.locked)} · wallet {tok(mine.balance)}.
        {mine.locked > 0n && (unlockable ? " Withdrawable now." : ` Withdrawable from ${when(mine.unlockableAt)}.`)}
        {" "}Locked tokens keep earning holder dividends: {usdc(mine.rewardsUsdc)} USDC + {tok(mine.rewardsToken)} tokens claimable.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input className="input w-40 font-mono" inputMode="decimal" placeholder="amount" value={amt} onChange={(e) => setAmt(e.target.value)} aria-label="Token amount to lock or unlock" />
        <button type="button" className="btn-primary px-3 py-1 text-[12px]" disabled={!!busy || wei <= 0n || wei > mine.balance} onClick={() => run("Lock", () => lockTokens(s, wei))}>Lock</button>
        <button type="button" className="btn px-3 py-1 text-[12px]" disabled={!!busy || wei <= 0n || wei > mine.locked || !unlockable} onClick={() => run("Unlock", () => unlockTokens(s, wei))}>Unlock</button>
        <button type="button" className="btn px-3 py-1 text-[12px]" disabled={!!busy || (mine.rewardsUsdc === 0n && mine.rewardsToken === 0n)} onClick={() => run("Claim dividends", () => claimTreasuryRewards(s))}>Claim dividends</button>
      </div>
      <p className="mt-1 text-[10px] text-mut">Locking restarts the {ctDuration(s.config.votingDelay + s.config.votingPeriod)} lock. Only tokens locked before a proposal&apos;s snapshot count for it.</p>
    </section>
  );
}

function ProposeForm({ s, isCreator, busy, run }: { s: CtSummary; isCreator: boolean; busy: string | null; run: (l: string, f: () => Promise<unknown>) => Promise<void> }) {
  const [kind, setKind] = useState<CtKind>(0);
  const [amount, setAmount] = useState("");
  const [minOut, setMinOut] = useState("");
  const [payee, setPayee] = useState("");
  const [text, setText] = useState("");
  const cap = (s.ownedTokens * BigInt(s.config.maxSpendBps)) / 10_000n;
  let err: string | null = null;
  let amt = 0n, min = 0n;
  try {
    amt = amount.trim() ? parseUnits(amount.trim(), kind === 2 ? 6 : 18) : 0n;
    min = kind === 0 && minOut.trim() ? parseUnits(minOut.trim(), 6) : 0n;
  } catch { err = "Amounts must be numbers."; }
  if (!err && amount && amt <= 0n) err = "Amount must be above zero.";
  if (!err && kind !== 2 && amt > cap) err = `At most ${tok(cap)} tokens per proposal (${s.config.maxSpendBps / 100}% of the treasury).`;
  if (!err && kind === 2 && amt > s.ownedUsdc) err = `The treasury holds ${usdc(s.ownedUsdc)} USDC.`;
  if (!err && kind === 0 && amount && min <= 0n) err = "A sale needs a minimum USDC out (its price floor).";
  if (!err && payee && !isAddress(payee.trim())) err = "Payee is not an address.";
  if (!err && payee) err = recipientBlockReason(payee.trim());
  const ready = !err && amt > 0n && isAddress(payee.trim()) && text.trim().length > 0;
  return (
    <section className="glass mt-4 p-4 text-[12px]">
      <h2 className="text-[14px] font-semibold text-fg">New proposal</h2>
      {!isCreator && <p className="mt-1 text-mut">Holders need {s.config.proposalThresholdBps / 100}% of supply locked to propose.</p>}
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="text-[11px] text-mut">Action
          <select className="input mt-1 w-full" value={kind} onChange={(e) => setKind(Number(e.target.value) as CtKind)}>
            {CT_KIND.map((k, i) => <option key={k} value={i}>{k}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-mut">Amount ({kind === 2 ? "USDC" : "tokens"})
          <input className="input mt-1 w-full font-mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        {kind === 0 && (
          <label className="text-[11px] text-mut">Minimum USDC out (price floor)
            <input className="input mt-1 w-full font-mono" inputMode="decimal" value={minOut} onChange={(e) => setMinOut(e.target.value)} />
          </label>
        )}
        <label className="text-[11px] text-mut">Payee (fixed; the only address that can receive)
          <input className="input mt-1 w-full font-mono" value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="0x…" />
        </label>
      </div>
      <label className="mt-2 block text-[11px] text-mut">What it pays for (public, on-chain)
        <textarea className="input mt-1 min-h-16 w-full" value={text} maxLength={1000} onChange={(e) => setText(e.target.value)} />
      </label>
      {err && <p className="mt-1 text-[11px] text-danger">{err}</p>}
      <button type="button" className="btn-primary mt-2 px-3 py-1 text-[12px]" disabled={!!busy || !ready}
        onClick={() => run("Propose", () => propose(s, kind, amt, min, getAddress(payee.trim()) as Address, text.trim()))}>Submit proposal</button>
    </section>
  );
}
