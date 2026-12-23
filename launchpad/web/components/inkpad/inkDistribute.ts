"use client";
// After a pool launch that bought for other wallets: send each wallet its share of the tokens the opening buy
// received. The buy itself was inside the launch transaction (nobody could buy ahead of it); this is the hand-over,
// through the multisender that is already deployed (lib/inkpad/multisend.ts). Two wallet prompts: approve, then send. Nothing is
// reported as sent before its success receipt. Until it has landed the list is kept in the browser, where the Multisender page
// finds it: a page that was closed in the middle leaves nobody to work the shares out again.
import { readContract } from "wagmi/actions";
import { erc20Abi, formatUnits, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { inkAirdropAddress } from "@/lib/inkpad/airdrop";
import { inkDevTaken } from "@/lib/inkpad/devShare";
import { inkKeepSend, inkKeptSend, inkMultisend, inkPartDone, inkPartFound, type InkSendKept } from "@/lib/inkpad/multisend";
import { PAD_TOPIC } from "@/lib/inkpad/padBook";
import { inkPoolShares, inkSendGuard, type InkSharePlan } from "@/lib/inkpad/pool";
import { inkFound, inkKeep, inkKept, inkWord } from "@/lib/inkpad/sent";
import { inkReceipt } from "@/lib/inkpad/swap/wait";

export interface InkDistributed { /** null: it landed under another hash than the wallet named */ txHash: Hex | null; wallets: number; total: bigint }

const balanceOf = (chainId: number, token: Address, owner: Address) => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] }) as Promise<bigint>;
/** The wallet's balance once a node shows at least `least`: one that is a block behind does not know the launch yet. After six
 *  seconds it is whatever they say. */
async function balanceFrom(chainId: number, token: Address, owner: Address, least: bigint): Promise<bigint> {
  let held: bigint | null = null, last: unknown;
  for (let i = 0; i < 12 && (held === null || held < least); i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 500));
    try { held = await balanceOf(chainId, token, owner); } catch (e) { last = e; }
  }
  if (held === null) throw last;
  return held;
}

/** What the dev's own launch kept in his wallet besides the tokens it bought, from the launch's receipt (it has landed:
 *  this only reads it again). Throws when it cannot be read, so those tokens are never taken for bought ones. */
export async function inkKeptAtLaunch(pad: Address, token: Address, owner: Address, launchTx: Hex): Promise<bigint> {
  return inkDevTaken((await inkReceipt(launchTx)).logs, pad, token, owner);
}

/** What the launch's opening buy received (`got`, from the launch's own receipt), and each wallet's fixed share of it. Throws
 *  when it cannot be told. `kept` is what the launch put in the wallet that was not bought (the dev's own launches): it is never
 *  shared out. */
export async function inkSharePlan(chainId: number, owner: Address, token: Address, ownRaw: bigint, legs: readonly { wallet: string; raw: bigint }[], kept = 0n, got = 0n): Promise<InkSharePlan> {
  const held = got > kept ? got : await balanceFrom(chainId, token, owner, kept + 1n).catch(() => 0n);
  const received = held > kept ? held - kept : 0n;
  const shares = inkPoolShares(received, ownRaw, legs);
  if (!shares.rows.length) throw new Error("Could not read the tokens your launch bought, so nothing was sent on. They are in your wallet; send them from the Multisender page.");
  return { received, held, rows: shares.rows, total: shares.total };
}

const sameToken = (k: InkSendKept | null, token: string) => k?.token.toLowerCase() === token.toLowerCase();
/** Send a fixed plan: approve the multisender if it is not approved yet, then one send. Safe to call again after a
 *  rejected or failed step: it refuses when tokens have already left the wallet (lib/inkpad/pool.ts inkSendGuard).
 *  `planned`: the button counts its questions already. */
export async function inkSendShares(chainId: number, owner: Address, token: Address, symbol: string, plan: InkSharePlan, tell: { planned?: boolean; late?: (hash: Hex | null) => void } = {}): Promise<InkDistributed> {
  const air = inkAirdropAddress();
  if (!air) throw new Error("The multisender is not switched on, so nothing was sent on.");
  const guard = inkSendGuard(await balanceFrom(chainId, token, owner, plan.held), plan);
  if (guard) throw new Error(guard);
  const rows = plan.rows.map((r, i) => ({ ...r, line: i + 1 })), text = rows.map((r) => `${r.wallet} ${formatUnits(r.amount, 18)}`).join("\n");
  const other = inkKeptSend(owner), ours = !other || sameToken(other, token); // (another token's list is not written over)
  const keep = (sent?: InkSendKept["sent"]) => { if (ours) inkKeepSend(owner, { token, each: "", text, ...(sent ? { sent } : {}) }); };
  keep();
  let txHash: Hex | null = null;
  try {
    await inkMultisend({ chainId, owner, air, token, rows }, {
      planned: tell.planned, late: tell.late,
      sent: (p) => keep({ ...p, after: String(p.after), rest: "", wallets: rows.length, total: String(plan.total), symbol, decimals: 18 }),
      part: (hash) => { txHash = hash; if (ours) inkKeepSend(owner, null); },
    });
  } catch (e) { keep(); throw e; } // (known: it is not on its way any more)
  return { txHash, wallets: rows.length, total: plan.total };
}

/** Whether the wallet still holds everything the launch left in it. null: nobody says so. Where they are gone the list is not
 *  offered again. */
export async function inkStillHeld(chainId: number, owner: Address, token: Address, plan: InkSharePlan): Promise<boolean | null> {
  try {
    await new Promise((r) => setTimeout(r, 1_200)); // (a send that has landed this very moment is seen by then)
    const still = (await balanceOf(chainId, token, owner)) >= plan.held;
    if (!still && sameToken(inkKeptSend(owner), token)) inkKeepSend(owner, null);
    return still;
  } catch { return null; }
}

/** Whether the hand-over of a launch in block `since` has landed, for a page that was left in the middle of it. */
export async function inkSharesSent(chainId: number, owner: Address, token: Address, plan: InkSharePlan, since: number, late?: (hash: Hex | null) => void): Promise<InkDistributed | null> {
  const kept = inkKeptSend(owner), k = sameToken(kept, token) ? kept : null, air = inkAirdropAddress();
  if (!air) return null;
  const list = { chainId, owner, air, token }, s = k?.sent;
  const r = s?.hash ? await inkPartDone(list, { hash: s.hash, count: s.count, after: BigInt(s.after) }, (l) => late?.(l ? s.hash : null))
    : await inkPartFound(list, { count: null, after: 0n, since, first: plan.rows[0].wallet });
  if (k) inkKeepSend(owner, r?.ok ? null : { token: k.token, each: k.each, text: k.text });
  return r?.ok ? { txHash: r.hash, wallets: plan.rows.length, total: plan.total } : null;
}

/** A launch the wallet was asked for, kept in the browser until its result was shown. `hash`: null as long as the wallet has not
 *  named it. `since`: Ink's newest block before it was asked. `own`, `legs`: the creator's part of the opening buy, and the other
 *  wallets'. */
export interface InkUnderway { hash: Hex | null; count: number | null; since: number | null; symbol: string; otherPair: boolean; /** holders share its tax */ share?: boolean; own: string; legs: { wallet: string; raw: string }[] }
/** Its hash, from the pad's own event where the wallet never named it. null: it has not landed. Throws when no node says. */
export const inkLaunchHash = async (pad: Address, owner: Address, u: InkUnderway): Promise<Hex | null> => u.hash ?? (u.since === null ? null : inkFound(u.since, pad, [PAD_TOPIC.launched, null, inkWord(owner)]));
export const inkKeepLaunch = (owner: string, u: InkUnderway | null): void => inkKeep("launch", owner, u);
export const inkKeptLaunch = (owner: string) => inkKept<InkUnderway>("launch", owner, 3_600_000);
