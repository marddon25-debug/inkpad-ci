// The one status chip a chain wears next to its logo, everywhere chains are listed: "Coming soon"
// for a chain whose pad is not deployed, "Testnet" for a live test network, nothing for a live
// mainnet. One component so the wording and the look never drift between surfaces.
import clsx from "clsx";
import { BADGE_TEXT, badgeOf, type ChainBadge, type Network } from "@/lib/networks";

export function ChainStatusChip({ badge, network, className = "" }: {
  badge?: ChainBadge;
  network?: Pick<Network, "status" | "mainnet">;
  className?: string;
}) {
  const b = badge !== undefined ? badge : network ? badgeOf(network) : null;
  if (!b) return null;
  return (
    <span
      className={clsx(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-1.5 py-px text-[9.5px] font-bold uppercase leading-[1.35] tracking-wide",
        b === "soon" ? "border-acc2/35 bg-acc2/10 text-acc2" : "border-white/15 bg-white/[0.05] text-mut",
        className,
      )}
    >
      {BADGE_TEXT[b]}
    </span>
  );
}
