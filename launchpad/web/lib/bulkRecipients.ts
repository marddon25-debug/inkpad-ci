// Shared recipient-list parser for the bulk bridge tools (LI.FI any->any and the Arc CCTP path).
// Pure: no React, no wallet - the node test loads it directly, and both UIs share one set of rules
// so a list that parses in one parses in the other. One "address,amount" per line, CSV-friendly
// (comma / semicolon / whitespace / tab separated), de-duplicated, with a human reason per reject.
import { isAddress, getAddress } from "viem";
import { recipientBlockReason } from "./recipientSafety";

export interface BulkRecipient { address: string; amount: string }
export interface ParsedRecipients { rows: BulkRecipient[]; errors: string[] }

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** Parse "address,amount" / "address amount" / "address<TAB>amount" lines into checksummed,
 *  de-duplicated recipients. `max` caps the row count (extra rows are reported, not silently cut). */
export function parseRecipients(text: string, max: number): ParsedRecipients {
  const rows: BulkRecipient[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const [i, line] of lines.entries()) {
    if (rows.length >= max) { errors.push(`Only the first ${max} rows are used.`); break; }
    const parts = line.split(/[,;\s\t]+/).map((s) => s.replace(/^["']|["']$/g, "")).filter(Boolean);
    // skip a CSV header row rather than reporting it as an error
    if (parts.length && !isAddress(parts[0]) && /^(address|wallet|recipient|to)/i.test(parts[0])) continue;
    const [addr, amt] = [parts[0] ?? "", parts[1] ?? ""];
    if (!isAddress(addr)) { errors.push(`Line ${i + 1}: "${short(addr)}" isn't a valid address`); continue; }
    const blocked = recipientBlockReason(addr);
    if (blocked) { errors.push(`Line ${i + 1}: ${blocked}`); continue; }
    if (!amt || !(Number(amt) > 0) || !isFinite(Number(amt))) { errors.push(`Line ${i + 1}: missing/invalid amount`); continue; }
    const key = getAddress(addr).toLowerCase();
    if (seen.has(key)) { errors.push(`Line ${i + 1}: duplicate address ${short(addr)}`); continue; }
    seen.add(key);
    rows.push({ address: getAddress(addr), amount: amt });
  }
  return { rows, errors };
}
