"use client";
// Token page card for an opted-in COMMUNITY TREASURY (flag NEXT_PUBLIC_ARC_COMMUNITY_TREASURY=1): the
// creator's disclosure, what the treasury holds, the governance rules, and a link to proposals & votes.
// Renders nothing when the flag is off or the token has no treasury. It does NOT relabel anything: the
// treasury's tokens were creator-funded at launch and the card says so; burner bundle wallets keep DEV.
import { useEffect, useState } from "react";
import Link from "next/link";
import { formatUnits, getAddress, type Address } from "viem";
import { CT_ON, ctDuration } from "@/lib/communityTreasury";
import { readTreasury, treasuryOf, type CtSummary } from "@/lib/client/communityTreasury";
import { ShieldCheck } from "@/components/icons";
import { visibleInterval } from "@/lib/client/visibleInterval";

const pct = (a: bigint, b: bigint) => (b === 0n ? "0%" : `${(Number((a * 10_000n) / b) / 100).toFixed(2)}%`);
const tok = (v: bigint) => Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 0 });
const usdc = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 2 });

export function useCommunityTreasury(token: string): CtSummary | null | undefined {
  const [s, setS] = useState<CtSummary | null | undefined>(CT_ON ? undefined : null);
  useEffect(() => {
    if (!CT_ON) return;
    let dead = false;
    const read = async () => {
      try {
        const t = await treasuryOf(getAddress(token));
        const v = t ? await readTreasury(t) : null;
        if (!dead) setS(v);
      } catch { if (!dead) setS((x) => x ?? null); }
    };
    void read();
    const id = visibleInterval(read, 60_000);
    return () => { dead = true; clearInterval(id); };
  }, [token]);
  return s;
}

export function CommunityTreasuryCard({ token, symbol }: { token: string; symbol: string }) {
  const s = useCommunityTreasury(token);
  if (!s) return null;
  const d = s.disclosure;
  const c = s.config;
  return (
    <div className="glass flex flex-col gap-2 p-3.5" data-testid="community-treasury-card">
      <div className="flex items-center gap-2 text-[13px] font-semibold text-fg">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-acc/10 text-acc"><ShieldCheck size={15} /></span>
        Community treasury
        <span className="chip-warn ml-auto text-[10px]" title="These tokens were bought with the creator's USDC at launch. They can only move when holders vote for it.">
          creator-funded · holder-controlled
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2 text-[11px]">
        <div><div className="text-mut">Holds</div><div className="font-mono text-fg">{tok(s.ownedTokens)} {symbol}</div><div className="text-mut">{pct(s.ownedTokens, s.totalSupply)} of supply</div></div>
        <div><div className="text-mut">USDC</div><div className="font-mono text-fg">${usdc(s.ownedUsdc)}</div></div>
        <div><div className="text-mut">Locked to vote</div><div className="font-mono text-fg">{pct(s.totalLocked, s.totalSupply)}</div></div>
      </div>
      {(d.creatorName || d.creatorRole || d.bundleNote || d.uri) ? (
        <div className="rounded-lg bg-white/[0.03] p-2 text-[11px]">
          <div className="text-mut">Creator disclosure (on-chain, signed by the creator&apos;s launch wallet)</div>
          {(d.creatorName || d.creatorRole) && <div className="text-fg">{[d.creatorName, d.creatorRole].filter(Boolean).join(" · ")}</div>}
          {d.bundleNote && <div className="text-fg/90">{d.bundleNote}</div>}
          {d.uri && <a className="text-acc underline" href={d.uri.startsWith("ipfs://") ? `https://ipfs.io/ipfs/${d.uri.slice(7)}` : d.uri} target="_blank" rel="noreferrer noopener">Full statement</a>}
        </div>
      ) : (
        <div className="text-[11px] text-mut">No creator disclosure published.</div>
      )}
      <p className="text-[10px] leading-snug text-mut">
        Sells and spends need a holder vote: {pct(BigInt(c.quorumBps), 10_000n)} of supply voting FOR, more FOR than AGAINST, then a {ctDuration(c.timelock)} timelock.
        Max {pct(BigInt(c.maxSpendBps), 10_000n)} of the treasury per proposal. The creator and {s.insiders.length - 1} declared bundle wallet{s.insiders.length === 2 ? "" : "s"} cannot vote.
      </p>
      <div className="mt-auto flex items-center gap-2">
        <Link href={`/token/${token}/treasury`} className="btn-primary px-3 py-1 text-[12px]">
          Proposals &amp; votes{s.proposalCount ? ` (${s.proposalCount})` : ""}
        </Link>
        <span className="truncate font-mono text-[10px] text-mut" title={s.treasury}>{(s.treasury as Address).slice(0, 10)}…</span>
      </div>
    </div>
  );
}
