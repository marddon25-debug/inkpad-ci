// StarkTools address lists: what the user pastes or imports as CSV, checked line by line. ADDRESSES (and, where a tool
// asks for them, amounts) only: a file whose header names a key, a secret or a recovery phrase is refused whole, and so
// is any line that looks like one (a 12+ word phrase, "privateKey=..."), because a stark private key is also a 0x felt
// and cannot be told from an address by its shape. Nothing here keeps or sends what it reads. Pure (node:test:
// scripts/starktools.test.mjs).

/** The most addresses one read takes (500 wallets x 4 tokens = 40 multicalls through the site's RPC door). */
export const MAX_ADDRESSES = 500;

export interface ParsedList {
  /** normalised (0x + 64 hex), first time seen, in order */
  addresses: string[];
  /** the amount column as typed, same index as `addresses` ("" when the line had none) */
  amounts: string[];
  /** lines that are not a Starknet address: line number (1-based) and the reason */
  bad: { line: number; why: string }[];
  /** how many repeated addresses were dropped */
  duplicates: number;
  /** set when the whole input is refused (a key column, a recovery phrase, too many lines) */
  refused?: string;
}

/** 0x + 64 lowercase hex, or "" when `v` is not a Starknet address (0, or 2^251 and above, are not). */
export function normAddress(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const n = BigInt(s);
  if (n === 0n || n >= 1n << 251n) return "";
  return "0x" + n.toString(16).padStart(64, "0");
}

const KEY_HEADER = /\b(?:private[\s_-]*key|privkey|secret|seed|mnemonic|recovery|phrase|pk)\b/i;
const KEY_INLINE = /(?:private[\s_-]*key|privkey|secret|mnemonic)\s*[=:]/i;

/**
 * Reads a pasted list or a CSV: one entry per line, "address" or "address,amount" (comma, semicolon, tab or spaces
 * between). A first line naming columns (address, amount, wallet...) is skipped. Blank lines and lines starting with
 * "#" are ignored.
 */
export function parseAddressList(text: string, opts: { max?: number; amounts?: boolean } = {}): ParsedList {
  const max = opts.max ?? MAX_ADDRESSES;
  const out: ParsedList = { addresses: [], amounts: [], bad: [], duplicates: 0 };
  const lines = String(text ?? "").split(/\r?\n/);
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    if (KEY_INLINE.test(raw)) return { ...out, refused: `Line ${i + 1} holds a private key. StarkTools only takes addresses: remove keys from the file.` };
    const words = raw.split(/\s+/);
    if (words.length >= 12 && words.every((w) => /^[a-z]+$/.test(w))) return { ...out, refused: `Line ${i + 1} looks like a recovery phrase. Never paste one here: StarkTools only takes addresses.` };
    const cells = raw.split(/[,;\t]|\s+/).map((c) => c.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    if (!cells.length) continue;
    // a header row: the first cell is not hex
    if (!/^0x/i.test(cells[0])) {
      if (cells.some((c) => KEY_HEADER.test(c))) return { ...out, refused: "This file has a key or phrase column. StarkTools only takes addresses: export addresses only." };
      if (out.addresses.length === 0 && out.bad.length === 0 && cells.some((c) => /^(?:address|wallet|account|to|recipient|owner|holder)$/i.test(c))) continue;
      out.bad.push({ line: i + 1, why: "not a Starknet address" });
      continue;
    }
    const a = normAddress(cells[0]);
    if (!a) { out.bad.push({ line: i + 1, why: "not a Starknet address" }); continue; }
    if (seen.has(a)) { out.duplicates++; continue; }
    seen.add(a);
    if (out.addresses.length >= max) return { ...out, refused: `At most ${max} addresses at a time.` };
    out.addresses.push(a);
    out.amounts.push(opts.amounts ? (cells[1] ?? "") : "");
  }
  return out;
}

/** One CSV cell: no line breaks or separators, and never read as a spreadsheet formula (= + - @ tab lead). */
export function csvCell(v: string): string {
  const t = String(v).replace(/[\r\n,;]+/g, " ").trim();
  return /^[=+\-@\t]/.test(t) ? `'${t}` : t;
}

/** A CSV from a header and rows of cells (strings only: addresses and amounts). */
export function toCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  return [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n") + "\n";
}

/** Exact decimal of a raw amount (no float): 1500000000000000000n, 18 -> "1.5". */
export function rawToDec(raw: bigint, decimals: number): string {
  const neg = raw < 0n;
  const s = (neg ? -raw : raw).toString().padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals) || "0";
  const frac = decimals ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return (neg ? "-" : "") + (frac ? `${int}.${frac}` : int);
}

/** A typed decimal to raw units, exactly; null when it is not a plain non-negative decimal or has too many decimals. */
export function decToRaw(s: string, decimals: number): bigint | null {
  const t = String(s ?? "").trim();
  if (!/^\d+(?:\.\d*)?$|^\.\d+$/.test(t)) return null;
  const [i, f = ""] = t.split(".");
  if (f.length > decimals) return null;
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
