import "server-only";
// An Ink token's holders and launch time, from the pad's own history (padReader.ts). Ink's explorer refuses reads from
// servers (a browser check in front of its API, seen 2026-12-22: the live site lost every holder count and launch time),
// so the site counts for itself.
import { parseAbi } from "viem";
import { INKPAD } from "../site";
import { within } from "../../within";
import { chainSaidNo } from "../../server/chainAnswer";
import { clientsFor } from "../../server/client";
import { inkToken } from "./padReader";

export interface InkHolders {
  /** How many hold some of it. */
  count: number;
  /** The largest of them, largest first (raw units). */
  top: { address: string; raw: bigint }[];
  /** When the token was made, unix seconds: the mint in its launch transaction. */
  born: number;
}

/** Who holds the token, the `most` largest by name. `apart` says which addresses (lower case) are no investors: the pad, the
 *  pool and the like. Null when it is not the pad's; throws when the chain could not be read to the end. */
export async function inkHolders(token: string, apart: (address: string) => boolean, most: number): Promise<InkHolders | null> {
  const t = await inkToken(token.toLowerCase());
  if (!t?.born) return null;
  const top: InkHolders["top"] = [];
  let count = 0;
  for (const [address, raw] of t.bal) {
    if (apart(address)) continue;
    count++;
    if (!most || (top.length === most && raw <= top[most - 1].raw)) continue;
    let i = top.length;
    while (i > 0 && top[i - 1].raw < raw) i--;
    top.splice(i, 0, { address, raw });
    if (top.length > most) top.pop();
  }
  return { count, top, born: t.born.time };
}

/** Everybody who holds some of it, largest first and `most` of them by name. `n`: as many of its trades had been made by then;
 *  who has the list of trades adds the later ones to these balances. */
export async function inkHeldNow(token: string, apart: (address: string) => boolean, most: number): Promise<{ n: number; count: number; born: number; rows: [string, bigint][] } | null> {
  const t = await inkToken(token.toLowerCase());
  if (!t?.born) return null;
  const rows = [...t.bal].filter(([address]) => !apart(address)).sort(([, a], [, b]) => (a === b ? 0 : a > b ? -1 : 1));
  return { n: t.trades.length, count: rows.length, born: t.born.time, rows: rows.slice(0, most) };
}

/** When the token was launched (unix seconds), or null when it did not read. */
export async function inkBornAt(token: string): Promise<number | null> {
  const at = (await inkToken(token, 600_000))?.born?.time ?? 0;
  return at > 0 ? at : null;
}

const PAD = parseAbi(["function platformSupply() view returns (address)"]);
const SUPPLY = parseAbi(["function supplyRecipient() view returns (address)"]);
let cut: { at: number; list: string[] } | null = null, asking: Promise<string[]> | null = null;
/** The wallets the platform's share of every supply goes to, by this pad and by the ones it replaced: not investors, so
 *  not holders. Throws while one of them is not known: it would stand there as the largest holder. */
export function inkPlatformHolders(): Promise<string[]> {
  if (cut && Date.now() - cut.at < 3_600_000) return Promise.resolve(cut.list);
  // (a wallet that was one of them once stays one: it still holds what it got)
  asking ??= within(readCut(), 10_000).then((list) => (cut = { at: Date.now(), list: [...new Set([...(cut?.list ?? []), ...list])] }).list).finally(() => { asking = null; });
  const had = cut?.list;
  return had ? asking.catch(() => had) : asking;
}
async function readCut(): Promise<string[]> {
  const c = clientsFor(INKPAD.chainKey);
  const each = await Promise.all([c.addr.launchpad, ...c.addr.legacyLaunchpads].map(async (pad) => {
    // (an old pad that refuses the question takes no share)
    const share = await c.publicClient.readContract({ address: pad, abi: PAD, functionName: "platformSupply" }).catch((e) => { if (chainSaidNo(e)) return null; throw e; });
    return !share || /^0x0+$/.test(share) ? [] : [share, await c.publicClient.readContract({ address: share, abi: SUPPLY, functionName: "supplyRecipient" })];
  }));
  return [...new Set(each.flat().map((a) => a.toLowerCase()))];
}
