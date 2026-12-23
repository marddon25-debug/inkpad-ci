"use client";
// Sending one token to a list of wallets through PadAirdrop (./airdrop.ts), for the Multisender.
//
// Ink takes no transaction above 2^24 gas. 500 wallets of a plain token fit; a token that shares its tax with its holders writes
// down every new holder: 250 of those fit, 150 once its rewards have been paid out. So a long list is played through on Ink's own
// node before anything is asked, and what does not fit one transaction goes out in parts. Each part is sent once and waited for
// until the chain has answered. What is on its way is kept in the browser too: after a reload the page knows which wallets of a
// list have been paid. Tested in scripts/inkpad-launchfix.test.mjs.
import { readContract } from "wagmi/actions";
import { encodeFunctionData, erc20Abi, zeroHash, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { settledAllowance } from "@/lib/client/settledAllowance";
import { INK_AIRDROP_ABI, type InkAirdropRow } from "./airdrop";
import { askWrite } from "./askWallet";
import { PAD_TOPIC } from "./padBook";
import { inkAsk, inkBlock, inkFound, inkKeep, inkKept, inkLookFor, inkOutcome, inkUnnamed, inkWord } from "./sent";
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
export interface InkPartSent {
  /** null: the wallet was asked for it, and has not named it */
  hash: Hex | null;
  /** how many transactions the wallet had sent before it */
  count: number | null;
  /** what stays allowed once it has landed */
  after: bigint;
  /** Ink's newest block before the wallet was asked, and the first wallet it pays: it is found by them where it has no name */
  since: number | null; first: string;
}

const sum = (rows: readonly InkAirdropRow[]) => rows.reduce((s, r) => s + r.amount, 0n);
const sendArgs = (token: Address, rows: readonly InkAirdropRow[]) => [token, rows.map((r) => r.wallet.toLowerCase() as Address), rows.map((r) => r.amount), sum(rows)] as const;
const allowanceOf = (l: InkSendList) => readContract(wagmiConfig, { chainId: l.chainId, address: l.token, abi: erc20Abi, functionName: "allowance", args: [l.owner, l.air] }) as Promise<bigint>;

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

export interface InkPartEnd { ok: boolean; /** null: it landed under another hash than the wallet named */ hash: Hex | null }
/** What became of a part, for as long as it takes to know. */
export async function inkPartDone(l: Omit<InkSendList, "rows">, p: InkPartSent & { hash: Hex }, onLate?: (late: boolean) => void): Promise<InkPartEnd> {
  try {
    const receipt = await inkOutcome(p.hash, { from: l.owner, count: p.count, onLate });
    landed(receipt, p.hash, l.owner, l.air, (r) => moved(r, l.token, l.owner).gave > 0n);
    return { ok: true, hash: p.hash };
  } catch (e) {
    if ((e as Error).name === "TurnedBack") return { ok: false, hash: p.hash };
    if (isNotSeenYet(e)) return byAllowance(l, p, e); // (sped up in the wallet, it is the same one under a new hash)
    throw e;
  }
}
/** A part the wallet was asked for and never named. null: it has not landed. Throws when no node says. */
export async function inkPartFound(l: Omit<InkSendList, "rows">, p: Omit<InkPartSent, "hash">): Promise<InkPartEnd | null> {
  const hash = await partNamed(l, p);
  return hash ? inkPartDone(l, { ...p, hash }) : null;
}
/** The transaction that paid its first wallet, by the token's own event. */
const partNamed = (l: Omit<InkSendList, "rows">, p: Omit<InkPartSent, "hash">): Promise<Hex | null> =>
  p.since === null ? Promise.resolve(null) : inkFound(p.since, l.token, [PAD_TOPIC.transfer, inkWord(l.owner), inkWord(p.first)]);
/** The wallet's own answer does not tell whether a part was sent. The allowance does: a part that has landed used up its share. */
async function byAllowance(l: Omit<InkSendList, "rows">, p: Omit<InkPartSent, "hash">, doubt: unknown): Promise<InkPartEnd> {
  let now = 0n;
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, 700)); // (a node may be a block behind)
    now = await allowanceOf({ ...l, rows: [] });
    if (now <= p.after) return { ok: true, hash: null };
  }
  if (now < 1n << 255n) return { ok: false, hash: null };
  const hash = await partNamed(l, p); // (unlimited: many tokens do not count it down)
  if (!hash) throw doubt;
  return { ok: true, hash };
}

export interface InkMultisendTells {
  /** the button counts these questions already, as the last ones of something longer */
  planned?: boolean;
  /** before every question to the wallet */
  ready?: () => Promise<void>;
  /** on its way, and Ink has not answered for a while; null: now it has */
  late?: (hash: Hex | null) => void;
  /** the wallet is asked for a part (it has no hash yet), and then: it is on its way */
  sent?: (p: InkPartSent, rows: readonly InkAirdropRow[]) => void;
  /** a part has landed */
  part: (hash: Hex | null, rows: readonly InkAirdropRow[]) => void;
}

/** Sends the whole list: the approval of exactly its total where that much is not allowed yet, then its parts. Whatever goes wrong
 *  is thrown; the parts told by `part` have landed all the same. */
export async function inkMultisend(l: InkSendList, tell: InkMultisendTells): Promise<void> {
  const total = sum(l.rows);
  const [allowed, parts, since] = await Promise.all([allowanceOf(l), inkSendParts(l), inkBlock()]);
  let left = allowed;
  if (!tell.planned) tellPlan([...(allowed < total ? ["allow" as const] : []), ...parts.map(() => "trade" as const)]);
  if (allowed < total) {
    await tell.ready?.();
    // (the wallet gave it no name: what is allowed shows whether it went out)
    const stands = () => inkLookFor(async () => { const now = await allowanceOf(l); return now >= total ? now : null; });
    left = await inkAsk(l.owner, () => askWrite(wagmiConfig, { chainId: l.chainId, account: l.owner, address: l.token, abi: erc20Abi, functionName: "approve", args: [l.air, total] }))
      .then(async ({ hash, count }) => ((await inkOutcome(hash, { from: l.owner, count, onLate: (late) => tell.late?.(late ? hash : null) })).status === "success" ? settledAllowance(() => allowanceOf(l), total) : 0n), async (e) => { if (!inkUnnamed(e)) throw e; return (await stands()) ?? 0n; });
    if (left < total) throw new Error("The approval does not cover the list. Nothing was sent.");
  }
  while (parts.length) {
    const { rows, gas: measured } = parts.shift() as InkSendPart;
    const gas = measured ?? (rows.length > SURE ? await gasOf(l, rows) : null);
    if (gas === "too long") {
      const half = Math.ceil(rows.length / 2);
      parts.unshift({ rows: rows.slice(0, half), gas: null }, { rows: rows.slice(half), gas: null });
      continue;
    }
    await tell.ready?.();
    const after = left - sum(rows);
    const p: InkPartSent = { hash: null, count: null, after, since, first: rows[0].wallet };
    let done: InkPartEnd;
    tell.sent?.(p, rows);
    try {
      const asked = await inkAsk(l.owner, () => askWrite(wagmiConfig, { chainId: l.chainId, account: l.owner, address: l.air, abi: INK_AIRDROP_ABI, functionName: "send", args: sendArgs(l.token, rows), ...(gas ? { gas: room(gas) } : {}) }));
      tell.sent?.({ ...p, ...asked }, rows);
      done = await inkPartDone(l, { ...p, ...asked }, (late) => tell.late?.(late ? asked.hash : null));
    } catch (e) {
      if (!inkUnnamed(e)) throw e;
      // (something went out: what is still allowed tells whether it was this one. Otherwise the token's own event is looked for)
      const used = (e as Error).name === "SentAnyway" ? await byAllowance(l, p, e).catch(() => null) : null;
      const found = used?.ok ? used : await inkLookFor(() => inkPartFound(l, p)).then((r) => r ?? used, () => null);
      if (!found) throw e;
      done = found;
    }
    if (!done.ok) throw new TurnedBack(done.hash ?? zeroHash, "The airdrop transaction failed. Nothing was sent.");
    left = after;
    tell.part(done.hash, rows);
  }
}

/** A list this browser is not through with. */
export interface InkSendKept {
  token: string; each: string;
  /** the lines still to be sent (with those on their way: whether they are paid is not known) */
  text: string;
  /** a part on its way (no hash: the wallet was asked for it, and that is all that is known): `rest` is what remains of the list
   *  once it has landed */
  sent?: { hash: Hex | null; count: number | null; after: string; since: number | null; first: string; rest: string; wallets: number; total: string; symbol: string; decimals: number };
  /** what landed after its page was left: the next one says it, or a person sends the list a second time */
  done?: { hashes: (Hex | null)[]; wallets: number; total: string; symbol: string; decimals: number };
  at: number;
  /** its name: when its send was pressed */
  id: number;
}
const DAY = 24 * 3_600_000;
/** The lists this browser is not through with, the newest last. (One that stands alone was kept before there were several.) */
export function inkKeptSends(owner: string): InkSendKept[] {
  const k = inkKept<Partial<InkSendKept> & { all?: InkSendKept[] }>("multisend", owner, DAY);
  return (k?.all ?? (k?.token ? [{ ...(k as InkSendKept), id: k.at }] : [])).filter((x) => Date.now() - x.at < DAY);
}
/** The one a page that is opened now goes on with: what is on its way comes first. */
export const inkKeptSend = (owner: string): InkSendKept | null => { const all = inkKeptSends(owner).reverse(); return all.find((k) => k.sent) ?? all[0] ?? null; };
/** null: that list is done with. `gone`: others it takes the place of. A page touches no other list: another tab may be in the middle
 *  of one too. */
export function inkKeepSend(owner: string, id: number, k: Omit<InkSendKept, "at" | "id"> | null, gone: readonly number[] = []): void {
  const all = [...inkKeptSends(owner).filter((x) => x.id !== id && !gone.includes(x.id)), ...(k ? [{ ...k, id, at: Date.now() }] : [])];
  inkKeep("multisend", owner, all.length ? { all } : null);
}
