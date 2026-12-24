"use client";
// What a group's trade does to the price itself, before the first of its wallets signs.
//
// The desk sent many wallets' buys at once and never said what they do to the price together: on a small pool the last of them can pay
// several times what the first one did, and that was only seen in the results. Here the group is played as one trade before it goes
// out: many trades in a row leave a pool where one of their sum leaves it, so the figure is theirs together. The rule is the trade
// box's own (swap/loss.ts): a buy that would lose half or more is not sent, and what loses a lot goes out on a second press.
//
// It tells as well what the last of them gets for its money. No wallet of the run accepts much less than that (bundleWave.ts): the
// second wave of a large group took for its price whatever the first one, or somebody else, had left it.
//
// A curve and its pool end where the sum ends, to the last unit but for rounding. Nobody holds such a sum in one wallet, so the node
// lends it for the test (swap/sim.ts).
// Tested in scripts/inkpad-group-loss.test.mjs.
import type { Address } from "viem";
import { dollars } from "./dollars";
import { throughPool, type Wave } from "./bundleOrder";
import { inkPoolWay } from "./bundleWave";
import { isRefused } from "./swap/sim";
import { padWays, quoteOf, siteFeeNow, type Quote } from "./swap/client";
import { instead, lossLine, partOf, weigh, type Beside, type Played, type Weighed } from "./swap/loss";

export interface GroupTrade {
  token: Address; symbol: string; decimals: number; side: "buy" | "sell";
  /** all the wallets' amounts together: the ETH they spend, the bundle's fee in it, or the tokens they sell */ amount: bigint; feeBps: number;
  /** ETH for one whole token, as the page shows it, and dollars for one ETH; 0: not known */ price: number; usd: number;
}
export interface GroupSaid {
  loss: Weighed; /** what stands beside the button; "": nothing to say */ line: string;
  /** what the last of them gets for how much, once all the others have traded; null: nobody can tell */ last: Wave["last"];
  /** the part of these amounts, 0 to 1, that would go out on one press; 0: none, or a smaller part loses as much */ part: number;
}

const TEN = 10_000, rest = (bps: number): number => 1 - bps / TEN, whole = (n: bigint, d: number): number => Number(n) / 10 ** d;
/** The amount that `last` is told for: large enough that no digit of a price is lost. */
const MUCH = 10n ** 30n;

/** Throws when no node played it: that is not "nothing is lost". */
export async function inkGroupLoss(t: GroupTrade): Promise<GroupSaid> {
  const buy = t.side === "buy", pool = await inkPoolWay(t.token), ways = pool ? [pool] : await padWays(t.token);
  const net = throughPool(t.side, t.amount, { bps: BigInt(t.feeBps), to: t.token }), site = (await siteFeeNow()).bps;
  let q: Quote | null = null;
  // (the site's own 0.3% is in the played trade and not in a bundle's: a buy is played with that much more, a sale's is put back)
  try { if (ways.length) q = await quoteOf(ways, { side: t.side, amount: buy ? (net * 10_000n) / BigInt(TEN - site) : net }); }
  catch (e) { if (!isRefused(e)) throw new Error("Ink did not answer. Nothing was sent. Try again."); } // (the chain's no: each wallet hears its own)
  const pays = rest(t.feeBps), keeps = q && q.feesBps !== null ? Math.min(1, rest(q.feesBps) / rest(site)) : null;
  // (a curve that is nearly sold out takes only a part of a buy and gives the rest back)
  const used = q && buy && q.used < q.amount ? (t.amount * q.used) / q.amount : t.amount;
  const out = !q ? 0n : buy ? q.out : (q.out * BigInt(TEN - t.feeBps)) / BigInt(TEN - site);
  const feesBps = keeps === null ? null : Math.round((1 - keeps * pays) * TEN), perUnit = t.price > 0 ? t.price * 10 ** (18 - t.decimals) : 0;
  const all: Played = { side: t.side, used, out, impactBps: q ? q.impactBps : null, feesBps: q ? feesBps : null }, known: Beside = q ? { price: perUnit, behind: true, usd: t.usd } : {};
  const loss = weigh(all, known), part = instead(loss, all, known) > 0n ? partOf(all, known) : 0;
  const eth = buy ? used : out, worth = whole(t.amount, t.decimals) * t.price * t.usd;
  const line = loss.verdict === "fine" ? "" : lossLine(loss, t.side, { usd: whole(eth, 18) * t.usd, worth, token: `$${t.symbol}`, feesBps, offer: part > 0, money: dollars });
  // the price where the group ends, and what the pool and its fees leave of that
  const after = q?.priceAfter ?? 0, each = keeps === null || !(after > 0) ? 0 : buy ? keeps / after : after * keeps * pays, much = each * Number(MUCH);
  return { loss, line, part, last: Number.isFinite(much) && much >= 1 ? { out: BigInt(Math.floor(much)), amount: MUCH } : null };
}
