// What the page says: amounts, dollars, times and the one button. Pure. Amounts are cut, never rounded up, and what was not
// read is "-", never 0.
import { chainOf, coinOf, coinSeen, isNative, sameAddr, type Chain, type Coin } from "./chains";
import { lostPress, type Lost } from "./lost";
import type { View } from "./race";
import { late, paidOut, type Landed, type Sent } from "./sent";
import { lessSure, type Figures } from "./sign";
import type { Stage } from "./send";
import type { Ask, Offer } from "./types";
import { worth, type Prices } from "./worth";

/** A whole number of units in full, as a number field takes it: 0.05 */
export function plain(units: bigint, decimals: number): string {
  const s = units.toString().padStart(decimals + 1, "0"), frac = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return `${decimals ? s.slice(0, -decimals) : s}${frac ? `.${frac}` : ""}`;
}
/** Short enough to read: six digits that count, at most eight places. */
export function amount(units: bigint | null | undefined, decimals: number): string {
  if (units === null || units === undefined) return "-";
  const [w, f = ""] = plain(units, decimals).split("."), big = w.replace(/\B(?=(\d{3})+$)/g, ",");
  if (w !== "0") return ((cut) => (cut ? `${big}.${cut}` : big))(f.slice(0, Math.max(0, w.length > 5 ? 0 : w.length > 3 ? 2 : 6 - w.length)).replace(/0+$/, ""));
  const lead = /^0*/.exec(f)![0].length, cut = f.slice(0, Math.min(8, lead + 6)).replace(/0+$/, "");
  return cut ? `0.${cut}` : units > 0n ? "<0.00000001" : "0";
}
/** Dollars: with cents up to ten thousand, and never longer than nine signs. */
export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "-";
  if (n < 0.01) return n > 0 || n < 0 ? "<$0.01" : "$0";
  const cut = n < 10_000 ? 2 : n < 1_000_000 ? 0 : 2;
  return `$${(n < 1_000_000 ? n : n / 1e6).toLocaleString("en-US", { minimumFractionDigits: cut, maximumFractionDigits: cut })}${n < 1_000_000 ? "" : "M"}`;
}
export const about = (seconds: number): string => (seconds < 60 ? `~${Math.max(1, Math.round(seconds))} sec` : seconds < 5_400 ? `~${Math.round(seconds / 60)} min` : `~${Math.round(seconds / 3600)} h`);
export const took = (ms: number): string => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`; };
export const short = (address: string): string => `${address.slice(0, 6)}...${address.slice(-4)}`;

export { worth, type Prices } from "./worth";
/** Everything a transfer costs, in dollars: what goes in less what comes out, and the gas. null = not known. */
export function cost(a: Ask, r: Offer, gasUsd: number | null, p: Prices): number | null {
  const x = coinOf(a.from, a.coin), y = coinOf(a.to, a.get);
  // the same money on both sides: the difference itself. Else the bridge's own two dollar figures, unless this site's prices say
  // that clearly more is gone (they may be a minute old: a small difference is no news).
  const same = x && y && x.usd !== null && x.usd === y.usd, i = worth(x, a.amount, p), o = worth(y, r.out, p), own = i !== null && o !== null ? i - o : null;
  const fee = own !== null && (same || r.feeUsd === null || own - r.feeUsd > i! * 0.03) ? own : r.feeUsd;
  return fee === null || gasUsd === null ? null : Math.max(0, fee) + gasUsd;
}
/** What a chain's own coin keeps back when everything is sent: twice the transfer's gas, and a hair. */
export const keepBack = (gasPrice: bigint, units: bigint): bigint => { const x = gasPrice * units * 2n, low = 2n * 10n ** 13n; return x > low ? x : low; };

/** "Max" of a chain's own coin: enough stays for the gas limit the wallet is given (wallet.ts tryOut) at twice today's price.
 *  Ink's own door on Ethereum asks for 665,482; ETH elsewhere crosses as it is; the other networks' coins are swapped first,
 *  up to 1,517,565 (2026-12-23). `gas`: what the route says it takes. */
export function mostOf(held: bigint, gasPrice: bigint, c: Chain, gas: bigint | null | undefined): bigint {
  const usual = c.id === 1 ? 900_000n : c.gas === "ETH" ? c.gasUnits : 2_000_000n, asked = gas ? (gas * 13n) / 10n + 30_000n : 0n, v = held - keepBack(gasPrice, asked > usual ? asked : usual);
  return v > 0n ? v - (v % 10n ** 10n) : 0n;
}

export type Act = "connect" | "switch" | "go" | "again" | "most" | "last" | "none";
export interface Next { label: string; act: Act; busy: boolean }
export interface Facts {
  stage: Stage | "switch" | null;
  owner: string | null; walletChain: number | undefined;
  ask: Ask | null;
  /** a typed address that is not one, or that nothing may be sent to */
  badRecipient: boolean;
  /** a warning that has to be ticked first */
  tick: boolean;
  /** held of the coin, and of the chain's own coin; null = not read */
  held: bigint | null; gasHeld: bigint | null;
  /** what the transfer takes in gas, in the chain's own coin; null = not known */
  gas: bigint | null;
  view: View;
  /** the same transfer, made before and not settled yet */
  same: Sent | undefined;
  /** the route the page stands on, and what the person had agreed to while this one brings less (sign.ts standing) */
  route: Offer | null; was: Figures | null;
  /** what of the money is gone on the way (lost.ts), and whether the person has pressed once and read it */
  lost?: Lost | null; sure?: boolean;
  /** what the route's contract may take of the coin today; null = not read, or no need */
  allowed: bigint | null;
}
/** The one button: always the next thing to do. */
export function nextStep(f: Facts): Next {
  const say = (label: string, act: Act = "none", busy = false): Next => ({ label, act, busy });
  if (f.stage) return say({ quote: "Checking the price", busy: "Waiting for the bridge", approve: "Approve in your wallet", check: "Checking the transfer", wallet: "Confirm in your wallet", switch: "Switching network" }[f.stage], "none", true);
  if (!f.owner) return say("Connect wallet", "connect");
  const a = f.ask;
  if (!a || a.amount <= 0n) return say("Enter an amount");
  if (f.badRecipient) return say("Check the address");
  const chain = chainOf(a.from)!, coin = coinOf(a.from, a.coin)!, native = isNative(a.coin);
  if (f.held !== null && a.amount > f.held) return say(`Not enough ${coin.symbol} on ${chain.name}`);
  if (f.gas !== null && (native ? f.held !== null && a.amount + f.gas > f.held : f.gasHeld !== null && f.gasHeld < f.gas)) return say(native ? `Leave some ${chain.gas} for gas` : `No ${chain.gas} on ${chain.name} for gas`);
  // (not on the chain, as far as anybody can see: its own card asks whether it is gone from the wallet too)
  if (f.same) return f.same.absent ? say("See the last one", "last") : f.same.at === "unknown" ? say("Checking the last one", "none", true) : say("Already on its way", "none", true);
  const v = f.view, r = f.route, out = coinOf(a.to, a.get);
  if (!r) {
    if (v.state === "busy") return say("Bridges are busy. Try again", "again");
    if (v.state === "small") return say("Amount too small");
    if (v.state === "large") return v.limit ? say(`Use ${amount(v.limit, coin.decimals)} ${coin.symbol}, the most`, "most") : say("Amount too large");
    return v.state === "none" ? say("No route now. Try again", "again") : say("Finding the best route", "none", true);
  }
  if (f.lost?.verdict === "stop") return say("This transfer is blocked");
  if (f.walletChain !== a.from) return say(`Switch to ${chain.name}`, "switch");
  if (f.tick) return say("Tick the box first");
  if (f.sure && f.lost?.verdict === "ask") return say(lostPress(f.lost, "Bridge"), "go");
  if (f.was && out) return say(lessSure(r, f.was) ? `At least ${amount(r.least, out.decimals)}. Bridge?` : `Now ${amount(r.out, out.decimals)} ${out.symbol}. Bridge?`, "go");
  if (r.spender && f.allowed !== null && f.allowed < a.amount) return say(`Approve ${coin.symbol}`, "go");
  return say(`Bridge ${amount(a.amount, coin.decimals)} ${coin.symbol}`, "go");
}

/** What landed, as a coin. */
const coinIn = (l: Landed | null | undefined): Coin | undefined => (l?.coin ? coinSeen(l.chain, l.coin) : undefined);
/** Its name where the wallet will show something else than was expected: a chain's own coin may come in its token form. */
const nameIn = (l: Landed | null | undefined): string | undefined => { const c = coinIn(l); return c && sameAddr(c.address, chainOf(l!.chain)?.wrapped) ? `${c.symbol} in its token form` : c?.symbol; };
/** What a transfer brings: what is expected, and once it is there what came (paid out to somebody as a refund: that). Where
 *  only the least is sure, it says so. */
export function brings(s: Sent): { text: string; least: boolean } {
  const y = coinSeen(s.to, s.get), say = (n: string, c: Coin | undefined = y) => `${amount(BigInt(n), c?.decimals ?? 18)} ${c?.symbol ?? ""}`.trim(), came = coinIn(s.came);
  const back = paidOut(s) && s.back?.units ? coinIn(s.back) : undefined;
  if (back) return { text: say(s.back!.units!, back), least: false };
  if (s.at !== "arrived") return { text: say(s.out), least: false };
  if (s.came?.units && came) return { text: say(s.came.units, came), least: false };
  return s.odd || s.came?.coin ? { text: "another coin", least: false } : { text: say(s.least), least: s.least !== s.out };
}
/** Where the money of a refund is, as far as the chain showed it. */
function backLine(s: Sent, from: string, coin: string): string {
  if (!s.back) return s.by === "relay" ? "Relay paid it back." : `Your money is back on ${from}.`;
  const chain = chainOf(s.back.chain)?.name ?? `chain ${s.back.chain}`, as = nameIn(s.back), tail = as ? `, as ${as}` : "";
  if (s.back.chain === s.from) return s.back.coin && sameAddr(s.back.coin, s.coin) ? `Your ${coin} is back on ${chain}.` : `Your money is back on ${chain}${tail}.`;
  return sameAddr(s.recipient, s.owner) ? `Your money is on ${chain}${tail}.` : `Paid out to ${short(s.recipient)} on ${chain}${tail}.`;
}

export interface Words { title: string; line: string; tone: "go" | "good" | "bad" }
/** What a transfer is called while it is under way. Only what was proven is said (sent.ts). */
export function wordsOf(s: Sent, now: number): Words {
  const from = chainOf(s.from)?.name ?? `chain ${s.from}`, to = chainOf(s.to)?.name ?? `chain ${s.to}`, coin = coinSeen(s.from, s.coin)?.symbol ?? "money";
  const go = (title: string, line: string): Words => ({ title, line, tone: "go" }), inTime = s.endedAt && s.sentAt ? ` in ${took(s.endedAt - s.sentAt)}` : "";
  switch (s.at) {
    case "asking": return go("Confirm in your wallet", `Bridging to ${to} by ${s.via}`);
    case "unknown": return s.absent ? go("Not sent so far", `Nothing left your wallet on ${from}.`) : go("Checking", `Your wallet gave no answer. Looking on ${from}.`);
    case "sent": return s.absent ? go(`Not on ${from}`, `Your ${coin} is still in your wallet.`) : go("Sending", `Waiting for ${from} to confirm`);
    case "crossing": return s.by === "own" && s.odd ? go("Stopped", `The address on ${to} did not take it. ${to}'s bridge holds it.`) : s.paid ? go("Landing", `Paid out. Checking it on ${to}`) : go(late(s, now) ? "Taking longer" : "On its way", late(s, now) ? HELD[s.by] : `Usually ${about(s.seconds)}`);
    case "refunding": return go("Coming back", s.by === "relay" ? "Not filled. Relay pays it back." : `Not filled. Your money returns to you on ${from}.`);
    case "arrived": return { title: "Arrived", line: s.odd || s.came?.coin && !sameAddr(s.came.coin, s.get) ? `On ${to}${inTime}, as ${nameIn(s.came) ?? "another coin"}` : `On ${to}${inTime}`, tone: "good" };
    case "refunded": return { title: "Refunded", line: backLine(s, from, coin), tone: "good" };
    case "reverted": return { title: "Failed", line: `It failed on ${from}. Your ${coin} stayed in your wallet.`, tone: "bad" };
    case "dropped": return { title: "Not sent", line: `Nothing left your wallet on ${from}.`, tone: "bad" };
  }
}
/** What happens to a transfer that takes too long, by who carries it. */
const HELD: Record<Sent["by"], string> = {
  across: "Across pays it out or refunds it, in about 2.5 hours", relay: "Relay pays it out or refunds it", lifi: "The bridge pays it out or refunds it", own: "Ink pays it out. No refund is needed",
};
/** Where people get help with a late one. */
export const HELP: Record<Sent["by"], { name: string; url: string } | null> = {
  across: { name: "Across help", url: "https://discord.across.to" }, relay: { name: "Relay help", url: "https://support.relay.link" }, lifi: { name: "LI.FI help", url: "https://help.li.fi" }, own: null,
};
