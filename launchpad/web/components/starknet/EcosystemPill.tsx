// The "STARKs Ecosystem" pill (lib/starknet/featuredTokens.ts ecosystemTagOf): a small coral-outline tag on every
// surface a tagged token renders. Nothing for any other token.
import clsx from "clsx";
import { ECOSYSTEM_HINT, ecosystemTagOf } from "@/lib/starknet/featuredTokens";

export function EcosystemPill({ token, className }: { token: string | null | undefined; className?: string }) {
  const tag = ecosystemTagOf(token);
  if (!tag) return null;
  return <span title={ECOSYSTEM_HINT} className={clsx("inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-px text-[9.5px] font-semibold leading-4 text-[#EC796B] ring-1 ring-inset ring-[#EC796B]/55", className)} data-ecosystem-tag>{tag}</span>;
}
