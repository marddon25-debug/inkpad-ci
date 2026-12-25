// The airdrop of a launch: wallets that get tokens of it right after it has landed. They are bought in the launch's own opening buy
// (./pool.ts), so nobody can buy ahead of them, and sent on by the multisender (components/inkpad/inkDistribute.ts).
//
// A list with amounts gives every wallet exactly its amount. A list of wallets alone shares out a part of the supply that is picked,
// the same to everybody. Pure: tested in scripts/inkpad-drop.test.mjs.
import { formatUnits } from "viem";
import { INK_AIRDROP_MAX, inkAirdropAmount, inkAirdropParse } from "./airdrop";
import type { InkBundleLeg } from "./launch";
import { inkBuyFor } from "./pool";
import type { InkCure } from "./walletList";

const ONE = 10n ** 18n;
/** Every launch makes a billion tokens, with 18 decimals. */
export const INK_LAUNCH_SUPPLY = 1_000_000_000n * ONE;

export interface InkDrop { /** one wallet per line, with or without its amount */ text: string; /** percent of the supply for all of them, where they have no amounts */ pct: string }
export const INK_DROP: InkDrop = Object.freeze({ text: "", pct: "" });
export interface InkDropPlan {
  /** how many wallets the list has. 0: none, or a line that cannot be read */ wallets: number;
  /** what each of them gets, raw. []: that is not known yet (`problem` says why) */ rows: { wallet: string; tokens: bigint; line: number }[];
  total: bigint;
  /** the list names the amounts */ named: boolean;
  problem: string; /** and it is only that the share is not picked yet */ unpicked?: boolean;
}
const amountless = (line: string) => line.trim().split(/[\s,;]+/).filter(Boolean).length < 2;

export function inkDropPlan({ text, pct }: InkDrop, own = ""): InkDropPlan {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()), named = lines.some((l) => !amountless(l));
  const no = (problem: string, wallets = 0): InkDropPlan => ({ wallets, rows: [], total: 0n, named, problem });
  if (!lines.length) return no("");
  const list = inkAirdropParse(text, 18, named ? "" : "1", "Give every wallet an amount, or none of them.");
  if (list.problem) return no(list.problem);
  const n = list.rows.length, me = list.rows.find((r) => own && r.wallet.toLowerCase() === own.toLowerCase());
  if (me) return no(`Line ${me.line}: that is your own wallet. Use "Your first buy" for yourself.`, n);
  // (a hundredth of a percent is the smallest part that can be picked)
  const part = named ? 0n : inkAirdropAmount(pct, 2) ?? 0n;
  if (!named && !part) return { ...no(`Pick how much of the supply ${n === 1 ? "this wallet gets" : "these wallets get"}.`, n), unpicked: true };
  // (whole tokens, as long as there are enough of them)
  const each = (INK_LAUNCH_SUPPLY * part) / 10_000n / BigInt(n), even = each > 1_000n * ONE ? each - (each % ONE) : each;
  const rows = list.rows.map((r) => ({ wallet: r.wallet, tokens: named ? r.amount : even, line: r.line })), total = rows.reduce((s, r) => s + r.tokens, 0n);
  return total >= INK_LAUNCH_SUPPLY ? no("These wallets get more than the whole supply. Use smaller amounts.", n) : { wallets: n, rows, total, named, problem: "" };
}

/** What the launch buys beyond their amounts, so that no rounding leaves one of them short: a thousandth. It stays with the creator. */
const spare = (total: bigint) => total + total / 1_000n;
/** The pool that is being opened: at which market cap, what it keeps of a buy, and what part of the supply is not in it. */
export interface InkOpening { capRaw: bigint; feeBps: number; cutBps: number }
/** What the opening buy costs for them, on top of the creator's own part of it. 0: no buy gets that much. */
export const inkDropCost = (total: bigint, at: InkOpening, ownRaw: bigint): bigint => (total > 0n ? inkBuyFor(at.capRaw, spare(total), INK_LAUNCH_SUPPLY, at.feeBps, at.cutBps, ownRaw) : 0n);
/** The creator's own part of the opening buy that gets him `shareBps` of the supply while they get theirs. 0: no buy gets that much. */
export function inkOwnBuyFor(shareBps: number, total: bigint, at: InkOpening): bigint {
  const mine = Number.isFinite(shareBps) && shareBps > 0 ? (INK_LAUNCH_SUPPLY * BigInt(Math.round(shareBps))) / 10_000n : 0n, all = mine + (total > 0n ? spare(total) : 0n);
  return mine > 0n ? (inkBuyFor(at.capRaw, all, INK_LAUNCH_SUPPLY, at.feeBps, at.cutBps) * mine) / all : 0n;
}
/** The wallets as the launch's other buyers, each paying its part of `cost`. [] while that is not known. */
export function inkDropLegs(plan: InkDropPlan, cost: bigint, decimals: number): InkBundleLeg[] {
  if (cost <= 0n || plan.total <= 0n) return [];
  return plan.rows.map((r) => ({ wallet: r.wallet, amountText: formatUnits((cost * r.tokens + plan.total - 1n) / plan.total, decimals), tokens: r.tokens }));
}
/** A list where only some have an amount can go out evenly as well. (Each line has to begin with its wallet for that.) */
export const inkDropCure = (text: string): InkCure[] => {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), bare = lines.filter(amountless).length, wallets = lines.map((l) => l.split(/[\s,;]+/)[0]);
  return bare && bare < lines.length && wallets.every((w) => /^0x[0-9a-fA-F]{40}$/.test(w)) ? [{ label: "Give everybody the same", text: wallets.join("\n") }] : [];
};
/** So many transactions send it: a token that shares its tax with its holders writes down every new holder (./multisend.ts). */
export const inkDropParts = (wallets: number, sharesTax: boolean): number => (wallets ? (sharesTax ? Math.ceil(wallets / (INK_AIRDROP_MAX / 2)) : 1) : 0);
