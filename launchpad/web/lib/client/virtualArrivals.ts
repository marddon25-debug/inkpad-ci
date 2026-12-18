// What a bridge just delivered to the Starknet account (bridge-in, measured by the browser from the balance before and
// after it landed). STARKPad's fee on an arrival is paid in a transaction of its own, so the STARKPad account's signing
// guard (lib/client/virtualSignPolicy.ts) counts the arrival as spent under its 2% fee rule. One signature, 2 minutes.
const arrivals = new Map<string, { raw: bigint; until: number }>();

export function noteVirtualArrival(token: string, raw: bigint): void {
  try {
    if (raw <= 0n || BigInt(token) === 0n) return;
    arrivals.set("0x" + BigInt(token).toString(16), { raw, until: Date.now() + 120_000 });
  } catch { /* not a felt */ }
}

/** The arrivals still fresh, then forgotten (each counts for one signature). */
export function takeVirtualArrivals(): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const [t, a] of arrivals) if (a.until > Date.now()) out[t] = a.raw;
  arrivals.clear();
  return out;
}
