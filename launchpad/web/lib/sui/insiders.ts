/** Pure half of the Sui insider scan (lib/server/sui/devWallets.ts). */
// Same as lib/devWallets.ts `canonical` (kept local so node tests import this file with no alias/extension issues).
const canonical = (a: string) => {
  const s = String(a ?? "").trim().toLowerCase();
  return /^0x[0-9a-f]+$/.test(s) ? "0x" + (s.slice(2).replace(/^0+/, "") || "0") : s;
};

export type SuiTxBalances = { transaction: { sender: { address: string } | null; effects: { balanceChanges: { nodes: { owner: { address: string } | null; coinType: { repr: string } | null; amount: string }[] } } | null } | null };

const sameType = (a: string, b: string) => a.replace(/^0x0*/, "").toLowerCase() === b.replace(/^0x0*/, "").toLowerCase();

/** Recipients (positive balance change of `coinType`, not the sender) of each digest. */
export function recipientsOf(r: SuiTxBalances, coinType: string): string[] {
  const t = r.transaction;
  const sender = canonical(t?.sender?.address ?? "");
  const out = new Set<string>();
  for (const n of t?.effects?.balanceChanges.nodes ?? []) {
    const who = n.owner?.address;
    if (!who || !n.coinType || !sameType(n.coinType.repr, coinType)) continue;
    if (BigInt(n.amount) > 0n && canonical(who) !== sender) out.add(canonical(who));
  }
  return [...out];
}
