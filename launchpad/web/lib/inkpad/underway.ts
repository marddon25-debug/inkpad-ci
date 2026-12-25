"use client";
// The launches this browser asked the wallet for and has not seen to their end: kept until their result was on the page, so that
// a page that was closed or reloaded in between finds out what became of them, and none is made twice. For an hour, and for a week where
// one bought for other wallets: those tokens lie in the creator's wallet, and nobody but this browser knows who is to have them.
import type { Address, Hex, TransactionReceipt } from "viem";
import { PAD_TOPIC } from "./padBook";
import { INK_FAR, inkFoundAll, INK_GIVE_UP_MS, inkKeep, inkKept, INK_WEEK_MS, inkWord, type InkRead } from "./sent";
import { moved } from "./swap/receipt";
import { inkReceipt } from "./swap/wait";

export interface InkUnderway {
  /** when the wallet was asked for it, which is its name as well */
  at: number;
  /** null: the wallet has not named it. `count`: how many transactions it had sent before */
  hash: Hex | null; count: number | null;
  /** Ink's newest block before the wallet was asked: it is looked for after that one */
  since: number | null;
  symbol: string;
  /** what it is paired with (`otherPair`: another coin than ETH) */
  coin?: Address; otherPair: boolean;
  /** holders share its tax */
  share?: boolean;
  /** the creator's part of the opening buy, and the other wallets' (`tokens`: what an airdrop gives them) */
  own: string; legs: { wallet: string; raw: string; tokens?: string }[];
  /** the page that asked for it (INK_PAGE) */
  page?: string;
  /** the wallet has answered, with an error: it does not stand open there any more, but it may have been sent, or be sent yet */
  answered?: boolean;
  /** he was told that it may still stand open in his wallet, and to reject it there */
  told?: boolean;
}

/** This page, until it is closed or reloaded: what it was left with is taken up where it is opened again. */
export const INK_PAGE = `${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
const HOUR = 3_600_000;
/** (One that stands alone was kept before there was a list.) */
export function inkKeptLaunches(owner: string): InkUnderway[] {
  const k = inkKept<Partial<InkUnderway> & { all?: InkUnderway[] }>("launch", owner, INK_WEEK_MS);
  return (k?.all ?? (k?.symbol ? [k as InkUnderway] : [])).filter((u) => Date.now() - u.at < (u.legs?.length ? INK_WEEK_MS : HOUR));
}
/** A page writes and removes only its own: another tab may be in the middle of one too. */
export function inkKeepLaunch(owner: string, now: InkUnderway | null, ...gone: InkUnderway[]): void {
  const all = [...inkKeptLaunches(owner).filter((u) => u.at !== now?.at && !gone.some((g) => g.at === u.at)), ...(now ? [now] : [])];
  inkKeep("launch", owner, all.length ? { all } : null);
}
/** What this wallet has launched from this browser within a day, once a page has shown it: another tab may have the same token filled in. */
const shown = (owner: string) => (inkKept<{ all?: { symbol: string; token: string; when: number }[] }>("shown", owner, 24 * HOUR)?.all ?? []).filter((x) => Date.now() - x.when < 24 * HOUR);
export const inkLaunchedAs = (owner: string, symbol: string): string | null => shown(owner).filter((x) => x.symbol === symbol).pop()?.token ?? null;
export function inkLaunchShown(owner: string, symbol: string, token: string): void {
  const all = shown(owner);
  if (!all.some((x) => x.token === token)) inkKeep("shown", owner, { all: [...all, { symbol, token, when: Date.now() }].slice(-20) });
}
/** It has a name, and it is not too old to be waited for. */
export const inkLaunchNamed = (u: InkUnderway): u is InkUnderway & { hash: Hex } => !!u.hash && Date.now() - u.at < INK_GIVE_UP_MS;
/** The wallet never answered: it may still stand open there, and land as soon as he confirms it. (An hour later nobody is held up for that.) */
export const inkLaunchOpen = (u: InkUnderway): boolean => !u.hash && !u.answered && Date.now() - u.at < HOUR;
/** What its opening buy takes from the wallet. */
export const inkLaunchBuy = (u: InkUnderway): bigint => u.legs.reduce((n, l) => n + BigInt(l.raw), BigInt(u.own));

/** One of these launches that has landed, by the pad's own event and its ticker: the wallet never named it, or it was sped up there and
 *  landed under another hash. Of two with one ticker it is the one whose opening buy was as large, and of two that are alike the last
 *  one he asked for. null: none has landed. Throws when no node says (`least`: none that has this block). `read`: kept by who looks
 *  again and again. */
export async function inkLaunchFound(pad: Address, owner: Address, all: readonly InkUnderway[], tickerOf: (r: TransactionReceipt) => string, read: InkRead = { since: Infinity, to: 0, logs: [] }, least = 0): Promise<{ launch: InkUnderway; receipt: TransactionReceipt } | null> {
  const since = all.flatMap((u) => u.since ?? []);
  if (!since.length) return null;
  for (const hash of await inkFoundAll(Math.min(...since), pad, [PAD_TOPIC.launched, null, inkWord(owner)], read, least)) {
    const receipt = await inkReceipt(hash), fits = all.filter((u) => u.since !== null && u.since < Number(receipt.blockNumber) && tickerOf(receipt) === u.symbol);
    const launch = fits.filter((u) => u.coin && moved(receipt, u.coin, owner).gave === inkLaunchBuy(u)).pop() ?? fits.pop();
    if (launch) return { launch, receipt };
  }
  // (up to there it has not landed: the next look begins there)
  const now = inkKeptLaunches(owner), far = (u: InkUnderway) => u.since !== null && read.to - u.since > INK_FAR && all.some((x) => x.at === u.at);
  if (now.some(far)) inkKeep("launch", owner, { all: now.map((u) => (far(u) ? { ...u, since: read.to } : u)) });
  return null;
}
