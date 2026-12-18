"use client";
import Link from "next/link";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtUsdCompact, shortAddr, timeAgo } from "@/lib/format";
import type { CurveBoardData } from "./CurveLaunch";
import { TokenAvatar } from "@/components/TokenAvatar";
import { StarkpadBadge } from "@/components/starknet/StarkpadBadge";
import { MaxWalletBadge } from "./MaxWallet";

/** Bonding-curve launches on STARKPad, newest first, each with its % to graduation. */
export function CurveBoard({ limit = 24, refreshKey = 0 }: { limit?: number; refreshKey?: number }) {
  const q = usePoll<CurveBoardData>(withBase(`/api/starknet/curve?board=1${refreshKey ? `&r=${refreshKey}` : ""}`), { every: 10_000, persist: true });
  const rows = q.data?.launches.slice(0, limit) ?? [];
  if (!q.data?.live || !rows.length) return null;
  return (
    <section className="mb-6" aria-label="Bonding-curve launches">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="font-display text-lg font-semibold">On the curve</h2>
        <span className="text-xs text-mut">graduates into a locked Ekubo pool</span>
      </div>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((l) => (
          <li key={l.token}>
            <Link href={`/starknet/curve/${l.token}`} className="block rounded-2xl border border-white/[0.07] bg-white/[0.015] p-3 transition hover:border-[#EC796B]/40">
              <div className="flex items-center gap-2.5">
                <StarkpadBadge on size={36}><TokenAvatar symbol={l.symbol} address={l.token} size={36} square /></StarkpadBadge>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{l.name || shortAddr(l.token)} <span className="text-mut">${l.symbol}</span></span>
                  <span className="block text-[11px] text-mut">{(q.data?.strkUsd ?? 0) > 0 ? `${fmtUsdCompact(l.mcapUsd)} cap` : "No USD price"} · {timeAgo(l.createdAt)}{l.antiSnipe ? " · anti-snipe" : ""}{l.allowlist ? " · allowlist" : ""}</span>
                </span>
                {!l.migrated && <MaxWalletBadge bps={l.maxWalletBps} />}
                {l.migrated && <span className="rounded-full border border-[#3ee08f]/50 px-2 py-0.5 text-[10px] font-semibold text-[#3ee08f]">Graduated</span>}
              </div>
              <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-valuenow={Math.round(l.progress * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={`${l.symbol} bonding curve progress`}>
                <span className="block h-full rounded-full" style={{ width: `${Math.max(1, l.progress * 100)}%`, background: "linear-gradient(90deg,#EC796B,#F4A48B)" }} />
              </div>
              <span className="num mt-1 block text-[10.5px] text-mut">{l.migrated ? "Liquidity locked on Ekubo" : `${(l.progress * 100).toFixed(1)}% to graduation`}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
