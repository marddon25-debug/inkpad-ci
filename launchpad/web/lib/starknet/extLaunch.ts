// Launch tool for the other Ekubo launchpad on Starknet (its factory: lib/starknet/launchyFactory.ts). Pure: no SDK, no
// network, so node:test loads it directly (scripts/starknet-ext-launch.test.mjs) and the browser bundle stays small.
// Owner 2026-12-13: "users can launch on launchy, but we can provide them to airdrop wallets ... and even if they can
// bundle buy the first block" (report: launchpad/docs/launch-tools-feasibility.md). UI naming per the standing rule:
// the tool's name is neutral; the review step names the factory and who receives the creation fee.
//
// One transaction from the creator's own wallet, the same calls the pad's own site sends (measured on mainnet
// 2026-12-13, e.g. tx 0x10efc50d…ab72), then the opening buys:
//   1. STRK.approve(factory, creation fee + 5%)          (the fee is $1.50 in STRK, read live; the pad's site adds ~5%)
//   2. factory.create_memecoin(creator, name, symbol, supply, salt)   (address = deploy(salt, class, ctor) from factory)
//   3. token.transfer(EkuboRegistry, 1 token) + 4. EkuboRegistry.register_token(token)   (the registry sends it back)
//   5. factory.launch_on_ekubo(token, STRK, 0, supply, 900 s, creatorBuyBps 0, 1%, 20000, start tick, bound)
//   6. the opening buys: one Ekubo router swap per leg, paid by the creator, each leg's tokens straight to its wallet
//      (clear_minimum_to_recipient), each leg under the pool guard's per-swap cap (2% of supply for 15 minutes)
//   7. STRK.approve(factory, 0)                          (no allowance left behind)
// All-or-nothing: if any call fails, nothing is created. Nothing can trade between the pool's creation and the opening
// buys (same transaction), so each leg's minimum is its exact dry-run output.
import { EKUBO } from "./constants";
import { hexFelt, u256, type SnCall } from "./encode";
import { swapCalls, type PoolKey } from "./ekubo";
import { LAUNCHY_FACTORY } from "./launchyFactory";

export const EXT = {
  factory: LAUNCHY_FACTORY,
  /** the pool guard (Ekubo extension): opening limits, creator fee split */
  guard: "0x06c90ced674399bf62eb83b6288e16c62c5e5a33819ce903452d8b278e739d52",
  /** Ekubo's token registry (the pad's site registers every launch) */
  registry: "0x064bdb4094881140bc39340146c5fcc5a187a98aec5a53f448ac702e5de5067e",
  strk: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
  /** 1% pool fee (0.01 * 2^128), tick spacing 20000, the bound and protection window the pad's site sends */
  fee: 0x28f5c28f5c28f5c28f5c28f5c28f5c2n,
  tickSpacing: 20_000,
  bound: 88_712_960,
  antiBotSecs: 900,
  /** every launch: 1,000,000,000 tokens, 18 decimals, all in the pool */
  supply: 1_000_000_000n * 10n ** 18n,
  /** the pad's site opens every market at a $5,000 market cap */
  startMcapUsd: 5_000,
  /** the guard's per-swap cap while protection lasts (its docs: up to 2% of supply per buy for 15 minutes) */
  capBps: 200,
  /** each planned leg aims under this share of supply (room for the estimate's error; the dry run is exact) */
  legBps: 180,
  /** approve this much over the fee read (the fee follows the STRK price; the pad's site approves ~5.7% over) */
  feeSlackBps: 500,
} as const;

/** Buys in the launch transaction. Measured on mainnet 2026-12-13: an Argent account logs every call's return data in one
 *  event capped at 300 felts, about 10 per buy, so 28 buys fit and 30 refuse ("Exceeded the maximum data length").
 *  25 leaves room for the fee transfer. A wallet's buy over the 2% cap is several buys. */
export const MAX_LEGS = 25;
export const MAX_WALLETS = 25;
const LN_BASE = Math.log(1.000001);
const DEC = 1e18;

/** A Cairo short string (≤ 31 printable ASCII characters) as a felt; null when it doesn't fit. */
export function shortString(s: string): string | null {
  const t = s.trim();
  if (!t || t.length > 31 || !/^[\x20-\x7e]+$/.test(t)) return null;
  let n = 0n;
  for (const ch of t) n = (n << 8n) + BigInt(ch.charCodeAt(0));
  return hexFelt(n);
}

export const nameError = (s: string) => (!s.trim() ? "Add a name." : shortString(s) ? "" : "Name: up to 31 plain letters, numbers or symbols (no emoji).");
export const tickerError = (s: string) => (!s.trim() ? "Add a ticker." : /^[A-Za-z0-9]{1,11}$/.test(s.trim()) ? "" : "Ticker: up to 11 letters or numbers, no spaces.");

/** STRK's USD price as the factory itself prices it: its fee target ($, micro units) over the fee it charges (STRK raw). */
export const strkUsdOf = (feeRaw: bigint, targetUsdMicro: bigint): number => (feeRaw > 0n ? Number(targetUsdMicro) / 1e6 / (Number(feeRaw) / DEC) : 0);

/** The opening price (STRK per token) and its tick as the factory takes it: magnitude + sign, price = 1.000001^tick. */
export function startTick(strkUsd: number): { mag: number; negative: boolean; priceStrk: number } {
  if (!(strkUsd > 0)) throw new Error("no STRK price");
  const priceStrk = EXT.startMcapUsd / strkUsd / Number(EXT.supply / 10n ** 18n);
  const t = Math.round(Math.log(priceStrk) / LN_BASE);
  return { mag: Math.abs(t), negative: t < 0, priceStrk };
}

export function poolKeyOf(token: string): PoolKey {
  const [token0, token1] = BigInt(token) < BigInt(EXT.strk) ? [token, EXT.strk] : [EXT.strk, token];
  return { token0, token1, fee: EXT.fee, tickSpacing: EXT.tickSpacing, extension: EXT.guard };
}

export interface Leg { to: string; strkRaw: bigint; estTokensRaw: bigint }

/**
 * Splits `totalStrkRaw` evenly over `wallets` (in order) and cuts each wallet's share into legs that stay under
 * EXT.legBps of supply each, estimated on the fresh pool (one range from the opening price up: a constant product with
 * virtual STRK reserve supply * price, 1% fee on input). The dry run gives the exact outputs.
 */
export function planLegs(totalStrkRaw: bigint, wallets: string[], priceStrk: number): Leg[] {
  if (totalStrkRaw <= 0n || !wallets.length) return [];
  const x0 = Number(EXT.supply) / DEC;
  let x = x0, y = x0 * priceStrk; // tokens left in the curve, virtual STRK
  const k = x * y;
  const capTokens = (x0 * EXT.legBps) / 10_000;
  const per = totalStrkRaw / BigInt(wallets.length);
  const legs: Leg[] = [];
  wallets.forEach((to, i) => {
    let left = i === wallets.length - 1 ? totalStrkRaw - per * BigInt(wallets.length - 1) : per;
    while (left > 0n) {
      // the most STRK one leg may pay here: the tokens out reach capTokens
      const maxIn = (k / (x - capTokens) - y) / 0.99;
      const maxRaw = BigInt(Math.floor(maxIn * DEC * 0.999));
      const take = left > maxRaw ? maxRaw : left;
      const dy = (Number(take) / DEC) * 0.99;
      const out = x - k / (y + dy);
      legs.push({ to, strkRaw: take, estTokensRaw: BigInt(Math.floor(out * DEC)) });
      x -= out; y += dy; left -= take;
      if (legs.length > MAX_LEGS) throw Object.assign(new Error(`that needs more than ${MAX_LEGS} buys in one transaction (each buy is under 2% of supply); buy less or use fewer wallets`), { status: 400, expose: true });
    }
  });
  return legs;
}

/** Share of supply a raw token amount is, in percent. */
export const pctOfSupply = (raw: bigint) => (Number(raw) / Number(EXT.supply)) * 100;

export interface ExtLaunchInput {
  creator: string;
  name: string;
  symbol: string;
  salt: string;
  token: string;
  feeRaw: bigint;
  tick: { mag: number; negative: boolean };
  legs: (Leg & { minOutRaw?: bigint })[];
}

/** Every call of the launch, in order (see the header). */
export function extLaunchCalls(i: ExtLaunchInput): SnCall[] {
  const name = shortString(i.name), symbol = shortString(i.symbol.toUpperCase());
  if (!name || !symbol) throw new Error("name or ticker doesn't fit");
  const approve = i.feeRaw + (i.feeRaw * BigInt(EXT.feeSlackBps)) / 10_000n;
  const key = poolKeyOf(i.token);
  const one = 10n ** 18n;
  return [
    { contract_address: EXT.strk, entry_point: "approve", calldata: [hexFelt(BigInt(EXT.factory)), ...u256(approve)] },
    { contract_address: EXT.factory, entry_point: "create_memecoin", calldata: [hexFelt(BigInt(i.creator)), name, symbol, ...u256(EXT.supply), hexFelt(BigInt(i.salt))] },
    { contract_address: i.token, entry_point: "transfer", calldata: [hexFelt(BigInt(EXT.registry)), ...u256(one)] },
    { contract_address: EXT.registry, entry_point: "register_token", calldata: [hexFelt(BigInt(i.token))] },
    {
      contract_address: EXT.factory, entry_point: "launch_on_ekubo",
      calldata: [hexFelt(BigInt(i.token)), hexFelt(BigInt(EXT.strk)), ...u256(0n), ...u256(EXT.supply), hexFelt(EXT.antiBotSecs), "0x0", hexFelt(EXT.fee), hexFelt(EXT.tickSpacing), hexFelt(i.tick.mag), i.tick.negative ? "0x1" : "0x0", hexFelt(EXT.bound)],
    },
    ...i.legs.flatMap((l) => swapCalls({ key, tokenIn: EXT.strk, tokenOut: i.token, amountIn: l.strkRaw, minOut: l.minOutRaw ?? 0n, recipient: l.to, refundIn: false })),
    { contract_address: EXT.strk, entry_point: "approve", calldata: [hexFelt(BigInt(EXT.factory)), ...u256(0n)] },
  ];
}


/**
 * Checked in the browser right before the wallet prompt (the plan comes from our server; this is the second lock):
 * only the factory, the new token, Ekubo's registry and router, and STRK (approve to the factory only; transfers to the
 * router or the STARKPad fee wallet only) are touched, by the entry points above and nothing else.
 */
export function callsAllowed(calls: SnCall[], token: string, feeWallet?: string | null): boolean {
  const is = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
  const ROUTER = EKUBO.router;
  return calls.length > 0 && calls.every((c) => {
    const to = c.contract_address, ep = c.entry_point, a0 = c.calldata[0] ?? "0x0";
    if (is(to, EXT.factory)) return ep === "create_memecoin" || ep === "launch_on_ekubo";
    if (is(to, token)) return ep === "transfer" && is(a0, EXT.registry);
    if (is(to, EXT.registry)) return ep === "register_token" && is(a0, token);
    if (is(to, ROUTER)) return ep === "swap" || ep === "clear_minimum_to_recipient";
    if (is(to, EXT.strk)) return (ep === "approve" && is(a0, EXT.factory)) || (ep === "transfer" && (is(a0, ROUTER) || (!!feeWallet && is(a0, feeWallet))));
    return false;
  });
}

/** starknet_keccak("Transfer") (pinned against the SDK in the test). */
export const TRANSFER_SELECTOR = "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
const TRANSFER = BigInt(TRANSFER_SELECTOR);
const sameFelt = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

/** Each buy's payout in the dry run, in order: the token's Transfers OUT OF EKUBO'S ROUTER (clear_minimum_to_recipient
 *  pays each wallet from the router; the core pays the router), to whom
 *  and how much. Only those: the mint to the creator and the registry's 1-token round trip are Transfers to the creator
 *  too, and a creator buying for themself must not read one of them as its buy (that set an impossible minimum and the
 *  launch reverted CLEAR_AT_LEAST_MINIMUM in the 2026-12-13 simulation matrix). Launchy tokens log from/to in data. */
export function receivedInOrder(events: { from: string; keys: string[]; data: string[] }[], token: string): { to: string; raw: bigint }[] {
  const out: { to: string; raw: bigint }[] = [];
  for (const e of events) {
    if (!sameFelt(e.from, token) || !e.keys.length || BigInt(e.keys[0]) !== TRANSFER) continue;
    let from: string, to: string, lo: string, hi: string;
    if (e.keys.length === 3 && e.data.length === 2) [from, to, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) [from, to, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
    else continue;
    if (!sameFelt(from, EKUBO.router)) continue;
    out.push({ to, raw: BigInt(lo) + (BigInt(hi) << 128n) });
  }
  return out;
}

/** Pairs each leg with its own Transfer (legs run in order; a wallet's legs in its order). */
export function exactOuts(legs: Leg[], got: { to: string; raw: bigint }[]): bigint[] | null {
  let at = 0;
  const outs: bigint[] = [];
  for (const l of legs) {
    while (at < got.length && !sameFelt(got[at].to, l.to)) at++;
    if (at >= got.length) return null;
    outs.push(got[at++].raw);
  }
  return outs;
}

