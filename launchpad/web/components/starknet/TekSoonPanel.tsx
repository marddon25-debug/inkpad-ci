"use client";
// "TEK & Soon" (owner 2026-12-07), in Discover's second panel where "New launches" was: vetted projects plus upcoming
// ones. Everyone sees the header and a locked teaser (the count, blurred placeholder cards that carry no project data,
// the bar and a Buy $STARKPAD link). A wallet that connects and signs (the orders capability, address-bound, short
// expiry) and holds at least 0.25% of $STARKPAD gets the full cards from /api/starknet/tek; the gate is server-side and
// the list is never in the public answer or the HTML. Unknown values read "-".
import Link from "next/link";
import clsx from "clsx";
import { useEffect, useState } from "react";
import { T } from "@/lib/i18n/client";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { snKey } from "@/lib/starknet/conditions";
import { walletError } from "@/lib/client/walletError";
import { TokenAvatar } from "@/components/TokenAvatar";
import { VetBadges } from "./VetBadges";
import { Skeleton } from "@/components/ui";
import { STARKPAD_TOKEN } from "@/lib/starknet/starkpadToken";
import { bpsPct, type TekFull, type TekTeaser } from "@/lib/starknet/tek";
import { TEK_PAIR_NOTE } from "@/lib/starknet/marketGrid";

type Answer = { teaser: TekTeaser; access: "none" | "unsigned" | "below" | "holder" | "owner"; full?: TekFull; error?: string };
const BUY_HREF = `/terminal/${STARKPAD_TOKEN}?chain=starknet`;
const href = (token: string) => `/terminal/${token}?chain=starknet`;
const dash = (v: string | number | null | undefined) => (v === null || v === undefined || v === "" ? "-" : String(v));

export function TekSoonPanel() {
  const { conn, address } = useStarknetWallet();
  const pub = usePoll<Answer>(withBase("/api/starknet/tek"), { every: 300_000 });
  const [mine, setMine] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // another wallet (or none): forget the last wallet's answer
  useEffect(() => { setMine(null); setErr(""); }, [address]);

  async function enter() {
    if (!conn || !address || busy) return;
    setBusy(true); setErr("");
    try {
      const header = await ensureSnAuth(conn, address);
      const r = await fetch(withBase(`/api/starknet/tek?address=${address}`), { cache: "no-store", headers: { "x-sn-cond-auth": header } });
      const j = (await r.json().catch(() => null)) as Answer | null;
      if (r.status === 401) { try { sessionStorage.removeItem(`sn-cond-auth:${snKey(address)}`); } catch { /* */ } }
      if (!j?.teaser) throw new Error(`request failed (${r.status})`);
      setMine(j);
      if (j.error) setErr(j.error);
    } catch (e) {
      setErr(walletError(e));
    } finally {
      setBusy(false);
    }
  }

  const teaser = mine?.teaser ?? pub.data?.teaser ?? null;
  const full = mine?.full ?? null;
  const pct = teaser ? bpsPct(teaser.minBps) : "0.25%";
  const bar = teaser?.thresholdTokens ?? "2,500,000";

  return (
    <section aria-labelledby="dp-tek" className="w-[86vw] max-w-[420px] shrink-0 snap-start rounded-2xl border border-[#EC796B]/40 bg-gradient-to-b from-[#EC796B]/[0.06] to-white/[0.015] p-3 md:w-auto md:max-w-none" data-discover-panel="tek">
      <header className="mb-1.5 flex items-baseline gap-2">
        <h3 id="dp-tek" className="font-display text-[14px] font-semibold text-[#EC796B]"><T>STARKs Ecosystem</T></h3>
        <span className="hidden truncate text-[10.5px] text-mut sm:inline"><T>Projects reviewed by the STARKPad team, including upcoming ones</T></span>
        <span className="num ms-auto shrink-0 text-[11px] text-mut" data-tek-count>{teaser ? dash(teaser.count) : "…"}</span>
      </header>
      <p className="mb-1.5 text-[10.5px] text-mut" data-tek-pair>{TEK_PAIR_NOTE}</p>
      {full ? <TekList full={full} /> : (
        <div className="relative" data-tek-locked>
          {/* placeholders only: no project data is in this page until the server lets the wallet in */}
          <div aria-hidden className="pointer-events-none select-none space-y-1.5 blur-[3px]">
            {Array.from({ length: Math.max(3, Math.min(5, teaser?.count ?? 3)) }, (_, i) => (
              <div key={i} className="flex items-center gap-2 rounded-lg px-1 py-1.5">
                <span className="h-[26px] w-[26px] shrink-0 rounded-md bg-white/10" />
                <span className="flex-1 space-y-1"><span className="block h-2.5 w-24 rounded bg-white/15" /><span className="block h-2 w-40 rounded bg-white/[0.07]" /></span>
                <span className="h-2.5 w-10 rounded bg-white/10" />
              </div>
            ))}
          </div>
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-xl bg-[#08083a]/55 px-3 text-center">
            {!teaser && pub.error ? <p role="status" className="text-[12px] text-mut"><T>Couldn&apos;t read the list right now. Retrying.</T></p> : !teaser ? <Skeleton className="h-4 w-40 rounded" /> : (
              <p className="text-[12px] text-fg"><span className="num font-semibold">{dash(teaser.count)}</span> <span className="text-mut">vetted and upcoming projects</span></p>
            )}
            <p className="text-[12.5px] font-semibold text-fg" data-tek-bar>Hold {pct} of $STARKPAD ({bar}) to enter</p>
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              <Link prefetch={false} href={BUY_HREF} className="rounded-lg bg-[#EC796B] px-3 py-1.5 text-[12px] font-bold text-[#1a0b08] hover:brightness-110" data-tek-buy>Buy $STARKPAD</Link>
              {address && conn ? (
                <button type="button" disabled={busy} onClick={() => void enter()} className="rounded-lg border border-[#EC796B]/50 px-3 py-1.5 text-[12px] font-semibold text-[#EC796B] hover:bg-[#EC796B]/10 disabled:opacity-50">{busy ? "Checking…" : "Sign to enter"}</button>
              ) : <span className="text-[11px] text-mut"><T>Connect a Starknet wallet to enter</T></span>}
            </div>
            {err && <p role="alert" className="text-[11px] text-danger">{err}</p>}
          </div>
        </div>
      )}
    </section>
  );
}

function Links({ website, x, telegram }: { website: string; x: string; telegram: string }) {
  const ls = [["Site", website], ["X", x], ["Telegram", telegram]].filter(([, u]) => u);
  if (!ls.length) return <span className="text-mut">-</span>;
  return <>{ls.map(([k, u]) => <a key={k} href={u} target="_blank" rel="noopener noreferrer nofollow" className="text-[#EC796B] hover:underline">{k}</a>)}</>;
}

function TekList({ full }: { full: TekFull }) {
  if (!full.vetted.length && !full.soon.length) return <p className="py-6 text-center text-[12px] text-mut"><T>No vetted or upcoming projects yet.</T></p>;
  return (
    <div className="max-h-[320px] space-y-1.5 overflow-y-auto pe-1" data-tek-full>
      {full.soon.map((s) => (
        <article key={`s-${s.id}`} className="rounded-lg border border-white/[0.07] px-2 py-1.5">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-[#F2C94C]/15 px-1 text-[8.5px] font-bold uppercase text-[#F2C94C]">Soon</span>
            <span className="truncate text-[13px] font-bold">{s.name}</span>
            {/* vetted upcoming project (owner toggle); a linked live token still gets the look-alike rule */}
            <VetBadges vetted={!!s.vetted} r={s.token ? { token: s.token, symbol: s.name, name: s.name } : undefined} className="text-[8.5px]" />
            <span className="num ms-auto shrink-0 text-[11px] text-mut">{dash(s.expected)}</span>
          </div>
          <p className="mt-0.5 line-clamp-2 text-[11px] text-mut">{dash(s.description)}</p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px]">
            <Links website={s.website} x={s.x} telegram={s.telegram} />
            {s.token && <Link prefetch={false} href={href(s.token)} className="ms-auto font-semibold text-[#EC796B] hover:underline">Trade</Link>}
          </div>
        </article>
      ))}
      {full.vetted.map((v) => (
        <article key={`v-${v.token}`} className={clsx("rounded-lg border border-white/[0.07] px-2 py-1.5")}>
          <Link prefetch={false} href={href(v.token)} className="flex items-center gap-2">
            <TokenAvatar src={v.logo ? (v.logo.startsWith("/") ? withBase(v.logo) : v.logo) : undefined} symbol={v.symbol} address={v.token} size={24} square />
            <bdi dir="ltr" className="truncate text-[13px] font-bold">${v.symbol}</bdi>
            <span className="truncate text-[11px] text-mut">{v.name}</span>
            <span className="ms-auto flex shrink-0 gap-1"><VetBadges vetted r={{ token: v.token, symbol: v.symbol, name: v.name }} note={v.note} className="text-[8.5px]" /></span>
          </Link>
          <p className="mt-0.5 line-clamp-2 text-[11px] text-mut">{dash(v.note || v.description)}</p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px]"><Links website={v.website} x={v.x} telegram={v.telegram} /></div>
        </article>
      ))}
    </div>
  );
}
