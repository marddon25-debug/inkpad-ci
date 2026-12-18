import clsx from "clsx";
import { BADGES, type BadgeKind, type BadgeState } from "@/lib/client/badges";
import { Check, ShieldCheck, Info } from "./icons";

// The one place a platform badge is drawn. Token cards, profiles and the feed import this
// so the wording, the colour and the qualifier can never drift apart per surface.
//
// The two badges are drawn in DIFFERENT colours and carry DIFFERENT words on purpose:
//   KYC (green, tick)      - a document was checked. A fact.
//   Vetted (violet, shield) - our read on the team. An OPINION, and the chip says so.
// Neither is a claim about the token's price, and both carry a qualifier in the tooltip.

const UI: Record<BadgeKind, { cls: string; Icon: (p: { size?: number }) => JSX.Element; text: string }> = {
  kyc: { cls: "border-up/40 bg-up/10 text-up", Icon: Check, text: "KYC" },
  // "(opinion)" rides IN the label, not only in a tooltip a phone will never show.
  vetted: { cls: "border-acc2/40 bg-acc2/10 text-acc2", Icon: ShieldCheck, text: "Vetted (opinion)" },
};

export function BadgeChip({ kind, className }: { kind: BadgeKind; className?: string }) {
  const ui = UI[kind];
  const meta = BADGES[kind];
  const { Icon } = ui;
  return (
    <span className={clsx("chip", ui.cls, className)} title={`${meta.what} ${meta.qualifier}`}>
      <Icon size={11} /> {ui.text}
    </span>
  );
}

/** Both badges an address holds, in a fixed order. Renders nothing when it holds neither. */
export function BadgeChips({ state, className }: { state: BadgeState; className?: string }) {
  if (!state?.kyc && !state?.vetted) return null;
  return (
    <span className={clsx("inline-flex flex-wrap items-center gap-1.5", className)}>
      {state.kyc && <BadgeChip kind="kyc" />}
      {state.vetted && <BadgeChip kind="vetted" />}
    </span>
  );
}

/** The qualifier line. Any surface that shows a badge shows this too - the badge is a
 *  platform attestation, and people read attestations as safety. */
export function BadgeNote({ state, className }: { state: BadgeState; className?: string }) {
  if (!state?.kyc && !state?.vetted) return null;
  const text = state.vetted ? BADGES.vetted.qualifier : BADGES.kyc.qualifier;
  return (
    <p className={clsx("hint flex items-start gap-1.5", className)}>
      <Info size={11} className="mt-px shrink-0" />
      {text}
    </p>
  );
}
