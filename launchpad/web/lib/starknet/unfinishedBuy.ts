// UNFINISHED CROSS-CHAIN BUYS (pure: runs in the browser and in node tests).
//
// A buy from another chain bridges a coin (USDC, USDT, ETH, STRK) into the Starknet account, then swaps it into the
// token. When the swap never ran (no fee to pay it, a closed tab, a price the user declined), the coin waits in the
// account. This module decides what to show: "<amount> <coin> from your <chain> bridge is waiting", with two finishes
// the account signs itself in the tab (no new custody, no server key): buy with it now, or send it back to the wallet
// it came from through the existing bridge out.
//
// A record is written (public facts only: addresses, amounts, chain names) just before a bridge is sent and dropped
// when its arrival swap lands. What is "waiting" is what arrived on top of the balance held before that bridge, never
// more than the bridge delivered: a coin the user already held is never claimed as stuck.

export interface ArrivalRecord {
  /** the receiving Starknet account (0x-felt) */
  starknet: string;
  /** the coin the bridge delivers on Starknet, and what it should have been swapped into */
  sell: string; sellSymbol: string; sellDecimals: number;
  buy: string; buySymbol: string;
  /** what the route planned to deliver (raw) and the account's balance of `sell` before the bridge (raw) */
  raw: string; base: string;
  /** where it came from: the source chain key (Layerswap network name, e.g. SOLANA_MAINNET) and the payer's address */
  sourceChain: string; sourceKind: "evm" | "solana" | string; sourceAddress: string;
  at: number;
}

export const ARRIVALS_KEY = "starkpad:arrivals:v1";
/** Records older than this are dropped (the coin, if any, still shows through the account fallback). */
export const ARRIVAL_TTL_MS = 14 * 24 * 3600_000;
const MAX_RECORDS = 30;

const felt = (a: string): string => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
const sameFelt = (a: string, b: string) => !!felt(a) && felt(a) === felt(b);

export function parseArrivals(raw: string | null, now: number = Date.now()): ArrivalRecord[] {
  try {
    const v = JSON.parse(raw || "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((r: ArrivalRecord) => r && typeof r.starknet === "string" && typeof r.sell === "string" && /^\d+$/.test(String(r.raw)) && /^\d+$/.test(String(r.base)) && now - Number(r.at) < ARRIVAL_TTL_MS);
  } catch {
    return [];
  }
}

/** Add (or replace: one record per account + coin) a record. */
export function addArrival(list: ArrivalRecord[], r: ArrivalRecord): ArrivalRecord[] {
  return [...list.filter((x) => !(sameFelt(x.starknet, r.starknet) && sameFelt(x.sell, r.sell))), r].slice(-MAX_RECORDS);
}
/** The arrival swap landed (or the coin went back out): forget it. */
export function dropArrival(list: ArrivalRecord[], starknet: string, sell: string): ArrivalRecord[] {
  return list.filter((x) => !(sameFelt(x.starknet, starknet) && sameFelt(x.sell, sell)));
}

export interface Waiting {
  sell: string; sellSymbol: string; sellDecimals: number;
  /** raw amount waiting in the account */
  raw: bigint;
  buy?: string; buySymbol?: string;
  sourceChain: string; sourceKind: string; sourceAddress: string;
  /** true: from a record of this browser's bridge; false: inferred for a STARKPad account (see waitingFor) */
  recorded: boolean;
}

/** What waits in `starknet` now, from its records and current holdings (raw by token address). */
export function waitingFromRecords(list: ArrivalRecord[], starknet: string, holdings: ReadonlyMap<string, bigint>): Waiting[] {
  const out: Waiting[] = [];
  for (const r of list) {
    if (!sameFelt(r.starknet, starknet)) continue;
    const bal = holdings.get(felt(r.sell));
    if (bal === undefined) continue;
    const arrived = bal - BigInt(r.base);
    const raw = arrived < BigInt(r.raw) ? arrived : BigInt(r.raw);
    if (raw <= 0n) continue;
    out.push({ sell: r.sell, sellSymbol: r.sellSymbol, sellDecimals: r.sellDecimals, raw, buy: r.buy, buySymbol: r.buySymbol, sourceChain: r.sourceChain, sourceKind: r.sourceKind, sourceAddress: r.sourceAddress, recorded: true });
  }
  return out;
}

/** The coins a bridge lands as on Starknet, and the least amount worth a line (raw). */
export const BRIDGE_COINS: { address: string; symbol: string; decimals: number; min: bigint }[] = [
  { address: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", symbol: "USDC", decimals: 6, min: 1_000_000n },
  { address: "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", symbol: "USDT", decimals: 6, min: 1_000_000n },
];

/** The Layerswap network a STARKPad account's source wallet receives on. EVM: the chain the payer used last is not
 *  known here, so Base (cheapest exit for USDC); the user can pick another network in the bridge-out form. */
export const sourceNetFor = (kind: string): string => (kind === "solana" ? "SOLANA_MAINNET" : "BASE_MAINNET");

/** A STARKPad account opened by a wallet (no record in this browser, e.g. a bridge made before records existed): its
 *  USDC / USDT above a dollar is offered back to that wallet. Recorded coins are not repeated. */
export function waitingFallback(holdings: ReadonlyMap<string, bigint>, source: { kind: string; address: string } | null, recorded: Waiting[]): Waiting[] {
  if (!source) return [];
  const out: Waiting[] = [];
  for (const c of BRIDGE_COINS) {
    if (recorded.some((w) => sameFelt(w.sell, c.address))) continue;
    const bal = holdings.get(felt(c.address)) ?? 0n;
    if (bal < c.min) continue;
    out.push({ sell: c.address, sellSymbol: c.symbol, sellDecimals: c.decimals, raw: bal, sourceChain: sourceNetFor(source.kind), sourceKind: source.kind, sourceAddress: source.address, recorded: false });
  }
  return out;
}

/** Raw → decimal text, floored (never more than is held). */
export function rawText(raw: bigint, decimals: number, maxFrac = 6): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const s = v.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).slice(0, maxFrac).replace(/0+$/, "");
  return (neg ? "-" : "") + int + (frac ? "." + frac : "");
}

const chainWord = (key: string) => (/^SOLANA/i.test(key) ? "Solana" : key.replace(/_MAINNET$/i, "").replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()));
/** The one line. */
export function waitingLine(w: Waiting): string {
  const amt = `${rawText(w.raw, w.sellDecimals)} ${w.sellSymbol}`;
  return w.recorded
    ? `${amt} from your ${chainWord(w.sourceChain)} bridge${w.buySymbol ? ` wasn't swapped into ${w.buySymbol}` : " is waiting"}. It is safe in your Starknet account.`
    : `${amt} is waiting in your STARKPad account. It is safe there.`;
}
