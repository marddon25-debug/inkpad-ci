"use client";
import clsx from "clsx";
import { BadgeChips } from "@/components/BadgeChip";
import { ExternalLink, Check, Users } from "@/components/icons";
import { Avatar } from "@/components/ui";
import { shortAddr, fmtCompact, fmtUsd } from "@/lib/format";
import type { KolView } from "@/lib/client/kol";

// One approved creator. The numbers on this card are deliberately dull: reach is what THEY
// told us, and the only score is deliverables shipped. There is no price-performance stat
// here and there is not going to be one - see the note in lib/client/kol.ts.

export function KolCard({ kol, selected, onToggle }: { kol: KolView; selected?: boolean; onToggle?: (wallet: string) => void }) {
  const { stats } = kol;
  const pickable = !!onToggle;
  return (
    <div
      className={clsx(
        "glass flex flex-col gap-3 p-4 transition",
        pickable && "cursor-pointer hover:border-white/15",
        selected && "border-acc/50 bg-acc/[0.06]",
      )}
      onClick={pickable ? () => onToggle!(kol.wallet) : undefined}
      role={pickable ? "checkbox" : undefined}
      aria-checked={pickable ? !!selected : undefined}
      tabIndex={pickable ? 0 : undefined}
      onKeyDown={
        pickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onToggle!(kol.wallet);
              }
            }
          : undefined
      }
    >
      <div className="flex items-start gap-3">
        <Avatar address={kol.wallet} symbol={kol.handle.replace(/^@/, "")} size={40} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-display font-bold">{kol.handle}</span>
            {selected && <Check size={13} className="shrink-0 text-acc" />}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <BadgeChips state={kol.badges} />
            <span className="chip-ok">
              <Check size={11} /> Approved
            </span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="glass rounded-xl px-2 py-2">
          <div className="label">Reach</div>
          <div className="num mt-0.5 text-sm font-semibold">{fmtCompact(kol.reach)}</div>
          <div className="hint">self-reported</div>
        </div>
        <div className="glass rounded-xl px-2 py-2">
          <div className="label">Rate</div>
          <div className="num mt-0.5 text-sm font-semibold">{kol.rateUsd > 0 ? fmtUsd(kol.rateUsd) : "ask"}</div>
          <div className="hint">per campaign</div>
        </div>
        <div className="glass rounded-xl px-2 py-2">
          <div className="label">Delivered</div>
          <div className="num mt-0.5 text-sm font-semibold">
            {stats.delivered}/{stats.campaigns}
          </div>
          <div className="hint">deliverables</div>
        </div>
      </div>

      {kol.past && <p className="hint line-clamp-2">{kol.past}</p>}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-mut">
        <a
          href={kol.profileUrl}
          target="_blank"
          rel="noopener noreferrer nofollow"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1 text-acc hover:underline"
        >
          Profile <ExternalLink size={10} />
        </a>
        <span className="num">pays to {shortAddr(kol.payout)}</span>
      </div>
    </div>
  );
}

/** The compact byline used inside a campaign card. */
export function KolLine({ handle, wallet }: { handle: string; wallet: string }) {
  return (
    <span className="chip-mut">
      <Users size={11} /> {handle || shortAddr(wallet)}
    </span>
  );
}
