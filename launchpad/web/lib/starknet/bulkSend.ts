// STARKPad bulk send (pure): a pasted recipient list → checked transfers, packed into as few multicalls as the
// sender's account allows (lib/starknet/bulkPlan.ts, measured limits). No fee, no contract of ours: plain ERC-20 transfers.
import { snAddress, u256 } from "@/lib/starknet/encode";
import { chunkRows, TRANSFERS_PER_TX } from "@/lib/starknet/bulkPlan";

/** Transfers per multicall when the sender's account class isn't known yet (the Argent-safe figure, 149 measured). */
export const BULK_PER_TX = TRANSFERS_PER_TX.unknown;
export const BULK_MAX = 2_000;

export interface BulkRow { line: number; to: string; raw: bigint }
export interface BulkPlan { rows: BulkRow[]; errors: string[]; total: bigint; duplicates: number }

/** "1.5" → raw units at `decimals`, exactly; null when it isn't a plain positive number with ≤ decimals places. */
export function toRaw(s: string, decimals: number): bigint | null {
  const t = s.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m || (m[2] ?? "").length > decimals) return null;
  const v = BigInt(m[1] + (m[2] ?? "").padEnd(decimals, "0"));
  return v > 0n ? v : null;
}

/**
 * One recipient per line: "address amount" (comma, space, tab or semicolon between), or just "address" when
 * `each` (an amount for everyone) is given. Blank lines and "#" comments are skipped. A repeated address is kept
 * (it receives twice) but counted, so the page can say so.
 */
export function parseBulk(text: string, decimals: number, each?: string): BulkPlan {
  const rows: BulkRow[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  const eachRaw = each && each.trim() ? toRaw(each, decimals) : null;
  if (each && each.trim() && eachRaw === null) errors.push(`"${each.trim()}" isn't an amount (up to ${decimals} decimals).`);
  String(text).split(/\r?\n/).forEach((l, i) => {
    const line = l.replace(/#.*/, "").trim();
    if (!line) return;
    const [addr, amt, extra] = line.split(/[\s,;]+/);
    const to = snAddress(addr);
    if (!to) return void errors.push(`Line ${i + 1}: "${addr.slice(0, 20)}" isn't a Starknet address.`);
    if (extra !== undefined) return void errors.push(`Line ${i + 1}: one address and one amount per line.`);
    const raw = amt !== undefined ? toRaw(amt, decimals) : eachRaw;
    if (raw === null) return void errors.push(amt !== undefined ? `Line ${i + 1}: "${amt}" isn't an amount (up to ${decimals} decimals).` : `Line ${i + 1}: no amount (add one, or set an amount for everyone).`);
    if (seen.has(to)) duplicates++;
    seen.add(to);
    rows.push({ line: i + 1, to, raw });
  });
  if (rows.length > BULK_MAX) errors.push(`At most ${BULK_MAX} recipients per run (${rows.length} pasted).`);
  return { rows, errors, total: rows.reduce((a, r) => a + r.raw, 0n), duplicates };
}

export type SnCall = { contract_address: string; entry_point: string; calldata: string[] };
/** One multicall's transfers. */
export function transferCalls(token: string, rows: readonly { to: string; raw: bigint }[]): SnCall[] {
  const t = snAddress(token);
  if (!t) throw new Error("bad token");
  return rows.map((r) => ({ contract_address: t, entry_point: "transfer", calldata: [r.to, ...u256(r.raw)] }));
}
/** The transfers as the fewest, evenly sized multicalls of at most `perTx` (default: the Argent-safe figure). */
export function bulkCalls(token: string, rows: readonly BulkRow[], perTx: number = BULK_PER_TX): SnCall[][] {
  if (!snAddress(token)) throw new Error("bad token");
  return chunkRows(rows, perTx).map((c) => transferCalls(token, c));
}
