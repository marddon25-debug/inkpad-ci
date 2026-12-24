"use client";
// A bundle's trade on a pool, by waves: one question to a node tells a wave all it has to know (bundleOrder.ts), then every
// wallet sends its one transaction. A trade that the chain turns back (somebody else traded in between) goes with the next wave,
// three times in all, but never for less than the price at the press allowed; one that was sent and is not known to have failed is
// never sent again.
// Tested in scripts/inkpad-second-launch.test.mjs.
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import type { BundleWallet, LegResult } from "@/lib/bundle/adapter";
import { askTogether } from "./bundleChain";
import { bundleCall, throughPool, waveAsk, waveFloor, type BundleFee, type PoolWay, type Side, type Wave } from "./bundleOrder";
import { INK_BUY_ROOM, INK_LATE_ROW } from "./bundleText";
import { INK_EARLY, ownNode } from "./nodes";
import { witnesses } from "./swap/ask";
import { padWays } from "./swap/client";
import { firstGood } from "./swap/race";
import { preludes, WETH } from "./swap/route";

/** The way through a token's pool. null: it still trades on its curve. */
export async function inkPoolWay(token: Address): Promise<PoolWay | null> {
  let way = (await padWays(token))[0];
  if (way?.via === "curve") way = (await padWays(token, true))[0]; // (its pool may have opened since)
  return way?.via === "uni" && way.hops.length === 1 ? way : null;
}

/** How many wallets go together (a public node takes no more at once), how long the next ones wait for them, how often one is tried. */
const WAVE = 36, PATIENCE_MS = 6_000, TRIES = 3;
const nap = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms));
const UNWRAP = parseAbi(["function withdraw(uint256)"]);

type Tx = { to: Address; data: Hex; value: bigint; gas: bigint };
export interface WaveWork {
  way: PoolWay; side: Side; legs: readonly { wallet: BundleWallet; amount: bigint }[]; fee: BundleFee; slipBps: number;
  /** what the last wallet of the whole group gets for how much, as it was played at the press (groupLoss.ts): the price that every
   *  wallet's floor goes by, in every wave */ worst?: Wave["last"];
  /** the node this build is set to */ first: string; /** the network's price, on its way while the question is answered */ fees: () => Promise<unknown>;
  /** signs and sends one wallet's transactions in this order and waits until they have landed; `has`: what was just read about it */
  send: (w: BundleWallet, txs: Tx[], onSent: (hash: Hex, late?: boolean) => void, has: { count?: number; eth: bigint }) => Promise<{ hash: Hex; block?: number }>;
  say: (e: unknown) => string; onLeg?: (s: LegResult[]) => void;
}
interface One { i: number; wallet: BundleWallet; who: Address; amount: bigint; tries: number; /** the price when it was first asked for: the page says how much less it accepts */ first?: NonNullable<Wave["last"]>; /** its wrapped ETH was made ETH */ freed?: boolean; /** it holds less than it was to sell */ all?: boolean; /** the number after its last transaction: a node a block behind does not know it yet */ next: number }

export async function inkWave(p: WaveWork): Promise<LegResult[]> {
  const buy = p.side === "buy", states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: l.amount > 0n ? "queued" : "skipped", note: l.amount > 0n ? undefined : "nothing" }));
  const tell = (x: One | null, s?: Omit<LegResult, "address">) => { if (x && s) states[x.i] = { address: x.who, ...s }; p.onLeg?.(states.map((l) => ({ ...l }))); };
  const line: One[] = p.legs.flatMap((l, i) => (l.amount > 0n ? [{ i, wallet: l.wallet, who: getAddress(l.wallet.address), amount: l.amount, tries: 0, next: 0 }] : []));
  const away = new Set<Promise<void>>(), count = askTogether(ownNode(p.first) ? p.first : INK_EARLY);
  const nothing = buy ? "Nothing was bought, only the network fee was spent." : "Nothing was sold, only the network fee was spent.";
  const failed = (x: One, note: string) => tell(x, { phase: "failed", note });
  /** (a trade that was turned back has cost a fee, and so has ETH that was unwrapped) */
  const cost = (x: One) => (x.tries || x.freed ? nothing : "Nothing was sent from this wallet.");

  const ask = (wave: readonly One[]): Promise<Wave> => {
    const { params, read } = waveAsk(p.way, p.side, wave, p.fee), play = () => firstGood(witnesses(p.first).map((w) => () => w.ask("eth_simulateV1", params).then(read)), 600);
    return play().catch(() => nap(1_000).then(play));
  };
  /** One wallet's transactions on their way; `then` when they have landed. */
  const go = (x: One, txs: Tx[], has: { count?: number; eth: bigint }, then: (r: { hash: Hex; block?: number }) => void, shown = true): Promise<void> => {
    if (x.next) has.count = Math.max(has.count ?? 0, x.next);
    if (has.count !== undefined) x.next = has.count + txs.length;
    const job: Promise<void> = p.send(x.wallet, txs, (hash, late = false) => { if (shown || late) tell(x, { phase: "sent", hash, note: late ? INK_LATE_ROW : "landing" }); }, has).then(then, (e) => {
      if (!(e as { reverted?: boolean } | null)?.reverted) return failed(x, p.say(e));
      if (++x.tries >= TRIES) return failed(x, `The price moved more than ${p.slipBps / 100}% each time it was tried. ${nothing}`);
      tell(x, { phase: "queued", note: "the price moved, once more" });
      line.push(x);
    }).finally(() => { away.delete(job); });
    away.add(job);
    return job;
  };

  tell(null);
  while (line.length || away.size) {
    if (!line.length) { await Promise.race(away); continue; }
    const wave = line.splice(0, WAVE);
    void p.fees().catch(() => {});
    const counts = Promise.all(wave.map((x) => count("eth_getTransactionCount", [x.who, "latest"]).then((n) => (typeof n === "string" ? Number(n) : undefined), () => undefined)));
    const said = await ask(wave).catch(() => null);
    if (!said) { for (const x of [...wave, ...line.splice(0)]) failed(x, `Ink did not answer. ${cost(x)}`); continue; }
    const at = (await Promise.race([counts, nap(500)])) ?? [], jobs: Promise<void>[] = [];
    for (const [k, x] of wave.entries()) {
      const has = said.legs[k], now = { count: at[k], eth: has.eth };
      x.first ??= p.worst ?? said.last ?? undefined;
      if (!buy && has.tokens < x.amount) { // (a figure that is a moment old: it sells what it holds)
        if (has.tokens === 0n) failed(x, "This wallet holds none of this token now. Refresh balances.");
        else { x.amount = has.tokens; x.all = true; line.push(x); }
        continue;
      }
      if (buy && has.weth > 0n && has.eth < x.amount + INK_BUY_ROOM && !x.freed) { // (left there by a trade that was cut short)
        x.freed = true;
        jobs.push(go(x, [{ to: WETH, data: encodeFunctionData({ abi: UNWRAP, functionName: "withdraw", args: [has.weth] }), value: 0n, gas: 80_000n }], now, () => { line.push(x); }, false));
        continue;
      }
      if (has.no || !said.last) { failed(x, p.say(has.no ?? new Error("Nothing would arrive for this amount."))); continue; }
      const net = throughPool(p.side, x.amount, p.fee), floor = (at: NonNullable<Wave["last"]>) => waveFloor(net, at, p.slipBps, has.out), least = floor(x.first ?? said.last), here = floor(said.last);
      if (has.out < least) { failed(x, `The price moved more than ${p.slipBps / 100}% since you pressed. ${cost(x)} Press again at the new price.`); continue; }
      const order = bundleCall(p.way, p.side, x, here > least ? here : least, p.fee, BigInt(said.now + 1_200));
      const first = buy ? [] : preludes(p.way, "sell", x.amount, has.stands, said.now).map((a) => ({ to: a.to, data: a.data, value: 0n, gas: 100_000n }));
      jobs.push(go(x, [...first, { ...order, gas: has.gas }], now, (r) => tell(x, { phase: "done", hash: r.hash, block: r.block, ...(x.all ? { note: "sold all it held" } : {}) })));
    }
    if (jobs.length) await Promise.race([Promise.all(jobs), nap(PATIENCE_MS)]);
  }
  return states;
}
