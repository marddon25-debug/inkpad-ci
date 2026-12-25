// New wallets on their way from the page that makes them (components/inkpad/InkWalletMaker.tsx) to the launch form in another tab: their
// addresses, for the wallet they were made for, once. Nothing here ever has a key. Tested in scripts/inkpad-maker.test.mjs.
const PLACE = "ink:drop:made", ADDR = /^0x[0-9a-fA-F]{40}$/;
/** Longer than this they do not wait: a list that turns up days later is one that nobody remembers. */
const KEEP_MS = 60 * 60_000;

/** What stands there for this wallet, and not for too long. null: nothing of its own. */
function waiting(owner: string): string[] | null {
  const v = JSON.parse(localStorage.getItem(PLACE) ?? "null") as { owner?: unknown; at?: unknown; wallets?: unknown } | null;
  if (!v || v.owner !== owner.toLowerCase()) return null;
  const age = Date.now() - Number(v.at);
  return age >= 0 && age < KEEP_MS && Array.isArray(v.wallets) ? v.wallets.filter((w): w is string => typeof w === "string" && ADDR.test(w)) : [];
}

/** They come to those that nobody has taken yet. false: this browser keeps nothing for the page. */
export function inkGiveMade(owner: string, wallets: readonly string[]): boolean {
  let stood: string[] = [];
  try { stood = waiting(owner) ?? []; } catch { /* (nothing that can be read) */ }
  try { localStorage.setItem(PLACE, JSON.stringify({ owner: owner.toLowerCase(), at: Date.now(), wallets: [...new Set([...stood, ...wallets])] })); return true; } catch { return false; }
}

/** Nobody has taken them yet. */
export const inkMadeWaits = (): boolean => { try { return localStorage.getItem(PLACE) !== null; } catch { return false; } };

/** What waits for this wallet, taken away with it. []: nothing. */
export function inkTakeMade(owner: string): string[] {
  try { const all = waiting(owner); if (all) localStorage.removeItem(PLACE); return all ?? []; } catch { return []; }
}
