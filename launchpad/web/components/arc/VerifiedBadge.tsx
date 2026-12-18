"use client";

// "Contract verified" on the token page, straight from Sourcify (via /api/arc/verify, which also submits a
// not-yet-verified launch of ours). Shows nothing unless Sourcify reports a match, and "Verifying…" while a
// submission is pending - it never claims verification on the app's own say-so.
import { useEffect, useState } from "react";
import { ShieldCheck, ExternalLink } from "@/components/icons";
import { withBase } from "@/lib/basePath";

type State = { match: "exact_match" | "match" | null; url?: string; pending?: boolean };

export function VerifiedBadge({ token }: { token: string }) {
  const [s, setS] = useState<State | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const load = () =>
      fetch(withBase(`/api/arc/verify?token=${token}`), { cache: "no-store" })
        .then((r) => r.json())
        .then((d: State) => {
          if (!live) return;
          setS(d);
          // A submission takes ~10-30 s at Sourcify: poll until it lands (bounded).
          if (!d.match && d.pending && tries++ < 12) timer = setTimeout(load, 10_000);
        })
        .catch(() => {});
    void load();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [token]);

  if (!s || (!s.match && !s.pending)) return null;
  if (!s.match) {
    return (
      <div className="glass flex items-center gap-3 px-3.5 py-3 text-[12px] text-mut">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-white/[0.06]"><ShieldCheck size={13} /></span>
        Verifying contract source on Sourcify…
      </div>
    );
  }
  return (
    <a href={s.url} target="_blank" rel="noreferrer" className="glass group flex items-start gap-3 px-3.5 py-3 text-[12px] hover:border-up/30">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-up/10 text-up"><ShieldCheck size={13} /></span>
      <div className="min-w-0 flex-1 leading-snug">
        <div className="flex items-center gap-1.5 font-semibold text-fg">
          Contract verified
          <span className="rounded-full bg-up/15 px-1.5 py-px text-[10px] font-medium text-up">{s.match === "exact_match" ? "exact match" : "source match"}</span>
        </div>
        <div className="text-mut">Source matches the deployed code on Sourcify.</div>
      </div>
      <ExternalLink size={12} className="mt-1 shrink-0 text-mut group-hover:text-fg" />
    </a>
  );
}
