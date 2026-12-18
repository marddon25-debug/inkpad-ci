"use client";
// /tools: every UniPad tool in one place. The home is a hero with search, category chips and a grid of cards (one
// column on a phone up to four on a wide screen); each tool opens on its own view (?tool=<id>) with a header card,
// a 3-step strip and the tool itself; from tablet-landscape up a wide, searchable tool list stays on the left (a chip row on phones). Tools that live on their own
// UniPad page are listed too and link there.
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, type ComponentType } from "react";
import { ArrowLeft, ArrowRight, ArrowUpDown, Bell, Coins, ExternalLink, Flame, Globe, Layers, Lock, Rocket, Search, ShieldCheck, Sparkles, Star, Trending, Users, Bolt } from "@/components/icons";
import { useSolanaWallet } from "@/lib/sol/wallet";
import { TOOLS, TOOL_GROUPS, toolById, type ToolGroup, type ToolInfo } from "@/lib/tools/catalog";
import { SolArcTools } from "@/components/solarc/SolArcTools";
import { BalanceTool, BurnTool, MessageTool, RevokeTool } from "./QuickTools";
import { LockerTool } from "./LockerTool";
import { AirdropTool } from "./AirdropTool";
import dynamic from "next/dynamic";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
// (Starknet's wallet code loads only when its tool is opened)
const StarknetTools = dynamic(() => import("./StarknetTools").then((m) => m.StarknetTools), { ssr: false });

const ICON: Record<ToolInfo["icon"], ComponentType<{ size?: number; className?: string }>> = {
  send: Bolt, sparkle: Sparkles, lock: Lock, layers: Layers, gift: Star, chat: Bell, flame: Flame, shield: ShieldCheck,
  search: Search, rocket: Rocket, bridge: Globe, swap: ArrowUpDown, coins: Coins, chart: Trending, users: Users,
};
const toolHref = (t: ToolInfo) => t.href ?? `/tools?tool=${t.id}`;

function ToolBody({ id }: { id: string }) {
  const sol = useSolanaWallet("solana:mainnet");
  switch (id) {
    case "multisender": return <SolArcTools mode="move" />;
    case "vanity": return <SolArcTools mode="vanity" />;
    case "message": return <MessageTool sol={sol} />;
    case "burn": return <BurnTool sol={sol} />;
    case "revoke": return <RevokeTool />;
    case "balances": return <BalanceTool />;
    case "locker": return <LockerTool kind="token" />;
    case "lp-locker": return <LockerTool kind="lp" />;
    case "airdrop": return <AirdropTool />;
    case "starknet": return STARKNET_TOOLS ? <StarknetTools /> : null;
    default: return null;
  }
}

/** Each group's colour: the icon tile, the chip dot and the card glow (literal classes, so Tailwind keeps them). */
const TONE: Record<ToolGroup, { tile: string; dot: string }> = {
  "Send & wallets": { tile: "from-[#ff4fb0]/30 to-[#c026d3]/10 text-[#ff9ad2] ring-[#ff4fb0]/30", dot: "bg-[#ff4fb0]" },
  "Lock & vest": { tile: "from-[#10b981]/30 to-[#14b8a6]/10 text-[#6ee7b7] ring-[#10b981]/30", dot: "bg-[#34d399]" },
  Airdrops: { tile: "from-[#f59e0b]/30 to-[#f97316]/10 text-[#fcd34d] ring-[#f59e0b]/30", dot: "bg-[#fbbf24]" },
  "Token tools": { tile: "from-[#8b5cf6]/30 to-[#6366f1]/10 text-[#c4b5fd] ring-[#8b5cf6]/30", dot: "bg-[#a78bfa]" },
  "Launch & trade": { tile: "from-[#0ea5e9]/30 to-[#06b6d4]/10 text-[#7dd3fc] ring-[#0ea5e9]/30", dot: "bg-[#38bdf8]" },
  Research: { tile: "from-[#94a3b8]/30 to-[#64748b]/10 text-[#e2e8f0] ring-[#94a3b8]/25", dot: "bg-[#cbd5e1]" },
};
const FEATURED = ["multisender", "locker", "airdrop", "vanity"];

function IconTile({ t, size = "md" }: { t: ToolInfo; size?: "sm" | "md" | "lg" }) {
  const I = ICON[t.icon];
  const box = size === "lg" ? "h-14 w-14 rounded-2xl" : size === "sm" ? "h-8 w-8 rounded-lg" : "h-11 w-11 rounded-xl";
  return <span className={`flex shrink-0 items-center justify-center bg-gradient-to-br ring-1 ring-inset ${TONE[t.group].tile} ${box}`}><I size={size === "lg" ? 26 : size === "sm" ? 15 : 20} /></span>;
}

function Card({ t }: { t: ToolInfo }) {
  return (
    <Link href={toolHref(t)} className="card card-link group flex h-full flex-col gap-3 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <IconTile t={t} />
        {t.href ? <ExternalLink size={14} className="mt-1 text-mut" /> : t.badge && <span className={t.badge === "New" ? "chip-ok" : "chip-mut"}>{t.badge}</span>}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[16px] font-semibold tracking-tight text-fg">{t.name}</div>
        <p className="mt-1 text-[13px] leading-snug text-mut">{t.desc}</p>
      </div>
      <div className="flex items-center justify-between text-[12px]">
        <span className="truncate text-mut">{t.price}</span>
        <span className="flex items-center gap-1 font-medium text-acc opacity-80 transition group-hover:translate-x-0.5 group-hover:opacity-100">Open <ArrowRight size={13} /></span>
      </div>
    </Link>
  );
}

function SearchBox({ q, setQ, big }: { q: string; setQ: (v: string) => void; big?: boolean }) {
  return (
    <label className="relative block">
      <Search size={big ? 17 : 14} className={`absolute top-1/2 -translate-y-1/2 text-mut ${big ? "left-4" : "left-3"}`} />
      <input className={`input ${big ? "h-12 rounded-2xl pl-11 text-[15px]" : "py-2 pl-8 text-[13px]"}`} placeholder="Search tools: send, lock, airdrop…" value={q} onChange={(e) => setQ(e.target.value)} />
    </label>
  );
}

/** On a tool's page: every tool one click away. Desktop: a wide sticky panel on the left with search; phone: a
 *  scrollable chip row above the tool (the current one first in view). */
function Sidebar({ active }: { active: string }) {
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const hit = (x: ToolInfo) => !t || x.name.toLowerCase().includes(t) || x.desc.toLowerCase().includes(t);
  return (
    <aside className="hidden w-72 shrink-0 lg:block">
      <nav aria-label="Tools" className="card sticky top-24 flex max-h-[calc(100vh-7rem)] flex-col p-3">
        <div className="flex items-center justify-between gap-2 px-1 pb-2">
          <Link href="/tools" className="flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[13px] font-medium text-mut transition hover:bg-white/[0.05] hover:text-fg"><ArrowLeft size={14} />All tools</Link>
          <span className="num text-[11px] text-mut">{TOOLS.length}</span>
        </div>
        <SearchBox q={q} setQ={setQ} />
        <div className="-mr-1 mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          {TOOL_GROUPS.map((g) => {
            const list = TOOLS.filter((x) => x.group === g && hit(x));
            if (!list.length) return null;
            return (
              <div key={g}>
                <div className="flex items-center gap-1.5 px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-mut"><span className={`h-1.5 w-1.5 rounded-full ${TONE[g].dot}`} />{g}</div>
                <div className="space-y-0.5">
                  {list.map((x) => {
                    const on = active === x.id;
                    return (
                      <Link key={x.id} href={toolHref(x)} aria-current={on ? "page" : undefined}
                        className={"group flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition " + (on ? "bg-acc/12 ring-1 ring-inset ring-acc/35" : "hover:bg-white/[0.05]")}>
                        <IconTile t={x} size="sm" />
                        <span className="min-w-0 flex-1">
                          <span className={"block truncate text-[13px] font-medium " + (on ? "text-fg" : "text-fg/85 group-hover:text-fg")}>{x.name}</span>
                          <span className="block truncate text-[11px] text-mut">{x.price}</span>
                        </span>
                        {x.href && <ExternalLink size={11} className="shrink-0 text-mut" />}
                      </Link>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {!TOOLS.some(hit) && <p className="px-2 py-4 text-center text-[12px] text-mut">No tool matches “{q}”.</p>}
        </div>
      </nav>
    </aside>
  );
}

/** Phone / tablet: the same list as a scrollable chip row. */
function ToolChips({ active }: { active: string }) {
  return (
    <nav aria-label="Tools" className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 lg:hidden [scrollbar-width:none]">
      <Link href="/tools" className="chip-mut inline-flex shrink-0 items-center gap-1"><ArrowLeft size={12} />All</Link>
      {TOOLS.map((x) => (
        <Link key={x.id} href={toolHref(x)} aria-current={active === x.id ? "page" : undefined}
          ref={active === x.id ? (el) => el?.scrollIntoView({ block: "nearest", inline: "center" }) : undefined}
          className={"inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-medium transition " + (active === x.id ? "border-acc/40 bg-acc/15 text-fg" : "border-white/10 text-fg/75 hover:text-fg")}>
          {x.name}
        </Link>
      ))}
    </nav>
  );
}

function Catalog({ q, setQ }: { q: string; setQ: (v: string) => void }) {
  const [group, setGroup] = useState<ToolGroup | "All">("All");
  const hit = (t: ToolInfo) => (!q || `${t.name} ${t.desc} ${t.group}`.toLowerCase().includes(q.toLowerCase())) && (group === "All" || t.group === group);
  const featured = useMemo(() => FEATURED.map((id) => toolById(id)).filter((t): t is ToolInfo => !!t), []);
  const groups = TOOL_GROUPS.filter((g) => TOOLS.some((t) => t.group === g && hit(t)));
  return (
    <div className="space-y-6 sm:space-y-8">
      <section className="card relative overflow-hidden p-5 sm:p-8">
        <div aria-hidden className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-acc/20 blur-3xl" />
        <div aria-hidden className="pointer-events-none absolute -bottom-32 left-1/3 h-72 w-72 rounded-full bg-[#8b5cf6]/10 blur-3xl" />
        <div className="relative grid items-center gap-6 lg:grid-cols-[1.15fr_1fr] lg:gap-10">
          <div className="space-y-4">
            <span className="chip-mut"><Bolt size={12} className="text-acc" /> UniPad tools</span>
            <h1 className="font-display text-[32px] font-extrabold leading-[1.05] tracking-tight sm:text-5xl">Every tool.<br /><span className="text-gradient">Every chain.</span></h1>
            <p className="max-w-md text-[15px] leading-relaxed text-mut">Send, lock, airdrop and more in a few taps. Your keys never leave your browser.</p>
            <SearchBox q={q} setQ={setQ} big />
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-mut">
              <span><b className="num text-fg">{TOOLS.length}</b> tools</span><span><b className="num text-fg">32</b> chains</span><span><b className="num text-fg">0</b> keys held by us</span>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
            {featured.map((t) => (
              <Link key={t.id} href={toolHref(t)} className="group rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3 transition hover:-translate-y-0.5 hover:border-acc/40 hover:bg-white/[0.05] sm:p-4">
                <IconTile t={t} />
                <div className="mt-2.5 text-[14px] font-semibold text-fg sm:text-[15px]">{t.name}</div>
                <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-mut">{t.desc}</div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <div className="overflow-x-auto" style={{ scrollbarWidth: "none" }}>
        <div className="flex w-max gap-2">
          {(["All", ...TOOL_GROUPS] as const).map((g) => (
            <button key={g} type="button" onClick={() => setGroup(g)} aria-pressed={group === g}
              className={"flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-2 text-[13px] font-medium transition " + (group === g ? "border-acc/50 bg-acc/15 text-fg" : "border-white/[0.08] bg-white/[0.02] text-mut hover:text-fg")}>
              {g !== "All" && <span className={`h-1.5 w-1.5 rounded-full ${TONE[g].dot}`} />}{g}
            </button>
          ))}
        </div>
      </div>

      {groups.map((g) => (
        <section key={g} className="space-y-3">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold uppercase tracking-wider text-mut"><span className={`h-2 w-2 rounded-full ${TONE[g].dot}`} />{g}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">{TOOLS.filter((t) => t.group === g && hit(t)).map((t) => <Card key={t.id} t={t} />)}</div>
        </section>
      ))}
      {!groups.length && <div className="card p-8 text-center text-[14px] text-mut">No tool matches “{q}”. <button type="button" className="text-acc underline" onClick={() => { setQ(""); setGroup("All"); }}>Show all</button></div>}
    </div>
  );
}

/** The tool's steps as a connected strip: numbered, one line each; stacked on a phone, side by side from sm. */
function Steps({ steps }: { steps: string[] }) {
  return (
    <ol aria-label="How it works" className="grid gap-2.5 sm:auto-cols-fr sm:grid-flow-col sm:gap-0">
      {steps.map((s, i) => (
        <li key={s} className="relative flex items-center gap-2.5 text-[13px] leading-snug text-fg/85 sm:flex-col sm:items-start sm:gap-2 sm:pr-4">
          {i < steps.length - 1 && <span aria-hidden className="absolute left-[30px] right-0 top-3.5 hidden h-px bg-gradient-to-r from-acc/40 to-white/5 sm:block" />}
          <span className="num relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-acc/40 to-acc/10 text-[12px] font-bold text-fg ring-1 ring-acc/40">{i + 1}</span>
          <span>{s}</span>
        </li>
      ))}
    </ol>
  );
}

function ToolPage({ t }: { t: ToolInfo }) {
  return (
    <div className="flex gap-6 xl:gap-8">
      <Sidebar active={t.id} />
      <div className="w-full min-w-0 max-w-4xl flex-1 space-y-5">
        <ToolChips active={t.id} />
        <section className="card relative overflow-hidden p-4 sm:p-6">
          <div aria-hidden className="pointer-events-none absolute -right-16 -top-20 h-48 w-48 rounded-full bg-acc/15 blur-3xl" />
          <div className="relative flex items-start gap-4">
            <IconTile t={t} size="lg" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-mut"><span className={`h-1.5 w-1.5 rounded-full ${TONE[t.group].dot}`} />{t.group}</div>
              <h1 className="mt-0.5 font-display text-[26px] font-extrabold leading-tight tracking-tight sm:text-3xl">{t.name}</h1>
              <p className="mt-1 text-[14px] leading-snug text-mut">{t.desc}</p>
              <span className="mt-2 inline-flex rounded-full border border-acc/30 bg-acc/10 px-2.5 py-0.5 text-[12px] font-medium text-acc">{t.price}</span>
            </div>
          </div>
          {t.steps && <div className="relative mt-5 border-t border-white/[0.07] pt-4"><Steps steps={t.steps} /></div>}
        </section>
        <ToolBody id={t.id} />
        {t.faq && (
          <details className="card group p-0">
            <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3.5 text-[14px] font-medium text-fg/90 sm:px-5">Questions<span className="text-mut transition group-open:rotate-90">›</span></summary>
            <div className="space-y-4 border-t border-white/[0.06] px-4 py-4 sm:px-5">{t.faq.map(([q, a]) => <div key={q}><div className="text-[13px] font-semibold text-fg">{q}</div><p className="mt-1 text-[13px] leading-relaxed text-mut">{a}</p></div>)}</div>
          </details>
        )}
      </div>
    </div>
  );
}

export function ToolsHub() {
  const params = useSearchParams();
  const router = useRouter();
  const raw = params.get("tool");
  // old links: /tools (the multisender) and ?mode=vanity keep working
  const id = raw ?? (params.get("mode") === "vanity" ? "vanity" : null);
  const t = toolById(id);
  const [q, setQ] = useState("");
  useEffect(() => { if (raw && !t) router.replace("/tools"); }, [raw, t, router]);
  useEffect(() => { window.scrollTo({ top: 0 }); }, [t?.id]);
  return t ? <ToolPage key={t.id} t={t} /> : <Catalog q={q} setQ={setQ} />;
}
