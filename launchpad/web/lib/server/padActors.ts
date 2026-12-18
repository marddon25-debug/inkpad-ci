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

// ── Who RECEIVED a buy made for another wallet ────────────────────────────────────────────────────────────────────
// A launch can buy for several wallets in one transaction. Two shapes, both seen on Ink:
//   - the pad itself buys for each wallet: it records every buy under the SIGNER and sends the tokens straight to
//     the wallet, in the token Transfer just before the buy's own event (seen live, 18 December 2026);
//   - the bundler calls the pad once per wallet: the pad records the buy under the BUNDLER, which then hands the
//     wallet what it bought, in the first token Transfer out of the bundler after the buy and before its next one.
// Either way the row belongs to the wallet the tokens went to. A transfer answers one buy; a transfer to one of the
// pad's contracts, to zero or to the dead address answers none.
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
type AnyLog = { address: string; topics: readonly string[]; logIndex: number | string | bigint | null };
const idx = (v: AnyLog["logIndex"]): number => (v === null || v === undefined ? -1 : Number(BigInt(v as any)));
const topicAddr = (t: string | undefined): string => (t && t.length === 66 ? "0x" + t.slice(26).toLowerCase() : "");
const NOBODY = /^0x0{40}$|^0x0{36}dead$/;

/** logIndex of a buy -> the wallet that received it. Buys with no readable hand-over are left out. */
export function buyRecipients(logs: readonly AnyLog[], token: string, buys: readonly { logIndex: number; trader: string }[], ours: Set<string>): Map<number, string> {
  const out = new Map<number, string>();
  const tok = token.toLowerCase();
  const moves = logs
    .filter((l) => l.address.toLowerCase() === tok && l.topics[0] === TRANSFER_TOPIC && l.topics.length >= 3)
    .map((l) => ({ at: idx(l.logIndex), from: topicAddr(l.topics[1]), to: topicAddr(l.topics[2]), used: false }))
    .filter((m) => m.at >= 0)
    .sort((a, b) => a.at - b.at);
  const real = (to: string) => !!to && !ours.has(to) && !NOBODY.test(to);
  const sorted = [...buys].sort((x, y) => x.logIndex - y.logIndex);
  sorted.forEach((b, i) => {
    const via = b.trader.toLowerCase();
    if (ours.has(via)) {
      const next = sorted.slice(i + 1).find((x) => x.trader.toLowerCase() === via)?.logIndex ?? Infinity;
      const m = moves.find((x) => !x.used && x.from === via && real(x.to) && x.at > b.logIndex && x.at < next);
      if (m) { m.used = true; out.set(b.logIndex, m.to); }
      return;
    }
    // recorded under a wallet: the token transfer nearest before the buy's event, when the pad sent it
    const prev = i > 0 ? sorted[i - 1].logIndex : -1;
    const before = moves.filter((x) => x.at > prev && x.at < b.logIndex);
    const m = before[before.length - 1];
    if (m && !m.used && ours.has(m.from) && real(m.to)) { m.used = true; out.set(b.logIndex, m.to); }
  });
  return out;
}

/** The trader to show for a BUY: the wallet that received the tokens when that was read; else the event's own
 *  trader, or the signer when the event names one of the pad's contracts; "" when nothing usable was read (the page
 *  shows "-"). Never one of the pad's contracts. */
export function shownBuyer(eventTrader: string, recipient: string | undefined, signer: string | undefined, ours: Set<string>): string {
  if (recipient && !ours.has(recipient.toLowerCase())) return recipient;
  if (!ours.has(eventTrader.toLowerCase())) return eventTrader;
  return signer && !ours.has(signer.toLowerCase()) ? signer : "";
}
