// The tokens of Ekubo Swapped events (lib/server/starknet/swapWatch.ts). Swapped's data: [locker, token0, token1, fee,
// tick_spacing, extension, ...]. Pure: scripts/sn-price-bus.test.mjs.

export interface SwapEvent { from_address?: string; keys: string[]; data: string[]; block_number?: number; transaction_hash?: string }

/** Every token that traded in these events (both sides of each pool), lowercase felt hex, once each. */
export function swapTokensOf(evs: readonly SwapEvent[]): string[] {
  const out = new Set<string>();
  for (const e of evs) {
    if (!Array.isArray(e?.data) || e.data.length < 3) continue;
    for (const a of [e.data[1], e.data[2]]) {
      try { const v = BigInt(a); if (v > 0n) out.add(`0x${v.toString(16)}`); } catch { /* not a felt */ }
    }
  }
  return [...out];
}
