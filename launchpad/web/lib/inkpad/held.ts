// Which of all the tokens on Ink a wallet holds, in one small question: a little program that a node runs as if somebody were
// putting it on the chain (nothing is sent) asks every token for the balance and brings back only what is there. Asked for one
// by one, the question for seven hundred tokens alone would weigh 300 KB; this one weighs 28. Tested in
// scripts/inkpad-second-market.test.mjs.
import type { Ask } from "./swap/receipt";

/** Behind the program stand the owner and the tokens, 20 bytes each. It gives back two words for each token held: its place and
 *  its decimals, and the balance. A token that does not answer is passed over. */
const PROGRAM = "6370a0823160e01b6000526014609760103963313ce56760e01b604052608060ab5b80381115608e576000606052601481606c39606051600060605260206060602460008462030d40fa601f3d1116606051028015608557836020015260ff60605260206060600460408462030d40fa5060605160ff168260081b178352916040019160005b50506014016021565b50608090036080f3", FIRST = 171;
/** More than this many does not fit into one question. */
export const HELD_MOST = 2_000;

export const heldQuestion = (owner: string, tokens: readonly string[]): `0x${string}` => `0x${PROGRAM}${[owner, ...tokens].map((a) => a.slice(2).toLowerCase()).join("")}`;

export interface Held { address: string; balance: number }
export function heldIn(answer: unknown, tokens: readonly string[]): Held[] {
  if (typeof answer !== "string" || !/^0x[0-9a-f]*$/i.test(answer) || (answer.length - 2) % 128) throw new Error("That is no answer about balances.");
  return (answer.slice(2).match(/.{128}/g) ?? []).flatMap((x) => {
    const place = BigInt(`0x${x.slice(0, 64)}`), address = tokens[(Number(place >> 8n) - FIRST) / 20], decimals = Number(place & 255n);
    return address && decimals <= 36 ? [{ address, balance: Number(BigInt(`0x${x.slice(64)}`)) / 10 ** decimals }] : [];
  });
}

/** The wallet's tokens as one node says. An answer carries 384 of them at most (a node hands back no more than 24 KB this way):
 *  for a wallet that holds more it is asked in halves. */
export async function heldBy(ask: Ask, owner: string, tokens: readonly string[]): Promise<Held[]> {
  if (!tokens.length) return [];
  try { return heldIn(await ask("eth_call", [{ data: heldQuestion(owner, tokens) }, "latest"]), tokens); }
  catch (e) {
    if (tokens.length < 2 || !/size/i.test(e instanceof Error ? e.message : "")) throw e;
    const half = tokens.length >> 1;
    return (await Promise.all([heldBy(ask, owner, tokens.slice(0, half)), heldBy(ask, owner, tokens.slice(half))])).flat();
  }
}

// The tokens traded on this device, newest first: one of them may have left the terminal's list since.
const KEY = "ink.traded", KEEP = 100;
export function tradedHere(): string[] {
  try { const l: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(l) ? l.filter((a): a is string => typeof a === "string" && /^0x[0-9a-f]{40}$/.test(a)) : []; } catch { return []; }
}
export function noteTraded(address: string): void {
  const a = address.toLowerCase();
  try { localStorage.setItem(KEY, JSON.stringify([a, ...tradedHere().filter((x) => x !== a)].slice(0, KEEP))); } catch { /* a browser that keeps nothing */ }
}
