"use client";
// "Vetted by STARKPad team" + "SAFU" pills, together, for a token STARKPad's team vetted; hidden by any red flag
// (look-alike, not effectively locked, failed token check): lib/starknet/vetBadges.ts. Styled like the board's pills
// and HolderBadge. The brand stays "STARKPad" (no uppercase transform on that pill).
import { useT } from "@/lib/i18n/client";
import { lookalikeOf } from "@/lib/starknet/lookalike";
import { SAFU_LABEL, SAFU_TIP, VETTED_TEAM_LABEL, vetBadgesOn, type VetFlags } from "@/lib/starknet/vetBadges";

export function VetBadges({ vetted, r, note, className = "", ...flags }: VetFlags & {
  vetted: unknown;
  /** the row, to run the look-alike rule on (when `lookalike` isn't given) */
  r?: { token?: string; symbol: string; name?: string; official?: boolean; source?: string };
  note?: string;
  className?: string;
}) {
  const { t } = useT();
  const lookalike = flags.lookalike ?? (r ? lookalikeOf(r) : "");
  if (!vetBadgesOn(vetted, { ...flags, lookalike })) return null;
  const label = t(VETTED_TEAM_LABEL);
  return (
    <>
      <span data-vetted-team title={note ? `${label}: ${note}` : label} className={`shrink-0 whitespace-nowrap rounded-full border border-[#EC796B]/60 px-1.5 py-px text-[9px] font-bold text-[#EC796B] ${className}`}>{label}</span>
      <span data-safu title={t(SAFU_TIP)} aria-label={`${SAFU_LABEL}: ${t(SAFU_TIP)}`} className={`shrink-0 rounded-full bg-[#3ee08f]/20 px-1.5 py-px text-[9px] font-bold text-[#3ee08f] ${className}`}>{SAFU_LABEL}</span>
    </>
  );
}
