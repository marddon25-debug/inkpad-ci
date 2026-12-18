"use client";
// /binary: Up / Down markets. Pooled rounds: winners split the pool minus a fixed fee, the
// platform never takes the other side. Mobile first: one column, nothing scrolls sideways.
// Dark unless NEXT_PUBLIC_BINARY_MARKETS=1 (the page 404s first).
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { DASH, fmtBps, fmtPrice, fmtWei } from "@/lib/format";
import { BINARY_CATALOG, BINARY_TERMS_TEXT, scheduleOf, type BinaryMarketInfo } from "@/lib/binary/config";
import { isOpen, nextOpen, parseSchedule } from "@/lib/binary/hours";
import { STATUS, claimableOf, countdown, durationLabel, estimateIfWins, impliedPayout, multipleOf, oraclePrice, parseAmount, roundPhase, sideMultiple, ticketProblem, type Phase, type PositionLike } from "@/lib/binary/math";
import { useBinary, type ChainRound } from "./useBinary";
import { MarketLogo } from "./MarketLogo";

const ZERO_HASH = `0x${"0".repeat(64)}`;
const x = (n: number | null) => (n == null ? DASH : `${n.toFixed(2)}x`);

/** Chain time in seconds, ticking. 0 until mounted, so the server render and the first client render agree. */
function useNow(offset: number) {
  const [t, setT] = useState(0);
  useEffect(() => {
    const tick = () => setT(Math.floor(Date.now() / 1000) + offset);
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [offset]);
  return t;
}

const PHASE_LABEL: Record<Phase, string> = {
  betting: "Open",
  closed: "Bets closed",
  "awaiting-strike": "Waiting for the start price",
  live: "Running",
  settling: "Settling",
  overdue: "Not settled in time",
  up: "Up won",
  down: "Down won",
  refunded: "Refunded",
};

function RiskNotice() {
  return (
    <div className="rounded-xl border border-warn/30 bg-warn/[0.06] px-3.5 py-3 text-[13px] leading-relaxed text-fg" role="note">
      <p className="font-semibold text-warn">Each bet is all or nothing</p>
      <p className="mt-1 text-mut">
        Each position is all or nothing. A stake cannot be withdrawn once placed. The payout shown is an estimate that moves until bets close. There is no leverage. Stake only money you can afford to lose.
      </p>
    </div>
  );
}

function PoolBar({ up, down }: { up: bigint; down: bigint }) {
  const total = up + down;
  const pct = total === 0n ? 50 : Number((up * 1000n) / total) / 10;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-down/50" aria-hidden>
      <div className={clsx("h-full bg-up", total === 0n && "opacity-30")} style={{ width: `${pct}%` }} />
    </div>
  );
}

function RoundCard({ r, now, decimals, symbol, pos, selected, canBet, onPick }: { r: ChainRound; now: number; decimals: number; symbol: string; pos: PositionLike | undefined; selected: boolean | null; canBet: boolean; onPick: (up: boolean) => void }) {
  const phase = roundPhase(r, now);
  const betting = phase === "betting";
  const target = betting ? Number(r.betCloseTime) : Number(r.expiry);
  const strike = oraclePrice(r.strikePrice, r.priceExpo, r.strikePublishTime);
  const settle = oraclePrice(r.settlePrice, r.priceExpo, r.settlePublishTime);
  const mine = pos ? pos.up + pos.down : 0n;
  return (
    <div className={clsx("card p-3.5", selected !== null && "ring-1 ring-white/20")}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-white">{durationLabel(Number(r.expiry) - Number(r.strikeTime))} round</span>
        <span className={clsx("chip", betting ? "chip-ok" : "chip-mut")}>{PHASE_LABEL[phase]}</span>
      </div>
      <div className="mt-2 flex items-baseline justify-between gap-2 text-[12px] text-mut">
        <span>{betting ? "Bets close in" : phase === "live" || phase === "awaiting-strike" || phase === "closed" ? "Ends in" : "Ended"}</span>
        <span className="font-mono text-[15px] font-semibold tabular-nums text-white">{phase === "betting" || phase === "live" || phase === "awaiting-strike" || phase === "closed" ? countdown(target - now) : DASH}</span>
      </div>
      <div className="mt-2.5">
        <PoolBar up={r.upPool} down={r.downPool} />
        <div className="mt-1.5 grid grid-cols-2 gap-2 text-[12px]">
          <div className="min-w-0">
            <p className="font-semibold text-up">Up {x(sideMultiple(r.upPool, r.downPool, r.feeBps, true))}</p>
            <p className="truncate font-mono text-mut">{fmtWei(r.upPool, decimals, symbol)}</p>
          </div>
          <div className="min-w-0 text-right">
            <p className="font-semibold text-down">Down {x(sideMultiple(r.upPool, r.downPool, r.feeBps, false))}</p>
            <p className="truncate font-mono text-mut">{fmtWei(r.downPool, decimals, symbol)}</p>
          </div>
        </div>
      </div>
      <dl className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-white/[0.06] pt-2.5 text-[12px]">
        <dt className="text-mut">Start price</dt>
        <dd className="text-right font-mono text-fg">{strike == null ? DASH : fmtPrice(strike)}</dd>
        {settle != null && (
          <>
            <dt className="text-mut">End price</dt>
            <dd className="text-right font-mono text-fg">{fmtPrice(settle)}</dd>
          </>
        )}
        <dt className="text-mut">Fee</dt>
        <dd className="text-right font-mono text-fg">{fmtBps(r.feeBps)} of the pool</dd>
        {mine > 0n && (
          <>
            <dt className="text-mut">Your stake</dt>
            <dd className="text-right font-mono text-fg">{fmtWei(mine, decimals, symbol)}</dd>
          </>
        )}
      </dl>
      {betting && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" disabled={!canBet} onClick={() => onPick(true)} className={clsx("btn border border-up/40 bg-up/10 text-up hover:bg-up/20", selected === true && "bg-up/25")}>Up</button>
          <button type="button" disabled={!canBet} onClick={() => onPick(false)} className={clsx("btn border border-down/40 bg-down/10 text-down hover:bg-down/20", selected === false && "bg-down/25")}>Down</button>
        </div>
      )}
    </div>
  );
}

export function BinaryMarkets() {
  const { dep, user, state, me, geo, busy, notice, actions, termsLocalHash } = useBinary();
  const now = useNow(state.clockOffset);
  const [marketKey, setMarketKey] = useState<string>("BTC");
  const [pick, setPick] = useState<{ roundId: number; up: boolean } | null>(null);
  const [amountText, setAmountText] = useState("");
  const [showTerms, setShowTerms] = useState(false);
  const [readTerms, setReadTerms] = useState(false);

  const decimals = dep?.stake.decimals ?? 6;
  const symbol = dep?.stake.symbol ?? "USDC";
  const schedules = useMemo(() => new Map(BINARY_CATALOG.map((m) => [m.key, parseSchedule(scheduleOf(m))])), []);
  const chainMarket = (m: BinaryMarketInfo) => state.markets.find((c) => c.info?.key === m.key) ?? null;
  const market = BINARY_CATALOG.find((m) => m.key === marketKey) ?? BINARY_CATALOG[0];
  const cm = chainMarket(market);
  const ready = now > 0;
  const marketOpen = ready && isOpen(schedules.get(market.key)!, now);

  const rounds = useMemo(() => (cm ? state.rounds.filter((r) => r.marketId === cm.id) : []), [state.rounds, cm]);
  const openRounds = rounds.filter((r) => roundPhase(r, now) === "betting").sort((a, b) => Number(a.betCloseTime) - Number(b.betCloseTime));
  const running = rounds.filter((r) => ["closed", "awaiting-strike", "live", "settling", "overdue"].includes(roundPhase(r, now)) && (r.upPool > 0n || r.downPool > 0n));

  // the ticket follows its round: once bets close it goes away
  const picked = pick ? state.rounds.find((r) => r.id === pick.roundId) ?? null : null;
  useEffect(() => {
    if (pick && (!picked || roundPhase(picked, now) !== "betting")) setPick(null);
  }, [pick, picked, now]);

  const termsOnChain = state.termsHash;
  const termsMismatch = termsOnChain != null && termsOnChain !== ZERO_HASH && termsOnChain.toLowerCase() !== termsLocalHash.toLowerCase();
  const regionBlocked = geo ? !geo.allowed : false;
  const walletBlocked = me.gateAllowed === false;
  const canOffer = !!dep && state.loaded && !state.betsPaused && !regionBlocked && !termsMismatch;

  const amount = parseAmount(amountText, decimals);
  const myPos = picked ? me.positions.get(picked.id) ?? null : null;
  const problem = picked && amount ? ticketProblem(picked, myPos, amount, me.balance, now) : null;
  const payout = picked && amount ? impliedPayout(picked.upPool, picked.downPool, picked.feeBps, pick!.up, amount) : null;
  const otherSideEmpty = picked ? (pick!.up ? picked.downPool : picked.upPool) === 0n : false;
  const needApprove = amount != null && me.allowance != null && me.allowance < amount;
  const PROBLEM: Record<string, string> = {
    closed: "Bets are closed for this round.",
    "below-min": picked ? `Minimum stake is ${fmtWei(picked.minBet, decimals, symbol)}.` : "",
    "above-wallet-limit": picked ? `Limit per wallet in this round is ${fmtWei(picked.maxWalletStake, decimals, symbol)}.` : "",
    "above-pool-limit": "This round's pool is full.",
    balance: `Not enough ${symbol}.`,
  };

  const positions = useMemo(() => {
    const rows: { r: ChainRound; p: PositionLike; info: BinaryMarketInfo | null }[] = [];
    for (const r of state.rounds) {
      const p = me.positions.get(r.id);
      if (p && (p.up > 0n || p.down > 0n)) rows.push({ r, p, info: state.markets.find((m) => m.id === r.marketId)?.info ?? null });
    }
    return rows;
  }, [state.rounds, state.markets, me.positions]);
  const openPositions = positions.filter(({ r }) => r.status === STATUS.Open);
  const settled = positions.filter(({ r }) => r.status !== STATUS.Open);
  const claimIds = settled.filter(({ r, p }) => claimableOf(r, p) > 0n).map(({ r }) => r.id);
  const claimTotal = settled.reduce((s, { r, p }) => s + claimableOf(r, p), 0n);

  const place = async () => {
    if (!picked || !amount || !pick) return;
    if (needApprove && !(await actions.approve(amount))) return;
    if (await actions.bet(picked.id, pick.up, amount)) setAmountText("");
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 overflow-x-hidden px-3 py-4 sm:px-4">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="page-title">Up / Down markets</h1>
          {dep?.testnet && <span className="chip chip-mut">Testnet: {dep.label}</span>}
        </div>
        <p className="text-[13px] text-mut">
          Pick Up or Down before bets close. Winners split the whole pool, minus a fixed fee of {state.feeBps == null ? DASH : fmtBps(state.feeBps)} (hard limit {state.maxFeeBps == null ? DASH : fmtBps(state.maxFeeBps)}). The platform never takes the other side.
        </p>
      </header>

      <RiskNotice />

      {!dep && <p className="card p-4 text-[13px] text-mut">Markets are not live yet. Nothing can be traded from this page.</p>}
      {dep && state.error && !state.loaded && <p className="card p-4 text-[13px] text-danger">Could not read the chain. Retrying.</p>}
      {regionBlocked && (
        <p className="card p-4 text-[13px] text-fg" role="alert">
          Up / Down markets are not available in your region. You can still claim anything a settled round owes you below.
        </p>
      )}
      {termsMismatch && <p className="card p-4 text-[13px] text-fg" role="alert">The terms are being updated. New positions are paused; claims work as normal.</p>}
      {state.betsPaused && <p className="card p-4 text-[13px] text-fg" role="alert">New positions are paused. Open rounds settle and pay out as normal.</p>}

      <section aria-label="Markets" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {BINARY_CATALOG.map((m) => {
          const sched = schedules.get(m.key)!;
          const open = ready && isOpen(sched, now);
          const listed = !dep || !state.loaded || !!chainMarket(m)?.active;
          const next = open ? null : nextOpen(sched, now);
          return (
            <button
              key={m.key}
              type="button"
              aria-pressed={m.key === market.key}
              onClick={() => { setMarketKey(m.key); setPick(null); }}
              className={clsx("card flex min-w-0 items-center gap-2.5 p-2.5 text-left transition", m.key === market.key ? "ring-1 ring-white/25" : "opacity-85 hover:opacity-100")}
            >
              <MarketLogo market={m} size={32} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold text-white">{m.name}</span>
                <span className={clsx("block truncate text-[11px]", open && listed ? "text-up" : "text-mut")}>
                  {!ready ? DASH : !listed ? "Not listed" : open ? "Open" : next ? `Closed, opens ${new Date(next * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "Closed"}
                </span>
              </span>
            </button>
          );
        })}
      </section>

      <section aria-label={`${market.name} rounds`} className="space-y-3">
        <div className="flex items-center gap-2.5">
          <MarketLogo market={market} size={28} />
          <h2 className="text-[15px] font-semibold text-white">{market.name}</h2>
          {ready && <span className={clsx("chip", marketOpen ? "chip-ok" : "chip-mut")}>{marketOpen ? "Market open" : "Market closed"}</span>}
        </div>
        {dep && state.loaded && ready && openRounds.length === 0 && (
          <p className="card p-4 text-[13px] text-mut">
            {!cm?.active ? "This market is not listed yet." : state.paused ? "New rounds are paused." : marketOpen ? "No round is open for bets right now. The next one opens shortly." : "No rounds while the underlying market is closed. Rounds never run across the close."}
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {openRounds.map((r) => (
            <RoundCard key={r.id} r={r} now={now} decimals={decimals} symbol={symbol} pos={me.positions.get(r.id)} selected={pick?.roundId === r.id ? pick.up : null} canBet={canOffer} onPick={(up) => setPick({ roundId: r.id, up })} />
          ))}
        </div>

        {picked && pick && (
          <div className="card space-y-3 p-4" aria-label="Ticket">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14px] font-semibold text-white">
                {market.name}: <span className={pick.up ? "text-up" : "text-down"}>{pick.up ? "Up" : "Down"}</span>, {durationLabel(Number(picked.expiry) - Number(picked.strikeTime))}
              </h3>
              <span className="font-mono text-[13px] tabular-nums text-mut">closes in {countdown(Number(picked.betCloseTime) - now)}</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setPick({ ...pick, up: true })} className={clsx("btn border", pick.up ? "border-up/50 bg-up/20 text-up" : "border-white/10 text-mut")}>Up</button>
              <button type="button" onClick={() => setPick({ ...pick, up: false })} className={clsx("btn border", !pick.up ? "border-down/50 bg-down/20 text-down" : "border-white/10 text-mut")}>Down</button>
            </div>
            <label className="block">
              <span className="mb-1 flex items-center justify-between gap-2 text-[12px] text-mut">
                <span>Stake ({symbol})</span>
                <span className="truncate">Balance: {user ? fmtWei(me.balance, decimals, symbol) : DASH}</span>
              </span>
              <input className="input font-mono" inputMode="decimal" autoComplete="off" placeholder="0.00" value={amountText} onChange={(e) => setAmountText(e.target.value)} aria-invalid={!!problem} />
            </label>
            <div className="flex flex-wrap gap-1.5">
              {[5, 10, 25, 100].map((v) => (
                <button key={v} type="button" className="btn btn-ghost btn-sm" onClick={() => setAmountText(String(v))}>{v}</button>
              ))}
            </div>
            <dl className="space-y-1 text-[13px]">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-mut">If {pick.up ? "Up" : "Down"} wins you receive about</dt>
                <dd className="font-mono font-semibold text-white">{payout == null || otherSideEmpty ? DASH : `${fmtWei(payout, decimals, symbol)} (${x(multipleOf(payout, amount!))})`}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-mut">If {pick.up ? "Down" : "Up"} wins you receive</dt>
                <dd className="font-mono text-fg">{fmtWei(0n, decimals, symbol)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-mut">Fee (fixed for this round)</dt>
                <dd className="font-mono text-fg">{fmtBps(picked.feeBps)} of the pool</dd>
              </div>
            </dl>
            <p className="text-[12px] leading-relaxed text-mut">
              {otherSideEmpty
                ? "Nobody is on the other side yet. If it stays empty when bets close, the round is refunded in full."
                : "The estimate includes your stake and assumes no later bets. Later bets on your side lower it; later bets on the other side raise it."}{" "}
              Equal start and end prices, or no valid oracle price in time, also refund every stake with no fee.
            </p>
            {problem && <p className="text-[13px] text-danger" role="alert">{PROBLEM[problem]}</p>}
            {walletBlocked && <p className="text-[13px] text-danger" role="alert">This wallet is not allowed to open new positions.</p>}
            {!user ? (
              <button type="button" className="btn btn-primary btn-lg w-full" onClick={actions.connect}>Connect wallet</button>
            ) : me.termsAccepted === false ? (
              <button type="button" className="btn btn-primary btn-lg w-full" onClick={() => setShowTerms(true)} disabled={!!busy}>Read and accept the terms</button>
            ) : (
              <button type="button" className="btn btn-primary btn-lg w-full" onClick={place} disabled={!canOffer || !!busy || !amount || !!problem || walletBlocked || me.termsAccepted !== true}>
                {busy || (needApprove ? `Approve ${symbol} and place ${pick.up ? "Up" : "Down"}` : `Place ${pick.up ? "Up" : "Down"}`)}
              </button>
            )}
          </div>
        )}

        {running.length > 0 && (
          <>
            <h3 className="pt-1 text-[13px] font-semibold text-mut">In progress</h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {running.map((r) => (
                <div key={r.id} className="space-y-2">
                  <RoundCard r={r} now={now} decimals={decimals} symbol={symbol} pos={me.positions.get(r.id)} selected={null} canBet={false} onPick={() => {}} />
                  {roundPhase(r, now) === "overdue" && user && (
                    <button type="button" className="btn btn-ghost btn-sm w-full" disabled={!!busy} onClick={() => actions.cancel(r.id)}>Refund this round</button>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      {notice && (
        <p className={clsx("card flex flex-wrap items-center justify-between gap-2 p-3 text-[13px]", notice.kind === "ok" ? "text-up" : "text-danger")} role="status">
          <span className="min-w-0 break-words">
            {notice.text}{" "}
            {notice.hash && dep?.explorer && <a className="underline decoration-dotted underline-offset-2" href={`${dep.explorer}/tx/${notice.hash}`} target="_blank" rel="noreferrer">View transaction</a>}
          </span>
          <button type="button" className="text-mut hover:text-white" onClick={actions.dismiss}>Dismiss</button>
        </p>
      )}
      {busy && <p className="text-[13px] text-mut" role="status">{busy}. It will show below once it is confirmed on chain.</p>}

      <section aria-label="Your positions" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-white">Your positions</h2>
          {claimIds.length > 0 && (
            <button type="button" className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => actions.claim(claimIds)}>Claim {fmtWei(claimTotal, decimals, symbol)}</button>
          )}
        </div>
        {!user ? (
          <p className="card p-4 text-[13px] text-mut">Connect a wallet to see your positions.</p>
        ) : positions.length === 0 ? (
          <p className="card p-4 text-[13px] text-mut">No positions in the latest rounds.</p>
        ) : (
          <ul className="space-y-2">
            {[...openPositions, ...settled].map(({ r, p, info }) => {
              const phase = roundPhase(r, now);
              const open = r.status === STATUS.Open;
              const est = estimateIfWins(r, p);
              const owed = claimableOf(r, p);
              const won = (r.status === STATUS.Up && p.up > 0n) || (r.status === STATUS.Down && p.down > 0n);
              return (
                <li key={r.id} className="card flex flex-wrap items-center gap-x-3 gap-y-1.5 p-3 text-[13px]">
                  {info && <MarketLogo market={info} size={24} />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold text-white">
                      {info?.name ?? DASH} {durationLabel(Number(r.expiry) - Number(r.strikeTime))}
                    </span>
                    <span className="block truncate text-[12px] text-mut">
                      {p.up > 0n && <span className="text-up">Up {fmtWei(p.up, decimals, symbol)}</span>}
                      {p.up > 0n && p.down > 0n && " / "}
                      {p.down > 0n && <span className="text-down">Down {fmtWei(p.down, decimals, symbol)}</span>}
                    </span>
                  </span>
                  <span className="text-right">
                    <span className="block font-mono text-fg">
                      {open
                        ? `est. ${fmtWei(est.up > est.down ? est.up : est.down, decimals, symbol)}`
                        : r.status === STATUS.Refunded
                          ? `refund ${fmtWei(p.up + p.down, decimals, symbol)}`
                          : won
                            ? `won ${fmtWei(claimableOf(r, { ...p, claimed: false }), decimals, symbol)}`
                            : `lost ${fmtWei(p.up + p.down, decimals, symbol)}`}
                    </span>
                    <span className="block text-[12px] text-mut">
                      {open ? (phase === "betting" ? `closes in ${countdown(Number(r.betCloseTime) - now)}` : PHASE_LABEL[phase]) : p.claimed ? "Claimed" : owed > 0n ? "Ready to claim" : PHASE_LABEL[phase]}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-label="How it works" className="card space-y-2 p-4 text-[13px] leading-relaxed text-mut">
        <h2 className="text-[14px] font-semibold text-white">How a round settles</h2>
        <p>The start price is the first oracle price at or after the start time, which is a fixed buffer after bets close. The end price is the first oracle price at or after the end time. Nobody, including the platform, can choose either price. Up wins when the end price is higher, Down when it is lower.</p>
        <p>Every stake is refunded in full with no fee when one side is empty, when the two prices are equal, or when no valid price (fresh, with a tight confidence interval) arrives in time. Index and stock rounds only exist while the US market is open and never run across the close.</p>
        <p>The fee and the limits of a round are fixed when it opens and cannot be changed afterwards. Payouts round down by less than one base unit.</p>
      </section>

      {showTerms && (
        <div className="fixed inset-0 z-[100] flex items-end justify-center sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="Terms">
          <button type="button" tabIndex={-1} aria-label="Close" className="absolute inset-0 bg-black/75" onClick={() => setShowTerms(false)} />
          <div className="relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-[22px] border border-white/[0.08] bg-[rgb(var(--surface-strong-rgb))] sm:w-[520px] sm:rounded-[22px]">
            <h2 className="border-b border-white/[0.06] px-5 py-3.5 text-[15px] font-semibold text-white">Terms</h2>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
              <p className="whitespace-pre-line text-[13px] leading-relaxed text-fg">{BINARY_TERMS_TEXT}</p>
              <label className="flex cursor-pointer items-start gap-2.5 text-[13px] text-fg">
                <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0" checked={readTerms} onChange={(e) => setReadTerms(e.target.checked)} />
                <span>I have read and agree to these terms, and I confirm each statement is true for me.</span>
              </label>
              <p className="text-[12px] text-mut">Accepting records the hash of this exact text for your wallet on chain. It moves no money.</p>
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-white/[0.06] px-5 py-3.5">
              <button type="button" className="btn btn-ghost" onClick={() => setShowTerms(false)}>Not now</button>
              <button type="button" className="btn btn-primary" disabled={!readTerms || !!busy} onClick={async () => { if (await actions.acceptTerms()) setShowTerms(false); }}>{busy || "Accept"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
