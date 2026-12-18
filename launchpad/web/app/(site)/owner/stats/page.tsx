"use client";
// Owner only: STARKPad's numbers on one page. Visitors, pages, referring sites, countries, connected wallets, wallets and traders (1, 7, 30 days), volume, trade count, fees per
// product and per day, top tokens, new launches, referral payouts and stock orders, from GET /api/owner/stats
// (lib/server/ownerStats.ts: stored data only, one answer kept 10 minutes, never a chain scan).
//
// Gate: the same as the other Starknet owner cards. The page offers the read only to the platform account
// (v2.json platformRecipient) and the server answers only to that account's own signature (one per session, an
// off-chain message: no transaction, nothing sent). ONE request per press: this page never polls.
import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { walletError } from "@/lib/client/walletError";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { ArrowLeft, Refresh } from "@/components/icons";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { DASH, fmtAmount, fmtDate, fmtInt, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from "@/lib/format";
import { WINDOWS, type OwnerStats, type TokenAmount } from "@/lib/ownerStats";

const WIN_LABEL: Record<number, string> = { 1: "24 h", 7: "7 days", 30: "30 days" };
const dayLabel = (day: number) => new Date(day * 86_400_000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const countryName = (c: string) => {
  if (c === "unknown") return DASH;
  if (c === "T1") return "Tor";
  try { return new Intl.DisplayNames(["en"], { type: "region" }).of(c) ?? c; } catch { return c; }
};
const int = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? fmtInt(Math.round(n)) : DASH);
const usd = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? (n >= 100_000 ? fmtUsdCompact(n) : fmtUsd(n)) : DASH);
const amt = (n: number | null | undefined, sym: string) => (typeof n === "number" && Number.isFinite(n) ? fmtAmount(n, sym) : DASH);
const tokenAmounts = (rows: TokenAmount[] | undefined) =>
  !rows ? DASH : !rows.length ? "0" : rows.map((r) => (r.symbol ? amt(r.amount, r.symbol) : `${shortAddr(r.token)} (unknown token)`)).join(" + ");

function Card({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="glass space-y-3 p-4">
      <div>
        <h2 className="font-display text-[15px] font-bold">{title}</h2>
        {note && <p className="mt-0.5 text-[12px] leading-snug text-mut">{note}</p>}
      </div>
      {children}
    </section>
  );
}
function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="tile min-w-0">
      <div className="label truncate">{label}</div>
      <div className="num mt-0.5 truncate text-[17px] font-semibold text-fg">{value}</div>
      {sub && <div className="num truncate text-[11px] text-mut">{sub}</div>}
    </div>
  );
}
/** A small table that scrolls sideways on a phone instead of squeezing its figures. */
function Table({ head, rows, empty }: { head: string[]; rows: ReactNode[][]; empty: string }) {
  if (!rows.length) return <p className="text-[12px] text-mut">{empty}</p>;
  return (
    <div className="-mx-1 overflow-x-auto">
      <table className="w-full min-w-[420px] border-separate border-spacing-0 text-[12px]">
        <thead>
          <tr>{head.map((h, i) => <th key={h} className={`label whitespace-nowrap px-1 pb-1.5 font-medium ${i ? "text-right" : "text-left"}`}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{r.map((c, j) => <td key={j} className={`num whitespace-nowrap border-t border-white/[0.05] px-1 py-1.5 ${j ? "text-right" : "text-left"}`}>{c}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
const TokenLink = ({ token, label }: { token: string; label: string }) => (
  <Link prefetch={false} href={`/terminal/${token}?chain=starknet`} className="font-semibold text-fg hover:underline">{label}</Link>
);

export default function OwnerStatsPage() {
  const { conn, address } = useStarknetWallet();
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  const [data, setData] = useState<OwnerStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    if (!conn || !address || busy) return;
    setBusy(true);
    setErr("");
    try {
      const header = await ensureSnAuth(conn, address);
      const r = await fetch(withBase("/api/owner/stats"), { cache: "no-store", headers: { "x-sn-cond-auth": header } });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) throw new Error(j?.error || `request failed (${r.status})`);
      setData(j as OwnerStats);
    } catch (e) {
      const m = walletError(e);
      setErr(/reject|denied|cancel|abort/i.test(m) ? "Cancelled. Nothing was signed." : m);
    } finally {
      setBusy(false);
    }
  }, [conn, address, busy]);

  const t = data?.trades ?? null, p = data?.points ?? null, ref = data?.referrals ?? null, l = data?.launches ?? null, s = data?.stocks ?? null, v = data?.visits ?? null;
  const stockDay = new Map((s?.days ?? []).map((d) => [d.day, d]));
  const dayKeys = [...new Set([...(t?.days ?? []).map((d) => d.day), ...stockDay.keys()])].sort((a, b) => b - a).slice(0, 30);
  const tDay = new Map((t?.days ?? []).map((d) => [d.day, d]));

  return (
    <main className="mx-auto max-w-3xl space-y-3 px-3 py-6 sm:px-4">
      <Link href="/owner" className="inline-flex items-center gap-1.5 text-[12px] text-mut hover:text-fg"><ArrowLeft className="h-3.5 w-3.5" /> Owner</Link>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="font-display text-xl font-bold">STARKPad numbers</h1>
          <p className="text-[12px] text-mut">Owner only. Read from what the site already stores. Nothing here signs a transaction or sends anything.</p>
        </div>
        <StarknetConnect compact />
      </div>

      {!address ? (
        <p className="glass p-4 text-[13px] text-mut">Connect the platform Starknet account to see the numbers.</p>
      ) : !isOwner ? (
        <p className="glass p-4 text-[13px] text-mut">This page is for the platform account only.</p>
      ) : (
        <div className="glass flex flex-wrap items-center justify-between gap-2 p-3">
          <p className="min-w-0 text-[12px] text-mut">
            {data ? `Computed ${timeAgo(data.at / 1000)}. One answer is kept ${Math.round(data.ttlMs / 60_000)} minutes, so a refresh inside that time shows the same figures.` : "The first load asks your wallet for one signature (a message, not a transaction)."}
          </p>
          <button type="button" disabled={busy} onClick={() => void load()} className="btn-primary inline-flex min-h-[40px] items-center gap-1.5 px-4 text-[13px] font-bold disabled:opacity-50">
            <Refresh className="h-3.5 w-3.5" /> {busy ? "Reading..." : data ? "Refresh" : "Load numbers"}
          </button>
        </div>
      )}
      {err && <p className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">{err}</p>}

      {isOwner && data && (
        <>
          <Card title="Visitors" note={<>Counted by the site itself: no third party, no cookies, no IP addresses kept. {v ? `Counting since ${dayLabel(v.since)} (UTC days).` : "Nothing counted yet."} Crawlers that name themselves are left out.</>}>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <Tile label="Visitors today" value={int(v?.visitorsToday)} sub={`yesterday ${int(v?.visitorsYesterday)}`} />
              <Tile label="Visitors this week" value={int(v?.visitorsWeek)} sub={`last week ${int(v?.visitorsLastWeek)}`} />
              <Tile label="Came back" value={int(v?.returningWeek)} sub="2+ days this week" />
              <Tile label="Views today" value={int(v?.views[1])} sub="page views" />
              <Tile label="Views, 7 days" value={int(v?.views[7])} sub="page views" />
              <Tile label="Views, 30 days" value={int(v?.views[30])} sub="page views" />
            </div>
            <Table head={["Top pages, 7 days", "Views"]} empty="-" rows={(v?.pages ?? []).map((r) => [<span key="p" className="inline-block max-w-[260px] truncate align-bottom sm:max-w-[460px]">{r.name}</span>, int(r.n)])} />
            <Table head={["Referring sites, 7 days", "Arrivals"]} empty={v ? "No arrivals from another site in the last 7 days." : "-"} rows={(v?.referrers ?? []).map((r) => [r.name, int(r.n)])} />
            <Table head={["Countries, 7 days", "Daily visitors"]} empty="-" rows={(v?.countries ?? []).map((r) => [countryName(r.name), int(r.n)])} />
            <p className="text-[11px] text-mut">Weeks start Monday (UTC). Visitor codes are deleted each week, so unique visitors over 30 days are not known.</p>
          </Card>

          <Card title="Users" note="Wallets connected on the site, as browsers report them. New means first seen since counting began.">
            <Table
              head={["Window", "Connected", "New", "Returning"]}
              empty="-"
              rows={WINDOWS.map((d) => { const a = v?.wallets.active[d], f = v?.wallets.fresh[d]; return [d === 1 ? "Today" : WIN_LABEL[d], int(a), int(f), a === undefined || f === undefined ? DASH : int(a - f)]; })}
            />
            <p className="text-[11px] text-mut">{int(v?.wallets.total)} wallets seen in all. Wallets that traded are in the two cards below.</p>
            <Table
              head={["Day", "Visitors", "Views", "Wallets", "New wallets"]}
              empty="-"
              rows={(v?.days ?? []).map((r) => [dayLabel(r.day), int(r.visitors), int(r.views), int(r.wallets), int(r.newWallets)])}
            />
          </Card>

          <Card title="Traders through STARKPad" note="Wallets whose trades paid a STARKPad fee, counted from each trade's own receipt (the points ledger). Round trips and flagged wallets are left out.">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <Tile label="Today (UTC)" value={int(p?.walletsToday)} sub="wallets" />
              <Tile label="This week" value={int(p?.walletsWeek)} sub="wallets, since Monday" />
              <Tile label={p ? `Season ${p.season}` : "Season"} value={int(p?.wallets)} sub={p?.seasonStart ? `since ${fmtDate(p.seasonStart)}` : "wallets"} />
              <Tile label="Trades" value={int(p?.trades)} sub="this season" />
              <Tile label="Fees this week" value={usd(p?.feesWeekUsd)} sub="paid to STARKPad" />
              <Tile label="Fees this season" value={p ? `${usd(p.feesSeasonFloorUsd)}+` : DASH} sub="at least (daily cap)" />
            </div>
          </Card>

          <Card title="Active wallets, trades and volume" note="Every on-chain trade of the Starknet tokens the site follows, whichever app sent it (the trade index). The STARKPad row counts STARKPad launches and $STARKPAD only.">
            <Table
              head={["Window", "Wallets", "Trades", "Pool volume", "Curve trades", "Curve volume"]}
              empty="-"
              rows={t ? WINDOWS.map((d) => [WIN_LABEL[d], int(t.traders[d]), int(t.pool[d]?.trades), usd(t.pool[d]?.usd), int(t.curve[d]?.trades), amt(t.curve[d]?.strk, "STRK")]) : WINDOWS.map((d) => [WIN_LABEL[d], DASH, DASH, DASH, DASH, DASH])}
            />
            <Table
              head={["STARKPad only", "Wallets", "Pool trades", "Pool volume"]}
              empty="-"
              rows={WINDOWS.map((d) => [WIN_LABEL[d], int(t?.tradersOurs[d]), int(t?.poolOurs[d]?.trades), usd(t?.poolOurs[d]?.usd)])}
            />
            {t && <p className="text-[11px] text-mut">{int(t.streams.pool)} pool tapes and {int(t.streams.curve)} curve tapes read{t.partial ? ", partly (time budget reached)" : ""}.</p>}
          </Card>

          <Card title="Fees by product" note={<>Only what a store holds. Where each fee lands and how to collect it: the owner fee map (docs/owner-fee-map.md). Fees waiting in the lockers are on the <Link href="/owner" className="text-acc hover:underline">Owner page</Link>.</>}>
            <Table
              head={["Product", "24 h", "7 days", "30 days"]}
              empty="-"
              rows={[
                ["Curve trades (platform + creator)", amt(t?.curve[1]?.feesStrk, "STRK"), amt(t?.curve[7]?.feesStrk, "STRK"), amt(t?.curve[30]?.feesStrk, "STRK")],
                ["Stocks, Starknet buy fee", amt(s?.win[1]?.feeUsdc, "USDC"), amt(s?.win[7]?.feeUsdc, "USDC"), amt(s?.win[30]?.feeUsdc, "USDC")],
                ["Swaps, bundles, curve (reported trades)", DASH, p ? `${usd(p.feesWeekUsd)} this week` : DASH, DASH],
                ["Stocks, on-chain route fee", DASH, DASH, DASH],
                ["Bridge", DASH, DASH, DASH],
                ["Pool launches (lockers)", DASH, DASH, DASH],
                ["STARKPerps (beta)", DASH, DASH, DASH],
              ]}
            />
            <p className="text-[11px] text-mut">A dash means the site keeps no record of that fee: bridge, locker and stock-route fees are paid on chain and STARKPerps (beta) keeps its own books.</p>
          </Card>

          <Card title="Per day" note="UTC days, newest first. Wallets, pool and curve figures come from the trade index; the stock fee from stock orders whose payment landed.">
            <Table
              head={["Day", "Wallets", "Pool trades", "Pool volume", "Curve volume", "Curve fees", "Stock fee"]}
              empty="No trades stored in the last 30 days."
              rows={dayKeys.map((d) => {
                const a = tDay.get(d), b = stockDay.get(d);
                return [dayLabel(d), t ? int(a?.traders ?? 0) : DASH, t ? int(a?.trades ?? 0) : DASH, t ? usd(a?.usd ?? 0) : DASH, t ? amt(a?.curveStrk ?? 0, "STRK") : DASH, t ? amt(a?.curveFeesStrk ?? 0, "STRK") : DASH, s ? amt(b?.feeUsdc ?? 0, "USDC") : DASH];
              })}
            />
          </Card>

          <Card title="Top tokens by volume" note="Pool trades in the trade index, last 30 days.">
            <Table
              head={["Token", "24 h", "7 days", "30 days", "Trades"]}
              empty={t ? "No pool trades stored in the last 30 days." : "-"}
              rows={(t?.topPool ?? []).map((r) => [
                <span key="t" className="inline-flex items-center gap-1.5"><TokenLink token={r.token} label={r.symbol ? `$${r.symbol}` : shortAddr(r.token)} />{r.ours && <span className="chip-ok">STARKPad</span>}</span>,
                usd(r.usd1), usd(r.usd7), usd(r.usd30), int(r.trades),
              ])}
            />
            {!!t?.topCurve.length && (
              <Table
                head={["On the curve", "24 h", "7 days", "30 days", "Trades"]}
                empty="-"
                rows={t.topCurve.map((r) => [<TokenLink key="t" token={r.token} label={shortAddr(r.token)} />, amt(r.strk1, "STRK"), amt(r.strk7, "STRK"), amt(r.strk30, "STRK"), int(r.trades)])}
              />
            )}
            {!!p?.topFeeTokensWeek.length && (
              <Table
                head={["Fees paid to STARKPad this week", "USD"]}
                empty="-"
                rows={p.topFeeTokensWeek.map((r) => [<TokenLink key="t" token={r.token} label={shortAddr(r.token)} />, usd(r.usd)])}
              />
            )}
          </Card>

          <Card title="New launches" note="Pool launches in the site's launch index.">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {WINDOWS.map((d) => <Tile key={d} label={WIN_LABEL[d]} value={int(l?.new[d])} />)}
              <Tile label="All time" value={int(l?.total)} />
            </div>
            {!!l?.latest.length && (
              <Table head={["Latest", "Launched"]} empty="-" rows={l.latest.map((r) => [<TokenLink key="t" token={r.token} label={r.symbol ? `$${r.symbol}` : shortAddr(r.token)} />, fmtDate(r.createdAt, { time: true })])} />
            )}
          </Card>

          <Card title="Referral payouts" note={<>20% of the platform fee a referred trader pays. Pay what is owed from the <Link href="/owner" className="text-acc hover:underline">Owner page</Link> (Starknet referral payouts).</>}>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Tile label="Referrers" value={int(ref?.referrers)} />
              <Tile label="Owed now" value={int(ref?.referrersOwed)} sub="referrers" />
              <Tile label="Referred wallets" value={int(ref?.boundTraders)} />
              <Tile label="Credited trades" value={int(ref?.trades)} />
            </div>
            <dl className="space-y-1 text-[12px]">
              <div className="flex justify-between gap-3"><dt className="text-mut">Owed</dt><dd className="num text-right">{tokenAmounts(ref?.owed)}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-mut">Paid so far</dt><dd className="num text-right">{tokenAmounts(ref?.paid)}</dd></div>
            </dl>
          </Card>

          <Card title="Stock orders" note="Tokenized-stock orders the site holds (kept 60 days). A buy's money counts only once its payment landed on Starknet.">
            <Table
              head={["Window", "Orders", "Buys", "Sells", "Delivered", "Paid buys", "Buy volume", "Fee"]}
              empty="-"
              rows={WINDOWS.map((d) => { const w = s?.win[d]; return [WIN_LABEL[d], int(w?.orders), int(w?.buys), int(w?.sells), int(w?.delivered), int(w?.paidBuys), amt(w?.buyUsdc, "USDC"), amt(w?.feeUsdc, "USDC")]; })}
            />
            {!!s?.topTickers.length && <Table head={["Stock, 30 days", "Orders", "Buy volume"]} empty="-" rows={s.topTickers.map((r) => [r.ticker || DASH, int(r.orders), amt(r.buyUsdc, "USDC")])} />}
            {!!s?.latest.length && (
              <Table head={["Latest", "Side", "Amount", "State", "Made"]} empty="-" rows={s.latest.map((r) => [r.ticker || DASH, r.side === "buy" ? "Buy" : "Sell", amt(r.usdc, "USDC"), r.state || DASH, fmtDate(r.created, { time: true })])} />
            )}
          </Card>

          {!!data.notes.length && (
            <Card title="Not read">
              <ul className="list-disc space-y-1 pl-4 text-[12px] text-mut">{data.notes.map((n) => <li key={n}>{n}</li>)}</ul>
            </Card>
          )}
        </>
      )}
    </main>
  );
}
