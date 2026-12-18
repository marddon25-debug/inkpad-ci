// One line of a pasted "address, amount" list (comma, tab, space or semicolon between them). The amount may carry
// thousands separators as spreadsheets export them ("1,000", "2,500.50"); anything else after the amount is refused,
// so "0xabc, 1,000" can never quietly become 1.

import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";

/** [address, amount or undefined]; throws on an extra value. `n` is the 1-based line number for the message. */
export function splitListLine(line: string, n: number): [string, string | undefined] {
  const m = line.trim().match(/^(\S+?)(?:[\s,;]+(.*))?$/);
  const addr = (m?.[1] ?? "").replace(/[,;]+$/, "");
  const rest = (m?.[2] ?? "").trim();
  // never a wallet whose key is public, a burn address or a sweeper (lib/recipientSafety.ts)
  const blocked = recipientBlockReason(addr) ?? solRecipientBlockReason(addr);
  if (blocked) throw new Error(`Line ${n}: ${blocked}`);
  if (!rest) return [addr, undefined];
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(rest)) return [addr, rest.replace(/,/g, "")];
  if (/^\d*\.?\d+$|^\d+\.$/.test(rest)) return [addr, rest];
  throw new Error(`Line ${n}: "${rest.slice(0, 24)}" is not one amount (write 1000 or 1,000).`);
}
