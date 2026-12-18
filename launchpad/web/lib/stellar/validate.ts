// Client-side mirror of contracts/stellar/pad_launch/pad/src/validate.rs, checked on the UTF-8
// BYTES the contract sees, so anything outside printable ASCII (ZWJ, NBSP, Cyrillic look-alikes)
// is refused before a wallet ever opens. Pure.

export const MAX_NAME = 32;
export const MAX_SYMBOL = 10;
export const MAX_URI = 256;
export const MAX_DESCRIPTION = 500;
/** Roots refused as symbols and names (case-insensitive), also with a digit or "E"+digits
 *  suffix (USDC0, USDCe, XLM2, EURC10). */
export const RESERVED_SYMBOLS = ["XLM", "NATIVE", "USDC", "USDT", "EURC", "PYUSD", "LUMENS", "AQUA", "YXLM", "YUSDC", "USDT0"];
/** Extra roots for names only, compared with spaces and punctuation removed. */
export const RESERVED_NAMES = ["USDCOIN", "TETHER", "TETHERUSD", "STELLAR", "STELLARLUMENS"];
/** Markup characters refused in names and descriptions. */
const MARKUP = new Set([..."<>\"'`"].map((c) => c.charCodeAt(0)));

const utf8 = (s: string) => new TextEncoder().encode(s);
const isAlnum = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** validate.rs reserved_root: equals a root, or root + digits, or root + "E"/"e" + digits. */
export function reservedRoot(norm: string, roots: readonly string[]): boolean {
  const up = norm.toUpperCase();
  return roots.some((r) => {
    if (!up.startsWith(r)) return false;
    const rest = up.slice(r.length);
    return /^\d*$/.test(rest) || /^E\d*$/.test(rest);
  });
}

/** 1-32 printable ASCII without < > " ' `, no leading/trailing/double spaces, not a reserved name. */
export function validName(s: string): boolean {
  const b = utf8(s);
  if (b.length === 0 || b.length > MAX_NAME) return false;
  if (b[0] === 0x20 || b[b.length - 1] === 0x20) return false;
  let prev = false;
  let norm = "";
  for (const c of b) {
    if (c < 0x20 || c > 0x7e || MARKUP.has(c)) return false;
    if (isAlnum(c)) norm += String.fromCharCode(c);
    const sp = c === 0x20;
    if (sp && prev) return false;
    prev = sp;
  }
  return !(reservedRoot(norm, RESERVED_SYMBOLS) || reservedRoot(norm, RESERVED_NAMES));
}

/** 1-10 of [A-Za-z0-9], not a reserved root. */
export function validSymbol(s: string): boolean {
  const b = utf8(s);
  if (b.length === 0 || b.length > MAX_SYMBOL) return false;
  for (const c of b) if (!isAlnum(c)) return false;
  return !reservedRoot(s, RESERVED_SYMBOLS);
}

const BANNED = new Set([..."@\\\"'<>^`{|}"].map((c) => c.charCodeAt(0)));

/** https:// | ipfs:// | ar:// + >= 1 byte, <= 256 bytes, bytes 0x21-0x7E minus @ \ " ' < > ^ ` { | }.
 *  `required = false` accepts "". */
export function validUri(s: string, required: boolean): boolean {
  const b = utf8(s);
  if (b.length === 0) return !required;
  if (b.length > MAX_URI) return false;
  const prefix = ["https://", "ipfs://", "ar://"].find((p) => s.startsWith(p));
  if (!prefix || b.length === prefix.length) return false;
  for (const c of b) if (c < 0x21 || c > 0x7e || BANNED.has(c)) return false;
  return true;
}

/** <= 500 bytes of printable ASCII (no < > " ' `) or newline. */
export function validDescription(s: string): boolean {
  const b = utf8(s);
  if (b.length > MAX_DESCRIPTION) return false;
  for (const c of b) if (!((c >= 0x20 && c <= 0x7e && !MARKUP.has(c)) || c === 0x0a)) return false;
  return true;
}

export interface LaunchMeta { name: string; symbol: string; icon: string; description: string; website: string }

/** The first problem with the metadata in plain words, or "" when the contract will accept it. */
export function metaProblem(m: LaunchMeta): string {
  if (!validName(m.name)) {
    const norm = m.name.replace(/[^A-Za-z0-9]/g, "");
    return /^[\x20-\x7e]+$/.test(m.name) && !/[<>"'`]/.test(m.name) && (reservedRoot(norm, RESERVED_SYMBOLS) || reservedRoot(norm, RESERVED_NAMES))
      ? "That name is reserved: it reads as the network's own asset or a stablecoin."
      : "Name: 1 to 32 plain characters (letters, digits, punctuation except < > \" ' `), no leading, trailing or double spaces.";
  }
  if (!validSymbol(m.symbol)) {
    return /^[A-Za-z0-9]{1,10}$/.test(m.symbol)
      ? `The ticker ${m.symbol.toUpperCase()} is reserved (it reads as the network's own asset or a stablecoin).`
      : "Ticker: 1 to 10 letters or digits (A-Z, 0-9).";
  }
  if (!validUri(m.icon, true)) return "Image: an https://, ipfs:// or ar:// link of at most 256 plain characters (no spaces, @, quotes or brackets).";
  if (!validUri(m.website, false)) return "Website: leave it empty, or an https://, ipfs:// or ar:// link of at most 256 plain characters.";
  if (!validDescription(m.description)) return "Description: at most 500 plain characters (no emoji, accented letters or < > \" ' `).";
  return "";
}
