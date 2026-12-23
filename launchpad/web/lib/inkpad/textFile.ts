// A file somebody picks, as text: as spreadsheets and wallet apps save it, UTF-8 or UTF-16 with its mark in front.
// Tested in scripts/inkpad-own-wallets.test.mjs.
const MOST = 2_000_000;
export async function inkFileText(f: Blob): Promise<string> {
  if (f.size > MOST) throw new Error("This file is too large. Up to 2 MB.");
  const b = new Uint8Array(await f.arrayBuffer());
  if (b[0] === 0x50 && b[1] === 0x4b) throw new Error("This is a spreadsheet file. Save it as CSV first.");
  return new TextDecoder(b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "utf-8").decode(b);
}
/** What the picker offers. (a phone goes by the kind, not by the ending) */
export const INK_TEXT_FILES = ".csv,.txt,.tsv,.json,text/csv,text/plain,text/comma-separated-values,application/json";
