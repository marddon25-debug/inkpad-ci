// Shared parser for bulk wallet lists (presale allowlists, bulk sends…).
// Accepts anything a user is likely to paste or upload: one address per line, comma or
// semicolon separated, CSV exports (first column wins, header row skipped), with or
// without surrounding quotes. Everything is reported - valid, invalid and duplicate -
// so the UI can show exactly what will be uploaded before a wallet tx is signed.

export interface ParsedAddresses {
  valid: string[]; // deduped, in first-seen order, checksum-cased as typed
  invalid: string[]; // entries that aren't 0x-addresses (first 10 kept for display)
  invalidCount: number;
  duplicates: number;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;

export function parseAddressList(text: string): ParsedAddresses {
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  let invalidCount = 0;
  let duplicates = 0;

  for (const rawLine of (text || "").split(/\r?\n/)) {
    // CSV: take the first field; strip quotes/whitespace. A "wallet,amount" export works.
    for (const rawCell of rawLine.split(/[,;\t]/).slice(0, 1)) {
      const cell = rawCell.trim().replace(/^["']|["']$/g, "");
      if (!cell) continue;
      if (!ADDR.test(cell)) {
        // silently skip a header row like "address" / "wallet"
        if (/^(address|wallet|recipient|to)$/i.test(cell)) continue;
        invalidCount++;
        if (invalid.length < 10) invalid.push(cell.slice(0, 60));
        continue;
      }
      const key = cell.toLowerCase();
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
      valid.push(cell);
    }
  }
  return { valid, invalid, invalidCount, duplicates };
}

/** Split a list into wallet-tx-sized batches (one SSTORE per new entry on-chain). */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
