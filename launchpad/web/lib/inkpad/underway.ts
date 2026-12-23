"use client";
// The launches this browser asked the wallet for and has not seen to their end: kept until their result was on the page, so that
// a page that was closed or reloaded in between finds out what became of them, and none is made twice.
import type { Address, Hex, TransactionReceipt } from "viem";
import { PAD_TOPIC } from "./padBook";
import { inkFoundAll, inkKeep, inkKept, inkWord } from "./sent";
import { inkReceipt } from "./swap/wait";

/** `at`: when it was pressed, which is its name as well. `hash`: null as long as the wallet has not named it. `since`: Ink's newest
 *  block before it was asked. `own`, `legs`: the creator's part of the opening buy, and the other wallets'. */
export interface InkUnderway { at: number; hash: Hex | null; count: number | null; since: number | null; symbol: string; otherPair: boolean; /** holders share its tax */ share?: boolean; own: string; legs: { wallet: string; raw: string }[] }

const HOUR = 3_600_000;
/** (One that stands alone was kept before there was a list.) */
export function inkKeptLaunches(owner: string): InkUnderway[] {
  const k = inkKept<Partial<InkUnderway> & { all?: InkUnderway[] }>("launch", owner, HOUR);
  return (k?.all ?? (k?.symbol ? [k as InkUnderway] : [])).filter((u) => Date.now() - u.at < HOUR);
}
/** A page writes and removes only its own: another tab may be in the middle of one too. */
export function inkKeepLaunch(owner: string, now: InkUnderway | null, gone?: InkUnderway | null): void {
  const all = [...inkKeptLaunches(owner).filter((u) => u.at !== now?.at && u.at !== gone?.at), ...(now ? [now] : [])];
  inkKeep("launch", owner, all.length ? { all } : null);
}

/** The receipt of a launch by the pad's own event and its ticker: for one that the wallet never named, or that was sped up there
 *  and landed under another hash. null: it has not landed. Throws when no node says. */
export async function inkLaunchFound(pad: Address, owner: Address, u: InkUnderway, tickerOf: (r: TransactionReceipt) => string): Promise<TransactionReceipt | null> {
  if (u.since === null) return null;
  for (const hash of await inkFoundAll(u.since, pad, [PAD_TOPIC.launched, null, inkWord(owner)])) {
    const r = await inkReceipt(hash);
    if (tickerOf(r) === u.symbol) return r;
  }
  return null;
}
