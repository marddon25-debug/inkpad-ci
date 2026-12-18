// What a page for a chain outside the wallet allowlist (lib/walletChains.ts) shows where its
// connect button was: one plain line, not a button that leads nowhere.
import clsx from "clsx";
import { Info } from "@/components/icons";
import { WALLET_CHAINS_NOTE } from "@/lib/walletChains";

export function WalletChainNote({ className }: { className?: string }) {
  return (
    <p className={clsx("flex items-start gap-1.5 text-[12px] leading-snug text-mut", className)} data-wallet-chain-note>
      <Info size={13} className="mt-0.5 shrink-0" />
      <span>{WALLET_CHAINS_NOTE}.</span>
    </p>
  );
}
