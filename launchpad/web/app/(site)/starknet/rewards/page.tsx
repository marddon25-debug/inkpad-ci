"use client";
// STARKPad Rewards hub (owner 2026-12-07: "rewarding users"): one screen with the connected wallet's $STARKPAD tier and
// perks (and what the next tier needs), referral earnings, claimable holder rewards and trading points. One action
// each: Buy more, Copy link, Claim. Points are points only (no token value is promised); unknown values are "-".
import { useEffect, useState } from "react";
import Link from "next/link";
import { useToast } from "@/components/Toast";
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { executeStarknet } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { fmtUsd, shortAddr } from "@/lib/format";
import { snFelt } from "@/lib/starknet/comments";
import { voyager } from "@/lib/starknet/constants";
import { starknetTokenHref } from "@/lib/starknet/deployments";
import { STARKPAD_TOKEN } from "@/lib/starknet/holder";
import { SN_REFERRAL_PCT } from "@/lib/starknet/referral";

interface Tier { balance: string | null; holderMin: string; tekMin: string; holderBps: number; tekBps: number; discountPct: number; tier: "none" | "holder" | "tek" | "unknown"; next: "holder" | "tek" | null; missing: string; pct: number }
interface Pts { season: number; seasonPoints: number; weekPoints: number; todayPoints: number; dayCap: number; rank: number | null; excluded: boolean }
interface Amt { token: string; symbol: string; decimals: number; raw: string }
interface RefView { trades: number; referred: number; owed: Amt[]; paid: Amt[] }
interface Rew { rows: { token: string; symbol: string; quote: { symbol: string; decimals: number }; claimable: string; usd: number }[]; calls: { contract_address: string; entry_point: string; calldata: string[] }[]; usd: number }
interface Board { season: number; board: { rank: number; wallet: string; points: number; trades: number }[] }

const tok = (raw: string | null | undefined) => (raw == null ? "-" : fmtUnits(raw, 18, 0));
const pct = (bps: number) => `${bps / 100}%`;
const int = (n: number | null | undefined) => (n == null ? "-" : n.toLocaleString("en-US"));
const amounts = (a: Amt[] | undefined) => (a && a.length ? a.map((x) => `${fmtUnits(x.raw, x.decimals, 4)} ${x.symbol}`).join(" + ") : "0");

function Card({ title, value, sub, children, testid }: { title: string; value: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode; testid: string }) {
  return (
    <section className="glass flex flex-col gap-2 p-4" data-rewards-card={testid}>
      <h2 className="text-[11px] font-semibold uppercase tracking-wide text-mut">{title}</h2>
      <div className="num text-xl font-semibold">{value}</div>
      {sub && <div className="text-[12px] text-mut">{sub}</div>}
      {children && <div className="mt-auto pt-1">{children}</div>}
    </section>
  );
}
const btn = "flex min-h-[44px] w-full items-center justify-center rounded-xl px-4 text-sm font-bold disabled:opacity-40";

export default function StarknetRewardsPage() {
  const toast = useToast();
  const { address, conn } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setStarkpadTitle("Rewards · STARKPad"); return () => setStarkpadTitle(""); }, []);
  const me = usePoll<{ points: Pts | null; tier: Tier }>(address ? withBase(`/api/starknet/points?wallet=${address}`) : null, { every: 60_000 });
  const ref = usePoll<{ referrer: RefView | null }>(address ? withBase(`/api/starknet/referral?code=${address}`) : null, { every: 120_000 });
  const rew = usePoll<Rew>(address ? withBase(`/api/starknet/rewards?holder=${address}&r=${bump}`) : null, { every: 60_000 });
  const board = usePoll<Board>(withBase("/api/starknet/points?board=1"), { every: 120_000 });
  const t = me.data?.tier, p = me.data?.points;
  const link = address && typeof window !== "undefined" ? `${window.location.origin}${withBase("/starknet")}?ref=${snFelt(address)}` : "";

  async function claim() {
    if (!conn || busy || !rew.data?.calls.length) return;
    setBusy(true);
    try {
      const hash = await executeStarknet(conn, rew.data.calls);
      const r = await waitStarknetTx(hash);
      if (r.state === "succeeded") { toast({ kind: "ok", text: "Rewards claimed." }); setBump((b) => b + 1); }
      else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing was claimed.` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }

  const tierName = !t ? "-" : t.tier === "tek" ? "TEK holder" : t.tier === "holder" ? "Holder" : t.tier === "none" ? "No tier yet" : "-";
  const perks = !t ? null : t.tier === "tek" ? `${t.discountPct}% off the swap fee, Holder badge, STARKs Ecosystem access` : t.tier === "holder" ? `${t.discountPct}% off the swap fee, Holder badge` : `Hold ${pct(t.holderBps)} of $STARKPAD for ${t.discountPct}% off the swap fee and the Holder badge`;
  const nextLine = !t || !t.next ? null : `${tok(t.missing)} more $STARKPAD to ${t.next === "holder" ? `Holder (${pct(t.holderBps)})` : `STARKs Ecosystem (${pct(t.tekBps)})`}`;

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-0" data-rewards-page>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <Link href="/starknet" className="inline-flex min-h-10 items-center text-xs text-mut hover:text-fg">← STARKPad</Link>
          <h1 className="font-display text-xl font-semibold">Rewards</h1>
        </div>
        {address && <StarknetConnect compact />}
      </div>

      {!address ? (
        <section className="glass space-y-3 p-4 text-center">
          <p className="text-sm text-mut">Connect your Starknet wallet to see your tier, referral earnings, holder rewards and trading points.</p>
          <div className="flex justify-center"><StarknetConnect /></div>
        </section>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <Card testid="tier" title="Holder tier" value={tierName} sub={<>
            <span className="block">{perks ?? "-"}</span>
            <span className="num block">Balance: {tok(t?.balance)} $STARKPAD</span>
            {t?.next && <span className="mt-1 block"><span className="block h-1.5 overflow-hidden rounded-full bg-white/[0.08]"><span className="block h-full bg-[#F2C94C]" style={{ width: `${t.pct}%` }} /></span><span className="mt-1 block">{nextLine}</span></span>}
          </>}>
            {t?.next ? <Link href={starknetTokenHref(STARKPAD_TOKEN)} className={`${btn} bg-[#F2C94C] text-[#2a1e00]`} data-rewards-buy>Buy more $STARKPAD</Link> : null}
          </Card>

          <Card testid="referrals" title="Referral earnings" value={ref.data ? amounts(ref.data.referrer?.owed) : ref.error ? "-" : "…"} sub={<>
            <span className="block">Owed to you. You earn {SN_REFERRAL_PCT}% of the STARKPad fee on trades of wallets you bring.</span>
            <span className="block">Joined through you: {ref.data ? int(ref.data.referrer?.referred ?? 0) : "-"} · Paid so far: {ref.data ? amounts(ref.data.referrer?.paid) : "-"}</span>
          </>}>
            <button type="button" disabled={!link} className={`${btn} border border-white/15 text-fg`} onClick={() => void navigator.clipboard?.writeText(link).then(() => toast({ kind: "ok", text: "Referral link copied." }))} data-rewards-copy>Copy referral link</button>
          </Card>

          <Card testid="dividends" title="Holder rewards" value={rew.data ? (rew.data.rows.length ? (rew.data.usd > 0 ? fmtUsd(rew.data.usd) : rew.data.rows.map((r) => `${fmtUnits(r.claimable, r.quote.decimals, 4)} ${r.quote.symbol}`).join(" + ")) : "-") : rew.error ? "-" : "…"} sub={
            rew.data?.rows.length ? `From ${rew.data.rows.length} STARKPad launch${rew.data.rows.length === 1 ? "" : "es"} you hold. Claiming pays this wallet.` : "Your share of the fees of STARKPad launches you hold. Nothing to claim right now."
          }>
            {rew.data?.rows.length ? <button type="button" disabled={busy || !conn} onClick={() => void claim()} className={`${btn} bg-[#3ee08f] text-[#04210f]`} data-rewards-claim>{busy ? "Confirm in your wallet…" : "Claim"}</button> : null}
          </Card>

          <Card testid="points" title="Trading points" value={p ? int(p.weekPoints) : me.error ? "-" : "…"} sub={p?.excluded ? "This wallet is excluded from points (flagged cluster)." : <>
            <span className="block">This week{p?.rank ? ` · rank ${p.rank}` : ""} · season {p ? `${p.season}: ${int(p.seasonPoints)}` : "-"}</span>
            <span className="block">Today {p ? `${int(p.todayPoints)} / ${int(p.dayCap)}` : "-"} (daily cap)</span>
            <span className="block">1 point per $0.01 of STARKPad fee on landed trades. Round trips within 10 minutes earn nothing. Points have no promised value.</span>
          </>}>
            <Link href="/starknet" className={`${btn} border border-white/15 text-fg`}>Trade to earn points</Link>
          </Card>
        </div>
      )}

      <section className="glass space-y-2 p-4" data-points-board>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-base font-semibold">Points leaderboard · this week</h2>
          <span className="text-[11px] text-mut">Season {board.data?.season ?? "-"} · top 100</span>
        </div>
        {!board.data ? <p className="text-sm text-mut" role="status">{board.error ? "-" : "Reading…"}</p> : !board.data.board.length ? <p className="text-sm text-mut">No points yet this week.</p> : (
          <ol className="max-h-[420px] divide-y divide-white/[0.05] overflow-y-auto text-[13px]">
            {board.data.board.map((r) => {
              const mine = !!address && BigInt(r.wallet) === BigInt(address);
              return (
                <li key={r.wallet} className={`flex items-center gap-2 py-1.5 ${mine ? "text-[#F2C94C]" : ""}`}>
                  <span className="num w-8 shrink-0 text-mut">{r.rank}</span>
                  <a href={voyager("contract", r.wallet)} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate font-mono text-[12px] hover:underline">{shortAddr(r.wallet)}{mine ? " (you)" : ""}</a>
                  <span className="num shrink-0 font-semibold">{int(r.points)}</span>
                </li>
              );
            })}
          </ol>
        )}
        <p className="text-[10.5px] text-mut">Weeks start Monday 00:00 UTC. Counted from each trade&apos;s receipt, weighted by fee paid, capped per day. STARKPad decides any use of points later; nothing is promised.</p>
      </section>
    </div>
  );
}
