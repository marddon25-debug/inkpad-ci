import "server-only";
// An Ink token's holders and launch time, from the pad's own history (padReader.ts). Ink's explorer refuses reads from
// servers (a browser check in front of its API, seen 2026-12-22: the live site lost every holder count and launch time),
// so the site counts for itself.
import { parseAbi } from "viem";
import { INKPAD } from "../site";
import { clientsFor } from "../../server/client";
import { inkToken } from "./padReader";

export interface InkHeld {
  /** Every address with a balance, largest first (raw units). The pad, the pool and the like are still in it. */
  holders: { address: string; raw: bigint }[];
  /** When the token was made: the mint in its launch transaction. */
  born: { block: number; time: number };
}

const counted = new Map<string, { n: number; held: InkHeld }>();
/** Every address with a balance of the token, or null when it is not the pad's or the chain could not be read to the end. */
export async function inkHeld(tokenIn: string): Promise<InkHeld | null> {
  const token = tokenIn.toLowerCase(), t = await inkToken(token, 12_000);
  if (!t?.born) return null;
  const hit = counted.get(token);
  if (hit?.n === t.n) return hit.held;
  const held: InkHeld = { born: t.born, holders: [...t.bal].map(([address, raw]) => ({ address, raw })).sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0)) };
  if (counted.size > 1_000) counted.clear();
  counted.set(token, { n: t.n, held });
  return held;
}

/** When the token was launched (unix seconds), or null when it did not read. */
export async function inkBornAt(token: string, held?: InkHeld | null): Promise<number | null> {
  const at = held?.born.time ?? (await inkToken(token, 600_000))?.born?.time ?? 0;
  return at > 0 ? at : null;
}

const PAD = parseAbi(["function platformSupply() view returns (address)"]);
const SUPPLY = parseAbi(["function supplyRecipient() view returns (address)"]);
let cut: { at: number; list: string[] } | null = null;
/** The wallets the platform's share of every supply goes to, by this pad and by the ones it replaced: not investors, so
 *  not holders. */
export async function inkPlatformHolders(): Promise<string[]> {
  if (cut && Date.now() - cut.at < 3_600_000) return cut.list;
  const c = clientsFor(INKPAD.chainKey);
  const each = await Promise.allSettled([c.addr.launchpad, ...c.addr.legacyLaunchpads].map(async (pad) => {
    const share = await c.publicClient.readContract({ address: pad, abi: PAD, functionName: "platformSupply" });
    return /^0x0+$/.test(share) ? [] : [share, await c.publicClient.readContract({ address: share, abi: SUPPLY, functionName: "supplyRecipient" })];
  }));
  const list = [...new Set([...(cut?.list ?? []), ...each.flatMap((x) => (x.status === "fulfilled" ? x.value.map((a) => a.toLowerCase()) : []))])];
  // (one that did not answer is asked again next time)
  if (each.every((x) => x.status === "fulfilled")) cut = { at: Date.now(), list };
  return list;
}
