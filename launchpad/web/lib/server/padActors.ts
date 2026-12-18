// The pad's own contracts on a chain, as a set of lowercase addresses.
//
// A trade sent through one of them is recorded by the pad under THAT contract (the pad's CurveTrade names its caller,
// and on Ink every site trade goes through the fee router), so a tape that trusts the event lists the router as the
// trader. Readers use this set to spot such a row and name the wallet that signed the transaction instead. None of
// these addresses is ever a trader or a holder a page may show. Pure: no imports. Tested in
// scripts/inkpad-pad-actors.test.mjs.
const ADDR = /^0x[0-9a-fA-F]{40}$/;

export function padContractSet(cfg: { contracts?: unknown } | null | undefined): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (typeof v === "string") { if (ADDR.test(v) && !/^0x0{40}$/.test(v)) out.add(v.toLowerCase()); return; }
    if (!v || typeof v !== "object" || depth > 4) return;
    for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1);
  };
  walk(cfg?.contracts, 0);
  return out;
}

/** The trader to show for a row: the event's own trader unless that is one of the pad's contracts, then the
 *  transaction's signer; "" when it is a pad contract and the signer could not be read (the page shows "-"). */
export function shownTrader(eventTrader: string, signer: string | undefined, ours: Set<string>): string {
  if (!ours.has(eventTrader.toLowerCase())) return eventTrader;
  return signer && !ours.has(signer.toLowerCase()) ? signer : "";
}
