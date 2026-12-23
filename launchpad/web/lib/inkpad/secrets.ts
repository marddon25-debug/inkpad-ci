// What must never leave the browser: a wallet's private key or recovery phrase, pasted into the wrong field. Keys belong into the
// Bundler's import box alone (components/inkpad/InkOwnWallets.tsx); every other field gives them back (InkKeyGuard.tsx), nothing is
// asked of a server with one in it, and no report of an error carries one.
// Pure: tested in scripts/inkpad-secrets.test.mjs.

/** Signs nobody sees and a copied text can carry. */
const UNSEEN = /[\u00ad\u200b-\u200f\u2060\ufeff]/g;
/** Words of a text; a path or an address on the web stays one word, so the hash in a transaction's link is not taken for a key. */
const words = (text: string): string[] => text.replace(UNSEEN, "").split(/[^0-9a-zA-Z/]+/).filter(Boolean);
/** A key of Ink, Ethereum and the like has 64 of these signs. One that lost a few on the way gives the wallet away as well. (a
 *  token's or a wallet's address has 40) */
const HEX_KEY = /^(?:0[xX])?[0-9a-fA-F]{52,80}$/;
/** Solana's, and Bitcoin's as wallet apps show it. */
const OTHER_KEY = /^(?:[1-9A-HJ-NP-Za-km-z]{80,90}|[5KL][1-9A-HJ-NP-Za-km-z]{50,51})$/;
const isKey = (w: string): boolean => HEX_KEY.test(w) || (OTHER_KEY.test(w) && /[0-9]/.test(w) && /[A-Z]/.test(w) && /[a-z]/.test(w));

/** A private key stands in this text. */
export const inkHasKey = (text: string): boolean => words(text).some(isKey);

/** Words that people's sentences are full of and a recovery phrase never has. */
const PLAIN = /^(the|and|for|with|from|your|you|our|are|its|has|was|were|will|not|but|get|who|they|their|them|been|than|when|which|would|could|more|most)$/;
/** A recovery phrase: 12, 15, 18, 21 or 24 short words, and nothing else but their numbers. */
export function inkIsPhrase(text: string): boolean {
  const w = text.replace(UNSEEN, "").trim().toLowerCase().split(/[\s,;]+/).filter((x) => x && !/^\d{1,2}[.):]?$/.test(x));
  return w.length >= 12 && w.length <= 24 && w.length % 3 === 0 && w.every((x) => /^[a-z]{3,8}$/.test(x) && !PLAIN.test(x));
}
export const inkIsSecret = (text: string): boolean => inkHasKey(text) || inkIsPhrase(text);

/** The text without the keys in it. */
export const inkWithoutKeys = (text: string): string => (inkHasKey(text) ? text.replace(UNSEEN, "").replace(/[0-9a-zA-Z/]+/g, (w) => (isKey(w) ? "" : w)).trim() : text);

/** The text of a report, for a server's log: no long code in it, and nothing long that somebody typed and an error repeated. */
export const inkHideSecrets = (text: string): string => text.replace(UNSEEN, "")
  .replace(/(^|[^0-9a-zA-Z])(["'`])((?:(?!\2)[^\n]){46,}?)\2/g, "$1$2…$2")
  .replace(/[0-9a-zA-Z+_=-]{45,}/g, "…");
