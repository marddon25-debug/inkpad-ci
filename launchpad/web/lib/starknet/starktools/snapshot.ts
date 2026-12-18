// StarkTools holder snapshot: the holders of a STARKPad launch (read by the server from the token's Transfer events,
// /api/starknet/holders) turned into an airdrop list. Contracts that hold for the market (pools, the curve pads,
// lockers, the vault, the burn address) and any address the user adds are left out; a total is split by holding
// (largest-remainder, so the shares add up to exactly the total) or equally. The output is "address,amount" lines for
// the multisend and a CSV: addresses and amounts only. Pure (scripts/starktools.test.mjs).
import { normAddress, rawToDec, toCsv } from "./addresses";

export interface Holder { address: string; raw: bigint }
export interface Share { address: string; held: bigint; raw: bigint }
export type SplitMode = "holding" | "equal";

/** The burn address the STARKPad tools use (components/starknet/Tools.tsx DEAD). */
export const DEAD = "0x000000000000000000000000000000000000000000000000000000000000dead";

/** Holders kept: valid, above `minHeld`, not excluded; largest first. */
export function eligible(holders: readonly { address: string; raw: string | bigint }[], exclude: Iterable<string>, minHeld = 1n): Holder[] {
  const ex = new Set([...exclude].map(normAddress).filter(Boolean));
  ex.add(normAddress(DEAD));
  const out: Holder[] = [];
  const seen = new Set<string>();
  for (const h of holders) {
    const a = normAddress(h.address);
    let v: bigint;
    try { v = BigInt(h.raw); } catch { continue; }
    if (!a || ex.has(a) || seen.has(a) || v < minHeld || v <= 0n) continue;
    seen.add(a);
    out.push({ address: a, raw: v });
  }
  return out.sort((x, y) => (y.raw > x.raw ? 1 : y.raw < x.raw ? -1 : 0));
}

/** Splits `total` (raw) over `holders`: by holding (floor, then the remainder one unit at a time to the largest
 *  fractions, ties to the larger holder) or equally (remainder to the first in order). Shares of 0 are dropped.
 *  The kept shares always add up to `total` exactly when any holder is kept. */
export function split(holders: readonly Holder[], total: bigint, mode: SplitMode): Share[] {
  if (total <= 0n || !holders.length) return [];
  const n = BigInt(holders.length);
  if (mode === "equal") {
    const base = total / n, rem = total % n;
    return holders.map((h, i) => ({ address: h.address, held: h.raw, raw: base + (BigInt(i) < rem ? 1n : 0n) })).filter((s) => s.raw > 0n);
  }
  const sum = holders.reduce((a, h) => a + h.raw, 0n);
  if (sum <= 0n) return [];
  const parts = holders.map((h, i) => ({ i, h, q: (total * h.raw) / sum, r: (total * h.raw) % sum }));
  let left = total - parts.reduce((a, p) => a + p.q, 0n);
  const order = [...parts].sort((a, b) => (b.r > a.r ? 1 : b.r < a.r ? -1 : b.h.raw > a.h.raw ? 1 : b.h.raw < a.h.raw ? -1 : a.i - b.i));
  for (const p of order) { if (left <= 0n) break; p.q += 1n; left -= 1n; }
  return parts.map((p) => ({ address: p.h.address, held: p.h.raw, raw: p.q })).filter((s) => s.raw > 0n);
}

/** The multisend's paste format: "address,amount" per line, exact decimals. */
export const multisendLines = (shares: readonly Share[], decimals: number) => shares.map((s) => `${s.address},${rawToDec(s.raw, decimals)}`).join("\n");

/** The CSV: address, what it holds, what it gets (addresses and amounts only). */
export const snapshotCsv = (shares: readonly Share[], heldDecimals: number, sendDecimals: number) =>
  toCsv(["address", "holds", "amount"], shares.map((s) => [s.address, rawToDec(s.held, heldDecimals), rawToDec(s.raw, sendDecimals)]));
