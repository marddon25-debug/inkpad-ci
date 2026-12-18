import { CHAINS, hasV3, type LaunchpadChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { INKPAD } from "@/lib/inkpad/site";

/** INK Launcher's chain as THIS build serves it: the Ink launchpad from the deployment manifest, or null when the
 *  build's chain list leaves it out (NEXT_PUBLIC_CHAINS) or its pad is not complete. Null means every INK Launcher page shows
 *  the "not switched on" notice and offers no launch or trade: nothing here may ever fall back to another chain
 *  (lib/chains getChain does, for an unknown key). */
export function inkChain(list: readonly LaunchpadChain[] = CHAINS): LaunchpadChain | null {
  const c = list.find((x) => x.key === INKPAD.chainKey);
  return c && c.chainId === INKPAD.chainId && hasV3(c) ? c : null;
}

const q = `chain=${encodeURIComponent(INKPAD.chainKey)}`;
/** The app's own read routes, fixed to Ink (basePath included: raw fetch does not add it). */
export const inkApi = {
  tokens: () => withBase(`/api/tokens?${q}&listed=1`),
  token: (a: string) => withBase(`/api/token/${a}?${q}`),
  trades: (a: string) => withBase(`/api/token/${a}/trades?${q}&limit=2000`),
  // trades at or after a time, read from the chain now (never from the CDN's copy): used right after the viewer's own trade
  tradesSince: (a: string, since: number) => withBase(`/api/token/${a}/trades?${q}&since=${Math.max(0, Math.floor(since))}&fresh=1`),
  market: (a: string) => withBase(`/api/token/${a}/market?${q}`),
} as const;

/** Explorer links on Ink (Ink's Blockscout when the chain row names none; "" off Ink: the caller then draws plain text). */
export const inkAddressUrl = (c: LaunchpadChain | null, a: string): string => (c ? `${c.explorer || INKPAD.explorer}/address/${a}` : "");
export const inkTxUrl = (c: LaunchpadChain | null, h: string): string => (c ? `${c.explorer || INKPAD.explorer}/tx/${h}` : "");
