import { CHAINS, hasV3, type LaunchpadChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { ZKPAD } from "@/lib/zkpad/site";

/** ZKPad's chain as THIS build serves it: the ZKsync Era launchpad from the deployment manifest, or null when the
 *  build's chain list leaves it out (NEXT_PUBLIC_CHAINS) or its pad is not complete. Null means every ZKPad page shows
 *  the "not switched on" notice and offers no launch or trade: nothing here may ever fall back to another chain
 *  (lib/chains getChain does, for an unknown key). */
export function zkChain(list: readonly LaunchpadChain[] = CHAINS): LaunchpadChain | null {
  const c = list.find((x) => x.key === ZKPAD.chainKey);
  return c && c.chainId === ZKPAD.chainId && hasV3(c) ? c : null;
}

const q = `chain=${encodeURIComponent(ZKPAD.chainKey)}`;
/** The app's own read routes, fixed to ZKsync Era (basePath included: raw fetch does not add it). */
export const zkApi = {
  tokens: () => withBase(`/api/tokens?${q}&listed=1`),
  token: (a: string) => withBase(`/api/token/${a}?${q}`),
  trades: (a: string) => withBase(`/api/token/${a}/trades?${q}&limit=2000`),
  market: (a: string) => withBase(`/api/token/${a}/market?${q}`),
} as const;

/** Explorer links on ZKsync Era ("" when the chain names no explorer: the caller then draws plain text). */
export const zkAddressUrl = (c: LaunchpadChain | null, a: string): string => (c?.explorer ? `${c.explorer}/address/${a}` : "");
export const zkTxUrl = (c: LaunchpadChain | null, h: string): string => (c?.explorer ? `${c.explorer}/tx/${h}` : "");
