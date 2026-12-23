"use client";
// The seed of a visitor's bundle wallets: their signature of one text (./bundleText.ts), hashed. The keys hang on that
// signature and on nothing else, so it has to come out the same every time:
//   - the first unlock in a browser asks for it twice, and a wallet whose two answers differ (some shared-key and smart
//     wallets) is refused: the next visit would open other, empty wallets, and the money in the first ones would be lost;
//   - from then on one signature is enough. It has to match the mark kept from the first: a hash of the seed, never the seed.
// One signature can be written in two ways: its last byte is 1b or 1c, with some hardware and phone wallets 00 or 01. Both make
// the same wallets here. Those made from the 00/01 way before (until 2026-12-22) are kept where they hold something.
// Tested in scripts/inkpad-launchfix.test.mjs.
import { concatHex, keccak256, toHex, type Hex } from "viem";
import { getAccount, signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { bundleSeedFromSignature } from "@/lib/bundleDerive";

/** `other`: the seed of the same signature written the other way, when there is one. `wroteOther`: the wallet wrote it so. */
export interface InkSeed { seed: Hex; other: Hex | null; wroteOther: boolean }

export function inkSeedOf(signature: Hex): InkSeed {
  const s = String(signature).toLowerCase(), last = /^0x[0-9a-f]{128}(00|01|1b|1c)$/.exec(s)?.[1];
  if (!last) return { seed: bundleSeedFromSignature(s as Hex), other: null, wroteOther: false };
  const of = (end: string) => bundleSeedFromSignature(`${s.slice(0, -2)}${end}` as Hex), odd = last === "01" || last === "1c";
  return { seed: of(odd ? "1c" : "1b"), other: of(odd ? "01" : "00"), wroteOther: last[0] === "0" };
}

const TAG = toHex("ink-bundle-check-v1");
/** What is kept of a seed, to know it again. */
export const inkSeedMark = (seed: Hex): string => keccak256(concatHex([TAG, seed])).slice(0, 34);

const UNSTEADY = "This wallet signs differently each time, so its bundle wallets could not be opened again. Use another wallet.";
const NOT_THE_SAME = "This is not the signature that made your bundle wallets in this browser. Use the wallet app you opened them with.";

// (a private window that keeps nothing: every unlock is a first one)
const kept = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const keep = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* nothing is kept */ } };

const opened = new Map<string, InkSeed>(), chosen = new Map<string, Hex>();
/** Forget what was unlocked: the wallet was changed or disconnected. */
export function forgetInkSeeds(): void { opened.clear(); chosen.clear(); }

const placeOf = (owner: string, text: string) => `${owner.toLowerCase()}:${keccak256(toHex(text)).slice(2, 10)}`;
/** The seed of a signature this page has been given already, however the wallet wrote it: the same for every token. What the
 *  visitor's own wallets are locked with (./ownWallets.ts). null: it has not been asked for yet. */
export const inkSeedAtHand = (owner: string, text: string): Hex | null => opened.get(placeOf(owner, text))?.seed ?? null;

/** The wallet signs the text once more, before keys leave the page in a file: a page somebody left open does not hand them out. */
export async function inkSignAgain(owner: string, text: string): Promise<void> {
  const had = opened.get(placeOf(owner, text)), now = inkSeedOf(await signMessage(wagmiConfig, { account: owner as Hex, message: text }));
  if (!had || had.seed !== now.seed) throw new Error(NOT_THE_SAME);
}

/** The seed of one token's bundle wallets, unlocked once per page. `list`: the key this browser keeps that token's list of
 *  wallets under. `held`: whether the wallets of a seed hold anything on the chain; it throws when that could not be read, and
 *  then nothing is opened. `asking`: which signature of how many the wallet is asked for. */
export async function inkBundleSeed(o: { owner: string; text: string; list: string; held: (seed: Hex) => Promise<boolean>; asking?: (n: number, of: number) => void }): Promise<Hex> {
  const owner = o.owner.toLowerCase(), at = placeOf(owner, o.text), markAt = `ink:bundle:signature:${at}`;
  let s = opened.get(at);
  if (!s) {
    const mark = kept(markAt), of = mark ? 1 : 2;
    const signed = async (n: number): Promise<InkSeed> => {
      o.asking?.(n, of);
      const sig = await signMessage(wagmiConfig, { account: o.owner as Hex, message: o.text });
      if (getAccount(wagmiConfig).address?.toLowerCase() !== owner) throw new Error("The wallet or the token was changed. Unlock again.");
      return inkSeedOf(sig);
    };
    s = await signed(1);
    if (mark && mark !== inkSeedMark(s.seed)) throw new Error(NOT_THE_SAME);
    if (!mark) {
      if ((await signed(2)).seed !== s.seed) throw new Error(UNSTEADY);
      keep(markAt, inkSeedMark(s.seed));
    }
    opened.set(at, s);
  }
  if (!s.other) return s.seed;
  const had = chosen.get(o.list);
  if (had) return had;
  // (looked for where the wallet writes 00/01 today, or did when such wallets were last found: an update may change its way)
  const otherAt = `${o.list}:00`, first = (s.wroteOther || kept(otherAt)) && (await o.held(s.other));
  if (first) keep(otherAt, "1");
  const seed = first ? s.other : s.seed;
  chosen.set(o.list, seed);
  return seed;
}
