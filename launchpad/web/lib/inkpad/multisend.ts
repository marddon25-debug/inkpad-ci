"use client";
// Sending one token to a list of wallets through PadAirdrop (./airdrop.ts), for the Multisender and for the shares of a launch.
//
// Ink takes no transaction above 2^24 gas. 500 wallets of a plain token fit; a token that shares its tax with its holders writes
// down every new holder: 250 of those fit, 150 once its rewards have been paid out. So a long list is played through on Ink's own
// node before anything is asked, and what does not fit one transaction goes out in parts. Each part is sent once and waited for
// until the chain has answered.
//
// Nobody may be paid twice. A page can be reloaded while the wallet still shows its request, the line can break after the wallet's
// yes, and another tab can hold the same list. So a list is remembered with all that was asked for (./sendBook.ts), and before a
// press asks for anything it looks on Ink whether somebody was paid meanwhile. A request that was never answered cannot be taken back
// from here: as long as one may stand open in the wallet, exactly as much is allowed as the next part needs, and of the two only one
// can land. Tested in scripts/inkpad-launchfix.test.mjs and inkpad-sendbook.test.mjs.
import { readContract } from "wagmi/actions";
import { encodeFunctionData, erc20Abi, zeroHash, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { settledAllowance } from "@/lib/client/settledAllowance";
import { inkAddr } from "./address";
import { INK_AIRDROP_ABI, type InkAirdropRow } from "./airdrop";
import { askWrite } from "./askWallet";
import { inkAlike, inkAskedOf, inkAskedRows, inkAskFor, inkCompare, inkHasName, inkKeepList, inkKeptSends, inkLanded, inkNamed, inkNotSent, inkPaidBy, inkRowsOf, inkSendsSince, type InkAsked, type InkPaid, type InkSender, type InkSendKept } from "./sendBook";
import { inkAsk, inkBlock, INK_GIVE_UP_MS, inkLookFor, inkOutcome, inkRefused, inkUnnamed, type InkRead } from "./sent";
import { witnesses } from "./swap/ask";
import { isNotSeenYet, landed, moved, TurnedBack } from "./swap/receipt";
import { tellPlan } from "./tradeStep";

/** The most gas one transaction may ask for on Ink. */
export const INK_TX_GAS = 16_777_216n;
/** What is asked for: a little more than was measured. */
const room = (used: bigint) => used + used / 16n;
/** So many wallets fit, whatever the token does with a transfer (300,000 gas each); it is also the size a long list is measured in. */
const SURE = 50;

export interface InkSendList { chainId: number; owner: Address; air: Address; token: Address; rows: readonly InkAirdropRow[] }
/** Some wallets of a list, for one transaction; `gas`: what it needs, null = not measured. */
export interface InkSendPart { rows: readonly InkAirdropRow[]; gas: bigint | null }

const sum = (rows: readonly InkAirdropRow[]) => rows.reduce((s, r) => s + r.amount, 0n);
const sendArgs = (token: Address, rows: readonly InkAirdropRow[]) => [token, rows.map((r) => r.wallet.toLowerCase() as Address), rows.map((r) => r.amount), sum(rows)] as const;
const allowanceOf = (l: Omit<InkSendList, "rows">) => readContract(wagmiConfig, { chainId: l.chainId, address: l.token, abi: erc20Abi, functionName: "allowance", args: [l.owner, l.air] }) as Promise<bigint>;

/** A question to Ink's nodes, the next one only when one is away. */
async function node(method: string, params: unknown[]): Promise<unknown> {
  let last: unknown;
  for (const w of witnesses()) { try { return await w.ask(method, params); } catch (e) { if ((e as { said?: boolean }).said) throw e; last = e; } }
  throw last;
}

/** As many pieces in a row as one transaction takes. */
export function inkPack(pieces: readonly { rows: readonly InkAirdropRow[]; gas: bigint }[]): InkSendPart[] {
  const parts: { rows: InkAirdropRow[]; gas: bigint }[] = [];
  for (const p of pieces) {
    const now = parts[parts.length - 1];
    if (now && room(now.gas + p.gas) <= INK_TX_GAS) { now.rows.push(...p.rows); now.gas += p.gas; }
    else parts.push({ rows: [...p.rows], gas: p.gas });
  }
  return parts;
}

/** The parts a list goes out in, measured by playing the approval and the sends through (eth_simulateV1: nothing is signed). One
 *  part when it is short, or when it could not be measured: then its gas is asked for once the approval stands. */
export async function inkSendParts(l: InkSendList): Promise<InkSendPart[]> {
  const whole = [{ rows: l.rows, gas: null }];
  if (l.rows.length <= SURE) return whole;
  const pieces: (readonly InkAirdropRow[])[] = [];
  for (let i = 0; i < l.rows.length; i += SURE) pieces.push(l.rows.slice(i, i + SURE));
  const calls = [
    { from: l.owner, to: l.token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [l.air, sum(l.rows)] }) },
    ...pieces.map((rows) => ({ from: l.owner, to: l.air, data: encodeFunctionData({ abi: INK_AIRDROP_ABI, functionName: "send", args: sendArgs(l.token, rows) }) })),
  ];
  try {
    // (two pieces to a block: a block has room for thirty million gas)
    const blocks: { calls: typeof calls }[] = [];
    for (let i = 0; i < calls.length; i += 2) blocks.push({ calls: calls.slice(i, i + 2) });
    const said = (await node("eth_simulateV1", [{ blockStateCalls: blocks, validation: false }, "latest"])) as { calls: { status: string; gasUsed: string }[] }[];
    const did = said.flatMap((b) => b.calls);
    if (did.length !== calls.length || did.some((c) => c.status !== "0x1")) return whole;
    return inkPack(pieces.map((rows, i) => ({ rows, gas: BigInt(did[i + 1].gasUsed) })));
  } catch { return whole; }
}

/** What a part that was not measured needs, now that the approval stands. "too long": Ink would not take it in one transaction.
 *  null: no node answered, and the wallet works it out. */
async function gasOf(l: InkSendList, rows: readonly InkAirdropRow[]): Promise<bigint | "too long" | null> {
  try {
    const used = BigInt((await node("eth_estimateGas", [{ from: l.owner, to: l.air, data: encodeFunctionData({ abi: INK_AIRDROP_ABI, functionName: "send", args: sendArgs(l.token, rows) }) }])) as string);
    return room(used) > INK_TX_GAS ? "too long" : used;
  } catch (e) {
    const { code, message = "" } = e as { code?: number; message?: string };
    if (/gas required exceeds|out of gas/i.test(message)) return "too long";
    if (code === 3 || /revert/i.test(message)) throw new Error("The token turns this list back, so it was not sent.");
    return null;
  }
}

export interface InkPartEnd { ok: boolean; /** null: none is known */ hash: Hex | null }
/** The send that paid exactly these lines, by the event it left. null: there is none. */
async function partOf(l: InkSender, q: InkAsked, decimals: number): Promise<Hex | null> {
  if (q.since === null) return null;
  const rows = inkAskedRows(q, decimals);
  return (await inkSendsSince(l, q.since)).find((s) => inkPaidBy(rows, s).length === rows.length)?.hash ?? null;
}
/** What became of a part, for as long as it takes to know. Throws when no node says. */
export async function inkPartDone(l: InkSender, q: InkAsked & { hash: Hex }, decimals: number, onLate?: (late: boolean) => void): Promise<InkPartEnd> {
  try {
    const receipt = await inkOutcome(q.hash, { from: l.owner, count: q.count, onLate, sign: async () => (await partOf(l, q, decimals)) !== null });
    landed(receipt, q.hash, l.owner, l.air, (r) => moved(r, l.token, l.owner).gave > 0n);
    return { ok: true, hash: q.hash };
  } catch (e) {
    if ((e as Error).name === "TurnedBack") return { ok: false, hash: q.hash };
    if (!isNotSeenYet(e)) throw e;
    // (another one went in its place: sped up in the wallet, it is the same one under a new hash. Given up there, there is none)
    const hash = await inkLookFor(() => partOf(l, q, decimals));
    return { ok: hash !== null, hash };
  }
}

export interface InkListTells {
  /** the button counts these questions already, as the last ones of something longer */
  planned?: boolean;
  /** before every question to the wallet. (Throws: this page asks for nothing more) */
  ready?: () => Promise<void>;
  /** on its way, and Ink has not answered for a while; null: now it has */
  late?: (hash: Hex | null) => void;
  /** the list is remembered from here on */
  kept?: () => void;
  /** these lines are paid; `before`: by an earlier request, not by this press */
  paid: (p: InkPaid, before: boolean) => void;
  /** the wallet may show an older request beside the one it is asked now */
  twice?: () => void;
  /** the page is gone, and what lands is kept for the next one to say */
  left?: () => boolean;
}

export const INK_FAILED = "The airdrop transaction failed. Nothing was sent.";
/** It went out, and Ink did not say what became of it. */
export const INK_NOT_KNOWN = "It is not known yet whether your last list was paid. The next press looks before it sends.";
const BACK = "Your last list was turned back: the wallets still on it were not paid. Look through this one before you send it.";
export const INK_BUSY_TAB = "This token is being sent in another tab. Wait for it, then press again.";
export const INK_OLDER = "Your wallet may still show an older request that would pay some wallets a second time. Reject it there first, then press again.";
/** A request that was confirmed a moment ago has landed by then. */
const SOON_MS = 4_000;
/** The older requests that a person was told to reject: by pressing again he says that he has. */
const told = new Set<string>();
const low = (a: string) => a.toLowerCase();
/** One page at a time sends a token from a wallet (inkAlone): they share what is allowed. */
export const inkSendLock = (owner: string, token: string) => `ink:multisend:${low(owner)}:${low(token)}`;

/** Allows the airdrop contract `n` of the token (`only`: neither less nor more), and says what is allowed then. */
async function allow(l: Omit<InkSendList, "rows">, n: bigint, only: boolean, late: InkListTells["late"]): Promise<bigint> {
  const now = async () => { const a = await allowanceOf(l); return (only ? a === n : a >= n) ? a : null; };
  try {
    const { hash, count } = await inkAsk(l.owner, () => askWrite(wagmiConfig, { chainId: l.chainId, account: l.owner, address: l.token, abi: erc20Abi, functionName: "approve", args: [l.air, n] }));
    const receipt = await inkOutcome(hash, { from: l.owner, count, onLate: (x) => late?.(x ? hash : null), sign: async () => (await now()) !== null });
    return receipt.status === "success" ? await settledAllowance(() => allowanceOf(l), n) : 0n;
  } catch (e) {
    if (!inkUnnamed(e) && !isNotSeenYet(e)) throw e;
    return (await inkLookFor(now)) ?? 0n; // (it went out under no name, or under another one: what is allowed shows it)
  }
}
/** Asks for one part, and waits until it is known what became of it. */
async function sendPart(l: Omit<InkSendList, "rows">, q: InkAsked, { rows, gas }: InkSendPart, decimals: number, late: InkListTells["late"]): Promise<InkPartEnd> {
  try {
    const got = await inkAsk(l.owner, () => askWrite(wagmiConfig, { chainId: l.chainId, account: l.owner, address: l.air, abi: INK_AIRDROP_ABI, functionName: "send", args: sendArgs(l.token, rows), ...(gas ? { gas: room(gas) } : {}) }));
    inkHasName(l.owner, q.key, got.hash, got.count);
    return await inkPartDone(l, { ...q, ...got }, decimals, (x) => late?.(x ? got.hash : null));
  } catch (e) {
    if (!inkUnnamed(e)) throw e;
    const hash = await inkLookFor(() => partOf(l, q, decimals)).catch(() => null);
    if (!hash) throw e;
    return { ok: true, hash };
  }
}

/** One press of "Send": the list `k` goes out, all that is not paid yet, in as many parts as it takes. `was`: the kept list that the
 *  page had it from, as it was then (another tab may have sent some of it since; another account may have been asked for it).
 *  "sent": all of it. "found": something had been paid before this press, and nothing was asked for: the person looks first. "first": an
 *  older request may still stand open in the wallet, so only the first part went out. What goes wrong is thrown; what `paid` has told
 *  has landed all the same. */
export async function inkSendList(l: { chainId: number; owner: Address; air: Address }, k: Pick<InkSendKept, "id" | "token" | "symbol" | "decimals" | "text" | "each">, was: { owner: string; k: InkSendKept } | null, tell: InkListTells): Promise<"sent" | "found" | "first"> {
  const at = { ...l, token: k.token as Address }, from = was && low(was.k.token) === low(k.token) ? was : null, mine = from && low(from.owner) === low(l.owner) ? from.k : null;
  const kept = () => inkKeptSends(l.owner).filter((x) => low(x.token) === low(k.token)), older = () => kept().flatMap(inkAskedOf);
  const read: InkRead = { since: Infinity, to: 0, logs: [] };
  /** what has been paid already. For `ms` if there is nothing, and until a node answers that has the block `least` */
  const look = (ms: number, least = 0) => inkLookFor(() => inkCompare(at, mine, { read, least }), ms);
  const found = (p: InkPaid) => { tell.paid(p, true); return "found" as const; };

  // what was on its way when its page was closed: its end comes first
  for (const x of kept().reverse()) {
    const q = x.sent;
    if (!inkNamed(q)) continue;
    const end = await inkPartDone(at, q, x.decimals, (late) => tell.late?.(late ? q.hash : null)).catch(() => { throw new Error(INK_NOT_KNOWN); });
    if (end.ok) return found(inkLanded(l.owner, x, q, end.hash));
    inkNotSent(l.owner, q.key);
    throw new Error(x.id === k.id || x.text === k.text ? INK_FAILED : BACK);
  }
  // (another tab has changed this list since: what it sent shows in a moment)
  const changed = !!mine && (kept().find((x) => x.id === mine.id)?.text ?? "") !== mine.text;
  const before = await look(changed || older().some((q) => !q.twice && Date.now() - q.at < INK_GIVE_UP_MS) ? SOON_MS : 0).catch(() => { throw new Error(older().length ? INK_NOT_KNOWN : "Ink did not answer. Nothing was sent; try again in a moment."); });
  if (before) return found(before);
  if (from && !mine) {
    const p = await inkLookFor(() => inkCompare({ ...at, owner: from.owner as Address }, from.k), 0).catch(() => { throw new Error(INK_NOT_KNOWN); });
    if (p) return found(p);
    const open = inkKeptSends(from.owner).filter((x) => x.id === from.k.id).flatMap(inkAskedOf).filter((q) => !told.has(q.key));
    for (const q of open) told.add(q.key);
    if (open.length) throw new Error(`${inkAddr(from.owner)} was asked to send this list and may still do so. Reject it there first, then press again.`);
  }
  for (const q of older()) if (told.has(q.key)) inkNotSent(l.owner, q.key);
  const olds = older(), open = olds.length > 0, rows = inkRowsOf(k);
  const [allowed, parts, since] = await Promise.all([allowanceOf(at), inkSendParts({ ...at, rows }), inkBlock()]);
  const first = parts[0].gas === null ? { rows: parts[0].rows.slice(0, SURE), gas: null } : parts[0], go = open ? [first] : parts;
  const need = go.reduce((n, p) => n + sum(p.rows), 0n), short = open ? allowed !== need : allowed < need;
  // (one that would pay somebody again, or two that fit into what is allowed now)
  if (olds.some((a, i) => a.twice || olds.some((b, j) => j > i && BigInt(a.total) + BigInt(b.total) <= need && inkAlike(a, b, k.decimals)))) { for (const q of olds) told.add(q.key); throw new Error(INK_OLDER); }
  if (!tell.planned) tellPlan([...(short ? ["allow" as const] : []), ...go.map(() => "trade" as const)]);
  inkKeepList(l.owner, { ...k, from: since }); tell.kept?.();
  let q: InkAsked | null = null;
  try {
    if (short) {
      await tell.ready?.();
      const now = await allow(at, need, open, tell.late);
      if (open ? now !== need : now < need) throw new Error(open ? "Allow exactly the amount your wallet is asked for, then press again. Nothing was sent." : "The approval does not cover the list. Nothing was sent.");
    }
    while (go.length) {
      const p = go.shift() as InkSendPart, gas = p.gas ?? (p.rows.length > SURE ? await gasOf({ ...at, rows }, p.rows) : null);
      if (gas === "too long") {
        const half = Math.ceil(p.rows.length / 2);
        go.unshift({ rows: p.rows.slice(0, half), gas: null }, { rows: p.rows.slice(half), gas: null });
        continue;
      }
      await tell.ready?.();
      if (open) {
        // (from here on the older request and this one need the same allowance: whichever lands first uses it up. One that had landed
        // before it was allowed is seen by a node that has all the blocks up to now)
        const p = await look(0, (await inkBlock()) + 2);
        if (p) return found(p);
        tell.twice?.();
      }
      q = inkAskFor(l.owner, k.id, p.rows, k.decimals, since);
      const end = await sendPart(at, q, { rows: p.rows, gas }, k.decimals, tell.late);
      if (!end.ok) throw new TurnedBack(end.hash ?? zeroHash, INK_FAILED);
      tell.paid(inkLanded(l.owner, k, q, end.hash, tell.left?.()), false);
    }
  } catch (e) {
    const no = inkRefused(e) || (e as Error | null)?.name === "TurnedBack";
    if (q && no) inkNotSent(l.owner, q.key);
    if (tell.left?.()) throw e;
    // (the older request may have gone out in place of this one)
    const p = open ? await look(SOON_MS).catch(() => null) : null;
    if (p) return found(p);
    // Only a refusal and Ink's own verdict close a part that the wallet was asked for. After anything else it may have landed, or a
    // phone's wallet app sends it yet: it stays remembered, and is looked for.
    const last = q, named = last && !no && older().some((x) => x.key === last.key && x.hash);
    throw named && !inkUnnamed(e) && !isNotSeenYet(e) ? new Error(INK_NOT_KNOWN) : e;
  }
  if (!open || first.rows.length === rows.length) return "sent";
  if (!older().length) return inkSendList(l, { ...k, text: kept().find((x) => x.id === k.id)?.text ?? "" }, null, tell); // (the older one was rejected meanwhile)
  for (const x of older()) told.add(x.key);
  return "first";
}
