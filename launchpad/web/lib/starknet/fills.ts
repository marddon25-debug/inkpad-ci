// What a landed transaction actually moved: the net amount of one token that reached one account,
// summed from the receipt's ERC-20 Transfer events into it. Used to report the REAL fill after a swap (the
// quote's "expected" is a dry run at quote time; the chain's answer can differ by up to the slippage).
// Both Transfer layouts are read: keyed (from, to in keys: ETH, STRK) and data-only (OZ / most tokens).
import { hash } from "starknet";

const TRANSFER = BigInt(hash.getSelectorFromName("Transfer"));

export interface ReceiptEvent { from_address: string; keys: string[]; data: string[] }

const same = (a: string | undefined, b: bigint) => {
  try { return a !== undefined && BigInt(a) === b; } catch { return false; }
};

/** Raw amount of `token` that reached `owner` in these events (inflows only: a STRK fee paid by the
 *  same account is not a smaller fill), or null if none arrived. */
export function received(events: ReceiptEvent[], token: string, owner: string): bigint | null {
  const t = BigInt(token);
  const o = BigInt(owner);
  let net = 0n;
  let seen = false;
  for (const e of events) {
    if (!same(e.from_address, t) || !same(e.keys?.[0], TRANSFER)) continue;
    let from: string, to: string, lo: string, hi: string;
    if (e.keys.length === 3 && e.data.length === 2) [from, to, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) [from, to, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
    else continue;
    const amt = BigInt(lo) + (BigInt(hi) << 128n);
    if (same(to, o) && !same(from, o)) { net += amt; seen = true; }
  }
  return seen ? net : null;
}
