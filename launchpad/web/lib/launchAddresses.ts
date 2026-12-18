// Which tokens a wallet's holdings are read for: every launcher's launches, once each (pure, node-testable).
import { getAddress, type Address } from "viem";

/** The pad's launches, then every other launcher's ones it does not already list (case-insensitive), as checksummed addresses. */
export function mergeLaunchAddresses(pad: readonly string[], more: readonly string[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const a of [...pad, ...more]) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) continue;
    const k = a.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(getAddress(a) as Address);
  }
  return out;
}
