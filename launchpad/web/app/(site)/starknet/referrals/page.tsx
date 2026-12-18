"use client";
// STARKPad referrals (lib/starknet/referral.ts): a Starknet wallet's own referral link and earnings, and, for
// referrers whose code is an EVM address, the one signature that sends their Starknet earnings to a Starknet account.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useAccount, useSignMessage } from "wagmi";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtUnits } from "@/lib/client/starknetTx";
import { shortAddr } from "@/lib/format";
import { snPayoutMessage, SN_REFERRAL_PCT } from "@/lib/starknet/referral";
import { snFelt } from "@/lib/starknet/comments";
import { SN_SWAP_FEE_BPS } from "@/lib/starknet/constants";
import { STARKPAD_FEES_V2_ON } from "@/lib/starknet/feeSchedule";
import { PITCH_FRIENDS, PITCH_VOLUME_USD, pitchUsd, referralEarnUsd, referralVolumeBps, shareLinks } from "@/lib/starknet/referralPitch";

import { RACE_PRIZES_USD, RACE_TOTAL_USD, raceCountdown } from "@/lib/starknet/referralRace";

interface RaceRowView { joined: number; bonus: number; points: number; rank: number; prizeUsd: number }
interface RaceData { end: number; rows: (RaceRowView & { label: string })[]; me: RaceRowView | null; last: { label: string; points: number; prizeUsd: number }[]; unpriced: boolean }

/** THE WEEKLY RACE (lib/starknet/referralRace.ts): the prize, the clock, this week's board and your own standing. */
function Race({ me }: { me: string }) {
  const q = usePoll<RaceData>(withBase(`/api/starknet/referral?race=1${me ? `&me=${me}` : ""}`), { every: 60_000 });
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const d = q.data;
  return (
    <section className="glass space-y-3 border border-acc/40 p-4 sm:p-5" aria-label="Weekly referral race">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-display text-lg font-semibold">Weekly referral race</h2>
        {d && now > 0 && <span className="num shrink-0 text-xs text-mut">ends in {raceCountdown(d.end, now)}</span>}
      </div>
      <p className="text-sm"><span className="num font-semibold text-acc">${RACE_TOTAL_USD}</span> in $STARKPAD every week. The 3 links that bring the most people win. No trading needed.</p>
      <ol className="grid grid-cols-3 gap-2 text-center">
        {RACE_PRIZES_USD.map((p, i) => (
          <li key={p} className="rounded-xl border border-white/10 bg-white/[0.03] p-2">
            <div className="text-[11px] text-mut">{["1st", "2nd", "3rd"][i]}</div>
            <div className="num font-display text-lg font-bold">${p}</div>
          </li>
        ))}
      </ol>
      {!d ? <p className="text-xs text-mut">{q.error ? "Couldn't read the board right now." : "Reading…"}</p> : d.rows.length === 0 ? (
        <p className="text-sm text-mut">Nobody is on the board yet this week. The first link a friend joins through takes 1st.</p>
      ) : (
        <ol className="divide-y divide-white/5 text-sm">
          {d.rows.map((r) => (
            <li key={r.rank} className="flex min-h-10 items-center gap-3">
              <span className="num w-5 text-mut">{r.rank}</span>
              <span className="shrink-0 font-mono text-xs">{r.label}</span>
              <span className="num min-w-0 flex-1 truncate text-right text-xs text-mut">{r.joined} joined{r.bonus > 0 ? ` +${r.bonus} bonus` : ""}</span>
              <span className="num w-16 text-right font-semibold">{r.points} pts</span>
            </li>
          ))}
        </ol>
      )}
      {d && me && (
        <p role="status" className="rounded-xl border border-acc/30 bg-acc/[0.06] px-3 py-2 text-sm">
          {d.me ? <>You are <b>#{d.me.rank}</b> with {d.me.points} {d.me.points === 1 ? "point" : "points"}: {d.me.joined} joined{d.me.bonus > 0 ? ` + ${d.me.bonus} bonus` : ""}.</> : <>Nobody has joined through your link this week yet. Share it to get on the board.</>}
        </p>
      )}
      {d && d.last.length > 0 && <p className="text-[12px] text-mut">Last week: {d.last.map((w, i) => `${["1st", "2nd", "3rd"][i]} ${w.label}`).join(" · ")}</p>}
      {d?.unpriced && <p className="text-[11px] text-warn">One token could not be priced just now, so some bonus points read low. The final ranking uses the full week.</p>}
      <details className="text-[12px] text-mut">
        <summary className="min-h-10 cursor-pointer py-2 text-fg">Race rules</summary>
        <p>You get 1 point for every Starknet wallet that joins STARKPad through your link in the week. Joining is one signature in the wallet: no gas and no trade needed. Bonus: 1 extra point for every $1 your link earns from your friends&apos; trades that week, up to as many bonus points as you have join points. Each week ends Sunday 20:00 UTC. Prizes are ${RACE_PRIZES_USD.join(", $")} worth of $STARKPAD, sent to the winner&apos;s Starknet address within 3 days. One prize per person. Links filled with fake or self-made wallets are removed, and STARKPad&apos;s decision is final. Your normal referral earnings are paid as well.</p>
      </details>
    </section>
  );
}

interface Amt { token: string; symbol: string; decimals: number; raw: string }
interface View { code: string; payout: string; trades: number; referred: number; owed: Amt[]; paid: Amt[] }
const amounts = (a: Amt[]) => (a.length ? a.map((x) => `${fmtUnits(x.raw, x.decimals, 6)} ${x.symbol}`).join(" + ") : "0");

function Stats({ v }: { v: View | null | undefined }) {
  if (v === undefined) return <p className="text-xs text-mut">Reading…</p>;
  return (
    <dl className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
      {[["Joined through you", String(v?.referred ?? 0)], ["Their trades", String(v?.trades ?? 0)], ["Owed to you", amounts(v?.owed ?? [])], ["Paid", amounts(v?.paid ?? [])]].map(([k, val]) => (
        <div key={k} className="rounded-xl border border-white/[0.07] px-2 py-2.5">
          <dt className="text-[10px] uppercase tracking-wide text-mut">{k}</dt>
          <dd className="num mt-0.5 break-words text-sm font-semibold">{val}</dd>
        </div>
      ))}
    </dl>
  );
}

const STEPS: [string, string][] = [
  ["Connect", "Your Starknet wallet is your code. No sign-up, no form."],
  ["Share your link", "Send it to friends, post it on X or Telegram."],
  ["Get paid", STARKPAD_FEES_V2_ON
    ? `You earn ${SN_REFERRAL_PCT}% of STARKPad's fee on their swaps and curve trades through STARKPad.`
    : `You earn ${SN_REFERRAL_PCT}% of the fee on every trade they make.`],
];

/** Two sliders and one big number: what the link pays for a given crowd. The rates are the live ones. */
function Calculator() {
  const [fi, setFi] = useState(3);
  const [vi, setVi] = useState(3);
  const friends = PITCH_FRIENDS[fi], vol = PITCH_VOLUME_USD[vi];
  const month = referralEarnUsd(friends, vol, referralVolumeBps(SN_SWAP_FEE_BPS, SN_REFERRAL_PCT));
  return (
    <section className="glass space-y-4 p-4 sm:p-5" aria-label="Earnings example">
      <h2 className="font-display text-lg font-semibold">What could your link pay?</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-[12px] text-mut">
          <span className="flex items-baseline justify-between"><span>Friends who trade</span><span className="num text-base font-semibold text-fg">{friends.toLocaleString("en-US")}</span></span>
          <input type="range" min={0} max={PITCH_FRIENDS.length - 1} step={1} value={fi} onChange={(e) => setFi(Number(e.target.value))} className="mt-2 w-full accent-acc" aria-valuetext={`${friends} friends`} />
        </label>
        <label className="block text-[12px] text-mut">
          <span className="flex items-baseline justify-between"><span>Each trades per month</span><span className="num text-base font-semibold text-fg">{pitchUsd(vol)}</span></span>
          <input type="range" min={0} max={PITCH_VOLUME_USD.length - 1} step={1} value={vi} onChange={(e) => setVi(Number(e.target.value))} className="mt-2 w-full accent-acc" aria-valuetext={`${pitchUsd(vol)} per month`} />
        </label>
      </div>
      <div className="grid grid-cols-2 gap-2 text-center" aria-live="polite">
        <div className="rounded-2xl border border-up/25 bg-up/[0.07] px-3 py-4">
          <div className="text-[10px] uppercase tracking-wide text-mut">Per month</div>
          <div className="num mt-1 text-3xl font-bold text-up sm:text-4xl">{pitchUsd(month)}</div>
        </div>
        <div className="rounded-2xl border border-white/[0.07] px-3 py-4">
          <div className="text-[10px] uppercase tracking-wide text-mut">Per year</div>
          <div className="num mt-1 text-3xl font-bold sm:text-4xl">{pitchUsd(month * 12)}</div>
        </div>
      </div>
      <p className="text-[11px] text-mut">Example only: it is your share of the fee on the volume above, nothing is promised. What you earn depends on what your friends really trade.</p>
    </section>
  );
}

export default function StarknetReferralsPage() {
  const toast = useToast();
  const { address: sn } = useStarknetWallet();
  const { address: evm } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [bump, setBump] = useState(0);
  useEffect(() => { setStarkpadTitle("Referrals · STARKPad"); return () => setStarkpadTitle(""); }, []);
  const snQ = usePoll<{ referrer: View | null }>(sn ? withBase(`/api/starknet/referral?code=${sn}`) : null, { every: 60_000 });
  const evmQ = usePoll<{ referrer: View | null }>(evm ? withBase(`/api/starknet/referral?code=${evm}&r=${bump}`) : null, { every: 60_000 });
  const [payout, setPayout] = useState("");
  const [busy, setBusy] = useState(false);
  const link = sn && typeof window !== "undefined" ? `${window.location.origin}${withBase("/starknet")}?ref=${snFelt(sn)}` : "";
  const evmView = evmQ.data?.referrer;

  async function savePayout() {
    const to = snFelt(payout || sn || "");
    if (!evm || !to || busy) return;
    setBusy(true);
    try {
      const at = Date.now();
      const sig = await signMessageAsync({ message: snPayoutMessage(evm, to, at) });
      const r = await fetch(withBase("/api/starknet/referral"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "payout", referrer: evm, payout: to, at, sig }) }).then((x) => x.json());
      if (r.error) throw new Error(r.error);
      toast({ kind: "ok", text: `Starknet earnings now go to ${shortAddr(to)}.` });
      setPayout("");
      setBump((b) => b + 1);
    } catch (e) {
      const m = String((e as Error)?.message ?? e);
      toast({ kind: "err", text: /reject|denied|cancel/i.test(m) ? "Cancelled." : m.slice(0, 160) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <Link href="/starknet" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← STARKPad</Link>

      <section className="glass relative overflow-hidden p-5 text-center sm:p-8">
        <div aria-hidden className="pointer-events-none absolute inset-x-0 -top-24 mx-auto h-48 w-3/4 rounded-full bg-acc/20 blur-3xl" />
        <p className="relative text-[11px] font-semibold uppercase tracking-[0.2em] text-acc">Invite and earn</p>
        <h1 className="relative mt-2 font-display text-3xl font-bold leading-tight sm:text-5xl">Earn <span className="text-acc">{SN_REFERRAL_PCT}%</span> of every fee<br className="hidden sm:block" /> your friends pay</h1>
        <p className="relative mx-auto mt-3 max-w-md text-sm text-mut">Share one link. Each time someone who joined through it trades on STARKPad, a share of the fee is yours, paid in the token the fee was paid in.</p>

        <div className="relative mt-5 text-left">
          {!sn ? (
            <div className="flex flex-col items-center gap-3">
              <StarknetConnect />
              <p className="text-[12px] text-mut">Connect a Starknet wallet to get your link. It becomes your code and your payout address.</p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input readOnly value={link} className="input min-h-12 flex-1 font-mono text-[11px]" aria-label="Your referral link" onFocus={(e) => e.currentTarget.select()} />
                <button type="button" className="btn-primary btn-lg" onClick={() => void navigator.clipboard?.writeText(link).then(() => toast({ kind: "ok", text: "Link copied." }))}>Copy link</button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <a className="btn min-h-11 justify-center" href={shareLinks(link).x} target="_blank" rel="noreferrer noopener">Post on X</a>
                <a className="btn min-h-11 justify-center" href={shareLinks(link).telegram} target="_blank" rel="noreferrer noopener">Send on Telegram</a>
              </div>
            </div>
          )}
        </div>
      </section>

      <ol className="grid gap-2 sm:grid-cols-3">
        {STEPS.map(([t, d], n) => (
          <li key={t} className="glass p-4">
            <span className="num grid h-8 w-8 place-items-center rounded-full bg-acc/15 text-sm font-bold text-acc">{n + 1}</span>
            <h2 className="mt-2 font-display font-semibold">{t}</h2>
            <p className="mt-0.5 text-[12px] text-mut">{d}</p>
          </li>
        ))}
      </ol>

      <Race me={sn ? snFelt(sn) : ""} />

      {sn && (
        <section className="glass space-y-3 p-4">
          <h2 className="font-display font-semibold">Your earnings</h2>
          <Stats v={snQ.data ? snQ.data.referrer : snQ.error ? null : undefined} />
        </section>
      )}

      <Calculator />

      <p className="text-[12px] text-mut">A wallet joins through your link with one signature (no gas). It can join right away or on its first trade.</p>

      <section className="glass space-y-3 p-4">
        <h2 className="font-display font-semibold">Already refer with an EVM wallet?</h2>
        <p className="text-[12px] text-mut">Your EVM referral link earns on Starknet too, once you choose where its Starknet earnings go. Until then nothing accrues on Starknet.</p>
        {!evm ? <ConnectWallet /> : (
          <>
            {evmView?.payout ? (
              <p className="text-sm">Starknet earnings go to <a className="font-mono text-acc hover:underline" href={`https://voyager.online/contract/${evmView.payout}`} target="_blank" rel="noreferrer">{shortAddr(evmView.payout)}</a>.</p>
            ) : (
              <p role="status" className="rounded-xl border border-warn/30 bg-warn/[0.06] px-3 py-2 text-sm text-warn">Set your Starknet payout address to start earning on Starknet.</p>
            )}
            <div className="flex flex-col gap-2 sm:flex-row">
              <input className="input flex-1 font-mono text-xs" placeholder={sn ? `${shortAddr(sn)} (your connected Starknet wallet)` : "0x… Starknet address"} value={payout} onChange={(e) => setPayout(e.target.value.trim())} aria-label="Starknet payout address" />
              <button type="button" className="btn-primary" disabled={busy || !snFelt(payout || sn || "")} onClick={() => void savePayout()}>{busy ? "Sign in your wallet…" : evmView?.payout ? "Change (sign)" : "Set (sign)"}</button>
            </div>
            {payout && !snFelt(payout) && <p role="alert" className="text-[11px] text-danger">That isn&apos;t a Starknet address.</p>}
            <Stats v={evmQ.data ? evmView : evmQ.error ? null : undefined} />
          </>
        )}
      </section>
      <p className="text-[10.5px] text-mut">Earnings are read from each trade&apos;s own receipt and paid by STARKPad to your payout address. Bundles pay your share in the same transaction.</p>
    </div>
  );
}
