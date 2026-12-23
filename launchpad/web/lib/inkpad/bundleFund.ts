"use client";
// Money from the connected wallet into the bundle's wallets on Ink: ONE transaction pays all of them or none (Multicall3; 300
// new wallets take 11.1 of the 16.7 million gas a transaction may use, measured 2026-12-22). It used to go to the first wallet,
// which paid the others in waves: one payment refused on the way called sixteen wallets unpaid, and "Fund" pressed again took
// the whole sum out of the main wallet once more.
//
// The payment leaves no event of its own, so what the wallets held before it is kept in the browser until its end is known: when
// the wallet's answer was an error, when it was sped up there, or when the page was left, their balances tell whether it has
// landed, and the next press looks there before it pays. Tested in scripts/inkpad-launchfix.test.mjs and
// scripts/inkpad-second-launch.test.mjs.
import { decodeFunctionResult, encodeFunctionData, formatEther, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { getAccount, sendTransaction, switchChain } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import type { BundleWallet, LegResult } from "@/lib/bundle/adapter";
import { fmtAmount } from "@/lib/format";
import { INK_LATE_ROW } from "./bundleText";
import { INK_CHAIN_ID } from "./nodes";
import { inkAsk, inkCountsItself, inkKeep, inkKept, inkOutcome, inkRefused, inkUnnamed } from "./sent";
import { witnesses } from "./swap/ask";
import { isNotSeenYet } from "./swap/receipt";
import { sentSoFar } from "./swap/wait";

// (a plain number: the wallet library types its networks one by one, and Ink is only in the builds that serve it)
const INK: number = INK_CHAIN_ID;
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const MANY = parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])", "function getEthBalance(address) view returns (uint256)"]);
const wait = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms));
const ethText = (n: bigint) => `${fmtAmount(Number(formatEther(n)))} ETH`;
const HOUR = 3_600_000, same = (a: string | null, b: string | null) => !!a && a.toLowerCase() === b?.toLowerCase();

/** A payment the wallet was asked for. `at`: when, which is its name as well. `count`: how many transactions the wallet had sent
 *  before it, `had`: what a wallet that it pays held before it (null: not read). `answered`: the wallet has answered, with an error.
 *  `told`: he was told that it may still stand open there. */
interface Kept { at: number; hash: Hex | null; count: number | null; legs: { to: string; wei: string; had: string | null }[]; answered?: boolean; told?: boolean }
/** The wallet never answered: it lands as soon as it is confirmed there. */
const standsOpen = (k: Kept) => !k.hash && !k.answered && !k.told;
const OLDER = "Your wallet may still show the payment from before. Reject it there first, then press Fund again.";
/** A request that was confirmed a moment ago has landed by then. */
const SOON_MS = 4_000;
const keptOf = (owner: string): Kept[] => (inkKept<{ all: Kept[] }>("fund", owner, HOUR)?.all ?? []).filter((k) => Date.now() - k.at < HOUR);
/** (a page writes and removes only what is its own: another tab may be in the middle of one too) */
const keep = (owner: string, now: Kept | null, gone: readonly Kept[] = []): void => {
  const all = [...keptOf(owner).filter((k) => k.at !== now?.at && !gone.some((g) => g.at === k.at)), ...(now ? [now] : [])];
  inkKeep("fund", owner, all.length ? { all } : null);
};
/** Those of them that were to pay one of these wallets. */
const keptFor = (owner: string, wallets: readonly string[]): Kept[] => { const w = new Set(wallets.map((a) => a.toLowerCase())); return keptOf(owner).filter((k) => k.legs.some((l) => w.has(l.to.toLowerCase()))); };

/** The one the page has just found by itself: whoever presses in that moment meant the rows as they stood before it. */
let found: { owner: string; k: Kept; end: End; at: number } | null = null;
const READ_MS = 5_000;

/** What these addresses hold, by the first node that says. null: none did. */
async function purses(who: readonly string[]): Promise<bigint[] | null> {
  const data = encodeFunctionData({ abi: MANY, functionName: "aggregate3", args: [who.map((a) => ({ target: MC3, allowFailure: false, callData: encodeFunctionData({ abi: MANY, functionName: "getEthBalance", args: [getAddress(a)] }) }))] });
  for (const w of witnesses()) {
    try { return decodeFunctionResult({ abi: MANY, functionName: "aggregate3", data: (await w.ask("eth_call", [{ to: MC3, data }, "latest"])) as Hex }).map((r) => BigInt(r.returnData)); } catch { /* the next one */ }
  }
  return null;
}

/** Whether a payment has arrived: it pays all of its wallets or none. null: their balances do not tell. */
async function arrived(owner: Address, k: Kept): Promise<boolean | null> {
  const [now, count] = await Promise.all([purses(k.legs.map((l) => l.to)), sentSoFar(owner)]);
  if (!now) throw new Error("Ink did not answer. Try again in a moment.");
  const over = k.legs.map((l, i) => (l.had === null ? null : now[i] - BigInt(l.had) - BigInt(l.wei)));
  if (over.every((d) => d === 0n)) return true;
  if (k.count !== null && count !== null && count <= k.count && (await inkCountsItself(owner))) return false; // (his wallet has sent nothing since)
  if (over.every((d) => d !== null && d >= 0n)) return true;
  return over.every((d, i) => d === -BigInt(k.legs[i].wei)) ? false : null;
}

/** `unseen`: nothing has arrived so far. `unclear`: something was sent, and it cannot be told whether it was this. */
interface End { is: "paid" | "failed" | "unseen" | "unclear"; hash?: Hex; block?: number; why?: string }
/** What became of it: its receipt where it has a name, else the balances of those it pays, looked at for `forMs`, and for `awayMs`
 *  while Ink does not answer (then it throws). */
async function endOf(owner: Address, k: Kept, late: (is: boolean) => void, forMs: number, awayMs = 0, everyMs = 1_000, live = () => true): Promise<End> {
  let gone = false, inside: Pick<End, "hash" | "block"> | null = null;
  const back = "The payment was turned back. Nothing left your wallet but the network fee.";
  if (k.hash && Date.now() - k.at < 600_000) { // (a wallet may name a hash that Ink never sees: it is not waited for for ever)
    try {
      const r = await inkOutcome(k.hash, { from: owner, count: k.count, onLate: late, sign: async () => (await arrived(owner, k)) === true }), at = { hash: k.hash, block: Number(r.blockNumber) };
      if (r.status !== "success") return { is: "failed", ...at, why: back };
      if (same(r.from, owner) && same(r.to, k.legs.length === 1 ? k.legs[0].to : MC3)) return { is: "paid", ...at };
      inside = at; // (a smart account's transaction can land and what it was to do fail all the same: the balances tell)
    } catch (e) { if (!isNotSeenYet(e)) throw e; gone = true; } // (another one went in its place: the same payment sped up in the wallet, or something else)
  }
  for (const began = Date.now(); ; await wait(everyMs)) {
    const at = Date.now() - began;
    let a: boolean | null;
    try { a = await arrived(owner, k); } catch (e) { if (at >= awayMs || !live()) throw e; continue; }
    if (a) return { is: "paid", ...inside };
    if (at >= forMs || !live()) return a === null ? { is: "unclear" } : inside ? { is: "failed", ...inside, why: back } : gone ? { is: "failed", why: "Another transaction went in its place. These wallets were not paid." } : { is: "unseen" };
  }
}
const rowsOf = (k: Kept, s: Omit<LegResult, "address">): LegResult[] => k.legs.map((l) => ({ address: l.to, ...s }));
const onWay = (k: Kept, late = false): LegResult[] => rowsOf(k, { phase: "sent", ...(k.hash ? { hash: k.hash } : {}), note: late ? INK_LATE_ROW : "landing" });
const ended = (k: Kept, e: End, paid = "funded", open = "not known yet, the next press looks first"): LegResult[] =>
  rowsOf(k, { phase: e.is === "paid" ? "done" : e.is === "failed" ? "failed" : "sent", ...(e.hash ? { hash: e.hash, block: e.block } : {}), note: e.is === "paid" ? paid : e.is === "failed" ? e.why : open });

/** A payment to these wallets whose end no page has seen (it was left before that, or the wallet's answer was an error): looked for
 *  during two minutes, for as long as `live`. null: there is none, or it has not arrived. */
export async function inkFundLeft(owner: Address, wallets: readonly BundleWallet[], onLeg: (s: LegResult[]) => void, live: () => boolean): Promise<LegResult[] | null> {
  const k = keptFor(owner, wallets.map((w) => w.address)).pop();
  if (!k) return null;
  if (k.hash) onLeg(onWay(k));
  const end = await endOf(owner, k, (late) => onLeg(onWay(k, late)), 120_000, 120_000, 4_000, live).catch((): End => ({ is: "unclear" }));
  if (end.is !== "paid" && end.is !== "failed") return null;
  if (end.is === "paid") found = { owner, k, end, at: Date.now() };
  keep(owner, null, [k]);
  onLeg(ended(k, end));
  return ended(k, end);
}

export async function inkFund(p: { owner: Address; legs: readonly { wallet: BundleWallet; amount: bigint }[]; pub: PublicClient; say: (e: unknown) => string; onLeg?: (s: LegResult[]) => void }): Promise<LegResult[]> {
  const rows = new Map(p.legs.map((l): [string, LegResult] => [l.wallet.address.toLowerCase(), { address: l.wallet.address, phase: "queued" }]));
  /** (an earlier payment may have been for others as well: only the wallets of this press have rows) */
  const tell = (some: LegResult[]): LegResult[] => {
    for (const r of some) { const as = r.address.toLowerCase(), was = rows.get(as); if (was) rows.set(as, { ...r, address: was.address }); }
    const all = [...rows.values()];
    p.onLeg?.(all); return all;
  };
  let legs = p.legs, before: Kept[] = [];
  const each = (s: Omit<LegResult, "address">) => tell(legs.map((l) => ({ address: l.wallet.address, ...s })));
  /** What the press ended with; but one from before may have gone out in place of it. */
  const over = async (all: () => LegResult[]): Promise<LegResult[]> => {
    for (const [i, k] of before.entries()) {
      const end = await endOf(p.owner, k, () => {}, i ? 0 : SOON_MS).catch(() => null);
      if (end?.is !== "paid") continue;
      keep(p.owner, null, before); all();
      return tell(ended(k, end));
    }
    return all();
  };
  /** These wallets were paid before: they are told so, and are not paid by this press. */
  const paidBefore = (k: Kept, end: End) => {
    tell(ended(k, end, "funded already, nothing was sent now", "it cannot be told whether an earlier payment arrived: look at the balances, then press Fund again"));
    legs = legs.filter((l) => !k.legs.some((x) => same(x.to, l.wallet.address)));
  };
  try {
    // One that was to pay these wallets before: a press never pays what has arrived already. (Who was not on it is paid now.)
    const just = found; found = null;
    if (just && same(just.owner, p.owner) && Date.now() - just.at < READ_MS) paidBefore(just.k, just.end);
    for (const k of keptFor(p.owner, legs.map((l) => l.wallet.address))) {
      if (!legs.some((l) => k.legs.some((x) => same(x.to, l.wallet.address)))) continue;
      each({ phase: "queued" }); if (k.hash) tell(onWay(k));
      const end = await endOf(p.owner, k, (late) => tell(onWay(k, late)), k.hash ? 8_000 : standsOpen(k) ? SOON_MS : 0);
      if (end.is === "unseen") { before.push(k); continue; }
      keep(p.owner, null, [k]);
      if (end.is === "failed") continue;
      paidBefore(k, end);
    }
    before = before.filter((k) => legs.some((l) => k.legs.some((x) => same(x.to, l.wallet.address))));
    if (!legs.length) return tell([]);
    // (nothing keeps two payments apart: both would arrive)
    const open = before.filter(standsOpen);
    for (const k of open) keep(p.owner, { ...k, told: true });
    if (open.length) return each({ phase: "failed", note: OLDER });
    each({ phase: "queued", note: "confirm in your wallet" });
    const who = legs.map((l) => l.wallet.address), value = legs.reduce((s, l) => s + l.amount, 0n), one = legs.length === 1, to = one ? getAddress(who[0]) : MC3;
    const data = one ? {} : { data: encodeFunctionData({ abi: MANY, functionName: "aggregate3Value", args: [legs.map((l) => ({ target: getAddress(l.wallet.address), allowFailure: false, value: l.amount, callData: "0x" as Hex }))] }) };
    if (getAccount(wagmiConfig).chainId !== INK_CHAIN_ID) await switchChain(wagmiConfig, { chainId: INK_CHAIN_ID });
    // (what the wallets hold and how much the paying one has sent is asked beside the estimate, and not waited for much longer)
    const facts = Promise.race([Promise.all([purses([p.owner, ...who]), sentSoFar(p.owner)]), wait(3_000)]);
    const used = await p.pub.estimateGas({ account: p.owner, to, value, ...data }).catch((e: Error) => e);
    const [held, count] = (await facts) ?? [null, null];
    if (held && held[0] <= value) throw new Error(`Not enough ETH in your wallet: this takes ${ethText(value)} and the network fee, it holds ${ethText(held[0])}.`);
    if (used instanceof Error) throw used;
    // (a gas figure of our own: a wallet that adds half to its own estimate would go over what a transaction may use)
    const gas = (used * 115n) / 100n;
    let k: Kept = { at: Date.now(), hash: null, count, legs: legs.map((l, i) => ({ to: l.wallet.address, wei: String(l.amount), had: held ? String(held[i + 1]) : null })) };
    keep(p.owner, k);
    try {
      const sent = await inkAsk(p.owner, () => sendTransaction(wagmiConfig, { chainId: INK, account: p.owner, to, value, gas, ...data }));
      k = { ...k, hash: sent.hash, count: count ?? sent.count }; // (the one from before the wallet was asked: a later one may have this payment in it)
      keep(p.owner, k);
    } catch (e) {
      if (inkRefused(e)) keep(p.owner, null, [k]); else keep(p.owner, { ...k, answered: true });
      if (!inkUnnamed(e)) throw e; // (any other error may come from a wallet that sends it all the same: it stays kept)
    }
    tell(onWay(k));
    const end = await endOf(p.owner, k, (late) => tell(onWay(k, late)), 8_000, 30_000).catch((): End => ({ is: "unclear" }));
    if (end.is === "paid") keep(p.owner, null, [k, ...before]);
    if (end.is !== "failed") return tell(ended(k, end));
    keep(p.owner, null, [k]);
    return over(() => tell(ended(k, end)));
  } catch (e) { return over(() => each({ phase: "failed", note: p.say(e) })); }
}
