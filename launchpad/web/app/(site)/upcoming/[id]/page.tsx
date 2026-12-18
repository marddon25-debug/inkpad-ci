"use client";
import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { Avatar, SectorBadge, Skeleton } from "@/components/ui";
import { Countdown } from "@/components/Countdown";
import { Rocket, Check, Globe, XLogo, Telegram, Discord, ExternalLink, Copy, ArrowLeft, Bell } from "@/components/icons";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { shortAddr, fmtCompact } from "@/lib/format";
import { followPrelaunch, launchPrelaunch, cancelPrelaunch, type PrelaunchView } from "@/lib/client/prelaunch";
import { PresalePanel } from "@/components/PresalePanel";

const SOCIALS = [
  { key: "website", Icon: Globe, label: "Website" },
  { key: "twitter", Icon: XLogo, label: "X" },
  { key: "telegram", Icon: Telegram, label: "Telegram" },
  { key: "discord", Icon: Discord, label: "Discord" },
] as const;

export default function PrelaunchDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { address } = useAccount();
  const [p, setP] = useState<PrelaunchView | null>(null);
  const [err, setErr] = useState(""); // terminal: initial load failed (nothing to show)
  const [actionErr, setActionErr] = useState(""); // transient: a creator action failed (keep page mounted)
  const [copied, setCopied] = useState(false);
  const [tokenAddr, setTokenAddr] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(() => {
    fetch(withBase(`/api/prelaunch?id=${id}`), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => (d.error ? setErr(d.error) : setP(d.prelaunch)))
      .catch((e) => setErr(String(e)));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  if (err) return <div className="glass border-danger/40 p-6 text-danger">Error: {err}</div>;
  if (!p) return <Skeleton className="h-96 w-full rounded-2xl" />;

  const launched = p.status === "launched" && p.tokenAddress;
  const due = !launched && p.launchAt > 0 && Math.floor(Date.now() / 1000) >= p.launchAt; // past-due but not yet deployed
  const isCreator = address && address.toLowerCase() === p.creator.toLowerCase();
  const socials = SOCIALS.filter((s) => (p.socials as any)[s.key]);

  const share = () => {
    navigator.clipboard?.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  const follow = async () => { try { setP({ ...p, followers: await followPrelaunch(p.id) }); } catch {} };
  const prepareLaunch = () => {
    // stash for the create page to prefill, then jump there
    try {
      localStorage.setItem("0xvault.prefill", JSON.stringify({
        prelaunchId: p.id, name: p.name, symbol: p.symbol, logo: p.logo,
        description: p.description, pitch: p.pitch, sector: p.sector, socials: p.socials,
      }));
    } catch {}
    router.push("/create");
  };
  const doMarkLaunched = async () => {
    setBusy("launch"); setActionErr("");
    try { setP(await launchPrelaunch(p.id, tokenAddr)); } catch (e: any) { setActionErr(e?.shortMessage || e?.message || "failed"); } finally { setBusy(""); }
  };
  const doCancel = async () => {
    setBusy("cancel"); setActionErr("");
    try { await cancelPrelaunch(p.id); router.push("/upcoming"); } catch (e: any) { setActionErr(e?.shortMessage || e?.message || "failed"); } finally { setBusy(""); }
  };

  return (
    <div className="mx-auto max-w-3xl">
      <Link href="/upcoming" className="mb-4 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc"><ArrowLeft size={14} /> Upcoming</Link>

      <div className="glass relative overflow-hidden p-6">
        <div className="pointer-events-none absolute -right-16 -top-16 h-48 w-48 rounded-full bg-acc/10 blur-3xl" />
        <div className="relative flex flex-wrap items-center gap-4">
          <Avatar address={p.creator} symbol={p.symbol} size={72} logo={p.logo} />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="page-title">{p.name}</h1>
              <span className="font-mono text-sm text-mut">${p.symbol}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <SectorBadge sector={p.sector} />
              {p.kyc === null ? (
                // The registry did not answer. "Creator not KYC-verified" would be a claim
                // about a person built out of a failed read - see lib/unread.ts.
                <span className="chip border-white/10 bg-white/[0.04] text-mut" title="The attestation registry did not answer - this says nothing either way about the creator.">
                  Creator KYC not checked
                </span>
              ) : p.kyc ? (
                <span className="chip border-up/40 bg-up/10 text-up"><Check size={11} /> KYC-verified creator</span>
              ) : (
                <span className="chip border-white/10 bg-white/[0.04] text-mut">Creator not KYC-verified</span>
              )}
              {launched ? <span className="chip border-acc/40 bg-acc/10 text-acc">Live</span> : <span className="chip border-warn/30 bg-warn/10 text-warn">Upcoming</span>}
              <span className="chip border-white/10 bg-white/[0.03] font-mono text-mut">by {shortAddr(p.creator)}</span>
            </div>
          </div>
        </div>

        {/* countdown hero */}
        <div className="relative mt-5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-5 text-center">
          <div className="label">{launched ? "Launched" : due ? "Awaiting deploy" : "Launches in"}</div>
          <Countdown to={p.launchAt} className="font-mono text-4xl font-extrabold text-gradient tabular-nums" live={launched ? "LIVE NOW" : "Due"} />
          <div className="mt-1 text-xs text-mut">{new Date(p.launchAt * 1000).toLocaleString("en-US")}</div>
        </div>

        {p.description && <p className="relative mt-5 text-fg/90">{p.description}</p>}
        {p.pitch && <p className="relative mt-3 whitespace-pre-wrap text-sm leading-relaxed text-mut">{p.pitch}</p>}

        {socials.length > 0 && (
          <div className="relative mt-4 flex flex-wrap items-center gap-2">
            {socials.map((s) => (
              <a key={s.key} href={(p.socials as any)[s.key]} target="_blank" rel="noreferrer" className="chip border-white/10 bg-white/[0.04] text-mut transition hover:border-acc/40 hover:text-acc">
                <s.Icon size={12} /> {s.label}
              </a>
            ))}
          </div>
        )}

        {/* actions */}
        <div className="relative mt-5 flex flex-wrap items-center gap-2">
          {launched ? (
            <Link href={`/token/${p.tokenAddress}`} className="btn-primary"><ExternalLink size={14} /> Trade ${p.symbol}</Link>
          ) : (
            <button onClick={follow} className="btn-primary"><Bell size={15} /> Notify me · {fmtCompact(p.followers)}</button>
          )}
          <button onClick={share} className="btn-ghost"><Copy size={14} /> {copied ? "Link copied" : "Share"}</button>
        </div>
      </div>

      {/* on-chain presale (contribute / finalize / claim) - when this prelaunch has one */}
      {p.presaleId && <PresalePanel chainKey={p.chain} presaleId={p.presaleId} symbol={p.symbol} />}

      {/* creator controls */}
      {isCreator && !launched && (
        <div className="glass mt-4 space-y-3 p-5">
          <div className="flex items-center gap-2"><Rocket size={15} className="text-acc" /><h2 className="font-display font-bold">Creator controls</h2></div>
          <button onClick={prepareLaunch} className="btn-primary w-full">Launch now → prefill create</button>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input className="input flex-1" placeholder="Deployed token address (0x…)" value={tokenAddr} onChange={(e) => setTokenAddr(e.target.value)} />
            <button onClick={doMarkLaunched} disabled={busy === "launch" || !/^0x[0-9a-fA-F]{40}$/.test(tokenAddr)} className="btn-ghost">
              {busy === "launch" ? "Linking…" : "Mark launched"}
            </button>
          </div>
          <button onClick={doCancel} disabled={busy === "cancel"} className="text-xs text-danger/80 transition hover:text-danger">
            {busy === "cancel" ? "Cancelling…" : "Cancel this prelaunch"}
          </button>
          {actionErr && <p className="text-xs text-danger">{actionErr}</p>}
          <p className="text-[11px] text-mut">Link a deployed token and buyers land on it. Each control asks your wallet to sign.</p>
        </div>
      )}
    </div>
  );
}
