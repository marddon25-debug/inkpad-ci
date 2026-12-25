"use client";
// After a pool launch that bought for other wallets: each of them gets what the airdrop names, or its share of the tokens the opening buy received. The buy
// itself was inside the launch transaction (nobody could buy ahead of it); this is the hand-over, through the multisender that is
// already deployed. Two wallet prompts: approve, then send. The shares are a list like any other (lib/inkpad/sendBook.ts), and are
// sent by the same rules (lib/inkpad/multisend.ts): the list is kept from the moment the launch has landed until everybody on it is
// paid, so the Multisender page has it too, and who was paid is read off Ink itself, never guessed from what the wallet still holds.
import { readContract } from "wagmi/actions";
import { erc20Abi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { inkAirdropAddress } from "@/lib/inkpad/airdrop";
import { inkDevTaken } from "@/lib/inkpad/devShare";
import { INK_BUSY_TAB, inkPartDone, inkSendList, inkSendLock, type InkListTells } from "@/lib/inkpad/multisend";
import { inkPoolShares, inkSendGuard } from "@/lib/inkpad/pool";
import { inkAfter, inkAskedOf, inkCompare, inkFrom, inkKeepList, inkKeptSends, inkLanded, inkLinesOf, inkNamed, inkNotSent, inkRowsOf, type InkPaid, type InkSendKept } from "@/lib/inkpad/sendBook";
import { inkAlone, type InkRead } from "@/lib/inkpad/sent";
import { inkLaunchBuy, type InkUnderway } from "@/lib/inkpad/underway";
import { inkReceipt } from "@/lib/inkpad/swap/wait";

/** The shares of a launch, as this page last knew them. */
export interface InkShares {
  owner: Address;
  /** the list: whoever is still on it is not paid yet. What was paid is looked for from its block on */
  list: InkSendKept;
  /** so many wallets have a share, and so many are not paid yet */
  wallets: number; left: number;
}

const erc20 = (chainId: number, token: Address, functionName: "balanceOf" | "allowance", args: Address[]) => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName, args } as never) as Promise<bigint>;
/** The wallet's balance once a node shows at least `least`: one that is a block behind does not know the launch yet. After six
 *  seconds it is whatever they say. */
async function balanceFrom(chainId: number, token: Address, owner: Address, least: bigint): Promise<bigint> {
  let held: bigint | null = null, last: unknown;
  for (let i = 0; i < 12 && (held === null || held < least); i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 500));
    try { held = await erc20(chainId, token, "balanceOf", [owner]); } catch (e) { last = e; }
  }
  if (held === null) throw last;
  return held;
}

/** What the dev's own launch kept in his wallet besides the tokens it bought, from the launch's receipt (it has landed:
 *  this only reads it again). Throws when it cannot be read, so those tokens are never taken for bought ones. */
export async function inkKeptAtLaunch(pad: Address, token: Address, owner: Address, launchTx: Hex): Promise<bigint> {
  return inkDevTaken((await inkReceipt(launchTx)).logs, pad, token, owner);
}

/** Whether of two launches only one can land: the pad may take, or the wallet holds, less of the coin than both opening buys need. */
export async function inkOnlyOne(chainId: number, owner: Address, pad: Address, coin: Address, older: InkUnderway, buy: bigint): Promise<boolean> {
  const both = buy + inkLaunchBuy(older);
  if (buy === 0n || both === buy || older.coin?.toLowerCase() !== coin.toLowerCase()) return false;
  // (what is missing is allowed, and wrapped, exactly as far as this one needs it)
  return Promise.all([erc20(chainId, coin, "allowance", [owner, pad]), erc20(chainId, coin, "balanceOf", [owner])]).then((has) => has.some((n) => (n > buy ? n : buy) < both), () => false);
}

/** One launch hands over one list: its name is the token's. */
const nameOf = (token: string) => Number(BigInt(token) % 2n ** 52n);
const due = (k: InkSendKept) => inkRowsOf(k).reduce((n, r) => n + r.amount, 0n);
const again = (s: InkShares, list: InkSendKept): InkShares => ({ ...s, list, left: inkRowsOf(list).length });

/** Each wallet's fixed part of what the opening buy received (lib/inkpad/pool.ts inkPoolShares). Throws when it cannot be told. `got`: what the creator's wallet received
 *  in the launch, from its receipt; `kept`: what of it was not bought (the dev's own launches), which is never shared out. `from`: a
 *  block before anything of it could be sent. */
export async function inkSharesOf(o: { chainId: number; owner: Address; token: Address; symbol: string; own: bigint; legs: readonly { wallet: string; raw: bigint; tokens?: bigint }[]; kept: bigint; got: bigint; from: number }): Promise<InkShares> {
  const held = o.got > o.kept ? o.got : await balanceFrom(o.chainId, o.token, o.owner, o.kept + 1n).catch(() => 0n);
  const { rows } = inkPoolShares(held > o.kept ? held - o.kept : 0n, o.own, o.legs);
  if (!rows.length) throw new Error("Could not read the tokens your launch bought, so nothing was sent on. They are in your wallet; send them from the Multisender page.");
  return { owner: o.owner, wallets: rows.length, left: rows.length, list: { id: nameOf(o.token), at: Date.now(), token: o.token, symbol: o.symbol, decimals: 18, text: inkLinesOf(rows, 18), each: "", from: o.from } };
}
const kept = (s: InkShares) => inkKeptSends(s.owner).find((k) => k.id === s.list.id);
/** Remembered from here on, here and on the Multisender page. (Where it is already, it stays as it is.) */
export function inkKeepShares(s: InkShares): void { if (!kept(s)) inkKeepList(s.owner, s.list); }
/** The shares of a launch that this browser still remembers as not paid: the newest. */
export function inkSharesOwed(owner: string): { symbol: string; wallets: number } | null {
  const k = inkKeptSends(owner).filter((x) => x.text && x.id === nameOf(x.token)).pop();
  return k ? { symbol: k.symbol, wallets: inkRowsOf(k).length } : null;
}

const senderOf = (s: InkShares, air: Address) => ({ owner: s.owner, air, token: s.list.token as Address });
/** Who of them is paid by now, by Ink's own events. Waits for a send that is on its way. Throws when no node says. */
export async function inkSharesNow(s: InkShares, { late, read = { since: Infinity, to: 0, logs: [] } }: { late?: (hash: Hex | null) => void; read?: InkRead } = {}): Promise<{ shares: InkShares; hash: Hex | null }> {
  const air = inkAirdropAddress(), q = kept(s)?.sent;
  let list = s.list, hash: Hex | null = null;
  const take = (p: InkPaid | null) => { if (p) { list = inkAfter(list, p); hash = p.hashes.at(-1) ?? hash; } };
  if (air && inkNamed(q)) {
    const end = await inkPartDone(senderOf(s, air), q, 18, (x) => late?.(x ? q.hash : null));
    if (end.ok) take(inkLanded(s.owner, s.list, q, end.hash)); else inkNotSent(s.owner, q.key);
  }
  if (air && list.text) { take(await inkCompare(senderOf(s, air), list, { read })); list = inkFrom(list, read.to); }
  return { shares: again(s, list), hash };
}
/** Whether there is a reason to look: the wallet was asked for them and what became of it is not known, or another page has been at them. */
export function inkSharesMoved(s: InkShares): boolean { const k = kept(s); return !k || k.text !== s.list.text || inkAskedOf(k).length > 0; }

/** Whether the wallet still holds what is to be sent. null: nobody says. */
export const inkStillHeld = (chainId: number, s: InkShares): Promise<boolean | null> => erc20(chainId, s.list.token as Address, "balanceOf", [s.owner]).then((n) => n >= due(s.list), () => null);

/** Sends whoever is not paid yet his share: approve the multisender if it is not approved yet, then one send. Safe to call again after a
 *  rejected or failed step. `gone`: the page was left, and another one may do it. */
export async function inkSendShares(chainId: number, s: InkShares, { gone, ...tell }: Pick<InkListTells, "planned" | "ready" | "late" | "twice" | "left"> & { gone: Promise<unknown> }): Promise<{ hash: Hex | null; wallets: number }> {
  const air = inkAirdropAddress(), { owner } = s, token = s.list.token as Address;
  if (!air) throw new Error("The multisender is not switched on, so nothing was sent on.");
  let list = s.list, hash: Hex | null = null, looked = false;
  const send = () => inkSendList({ chainId, owner, air }, { id: list.id, token, symbol: list.symbol, decimals: 18, text: list.text, each: "" }, { owner, k: list }, {
    ...tell,
    // (by now it is known that they were not sent, and the wallet was not asked for anything yet)
    ready: async () => {
      await tell.ready?.();
      if (looked) return;
      looked = true;
      const n = due(list), why = inkSendGuard(await balanceFrom(chainId, token, owner, n), n);
      if (why) throw new Error(why);
    },
    paid: (p) => { list = inkAfter(list, p); hash = p.hashes.at(-1) ?? hash; },
  });
  // (some of them were paid already: the others are next)
  const free = await inkAlone(inkSendLock(owner, token), gone, async () => { while ((await send()) === "found" && list.text); });
  if (!free) throw new Error(INK_BUSY_TAB);
  return { hash, wallets: s.wallets };
}
