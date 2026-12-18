"use client";
// Chain Radar: every chain that is still before mainnet, in one place. What UniPad has live there, what waits on
// gas, whose move is next, each chain's X account, and its latest posts and releases. Live facts come from
// /api/radar (lib/server/radar.ts); the catalog is lib/radar/catalog.ts. Nothing here signs or sends anything.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { CHAINS } from "@/lib/chains";
import { fmtAmount, fmtCompact, timeAgo } from "@/lib/format";
import { Skeleton } from "@/components/ui";
import { ArrowLeft, Bell, Bolt, Check, Discord, ExternalLink, Globe, Refresh, Rocket, Search, Telegram, XLogo } from "@/components/icons";
import { RADAR, RADAR_DEPLOYER, STAGE_ORDER, STAGE_TEXT, type RadarChain, type RadarStage } from "@/lib/radar/catalog";
import type { RadarItem, RadarPayload, RadarRow, RpcFacts } from "@/lib/server/radar";

const SEEN_KEY = "unipad:radar:seen:v1";
const STAGE_CHIP: Record<RadarStage, string> = {
  live: "chip-ok", ready: "chip border-acc/40 bg-acc/10 text-acc", queued: "chip border-acc2/40 bg-acc2/10 text-acc2",
  blocked: "chip-bad", apply: "chip-warn", watch: "chip-mut",
};
const KIND_TEXT: Record<RadarItem["kind"], string> = { post: "Blog", release: "Release", x: "X" };
const BY_KEY = new Map(RADAR.map((c) => [c.key, c]));
const LIVE_APP = new Set(CHAINS.map((c) => c.key));

/** A head older than this is "stalled", unless the chain only makes blocks on demand (Telcoin, GenLayer mainnet). */
const STALE_SEC = 900;

function headText(f: RpcFacts | null | undefined): { text: string; tone: "ok" | "warn" | "bad" | "mut" } {
  if (!f) return { text: "-", tone: "mut" };
  if (!f.ok) return { text: f.error ? `No answer (${f.error})` : "No answer", tone: "bad" };
  const block = f.block != null ? `block ${fmtCompact(f.block)}` : "answers";
  if (f.ageSec == null) return { text: block, tone: "ok" };
  if (f.ageSec > STALE_SEC) return { text: `${block}, last ${timeAgo(Date.now() / 1000 - f.ageSec)}`, tone: "warn" };
  return { text: `${block}, ${timeAgo(Date.now() / 1000 - f.ageSec)}`, tone: "ok" };
}
const TONE: Record<"ok" | "warn" | "bad" | "mut", string> = { ok: "text-up", warn: "text-warn", bad: "text-danger", mut: "text-mut" };

function Mark({ c, size = 40 }: { c: RadarChain; size?: number }) {
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-[12px] font-display font-bold"
      style={{ width: size, height: size, fontSize: size * 0.42, color: `color-mix(in srgb, ${c.color} 60%, white)`, background: `${c.color}26`, boxShadow: `inset 0 0 0 1px ${c.color}55, 0 10px 24px -14px ${c.color}` }}
    >
      {c.name.replace(/[^A-Za-z0-9]/g, "").slice(0, 1).toUpperCase()}
    </span>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[76px_1fr] items-baseline gap-2">
      <span className="label">{label}</span>
      <span className="min-w-0 text-[13px] leading-snug text-fg/90">{children}</span>
    </div>
  );
}

function Update({ it, fresh, withChain }: { it: RadarItem; fresh: boolean; withChain?: boolean }) {
  const c = BY_KEY.get(it.chain);
  return (
    <a href={it.url} target="_blank" rel="noreferrer" className="group flex gap-2.5 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.04]">
      <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${fresh ? "bg-acc shadow-[0_0_8px_rgb(var(--ui-rgb)/.9)]" : "bg-white/15"}`} title={fresh ? "New since your last visit" : undefined} />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-[13px] leading-snug text-fg/90 group-hover:text-fg">{it.title}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-mut">
          {withChain && c && <span style={{ color: c.color }}>{c.name}</span>}
          <span>{KIND_TEXT[it.kind]}</span>
          <span>{timeAgo(it.at)}</span>
        </span>
      </span>
    </a>
  );
}

function ChainCard({ c, row, seen, loading }: { c: RadarChain; row?: RadarRow; seen: number; loading: boolean }) {
  const t = c.testnet;
  const head = headText(row?.testnet);
  const main = row?.mainnet;
  const mainHead = headText(main);
  const bal = row?.testnet?.ok ? row.testnet.balance : null;
  const padLive = row?.testnet?.pad;
  const s = c.social;
  const links: { href?: string | null; label: string; Icon: (p: { size?: number }) => React.ReactNode }[] = [
    { href: s.website, label: "Website", Icon: Globe },
    { href: s.docs, label: "Docs", Icon: ExternalLink },
    { href: s.discord, label: "Discord", Icon: Discord },
    { href: s.telegram, label: "Telegram", Icon: Telegram },
  ];
  // X failing is one notice for the whole page (the side panel); a card only names its own feed or release source
  const failed = Object.entries(row?.sources ?? {}).filter(([k, v]) => k !== "x" && v && !v.ok).map(([k, v]) => `${k}: ${v!.error ?? "failed"}`);
  return (
    <article id={c.key} className="glass relative flex flex-col gap-3 overflow-hidden p-4 transition hover:border-white/15">
      <div className="pointer-events-none absolute -right-10 -top-10 h-28 w-28 rounded-full blur-3xl" style={{ background: `${c.color}22` }} />
      <header className="flex items-start gap-3">
        <Mark c={c} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate font-display text-[17px] font-bold leading-tight">{c.name}</h3>
            <span className={STAGE_CHIP[c.stage]} title={STAGE_TEXT[c.stage].hint}>{STAGE_TEXT[c.stage].label}</span>
            {c.owner && <span className="chip-warn" title="The next step needs you">Your move</span>}
          </div>
          <p className="mt-1 text-[13px] leading-snug text-mut">{c.what}</p>
        </div>
      </header>

      <div className="flex flex-col gap-1.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
        <Fact label="Mainnet">
          {c.when}
          {(row?.registered || main) && (
            <span className="mt-1 flex flex-wrap gap-1.5">
              {row?.registered && <span className="chip-mut" title="The mainnet chain id is in the public chain registry">Id {c.mainnet?.chainId} registered</span>}
              {main && <span className={main.ok ? "chip-ok" : "chip-mut"} title={main.rpc}>{main.ok ? `Mainnet RPC: ${mainHead.text}` : "Mainnet RPC: no answer"}</span>}
            </span>
          )}
        </Fact>
        {t && (
          <Fact label={t.label}>
            <span className="font-mono text-[12px] text-mut">chain {t.chainId} · </span>
            {loading && !row ? <Skeleton className="inline-block h-3 w-28 align-middle" /> : <span className={TONE[head.tone]}>{head.text}</span>}
            {padLive === true && <span className="ml-2 chip-ok"><Check size={11} /> Pad on chain</span>}
            {padLive === false && <span className="ml-2 chip-bad" title="The pad address holds no code. The testnet was probably reset.">Pad missing</span>}
          </Fact>
        )}
        <Fact label="Gas">
          {t && bal != null && <span className={`font-mono text-[12px] ${bal > 0 ? "text-up" : "text-warn"}`}>{bal > 0 ? `We hold ${fmtAmount(bal, t.native)}. ` : `We hold 0 ${t.native}. `}</span>}
          {c.gas}
        </Fact>
        <Fact label="Next"><span className={c.owner ? "text-warn" : undefined}>{c.next}</span></Fact>
        {s.backers && <Fact label="Behind it">{s.backers}</Fact>}
      </div>

      {(row?.items.length ?? 0) > 0 && (
        <div className="-mx-2 flex flex-col">
          {row!.items.slice(0, 3).map((it) => <Update key={it.url} it={it} fresh={seen > 0 && it.at > seen} />)}
        </div>
      )}
      {failed.length > 0 && <p className="text-[11px] text-mut" title={failed.join(" · ")}>Its {failed.length > 1 ? "blog and release feeds" : failed[0].startsWith("feed") ? "blog feed" : "release feed"} did not answer, so recent posts may be missing.</p>}

      <footer className="mt-auto flex flex-wrap items-center gap-2 pt-1">
        {s.x ? (
          <a href={`https://x.com/intent/follow?screen_name=${encodeURIComponent(s.x)}`} target="_blank" rel="noreferrer" className="btn btn-sm btn-ghost" title={s.verified === false ? "Handle not confirmed on an official page" : "Follow on X"}>
            <XLogo size={13} /> @{s.x}{s.verified === false ? " ?" : ""}
          </a>
        ) : (
          <span className="chip-mut">No X account on file</span>
        )}
        {links.filter((l) => l.href).map((l) => (
          <a key={l.label} href={l.href!} target="_blank" rel="noreferrer" aria-label={l.label} title={l.label} className="grid h-9 w-9 place-items-center rounded-lg border border-white/10 text-mut transition hover:border-white/20 hover:text-fg">
            <l.Icon size={14} />
          </a>
        ))}
        <span className="flex-1" />
        {t?.faucet && <a href={t.faucet} target="_blank" rel="noreferrer" className="text-[12px] text-mut underline-offset-2 hover:text-fg hover:underline">Faucet</a>}
        {t?.explorer && <a href={`${t.explorer}/address/${c.pad ?? RADAR_DEPLOYER}`} target="_blank" rel="noreferrer" className="text-[12px] text-mut underline-offset-2 hover:text-fg hover:underline">Explorer</a>}
        {c.appKey && LIVE_APP.has(c.appKey) && <Link href={`/chain/${c.appKey}`} className="btn btn-sm btn-primary"><Rocket size={13} /> Open pad</Link>}
      </footer>
    </article>
  );
}

export default function ChainRadarPage() {
  const q = usePoll<RadarPayload>(withBase("/api/radar"), { every: 60_000, persist: true, stamp: (d) => d?.at ?? 0 });
  const [stage, setStage] = useState<RadarStage | "all" | "mine">("all");
  const [text, setText] = useState("");
  const [seen, setSeen] = useState(0);
  useEffect(() => { try { setSeen(Number(localStorage.getItem(SEEN_KEY)) || 0); } catch { /* private window */ } }, []);
  const markRead = () => { const now = Math.floor(Date.now() / 1000); setSeen(now); try { localStorage.setItem(SEEN_KEY, String(now)); } catch { /* private window */ } };

  const rows = useMemo(() => new Map((q.data?.rows ?? []).map((r) => [r.key, r])), [q.data]);
  const counts = useMemo(() => {
    const n: Record<string, number> = { all: RADAR.length, mine: RADAR.filter((c) => c.owner).length };
    for (const s of STAGE_ORDER) n[s] = RADAR.filter((c) => c.stage === s).length;
    return n;
  }, []);
  const shown = useMemo(() => {
    const needle = text.trim().toLowerCase();
    return RADAR.filter((c) => (stage === "all" ? true : stage === "mine" ? !!c.owner : c.stage === stage))
      .filter((c) => !needle || `${c.name} ${c.what} ${c.social.x ?? ""} ${c.testnet?.chainId ?? ""} ${c.mainnet?.chainId ?? ""}`.toLowerCase().includes(needle))
      .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) || a.rank - b.rank);
  }, [stage, text]);

  const latest = q.data?.latest ?? [];
  const fresh = seen > 0 ? latest.filter((i) => i.at > seen).length : 0;
  const signals = (q.data?.rows ?? []).filter((r) => r.mainnet?.ok).length;
  const xRows = (q.data?.rows ?? []).filter((r) => r.sources.x);
  const xDown = xRows.length > 0 && xRows.every((r) => !r.sources.x!.ok) && xRows.some((r) => r.sources.x!.error !== "loading");
  const moves = RADAR.filter((c) => c.owner && (c.stage === "ready" || c.stage === "queued" || c.stage === "apply"));
  const tiles: { label: string; value: string; hint: string; tone: string }[] = [
    { label: "Live", value: String(counts.live), hint: "testnets where UniPad is deployed", tone: "text-up" },
    { label: "Ready", value: String(counts.ready), hint: "rehearsed, waiting on gas", tone: "text-acc" },
    { label: "Your moves", value: String(moves.length), hint: "steps only you can take", tone: "text-warn" },
    { label: "Mainnet signals", value: q.data ? String(signals) : "-", hint: "mainnet RPCs already answering", tone: "text-acc2" },
  ];
  const filters: { id: RadarStage | "all" | "mine"; label: string }[] = [
    { id: "all", label: "All" }, { id: "mine", label: "Your moves" }, ...STAGE_ORDER.map((s) => ({ id: s, label: STAGE_TEXT[s].label })),
  ];

  return (
    <div>
      <Link href="/owner" className="mb-3 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-fg"><ArrowLeft size={14} /> Owner</Link>
      <section className="glass relative mb-5 overflow-hidden p-5 md:p-7">
        <div className="pointer-events-none absolute -right-16 -top-20 h-64 w-64 rounded-full bg-acc/10 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-24 left-1/3 h-56 w-56 rounded-full bg-acc2/10 blur-3xl" />
        <div className="relative flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-2xl">
            <div className="label mb-2 flex items-center gap-2"><Bolt size={12} /> Before mainnet</div>
            <h1 className="font-display text-3xl font-bold tracking-tight md:text-4xl">Chain Radar</h1>
            <p className="mt-2 text-sm leading-relaxed text-mut">
              Every chain that has not reached mainnet yet, ranked by how close UniPad is to being live there on day one. Follow each one on X, see what it posted, and see whose move is next.
            </p>
          </div>
          <div className="flex items-center gap-3 text-[12px] text-mut">
            <span>{q.data ? `Checked ${timeAgo(q.data.at)}` : q.error ? "The radar did not answer" : "Checking the chains"}</span>
            <button type="button" onClick={() => void q.refresh()} className="btn btn-sm btn-ghost" aria-label="Check again"><Refresh size={13} /> Refresh</button>
          </div>
        </div>
        <div className="relative mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
          {tiles.map((t) => (
            <div key={t.label} className="rounded-xl border border-white/[0.07] bg-white/[0.025] px-4 py-3">
              <div className="label">{t.label}</div>
              <div className={`mt-1 font-display text-3xl font-bold tabular-nums ${t.tone}`}>{t.value}</div>
              <div className="mt-0.5 text-[11px] text-mut">{t.hint}</div>
            </div>
          ))}
        </div>
      </section>

      {moves.length > 0 && (
        <section className="glass mb-5 p-4">
          <div className="label mb-2 flex items-center gap-2 text-warn"><Bell size={12} /> Your moves</div>
          <ul className="grid gap-x-6 gap-y-1.5 md:grid-cols-2">
            {moves.map((c) => (
              <li key={c.key} className="flex gap-2 text-[13px] leading-snug">
                <a href={`#${c.key}`} className="shrink-0 font-semibold hover:underline" style={{ color: c.color }}>{c.name}</a>
                <span className="text-mut">{c.next}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter by stage">
          {filters.map((f) => (
            <button
              key={f.id} type="button" role="tab" aria-selected={stage === f.id} onClick={() => setStage(f.id)}
              className={`rounded-lg border px-3 py-1.5 text-[13px] font-medium transition ${stage === f.id ? "border-acc/50 bg-acc/15 text-fg" : "border-white/10 text-mut hover:border-white/20 hover:text-fg"}`}
            >
              {f.label} <span className="ml-1 font-mono text-[11px] opacity-70">{counts[f.id]}</span>
            </button>
          ))}
        </div>
        <label className="relative ml-auto w-full sm:w-64">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-mut"><Search size={14} /></span>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Search a chain, handle or chain id" aria-label="Search chains" className="input w-full pl-9" />
        </label>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="grid content-start gap-4 md:grid-cols-2">
          {shown.map((c) => <ChainCard key={c.key} c={c} row={rows.get(c.key)} seen={seen} loading={!q.data} />)}
          {shown.length === 0 && <div className="glass p-8 text-center text-sm text-mut md:col-span-2">No chain matches that filter.</div>}
        </div>

        <aside className="xl:sticky xl:top-20 xl:self-start">
          <div className="glass flex max-h-[calc(100vh-7rem)] flex-col p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="label flex items-center gap-2">Latest updates {fresh > 0 && <span className="chip border-acc/40 bg-acc/10 text-acc">{fresh} new</span>}</div>
              <button type="button" onClick={markRead} className="text-[12px] text-mut underline-offset-2 hover:text-fg hover:underline">Mark all read</button>
            </div>
            <div className="-mx-2 flex-1 overflow-y-auto pr-1">
              {!q.data && !q.error && Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="mx-2 my-2 h-10" />)}
              {latest.map((it) => <Update key={it.url} it={it} fresh={seen > 0 && it.at > seen} withChain />)}
              {q.data && latest.length === 0 && <p className="px-2 py-6 text-center text-[13px] text-mut">No posts could be read just now. Use each chain's X button to check directly.</p>}
              {q.error && !q.data && <p className="px-2 py-6 text-center text-[13px] text-danger">The radar did not answer. It retries on its own.</p>}
            </div>
            <p className="mt-3 border-t border-white/[0.06] pt-3 text-[11px] leading-relaxed text-mut">
              Blog feeds, GitHub releases and public X timelines, read without any key.{" "}
              {xDown ? <span className="text-warn">X is refusing this server right now, so no X posts are shown. </span> : "X limits these reads, so a chain can be missing here while it is posting. "}
              Each chain's X button is the source of truth.
              {q.data && !q.data.registryOk ? " The chain registry did not answer, so registered ids are not shown." : ""}
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
