/** The "pro launch" form fields shared by the Sui and Aptos creator panels, parsed EXACTLY.
 *
 * Percentages become basis points and minutes become seconds (or ms) as BigInts, with no float
 * in between; anything that is not a plain number reads as invalid (null), never as 0. Pure, so
 * node tests import it directly.
 */

/** "2.5" -> 250n bps; "" -> 0n; anything else (negative, exponent, >2 decimals) -> null. */
export function parsePercentBps(text: string): bigint | null {
  const t = String(text ?? "").trim();
  if (t === "") return 0n;
  const m = /^(\d{1,5})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0") || "0");
}

/** "15" -> 900n seconds; "0.5" -> 30n; "" -> 0n; anything else -> null. */
export function parseMinutesSecs(text: string): bigint | null {
  const t = String(text ?? "").trim();
  if (t === "") return 0n;
  const m = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const hundredths = BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0") || "0");
  return (hundredths * 60n) / 100n;
}

/** Addresses typed one per line (or comma/space separated); blanks dropped, order kept. */
export function parseAddressList(text: string): string[] {
  return String(text ?? "").split(/[\s,;]+/).map((a) => a.trim()).filter(Boolean);
}

export interface BundleRowText { recipient: string; amount: string }

/** Bundle rows as typed -> legs with exact raw amounts. Fully blank rows are ignored; a row with
 *  only one of its two fields, or an amount that does not parse, is an error naming the row. */
export function parseBundleRows(
  rows: BundleRowText[],
  parse: (text: string) => bigint | null,
  isAddress: (a: string) => boolean,
  max: number,
): { legs: { recipient: string; amount: bigint }[]; error: string | null } {
  const legs: { recipient: string; amount: bigint }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const to = String(r.recipient ?? "").trim();
    const amt = String(r.amount ?? "").trim();
    if (!to && !amt) continue;
    if (!to || !isAddress(to)) return { legs, error: `Bundled buy ${i + 1}: enter the recipient's address (0x…).` };
    const raw = parse(amt);
    if (raw === null || raw <= 0n) return { legs, error: `Bundled buy ${i + 1}: enter an amount like 1 or 0.5.` };
    legs.push({ recipient: to, amount: raw });
  }
  if (legs.length > max) return { legs, error: `At most ${max} bundled buys.` };
  return { legs, error: null };
}
