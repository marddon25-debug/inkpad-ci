// The bridge's error sentences, both ways (pure; tests: scripts/starknet-bridge-errors.test.mjs). The server keeps
// saying them in English (lib/server/starknet/{bridge,bridgeOut,router}.ts); the screens map each one to a dictionary
// key with its numbers (lib/i18n/dict/*) so every language reads it, and fall back to the English sentence otherwise.
// Unknown values are "-", never "undefined".

/** Every key a bridge error can show (English source text = the dictionary key). */
export const BRIDGE_ERROR_KEYS = [
  "The bridge is busy right now. Try again in a minute.",
  "Too many bridge requests from this connection. Wait a minute and try again.",
  "Too small to bridge: the minimum is {min} {token}.",
  "Too large to bridge in one go: the maximum is {max} {token}.",
  "Too small to bridge: the minimum is {min} {token} (after swapping your {from}).",
  "Too large to bridge in one go: the maximum is {max} {token} (after swapping your {from}).",
  "Layerswap isn't routing this right now. Try again in a few minutes.",
  "Layerswap isn't routing {token} to {network} right now. Receive USDC instead (Circle CCTP is working), or try again in a few minutes.",
  "{token} can't be delivered on {network} from Starknet right now. Receive {alt} instead.",
  "Layerswap isn't answering right now. Try again in a few minutes.",
  "No route from {from} on {chain} to {to} right now. Try another token or amount.",
  "{token} can't be sent there from Starknet. Pick another token to receive.",
  "No route right now. Try another token or amount.",
  "The bridges are slow to answer. Try again.",
  "The bridge's answer didn't pass the safety check ({why}), so nothing was sent. Try again.",
  "Receive {token} instead",
  "Layerswap can't take this route right now (it can move at most {max}). Try {alt}.",
] as const;
export type BridgeErrorKey = (typeof BRIDGE_ERROR_KEYS)[number];

const K = BRIDGE_ERROR_KEYS;
const v = (x: string | undefined) => (x && x.trim() ? x.trim() : "-");

/** A server sentence -> its dictionary key and values, or null (shown as sent). */
export function bridgeErrorKey(message: string): { key: BridgeErrorKey; vars: Record<string, string> } | null {
  const m = String(message ?? "").replace(/^bridge: /, "").trim();
  let x: RegExpExecArray | null;
  if (/the bridge is busy right now/i.test(m)) return { key: K[0], vars: {} };
  if (/^slow down$/i.test(m) || /^too many bridge requests/i.test(m)) return { key: K[1], vars: {} };
  if ((x = /^Layerswap can't take this route right now - it can move at most (.+?) - try (.+?)\.?$/i.exec(m))) return { key: K[16], vars: { max: v(x[1]), alt: v(x[2]) } };
  if ((x = /^too (small|large) to bridge(?: in one go)? - the (?:minimum|maximum) is ([\d.,e+-]+)(?: ([^\s(]+))?(?: \(after swapping your ([^)]+)\))?/i.exec(m))) {
    const small = x[1].toLowerCase() === "small";
    const vars: Record<string, string> = small ? { min: v(x[2]), token: v(x[3]) } : { max: v(x[2]), token: v(x[3]) };
    if (x[4]) return { key: small ? K[4] : K[5], vars: { ...vars, from: v(x[4]) } };
    return { key: small ? K[2] : K[3], vars };
  }
  if ((x = /^Layerswap isn't routing (\S+) to (.+?) right now - receive USDC instead/i.exec(m))) return { key: K[7], vars: { token: v(x[1]), network: v(x[2]) } };
  if (/^Layerswap isn't routing this right now/i.test(m)) return { key: K[6], vars: {} };
  if ((x = /^(\S+) can't be delivered on (.+?) from Starknet right now - receive (\S+) instead/i.exec(m))) return { key: K[8], vars: { token: v(x[1]), network: v(x[2]), alt: v(x[3]) } };
  if (/^couldn't reach the bridge/i.test(m)) return { key: K[9], vars: {} };
  if ((x = /^no route from (\S+) on (.+?) to (\S+) right now/i.exec(m))) return { key: K[10], vars: { from: v(x[1]), chain: v(x[2]), to: v(x[3]) } };
  if ((x = /^(\S+) can't be sent there from Starknet/i.exec(m))) return { key: K[11], vars: { token: v(x[1]) } };
  if (/^no route right now/i.test(m)) return { key: K[12], vars: {} };
  if (/slow to answer/i.test(m)) return { key: K[13], vars: {} };
  if ((x = /^the bridge's (?:deposit|swap) didn't check out \(([^)]*)\)|^the swap didn't check out \(([^)]*)\)/i.exec(m))) return { key: K[14], vars: { why: v(x[1] ?? x[2]) } };
  return null;
}

/** The sentence in the page's language (`t` from lib/i18n/client.tsx), else the server's own words. */
export function bridgeErrorText(t: (en: string, vars?: Record<string, string | number>) => string, message: string): string {
  const k = bridgeErrorKey(message);
  return k ? t(k.key, k.vars) : String(message ?? "").replace(/^bridge: /, "");
}

/** Below this many dollars, Layerswap's "maximum" means the route is out of liquidity, not that the amount is large. */
export const LS_DRY_USD = 5;

/** Layerswap's maximum is a few cents/dollars (measured 2026-12-12: 0.345077 USDC Starknet -> Solana at any size): it is
 *  out of liquidity on that route. `max` is the limit with its token ("0.345077 USDC"), `alt` what works instead. */
export const lsDryMessage = (max: string, alt: string) => `Layerswap can't take this route right now - it can move at most ${max} - try ${alt}`;

/** Is this Layerswap "maximum" a dry route? `limitUsd` NaN/unknown = no (the plain "too large" sentence stays). */
export const lsDry = (limitUsd: number | undefined) => typeof limitUsd === "number" && Number.isFinite(limitUsd) && limitUsd >= 0 && limitUsd < LS_DRY_USD;

/** What to try instead of a dry Layerswap route: USDC on the same chain when Circle CCTP reaches it, else a chain that works. */
export const lsDryAlt = (destToken: string, network: string, cctp: boolean) => (cctp && destToken !== "USDC" ? `USDC on ${network}` : "another chain, like Base or Arbitrum");

/** Stables offered when the coin asked for can't arrive in one signature, in order (USDC first: Layerswap moves it
 *  without a swap on most chains, and Circle CCTP too). */
export const STABLES = ["USDC", "USDT", "USDT0", "USD₮0", "USDC.e"] as const;

/** The first stable that arrives on that network (`there`: what its listings deliver), never the coin asked for. */
export function stableInstead(destToken: string, there: Iterable<string>): string | undefined {
  const have = new Set(there);
  if ((STABLES as readonly string[]).includes(destToken)) return undefined;
  return STABLES.find((s) => s !== destToken && have.has(s));
}

/** Milliseconds before status read number `k` (0-based) of an in-flight transfer: every 4 s for the first minute,
 *  then 25% longer each time, at most 30 s. A hidden tab doesn't read at all (the engines skip it). */
export function statusDelay(k: number): number {
  if (!(k >= 0)) return 4_000;
  return k < 15 ? 4_000 : Math.min(30_000, Math.round(4_000 * 1.25 ** (k - 14)));
}
