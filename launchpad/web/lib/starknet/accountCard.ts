// What a wallet's STARKPad account card shows (components/starknet/VirtualWallet.tsx), pure. Owner 2026-12-10: the
// account a wallet opened before is shown with its holdings WITHOUT any signature (balances are public reads); only
// trading needs the one signature. Imports nothing.

export type CardKind = "evm" | "solana";
export interface CardView {
  /** open: unlocked in this tab; remembered: this browser knows its address (read-only, no signature); new: unknown */
  mode: "open" | "remembered" | "new";
  /** the address whose holdings are read (null: nothing to show until the first signature) */
  address: string | null;
  /** the copy button shows (a remembered address that was never confirmed is shown but not offered as a deposit target) */
  canCopy: boolean;
  /** copying asks the wallet once first: the address is a deposit target and no open has reproduced it yet */
  copyConfirms: boolean;
}

const same = (kind: CardKind, a: string, b: string) => (kind === "evm" ? a.toLowerCase() === b.toLowerCase() : a === b);

export function accountCardView(o: {
  kind: CardKind;
  source: string;
  info: { kind: CardKind; source: string; address: string; confirmed: boolean } | null;
  remembered: { address: string; confirmed: boolean } | null;
}): CardView {
  if (o.info && o.info.kind === o.kind && same(o.kind, o.info.source, o.source))
    return { mode: "open", address: o.info.address, canCopy: true, copyConfirms: !o.info.confirmed };
  if (o.remembered) return { mode: "remembered", address: o.remembered.address, canCopy: o.remembered.confirmed, copyConfirms: false };
  return { mode: "new", address: null, canCopy: false, copyConfirms: false };
}
