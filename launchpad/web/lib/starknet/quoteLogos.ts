// The quote chips' logos (owner 2026-12-07: "everything needs to be with logos"; 2026-12-08: "strkbtc, zec needs to be
// with logo, like make sure all are with their logos").
//
// A pair coin STARKPad knows (its own table of pair tokens, lib/starknet/constants.ts) is resolved by its ADDRESS, and
// draws the local file (lib/coinLogos.ts): strkBTC and ZEC are not in the swap picker's token list, so their chips
// used to fall back to a letter. The canonical address also means a lookalike "STRK" in the list can never lend its
// logo to the chip. Any other symbol: the same Starknet token list the "Pay with" picker reads
// (/api/starknet/route?starknet=1), a logo'd entry first; none = no logo, and the chip draws a letter avatar
// (TokenAvatar), never a broken image. Pure: scripts/sp-select.test.mjs.
import { localTokenLogo } from "@/lib/coinLogos";
import { CORE_TOKENS, LAUNCH_QUOTES } from "@/lib/starknet/constants";

export interface ListTok { symbol: string; address: string; logo?: string }

/** symbol (upper case) -> a pair coin's canonical Starknet address and its symbol as written ("strkBTC"); the first listed wins. */
const KNOWN: ReadonlyMap<string, { address: string; symbol: string }> = (() => {
  const m = new Map<string, { address: string; symbol: string }>();
  for (const t of [...CORE_TOKENS, ...LAUNCH_QUOTES]) { const k = t.symbol.toUpperCase(); if (!m.has(k)) m.set(k, { address: t.address, symbol: t.symbol }); }
  return m;
})();
const same = (a: string | undefined, b: string) => { try { return !!a && BigInt(a) === BigInt(b); } catch { return false; } };

/** The canonical address of a pair coin by its symbol (any case), or undefined for a symbol STARKPad does not pair with. */
export const knownQuoteAddress = (symbol: string): string | undefined => KNOWN.get(String(symbol ?? "").toUpperCase())?.address;

/** Keyed by the symbol in upper case. `label` is the symbol as the coin writes it ("strkBTC", not "STRKBTC"). */
export function quoteLogos(list: readonly ListTok[] | null | undefined, symbols: readonly string[]): Map<string, { logo?: string; address?: string; label: string }> {
  const out = new Map<string, { logo?: string; address?: string; label: string }>();
  const all = list ?? [];
  for (const s of symbols) {
    const k = s.toUpperCase();
    if (k === "ALL") continue;
    const known = KNOWN.get(k);
    const mine = (t: ListTok) => (known ? same(t.address, known.address) : t.symbol.toUpperCase() === k);
    const hit = all.find((t) => mine(t) && !!t.logo) ?? all.find(mine);
    const address = known?.address ?? hit?.address;
    out.set(k, { logo: localTokenLogo(address, "starknet") ?? (hit?.logo || undefined), address, label: known?.symbol ?? hit?.symbol ?? s });
  }
  return out;
}
