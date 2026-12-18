"use client";
// The parts of /copytrade that make it usable without knowing anything: a step-by-step start
// guide, the invite-and-earn referral panel, and one-click presets for a followed wallet.
import { useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { copyEngine, type EngineView } from "@/lib/client/copytrade/engine";
import { COPY_PRESETS, COPYTRADE_FEE_BPS, COPYTRADE_REFERRED_FEE_BPS, COPYTRADE_REFERRER_BPS, type TargetSettings } from "@/lib/copytrade/sizing";

type Act = (label: string, f: () => Promise<unknown> | unknown, ok?: string) => Promise<void>;
const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%`;
const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

/** Five steps, each with its own button; hidden once all are done (can be reopened). */
export function GettingStarted({ v, hasSolana, connect, busy, act }: { v: EngineView; hasSolana: boolean; connect: () => void; busy: string; act: Act }) {
  const e = copyEngine();
  const [open, setOpen] = useState(true);
  const funded = v.wallets.some((w) => w.lamports !== null && BigInt(w.lamports) >= 20_000_000n);
  const steps = [
    { done: hasSolana, title: "Connect your Solana wallet", body: "Phantom, Solflare or any.", action: !hasSolana ? <button className="btn btn-primary btn-sm" onClick={connect}>Connect</button> : null },
    { done: v.unlocked, title: "Unlock your copy wallet", body: "One free signature.", action: hasSolana && !v.unlocked ? <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => act("unlock", () => e.unlock())}>{busy === "unlock" ? "Waiting…" : "Sign to unlock"}</button> : null },
    { done: funded, title: "Add SOL to it", body: "0.1 to 0.5 SOL to start.", action: v.unlocked && !funded ? <button className="btn btn-ghost btn-sm" onClick={() => go("copy-wallets")}>Add SOL</button> : null },
    { done: v.targets.length > 0, title: "Pick a trader to copy", body: "Paste a pump.fun profile.", action: v.targets.length === 0 ? <button className="btn btn-ghost btn-sm" onClick={() => go("follow")}>Add a trader</button> : null },
    { done: v.armed, title: "Press Start copying", body: "Keep this tab open.", action: v.unlocked && v.targets.length > 0 && !v.armed ? <button className="btn btn-primary btn-sm" onClick={() => void e.arm().catch(() => {})}>Start copying</button> : null },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  if (doneCount === steps.length && !open) return null;
  return (
    <section className="glass mb-5 p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Get started <span className="text-mut">({doneCount}/{steps.length})</span></h2>
        <button className="tap text-[12px] text-mut hover:text-white" onClick={() => setOpen(!open)}>{open ? "Hide" : "Show"}</button>
      </div>
      {open && (
        <ol className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {steps.map((s, i) => (
            <li key={s.title} className={clsx("rounded-lg border p-3", s.done ? "border-up/30 bg-up/5" : "border-white/10 bg-black/20")}>
              <div className="flex items-center gap-2 text-[13px] font-semibold text-white">
                <span className={clsx("flex h-5 w-5 items-center justify-center rounded-full text-[11px]", s.done ? "bg-up text-black" : "bg-white/10 text-white")}>{s.done ? "✓" : i + 1}</span>
                {s.title}
              </div>
              <p className="mt-1 text-[12px] leading-relaxed text-mut">{s.body}</p>
              {!s.done && s.action && <div className="mt-2">{s.action}</div>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Your invite link, what it earns, and who referred you. */
export function Referrals({ v, me }: { v: EngineView; me: string | null }) {
  const e = copyEngine();
  const [copied, setCopied] = useState(false);
  const link = me && typeof window !== "undefined" ? `${window.location.origin}${withBase("/copytrade")}?ref=${me}` : "";
  return (
    <section id="invite" className="glass mb-5 p-5">
      <h2 className="font-display text-lg font-semibold text-white">Invite friends, earn 20% of their fees</h2>
      <p className="hint mt-1 max-w-[75ch]">
        You earn 20% of their fee ({pct(COPYTRADE_REFERRER_BPS)} of every trade they copy), paid instantly. They pay {pct(COPYTRADE_REFERRED_FEE_BPS)} instead of {pct(COPYTRADE_FEE_BPS)}.
      </p>
      {me ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input className="input min-w-[260px] flex-1 font-mono text-[12px]" readOnly value={link} aria-label="Your invite link" onFocus={(x) => x.currentTarget.select()} />
          <button className="btn btn-primary btn-sm" onClick={() => void navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? "Copied" : "Copy link"}</button>
          <a className="btn btn-ghost btn-sm" href={`https://solscan.io/account/${me}#transfers`} target="_blank" rel="noreferrer">See what you earned</a>
        </div>
      ) : <p className="mt-3 text-[13px] text-mut">Connect a Solana wallet to get your link.</p>}
      {v.referral.by && (
        <p className="mt-3 text-[12px] text-mut">
          You were invited by <span className="font-mono text-white">{v.referral.by.slice(0, 4)}…{v.referral.by.slice(-4)}</span>:
          {v.referral.active ? <> you pay <span className="text-up">{pct(COPYTRADE_REFERRED_FEE_BPS)}</span> per trade.</> : " the discount starts once their wallet has SOL on it."}
          <button className="ml-2 text-mut underline-offset-2 hover:text-white hover:underline" onClick={() => void e.setReferrer(null)}>remove</button>
        </p>
      )}
    </section>
  );
}

/** Safe / Balanced / Aggressive for one followed wallet. */
export function Presets({ t }: { t: TargetSettings }) {
  const e = copyEngine();
  const [applied, setApplied] = useState<string | null>(null);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <span className="label">Quick setup</span>
      {Object.entries(COPY_PRESETS).map(([k, p]) => (
        <button key={k} className={clsx("btn btn-sm", applied === k ? "btn-violet" : "btn-ghost")} title={p.hint}
          onClick={() => { e.updateTarget(t.wallet, p.settings); setApplied(k); }}>{p.label}</button>
      ))}
      <span className="text-[11px] text-mut">{applied ? `${COPY_PRESETS[applied as keyof typeof COPY_PRESETS].label} applied: ${COPY_PRESETS[applied as keyof typeof COPY_PRESETS].hint.toLowerCase()}. Fine-tune below if you like.` : "One click sets size, limits and exits."}</span>
    </div>
  );
}
