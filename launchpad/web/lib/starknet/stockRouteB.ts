// STARKPad stock route B (launchpad/docs/STOCK_ROUTE_B_DESIGN.md): Starknet USDC -> Layerswap -> USDG in an ownerless
// Robinhood Chain box -> the real stock (KyberSwap) -> S-stock on Starknet over Hyperlane, and back. Pure code shared
// by the browser and the server: order types and hashes, CREATE2 box addresses, the floors (bigint only: JS numbers
// overshoot 18-dp balances), the checks the BROWSER runs before the wallet opens (R4: its own floors; the Layerswap swap
// read from Layerswap itself; the exact calls), the Kyber calldata check (mirror of lib/KyberCheck.sol), the per-sell
// cap (L5), Hyperlane metadata for the self-relays, and the order states / status timeline. Interfaces live in
// stockRouteBAbi.ts; deployed addresses in stockRouteB.json. Server side: lib/server/starknet/stockRouteB*.ts.
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodePacked, getAddress, getContractAddress, keccak256, recoverMessageAddress, type Address, type Hex } from "viem";
import { hash as snHash } from "starknet";
import { hexFelt, u256 } from "./encode";
import { cairoBytes, encodeMessage, messageId, type HypMessage, type SignedCheckpoint } from "../multichain/starknetRelay";
import { BUY_ORDER_TUPLE, SELL_ORDER_TUPLE, KYBER_SWAP_SELECTOR, kyberSwapParams, depositoryAbi, rescueBodyParams, SN_ENTRY, LS_DEPOSIT_SELECTOR } from "./stockRouteBAbi";

// ───────────────────────────── constants (lib/Types.sol, design §3-§5) ─────────────────────────────

export const RH_CHAIN_ID = 4663; // also Robinhood's Hyperlane domain
export const SN_DOMAIN = 358974494;
export const FELT_BOUND = 2n ** 251n;
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const USDG_DECIMALS = 6;
export const KYBER_ROUTER: Address = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
export const RH_MAILBOX: Address = "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7";
export const RH_MERKLE_HOOK: Address = "0xF16E63B42Df7f2676B373979120BBf7e6298F473";
export const VENUE_KYBER = 1, VENUE_GENERIC = 2;
export const KIND_BUY = 1, KIND_SELL = 2, KIND_HOME = 3;
export const ACTION_PAY_TO_EVM = 1, ACTION_LAYERSWAP = 2;
/** Buy and sell deadline: confirm + 30 min (D7). */
export const ORDER_TTL_S = 1800;
/** Layerswap expires an undeposited swap after 6 h; an order commits to created_at + 5 h. */
export const LS_EXPIRY_S = 5 * 3600;
/** The browser accepts an order's lsExpiry this far either side of now + LS_EXPIRY_S (clock drift, the confirm's time). */
export const LS_EXPIRY_SLACK_S = 600n;
/** R4: the browser refuses an order whose floor is lower than its own by more than this. */
export const FLOOR_TOLERANCE_BPS = 10;
export const DEFAULT_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS = 300;
/** UI floor per order: $5 (fixed costs are ~$0.25, D5). */
export const MIN_ORDER_USD6 = 5_000_000n;
/** STARKPad's own ceiling per buy (audit L2). Owner 2026-12-15: "we need to have unlimited buy limit": it was $5,000 and
 *  is now $1,000,000,000, far above anything the funding leg carries, so the live funding maximum (shown in the trade
 *  box) and the slippage floor are what bound a buy. Server and browser still check it. */
export const MAX_BUY_USD6 = 1_000_000_000_000_000n;
/** L5: one sale may use at most this share of its route's release bucket (the rest serves other sellers meanwhile). */
export const SELL_CAP_BPS = 5_000;
/** The platform fee (RhStockRoute.feeBps): owner-set on chain, 0 to MAX_FEE_BPS; the deploy kit starts it at 50 (0.5%).
 *  DEFAULT_FEE_BPS is only what is shown before the chain was read; every order carries the chain's own number. */
export const DEFAULT_FEE_BPS = 50, MAX_FEE_BPS = 100;
/** Owner 2026-12-14: STARKPad's fee is 3% a buy. The route's on-chain fee is capped at 1% (an immutable), so the rest
 *  is taken on Starknet: a USDC transfer of BUY_EXTRA_FEE_BPS of what the user pays, to STARKPad's fee wallet, in the
 *  same signed transaction as the deposit. Fixed, so the browser re-derives it exactly. Shown as one fee line. */
// Owner 2026-12-15 ("let's go with your recommendation"): the 2.5% Starknet fee is off. A buy pays the route's own
// on-chain fee (0.5%) and the fixed keeper fee, which covers the gas STARKPad pays per order. With 0 there is no fee
// transfer at all (buyFeeCall returns none), and the fee line shows the on-chain rate only.
export const BUY_EXTRA_FEE_BPS = 0;
export const SN_FEE_WALLET = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
/** A buy of `amount6` USDC: the fee transfer and what goes on to Layerswap (amount6 = fee6 + net6). */
export function buySplit(amount6: bigint): { fee6: bigint; net6: bigint } {
  const fee6 = (amount6 * BigInt(BUY_EXTRA_FEE_BPS)) / 10_000n;
  return { fee6, net6: amount6 - fee6 };
}
/** The fee transfer call: USDC.transfer(fee wallet, fee6 as u256). None for a zero fee. */
export function buyFeeCall(usdc: string, fee6: bigint): SnCall[] {
  if (fee6 <= 0n) return [];
  const hex = (x: string | bigint) => "0x" + BigInt(x).toString(16);
  return [{ contract_address: hex(usdc), entry_point: "transfer", calldata: [hex(SN_FEE_WALLET), hex(fee6 & ((1n << 128n) - 1n)), hex(fee6 >> 128n)] }];
}
/** RhStockRoute.EXIT_GRACE as the deploy kit sets it (an immutable; the server reads the chain's value): refund,
 *  return, sweep and flush are keeper-only this long after an order can no longer fill, then open to anyone. */
export const EXIT_GRACE_S = 24 * 3600;
export const LS_NETWORK = { starknet: "STARKNET_MAINNET", robinhood: "ROBINHOOD_MAINNET" } as const;
/** Layerswap facts, measured 2026-12-09/10 (docs/STOCK_ROUTE_B_LAYERSWAP.md). The Robinhood Depository: verified 7 ways,
 *  not a proxy, holds nothing. The Starknet watchdog: `/networks` STARKNET_MAINNET.metadata.watchdog_contract, one
 *  function watch(felt252), no upgrade entry point. The Starknet deposit recipient seen on Layerswap's own deposit:
 *  one sample, so the swap's own deposit action wins when it names one. */
/** Starknet mainnet mailbox's default hook: Hyperlane's protocol-fee hook (10.178 STRK per message, measured T-S3).
 *  A sale must name the zero-fee hook instead, and the config may never point zeroFeeHook at this one. */
export const SN_DEFAULT_HOOK = "0x03de4fa3b415b90bd11749f6c0e5fc610a02db2ff903182c446c965975988869";
export const LS_DEPOSITORY_RH = "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f" as Address;
export const LS_SN_WATCHDOG = "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4";
export const LS_SN_DEPOSIT_SEEN = ["0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a"];
/** Layerswap's swap record has no refund address, so nobody (the browser included) can check where a Layerswap refund
 *  would go: shown with every quote and confirm. */
export const LS_REFUND_RISK = "If the transfer is refunded, the refund goes to an address STARKPad set. Your browser can't check that address.";

/** Hyperlane's Robinhood origin set (3 of 4, design §2.1), in the order SnRhIsm stores them (ascending; the deploy kit
 *  writes the on-chain order into stockRouteB.json `snIsmValidators` if it differs). Buckets are the announced storage. */
export const RH_VALIDATORS: readonly { name: string; address: Address; bucket: string }[] = [
  { name: "Mitosis", address: "0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", bucket: "https://hyperlane-validator-signatures-robinhood.s3.ap-northeast-2.amazonaws.com" },
  { name: "Enigma", address: "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", bucket: "https://hyperlane-validator-enigma-signatures-robinhood.s3.eu-central-1.amazonaws.com" },
  { name: "Abacus Works", address: "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", bucket: "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/robinhood" },
  { name: "Luganodes", address: "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842", bucket: "https://hyperlane-validator-robinhood-signatures.s3.eu-central-1.amazonaws.com" },
];
export const RH_THRESHOLD = 3;
/** Hyperlane's Starknet origin set (2 of 3, behind Robinhood's default ISM). The signature order is read from the ISM. */
export const SN_VALIDATORS: readonly { name: string; address: Address; bucket: string }[] = [
  { name: "Abacus Works", address: "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", bucket: "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/starknet" },
  { name: "Zee Prime", address: "0x5450447aeE7B544c462C9352bEF7cAD049B0C2Dc", bucket: "https://zpl-hyperlane-v3-starknet.s3.eu-central-1.amazonaws.com" },
  { name: "Staked", address: "0xb3AC35d3988bca8C2fFD195b1c6bee18536B317b", bucket: "https://can-outrun-imperial-starships-v3-starknet.s3.eu-west-1.amazonaws.com" },
];
export const checkpointUrl = (bucket: string, index: number) => `${bucket}/checkpoint_${index}_with_id.json`;

// ───────────────────────────── config (stockRouteB.json, written by the deploy kit) ─────────────────────────────

/** `closed`: delisted (audit L10). No new quote or order; its open orders are still moved on to their end. */
export interface RouteBStock { token: Address; router: Address; sToken: string; name: string; symbol: string; decimals: number; closed?: boolean }
export interface RouteBConfig {
  route: Address; buyImpl: Address; sellImpl: Address; homeImpl: Address; ism: Address; lsDepository: Address;
  /** USDG's own collateral route (refunds and surpluses go home as S-USDG). */
  usdg: { router: Address; sToken: string };
  zeroFeeHook: string; snIsmValidators: Address[];
  keeperFee: { buy: bigint; sell: bigint }; feeBps: number; venues: { kyber: number };
  stocks: Record<string, RouteBStock>;
  /** Audit round 3 R3-2: the keeper's RhKeeperRelay and its operator (the keeper key's address). Both null = no relay:
   *  live sales go announce, deliver, sell in separate sends. Both set = a live sale goes in ONE send through
   *  `sellOrRevert` (announce, deliver, sell, or nothing), so the reserve only ever pays for a sale that happened.
   *  routeb-go.mjs web-config reads both from the chain and checks them (relay of this route, a keeper, operator set). */
  keeperRelay: Address | null; keeperRelayOperator: Address | null;
}
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const isFelt = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a) && BigInt(a) > 0n && BigInt(a) < FELT_BOUND;

/** The deployed config, or why there is none (null fields = not deployed yet: route B stays off). */
export function parseRouteBConfig(j: unknown): { config: RouteBConfig } | { missing: string[] } {
  const c = (j ?? {}) as Record<string, unknown>;
  const missing: string[] = [];
  for (const k of ["route", "buyImpl", "sellImpl", "homeImpl", "ism", "lsDepository"]) if (!isAddr(c[k])) missing.push(k);
  // the boxes pay through Layerswap's own Depository only (RhStockRoute fixes it at deploy)
  if (isAddr(c.lsDepository) && (c.lsDepository as string).toLowerCase() !== LS_DEPOSITORY_RH.toLowerCase()) missing.push("lsDepository (not Layerswap's Depository)");
  const u = (c.usdg ?? {}) as Record<string, unknown>;
  if (!isAddr(u.router)) missing.push("usdg.router");
  if (!isFelt(u.sToken)) missing.push("usdg.sToken");
  if (!isFelt(c.zeroFeeHook)) missing.push("zeroFeeHook");
  else if (BigInt(c.zeroFeeHook) === BigInt(SN_DEFAULT_HOOK)) missing.push("zeroFeeHook (that is Hyperlane's default fee hook)");
  const kf = (c.keeperFee ?? {}) as Record<string, unknown>;
  const fee = (v: unknown) => (typeof v === "string" && /^\d{1,9}$/.test(v) ? BigInt(v) : null);
  if (fee(kf.buy) === null || fee(kf.sell) === null) missing.push("keeperFee");
  // the fallback shown before the route's own feeBps() is read; absent = the deploy kit's 50
  const feeBps = c.feeBps === undefined || c.feeBps === null ? DEFAULT_FEE_BPS : Number(c.feeBps);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_FEE_BPS) missing.push("feeBps");
  const v = (c.venues ?? {}) as Record<string, unknown>;
  if (!Number.isInteger(v.kyber)) missing.push("venues.kyber");
  // audit 2026-12-11 L-4: KyberSwap is the only venue; a config that still names another one is refused
  for (const k of Object.keys(v)) if (k !== "kyber" && v[k] !== null && v[k] !== undefined) missing.push(`venues.${k} (KyberSwap is the only venue)`);
  const stocks: Record<string, RouteBStock> = {};
  for (const [t, s0] of Object.entries((c.stocks ?? {}) as Record<string, Record<string, unknown>>)) {
    const s = s0 ?? {};
    if (!isAddr(s.token) || !isAddr(s.router) || !isFelt(s.sToken) || typeof s.name !== "string" || typeof s.symbol !== "string" || !Number.isInteger(s.decimals)) { missing.push(`stocks.${t}`); continue; }
    stocks[t] = { token: getAddress(s.token), router: getAddress(s.router), sToken: s.sToken, name: s.name, symbol: s.symbol, decimals: Number(s.decimals), ...(s.closed === true ? { closed: true } : {}) };
  }
  if (!Object.keys(stocks).length) missing.push("stocks");
  // audit round 3 R3-2: nullable, but both or neither
  const relayGiven = c.keeperRelay !== undefined && c.keeperRelay !== null, opGiven = c.keeperRelayOperator !== undefined && c.keeperRelayOperator !== null;
  if (relayGiven !== opGiven) missing.push("keeperRelay / keeperRelayOperator (both or neither)");
  else if (relayGiven && (!isAddr(c.keeperRelay) || !isAddr(c.keeperRelayOperator))) missing.push("keeperRelay / keeperRelayOperator (addresses)");
  const vals = Array.isArray(c.snIsmValidators) && c.snIsmValidators.every(isAddr) ? (c.snIsmValidators as string[]).map((a) => getAddress(a)) : RH_VALIDATORS.map((x) => getAddress(x.address));
  if (missing.length) return { missing };
  return {
    config: {
      route: getAddress(c.route as string), buyImpl: getAddress(c.buyImpl as string), sellImpl: getAddress(c.sellImpl as string), homeImpl: getAddress(c.homeImpl as string),
      ism: getAddress(c.ism as string), lsDepository: getAddress(c.lsDepository as string), usdg: { router: getAddress(u.router as string), sToken: u.sToken as string },
      zeroFeeHook: c.zeroFeeHook as string, snIsmValidators: vals, keeperFee: { buy: fee(kf.buy)!, sell: fee(kf.sell)! }, feeBps,
      venues: { kyber: Number(v.kyber) }, stocks,
      keeperRelay: relayGiven ? getAddress(c.keeperRelay as string) : null, keeperRelayOperator: opGiven ? getAddress(c.keeperRelayOperator as string) : null,
    },
  };
}

// ───────────────────────────── orders, hashes, boxes ─────────────────────────────

/** Box lanes (Types.sol): 0 = the standard box (no parked money), fixed at deploy. Later lanes are add-only box
 *  implementations RhStockRoute deploys; this code knows lane 0 only and refuses any other. */
export const LANE_STANDARD = 0;

export interface BuyOrder { snUser: Hex; stock: Address; minIn: bigint; minRate: bigint; keeperFee: bigint; feeBps: number; deadline: bigint; salt: Hex; lane: number }
export interface SellOrder {
  snUser: Hex; token: Address; amount: bigint; minOut: bigint; keeperFee: bigint; feeBps: number; deadline: bigint;
  lsId: Hex; lsReceiver: Address; lsAmount: bigint; lsExpiry: bigint; lsAll: boolean; salt: Hex; lane: number;
}

/** A Starknet account as the order's bytes32 (Felt.ok: != 0 and < 2^251). */
export function snUser32(a: string): Hex {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(a)) throw new Error("That isn't a Starknet address.");
  const v = BigInt(a);
  if (v === 0n || v >= FELT_BOUND) throw new Error("That isn't a Starknet address.");
  return `0x${v.toString(16).padStart(64, "0")}`;
}

export const buyHash = (o: BuyOrder): Hex => keccak256(encodeAbiParameters(BUY_ORDER_TUPLE, [o]));
export const sellHash = (o: SellOrder): Hex => keccak256(encodeAbiParameters(SELL_ORDER_TUPLE, [o]));
export const homeSalt = (snUser: Hex): Hex => keccak256(encodePacked(["string", "bytes32"], ["home", snUser]));

/** OpenZeppelin Clones.predictDeterministicAddress(impl, salt, deployer): the EIP-1167 clone's CREATE2 address. */
export function cloneAddress(deployer: Address, impl: Address, salt: Hex): Address {
  const code = `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3` as Hex;
  return getContractAddress({ opcode: "CREATE2", from: deployer, salt, bytecode: code });
}
type Boxes = Pick<RouteBConfig, "route" | "buyImpl" | "sellImpl" | "homeImpl">;
/** A lane-0 box is a clone of BUY_IMPL / SELL_IMPL; another lane's box would clone that lane's implementation. */
function laneZero(lane: number) {
  if (lane !== LANE_STANDARD) throw new Error(`Box lane ${lane} isn't supported here.`);
}
export const buyBoxOf = (c: Boxes, o: BuyOrder) => (laneZero(o.lane), cloneAddress(c.route, c.buyImpl, buyHash(o)));
export const sellBoxOf = (c: Boxes, o: SellOrder) => (laneZero(o.lane), cloneAddress(c.route, c.sellImpl, sellHash(o)));
export const homeBoxOf = (c: Boxes, snUser: Hex) => cloneAddress(c.route, c.homeImpl, homeSalt(snUser));

/** JSON-safe orders (KV, the API, the browser's saved copy). */
export type Wire<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };
export const buyToWire = (o: BuyOrder): Wire<BuyOrder> => ({ ...o, minIn: String(o.minIn), minRate: String(o.minRate), keeperFee: String(o.keeperFee), deadline: String(o.deadline) });
export const buyFromWire = (o: Wire<BuyOrder>): BuyOrder => ({ ...o, lane: Number(o.lane ?? LANE_STANDARD), minIn: BigInt(o.minIn), minRate: BigInt(o.minRate), keeperFee: BigInt(o.keeperFee), deadline: BigInt(o.deadline) });
export const sellToWire = (o: SellOrder): Wire<SellOrder> => ({ ...o, amount: String(o.amount), minOut: String(o.minOut), keeperFee: String(o.keeperFee), deadline: String(o.deadline), lsAmount: String(o.lsAmount), lsExpiry: String(o.lsExpiry) });
export const sellFromWire = (o: Wire<SellOrder>): SellOrder => ({ ...o, lane: Number(o.lane ?? LANE_STANDARD), amount: BigInt(o.amount), minOut: BigInt(o.minOut), keeperFee: BigInt(o.keeperFee), deadline: BigInt(o.deadline), lsAmount: BigInt(o.lsAmount), lsExpiry: BigInt(o.lsExpiry) });

// ───────────────────────────── floors (bigint only) ─────────────────────────────

const BPS = 10_000n;
const E18 = 10n ** 18n;
const feeOn = (a: bigint, bps: number) => (a * BigInt(bps)) / BPS;

/** The rate a fill is charged (RhBoxBase._feeBps): the route's current feeBps, never more than the order signed. */
export const chargedFeeBps = (signed: number, current: number) => Math.min(signed, current);
/** The keeper's gate (the contract does not refuse): an order that signed less than the route's current fee would
 *  trade under the fee, so it is never filled. */
export const feeUnderpaid = (signed: number, current: number) => signed < current;
/** "STARKPad fee" in USDG (6 dp) for the order being signed, at a floor fill: a buy pays it on what the box swaps from
 *  its guaranteed arrival, a sale on its floor proceeds. null = the order can't fill. */
export function orderFeeUsdg(side: "buy" | "sell", o: { feeBps: number; keeperFee: bigint; minIn?: bigint; minOut?: bigint }): bigint | null {
  if (side === "sell") return o.minOut === undefined ? null : feeOn(o.minOut, o.feeBps);
  if (o.minIn === undefined) return null;
  const a = buyAmountIn(o.minIn, { keeperFee: o.keeperFee, feeBps: o.feeBps, minIn: o.minIn });
  return a === null ? null : feeOn(a, o.feeBps);
}
/** What a sale pays out at `got` USDG of proceeds: RhSellBox.sell reverts Short unless got >= fee + keeperFee + lsAmount. */
export const sellPays = (got: bigint, o: Pick<SellOrder, "keeperFee" | "lsAmount">, rateBps: number) => got >= feeOn(got, rateBps) + o.keeperFee + o.lsAmount;

/** The USDG the keeper swaps from a box balance: the largest amountIn with amountIn + fee + keeperFee <= bal, valid only
 *  if that also reaches minIn (RhBuyBox.buy reverts Short otherwise). null = nothing it may swap. */
export function buyAmountIn(bal: bigint, o: Pick<BuyOrder, "keeperFee" | "feeBps" | "minIn">): bigint | null {
  if (bal < o.minIn || bal <= o.keeperFee) return null;
  const used = (x: bigint) => x + feeOn(x, o.feeBps) + o.keeperFee;
  let a = ((bal - o.keeperFee) * BPS) / (BPS + BigInt(o.feeBps));
  while (used(a + 1n) <= bal) a++; // the division can land a unit or two under the largest
  while (a > 0n && used(a) > bal) a--;
  if (a === 0n || used(a) < o.minIn) return null;
  return a;
}

/** A buy's floors from the two quotes (Layerswap receive/min_receive in USDG 6 dp; Kyber's output for `kyberIn` USDG).
 *  minRate is the quoted rate less the slippage tolerance; `minOut` is what the user gets at least (stock wei): the
 *  floor rate on what the box can swap from Layerswap's guaranteed arrival. */
/** How far under Layerswap's quoted minimum arrival a buy's minIn sits (the swap is re-quoted when it is created). */
export const LS_MIN_CUSHION_BPS = 50;
export function buyFloors(p: { lsReceive: bigint; lsMinReceive: bigint; kyberIn: bigint; kyberOut: bigint; slippageBps: number; keeperFee: bigint; feeBps: number }) {
  if (p.kyberIn <= 0n || p.kyberOut <= 0n) throw new Error("No price for this stock right now.");
  if (p.slippageBps < 0 || p.slippageBps > MAX_SLIPPAGE_BPS) throw new Error("Slippage out of range.");
  // 2026-12-14 live: minIn was exactly Layerswap's quoted minimum, and the swap Layerswap created a moment later often
  // guaranteed a few cents less, so the confirm refused ("Layerswap's price moved"). A small cushion under that minimum:
  // the box still buys only with at least this much, and minOut (what the user is shown and guaranteed) follows it.
  let minIn = (p.lsMinReceive * (BPS - BigInt(LS_MIN_CUSHION_BPS))) / BPS;
  const minRate = (p.kyberOut * E18 * (BPS - BigInt(p.slippageBps))) / (p.kyberIn * BPS);
  // audit round 2 L-10: the fee's rounding skips some totals, so for about 1 in 200 amounts no swap uses EXACTLY
  // Layerswap's minimum (buyAmountIn = null, and the quote answered 500). The order's minIn is then the largest total
  // the box can use at or under that minimum (a few units lower): still covered by Layerswap's guaranteed arrival.
  if (buyAmountIn(minIn, { keeperFee: p.keeperFee, feeBps: p.feeBps, minIn }) === null && minIn > p.keeperFee) {
    const used = (x: bigint) => x + feeOn(x, p.feeBps) + p.keeperFee;
    let x = ((minIn - p.keeperFee) * BPS) / (BPS + BigInt(p.feeBps));
    while (x > 0n && used(x) > minIn) x--;
    if (x > 0n) minIn = used(x);
  }
  const k = { keeperFee: p.keeperFee, feeBps: p.feeBps, minIn };
  const minAmountIn = buyAmountIn(minIn, k);
  if (!minAmountIn || minRate === 0n) throw new Error("Too small: the fees would take it all.");
  const minOut = (minAmountIn * minRate) / E18;
  const expectIn = buyAmountIn(p.lsReceive > minIn ? p.lsReceive : minIn, k) ?? minAmountIn;
  return { minIn, minRate, minOut, expectIn, expectOut: (p.kyberOut * expectIn) / p.kyberIn };
}

/** A sale's floors: minOut (USDG before fees) from Kyber's quote less the slippage tolerance, and the most the box may
 *  owe Layerswap (lsAmount) so that a fill at exactly minOut still pays both fees (RhSellBox.sell's Short check). */
export function sellFloors(p: { kyberOut: bigint; slippageBps: number; keeperFee: bigint; feeBps: number }) {
  if (p.kyberOut <= 0n) throw new Error("No price for this stock right now.");
  if (p.slippageBps < 0 || p.slippageBps > MAX_SLIPPAGE_BPS) throw new Error("Slippage out of range.");
  const minOut = (p.kyberOut * (BPS - BigInt(p.slippageBps))) / BPS;
  const lsAmountMax = minOut - feeOn(minOut, p.feeBps) - p.keeperFee;
  if (lsAmountMax <= 0n) throw new Error("Too small: the fees would take it all.");
  return { minOut, lsAmountMax, expectNet: p.kyberOut - feeOn(p.kyberOut, p.feeBps) - p.keeperFee };
}

/** What a buy order guarantees at least (stock wei): its floor rate on what the box can swap from its guaranteed
 *  arrival (buyFloors' minOut, recomputed from the ORDER that gets signed). null = the order can't fill at all. */
export function buyMinOut(o: Pick<BuyOrder, "minIn" | "minRate" | "keeperFee" | "feeBps">): bigint | null {
  const a = buyAmountIn(o.minIn, o);
  return a === null ? null : (a * o.minRate) / E18;
}
/** Audit M3: the floor about to be signed against the "Minimum you get" on screen. true = it is lower by more than
 *  FLOOR_TOLERANCE_BPS (or unknown), so the page must show the new minimum and ask again before the wallet opens. */
export function floorDropped(shown: bigint | null, signed: bigint | null, tolBps = FLOOR_TOLERANCE_BPS): boolean {
  if (shown === null) return true; // audit round 2 L-12: a preview with no minimum: the signed one is shown first
  if (signed === null) return true;
  return signed * BPS < shown * (BPS - BigInt(tolBps));
}

const under = (x: bigint, ref: bigint, tolBps: number) => x * BPS < ref * (BPS - BigInt(tolBps));
/** R4, in the BROWSER: the server's order against floors computed from the browser's own Kyber and Layerswap calls.
 *  Any problem = don't open the wallet. */
export function buyOrderProblems(o: BuyOrder, mine: { minIn: bigint; minRate: bigint; keeperFeeMax: bigint; feeBpsMax: number; nowS: bigint }, tolBps = FLOOR_TOLERANCE_BPS): string[] {
  const p: string[] = [];
  if (under(o.minIn, mine.minIn, tolBps)) p.push("The guaranteed arrival is lower than Layerswap quoted.");
  if (under(o.minRate, mine.minRate, tolBps)) p.push("The price floor is lower than the market quote.");
  if (o.keeperFee > mine.keeperFeeMax) p.push("The keeper fee is higher than shown.");
  if (o.feeBps > mine.feeBpsMax) p.push("The platform fee is higher than shown.");
  if (o.deadline <= mine.nowS || o.deadline > mine.nowS + BigInt(ORDER_TTL_S) + 120n) p.push("The deadline isn't about 30 minutes from now.");
  if (o.lane !== LANE_STANDARD) p.push("The order names a box lane this page doesn't know.");
  return p;
}
export function sellOrderProblems(o: SellOrder, mine: { minOut: bigint; lsAmountMax: bigint; keeperFeeMax: bigint; feeBpsMax: number; nowS: bigint; amount: bigint }, tolBps = FLOOR_TOLERANCE_BPS): string[] {
  const p: string[] = [];
  if (o.amount !== mine.amount) p.push("The amount isn't what you asked to sell.");
  if (under(o.minOut, mine.minOut, tolBps)) p.push("The sale floor is lower than the market quote.");
  if (under(o.lsAmount, mine.lsAmountMax, tolBps)) p.push("Less would go to Layerswap than the floor allows.");
  if (o.lsAmount > o.minOut - feeOn(o.minOut, o.feeBps) - o.keeperFee) p.push("The Layerswap amount is above what a floor fill can pay.");
  // audit L8: the box pays exactly lsAmount (never "all"), and the Layerswap leg expires 5 h after its swap was made
  if (o.lsAll !== false) p.push("The order lets the box pay Layerswap its whole balance.");
  if (o.lsExpiry < mine.nowS + BigInt(LS_EXPIRY_S) - LS_EXPIRY_SLACK_S || o.lsExpiry > mine.nowS + BigInt(LS_EXPIRY_S) + LS_EXPIRY_SLACK_S) p.push("The Layerswap expiry isn't about 5 hours from now.");
  if (o.keeperFee > mine.keeperFeeMax) p.push("The keeper fee is higher than shown.");
  if (o.feeBps > mine.feeBpsMax) p.push("The platform fee is higher than shown.");
  if (o.deadline <= mine.nowS || o.deadline > mine.nowS + BigInt(ORDER_TTL_S) + 120n) p.push("The deadline isn't about 30 minutes from now.");
  if (o.lane !== LANE_STANDARD) p.push("The order names a box lane this page doesn't know.");
  return p;
}

/** L5: a sale is released on Robinhood only while its route's release limit has room. Over SELL_CAP_BPS of the route's
 *  capacity it is refused (it could wait behind everyone else for long, or never fit); above what is free right now it
 *  is allowed with the wait the refill needs. Audit 2026-12-11 M-1: `capacity` is SStockGuardIsm.capacityOf(router)
 *  (the public part plus the sale reserve; bucket(router).capacity is only the public part) and `available` is
 *  available(router) + availableSale(router): a sale the keeper announces (expectRelease) may use both. */
export function sellCap(p: { amount: bigint; capacity: bigint; available: bigint; windowS: bigint; paused: boolean; capBps?: number }): { refuse?: string; waitS: number; max: bigint } {
  const max = (p.capacity * BigInt(p.capBps ?? SELL_CAP_BPS)) / BPS;
  if (p.capacity === 0n || p.windowS === 0n) return { refuse: "This stock can't be sold back yet.", waitS: 0, max: 0n };
  if (p.paused) return { refuse: "Sales of S- stocks are paused for a safety check: try again later.", waitS: 0, max };
  if (p.amount > max) return { refuse: "That's more than one sale can release right now: sell a smaller amount.", waitS: 0, max };
  const short = p.amount > p.available ? p.amount - p.available : 0n;
  return { waitS: short === 0n ? 0 : Number((short * p.windowS + p.capacity - 1n) / p.capacity), max };
}

/** SStockGuardIsm.expectedAt's key for a release of `amount` to `box` over `router`:
 *  keccak256(abi.encode(router, bytes32(uint256(uint160(box))), amount)). */
export const releaseKey = (router: Address, box: Address, amount: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "uint256" }], [router, `0x${box.slice(2).toLowerCase().padStart(64, "0")}`, amount]));

/** Every revert of RhStockRoute and its boxes in plain words (stockRouteBAbi.ts routeErrorsAbi names them; the test
 *  pins that none is missing). `args` = the error's own arguments. */
export function routeErrorWords(name: string, args: readonly unknown[] = []): string {
  const at = (v: unknown) => { try { return new Date(Number(BigInt(v as bigint)) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC"; } catch { return "-"; } };
  const n = (v: unknown) => { try { return BigInt(v as bigint).toString(); } catch { return "-"; } };
  switch (name) {
    case "GraceKeeperOnly": return `Only STARKPad's keeper can do this until ${at(args[0])} (the keeper-only period after the order could last fill); after that anyone can.`;
    case "NoticePending": return "This home box already has a public notice for that token: its 24 hours are running.";
    case "Nothing": return "There is nothing to send: the box holds no more than the keeper fee (or nothing at all).";
    case "Done": return "This order's box is already final.";
    case "NotDone": return "This order's box isn't final yet, so there is nothing to sweep.";
    case "BadOrder": return "The order doesn't match its box, or its terms are outside the contract's limits.";
    case "TooEarly": return "Too early: the order (or the rescue's safety delay) hasn't ended yet.";
    case "TooLate": return "Too late: the order's deadline (or the rescue's window) has passed.";
    case "BadToken": return "That token isn't this order's.";
    case "BadVenue": return "That trading venue isn't accepted.";
    case "VenueOff": return "The trading venue is switched off.";
    case "SwapFailed": return "The swap on KyberSwap failed.";
    case "Overspent": return `The swap tried to spend ${n(args[0])}, more than the ${n(args[1])} allowed.`;
    case "Slippage": return `The price moved under the order's floor (got ${n(args[0])}, floor ${n(args[1])}).`;
    case "Short": return `Not enough in the box (${n(args[0])} there, ${n(args[1])} needed).`;
    case "DepositMismatch": return "Layerswap's Depository didn't take exactly the order's amount.";
    case "TooBig": return `Above the route's Layerswap cap per deposit (${n(args[0])}, cap ${n(args[1])}).`;
    case "EthRefundFailed": return "The unspent network fee couldn't be returned to the sender.";
    case "NotKeeper": return "Only STARKPad's keeper can fill an order.";
    case "NoRoute": return "That token has no route to Starknet.";
    case "KyberRoute": return `KyberSwap's route was refused (${KYBER_ROUTE_ERRORS[Number(args[0])] ?? "unknown reason"}).`;
    case "NoLane": return "The order names a box lane that doesn't exist.";
    case "LaneOff": return "Fills are switched off for this kind of order right now.";
    case "RescuePending": return "A rescue request is pending for this box: nothing else can move it meanwhile.";
    case "Stale": return "A newer rescue request already exists for this box.";
    case "NotExpired": return "The order hasn't expired yet, so its rescue can't run.";
    case "NoRescue": return "There is no rescue request for this box.";
    case "Vetoed": return "The guardian vetoed this rescue request: send a new one.";
    case "BadRescue": return "The rescue request isn't valid.";
    case "Unauthorized": return "That account isn't allowed to do this.";
    default: return "The contract refused the transaction.";
  }
}

// ───────────────────────────── KyberSwap calldata (mirror of lib/KyberCheck.sol) ─────────────────────────────

export const KYBER_ROUTE_ERRORS: Record<number, string> = {
  1: "not a KyberSwap swap", 2: "wrong input token", 3: "wrong output token", 4: "pays someone else", 5: "wrong amount", 6: "carries a fee taker", 7: "carries a permit",
};
/** The KyberRoute code the box would revert with (null = the route passes). Server: never send a failing route;
 *  browser/watchdog: the same check on what the keeper sent. */
export function kyberRouteProblem(route: Hex, e: { tokenIn: Address; tokenOut: Address; receiver: Address; amountIn: bigint }): number | null {
  if (!/^0x[0-9a-fA-F]*$/.test(route) || route.length < 10 || route.slice(0, 10).toLowerCase() !== KYBER_SWAP_SELECTOR) return 1;
  let p;
  try {
    [p] = decodeAbiParameters(kyberSwapParams, `0x${route.slice(10)}`);
  } catch {
    return 1;
  }
  const d = p.desc;
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!eq(d.srcToken, e.tokenIn)) return 2;
  if (!eq(d.dstToken, e.tokenOut)) return 3;
  if (!eq(d.dstReceiver, e.receiver)) return 4;
  if (d.amount !== e.amountIn) return 5;
  if (d.feeReceivers.length || d.feeAmounts.length) return 6;
  if (d.permit !== "0x") return 7;
  return null;
}

// ───────────────────────────── Layerswap (read in the browser from Layerswap itself) ─────────────────────────────

/** The fields of a Layerswap v2 swap record this route checks (GET /swaps/{id}; names as the API returns them). */
export interface LsSwapView {
  id: string; status?: string; created_date?: string;
  source_network?: { name?: string } | string; source_token?: { symbol?: string; contract?: string | null } | string;
  destination_network?: { name?: string } | string; destination_token?: { symbol?: string; contract?: string | null } | string;
  destination_address?: string; refund_address?: string | null; requested_amount?: number | string;
  transactions?: { type: string; transaction_hash: string; status?: string }[];
  /** sequence_number: the swap's on-chain id (the Depository `id`, padded to bytes32; Starknet's watch argument). */
  metadata?: { sequence_number?: number | string | null } | null;
}
/** A Layerswap deposit action (GET /swaps/{id}/deposit_actions or the create answer). */
export interface LsAction { type?: string; step?: string; to_address?: string; call_data?: string | null; encoded_args?: string[] | null; amount_in_base_units?: string; token?: { symbol?: string; contract?: string | null } }
const nm = (x: unknown) => (typeof x === "string" ? x : ((x as { name?: string; symbol?: string } | undefined)?.name ?? (x as { symbol?: string } | undefined)?.symbol ?? ""));
/** A Starknet felt as hex or, as Layerswap's deposit calldata writes it since 2026-12-14, as a decimal string. */
const sameSn = (a: unknown, b: string) => typeof a === "string" && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(a) && BigInt(a) < 1n << 252n && BigInt(a) === BigInt(b);
const sameEvm = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
export interface Checked { problems: string[]; unchecked: string[] }
/** Amounts are compared in base units (6 dp) from the decimal Layerswap shows. */
const to6 = (v: unknown): bigint | null => {
  const s = String(v ?? "");
  const m = /^(\d+)(?:\.(\d{1,6})\d*)?$/.exec(s);
  return m ? BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0")) : null;
};

/** The swap's sequence number (int64), or null when the record doesn't carry one (then nothing can be checked against it). */
export function lsSequence(s: Pick<LsSwapView, "metadata">): bigint | null {
  const v = s.metadata?.sequence_number;
  let n: bigint;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v <= 0) return null;
    n = BigInt(v);
  } else if (typeof v === "string" && /^[1-9]\d{0,18}$/.test(v)) n = BigInt(v);
  else return null;
  return n < 2n ** 63n ? n : null;
}
/** The Depository id for a sequence number: left-padded to bytes32 (measured: 0x1cdcd07 <-> 30,264,583). */
export const lsId32 = (seq: bigint): Hex => `0x${seq.toString(16).padStart(64, "0")}`;

/** Layerswap's per-swap limits (GET /limits, keyless, read per order: the buy max moved $1,760 -> $793 in a day). */
export function lsLimitProblem(amount6: bigint, lim: { min6: bigint; max6: bigint }, what: "buy" | "sell" | "rescue"): string | null {
  const usd = (v: bigint) => `$${(Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (what === "rescue") {
    if (amount6 > lim.max6) return `Too large for one Layerswap rescue right now: Layerswap takes at most ${usd(lim.max6)}. Use the pay rescue.`;
    if (amount6 < lim.min6) return `Too small for Layerswap: the minimum is ${usd(lim.min6)}. Use the pay rescue.`;
    return null;
  }
  if (amount6 > lim.max6) return what === "buy" ? `Too large for one order right now: Layerswap takes at most ${usd(lim.max6)} per buy.` : `Too large for one sale right now: Layerswap takes at most ${usd(lim.max6)} per sale.`;
  if (amount6 < lim.min6) return `Too small for Layerswap: the minimum is ${usd(lim.min6)}.`;
  return null;
}

/** BUY leg: Starknet USDC -> Robinhood USDG, paid to the box, refunded to the user's own Starknet account. */
export function checkBuySwap(s: LsSwapView, e: { box: Address; snUser: string; amount6: bigint }): Checked {
  const problems: string[] = [], unchecked: string[] = [];
  if (nm(s.source_network) !== LS_NETWORK.starknet || nm(s.destination_network) !== LS_NETWORK.robinhood) problems.push("networks");
  if (nm(s.source_token) !== "USDC" || nm(s.destination_token) !== "USDG") problems.push("tokens");
  if (!sameEvm(s.destination_address, e.box)) problems.push("destination");
  if (s.refund_address == null) unchecked.push("refund address");
  else if (!sameSn(s.refund_address, e.snUser)) problems.push("refund address");
  const amt = to6(s.requested_amount);
  if (amt === null) unchecked.push("amount");
  else if (amt !== e.amount6) problems.push("amount");
  return { problems, unchecked };
}

/** BUY: the calls the user signs must be EXACTLY Layerswap's own Starknet deposit (read by the browser from Layerswap):
 *  [USDC.transfer(deposit address, amount), watchdog.watch(sequence number)]. Pinned: the token and amount, the transfer
 *  recipient (the action's own to_address when it names one other than the token, else the recipient seen on Layerswap's
 *  deposits), the watchdog contract and the watch argument (the swap's sequence number). Returns them as Starknet calls. */
export function buyDepositCalls(a: LsAction, e: { usdc: string; amount6: bigint; sequence: bigint; watchdog?: string }): SnCall[] {
  let calls: { contractAddress: string; entrypoint: string; calldata: string[] }[];
  try {
    calls = JSON.parse(a.call_data ?? "[]");
  } catch {
    throw new Error("Layerswap's deposit is unreadable.");
  }
  if (!Array.isArray(calls) || calls.length !== 2) throw new Error("Layerswap's deposit has the wrong number of calls.");
  const [t, w] = calls;
  if (!sameSn(t?.contractAddress, e.usdc) || t.entrypoint !== "transfer" || t.calldata?.length !== 3) throw new Error("Layerswap's deposit isn't a USDC transfer.");
  if (BigInt(t.calldata[1]) + (BigInt(t.calldata[2]) << 128n) !== e.amount6) throw new Error("Layerswap's deposit amount isn't the order's.");
  const named = typeof a.to_address === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a.to_address) && !sameSn(a.to_address, e.usdc) ? a.to_address : null;
  const to = t.calldata[0];
  if (named ? !sameSn(to, named) : !LS_SN_DEPOSIT_SEEN.some((x) => sameSn(to, x))) throw new Error("Layerswap's deposit goes to an address it didn't name.");
  if (!sameSn(w?.contractAddress, e.watchdog ?? LS_SN_WATCHDOG) || w.entrypoint !== "watch" || w.calldata?.length !== 1) throw new Error("Layerswap's deposit has no watch call on its watchdog.");
  if (BigInt(w.calldata[0]) !== e.sequence) throw new Error("Layerswap's deposit watches another swap.");
  const hex = (x: string) => "0x" + BigInt(x).toString(16);
  return calls.map((c) => ({ contract_address: hex(c.contractAddress), entry_point: c.entrypoint, calldata: c.calldata.map(hex) }));
}

/** SELL leg: the Depository arguments of a Layerswap deposit action (encoded_args, cross-checked with the calldata). */
export function sellDepositArgs(a: LsAction): { id: Hex; token: Address; receiver: Address; amount: bigint } | null {
  try {
    const data = String(a.call_data ?? "");
    if (!data.toLowerCase().startsWith(LS_DEPOSIT_SELECTOR)) return null;
    const d = decodeFunctionData({ abi: depositoryAbi, data: data as Hex });
    if (d.functionName !== "depositERC20") return null;
    const [id, token, receiver, amount] = d.args;
    const ea = a.encoded_args;
    if (ea && ea.length >= 4) {
      if (BigInt(ea[0]) !== BigInt(id) || !sameEvm(ea[1], token) || !sameEvm(ea[2], receiver) || BigInt(ea[3]) !== amount) return null;
    }
    return { id, token: getAddress(token), receiver: getAddress(receiver), amount };
  } catch {
    return null;
  }
}

/** SELL leg: Robinhood USDG -> Starknet USDC, to the user, refunds to the user's home box, paid by the box through
 *  Layerswap's Depository with exactly the order's (lsId, lsReceiver, lsAmount). lsId must be the swap's sequence number
 *  (the Depository doesn't check it: a wrong id is a deposit Layerswap can't match). lsReceiver must be on the
 *  Depository's on-chain whitelist (`receivers`, read with getWhitelistedAddresses at sign time; without it: unchecked). */
export function checkSellSwap(s: LsSwapView, a: LsAction, e: { snUser: string; homeBox: Address; lsDepository: Address; receivers?: readonly string[] | null; order?: Pick<SellOrder, "lsId" | "lsReceiver" | "lsAmount"> }): Checked & { args: ReturnType<typeof sellDepositArgs> } {
  const problems: string[] = [], unchecked: string[] = [];
  if (nm(s.source_network) !== LS_NETWORK.robinhood || nm(s.destination_network) !== LS_NETWORK.starknet) problems.push("networks");
  if (nm(s.source_token) !== "USDG" || nm(s.destination_token) !== "USDC") problems.push("tokens");
  if (!sameSn(s.destination_address, e.snUser)) problems.push("destination");
  if (s.refund_address == null) unchecked.push("refund address");
  else if (!sameEvm(s.refund_address, e.homeBox)) problems.push("refund address");
  if (!sameEvm(a.to_address, e.lsDepository) || !sameEvm(e.lsDepository, LS_DEPOSITORY_RH)) problems.push("depository");
  const args = sellDepositArgs(a);
  if (!args) problems.push("deposit call");
  else {
    if (!sameEvm(args.token, USDG)) problems.push("deposit token");
    const seq = lsSequence(s);
    if (seq === null) problems.push("sequence number");
    else if (BigInt(args.id) !== seq) problems.push("deposit id");
    if (e.receivers == null) unchecked.push("receiver whitelist");
    else if (!e.receivers.some((r) => sameEvm(r, args.receiver))) problems.push("receiver");
    if (e.order && (BigInt(args.id) !== BigInt(e.order.lsId) || !sameEvm(args.receiver, e.order.lsReceiver) || args.amount !== e.order.lsAmount)) problems.push("deposit arguments");
  }
  return { problems, unchecked, args };
}

// ───────────────────────────── Starknet calls ─────────────────────────────

export type SnCall = { contract_address: string; entry_point: string; calldata: string[] };
/** SELL: the ONE call the user signs: S-token.transfer_remote(Robinhood, sell box, amount, value 0, hook_metadata
 *  Some(empty bytes), hook Some(ZeroFeeHook)) = calldata [4663, box u256, amount u256, 0 u256, 0, 0, 0, 0, hook]
 *  (STOCK_ROUTE_B_DEPLOY.md §8 item 10, measured on the Starknet fork). The Cairo synthetic uses a per-call hook ONLY
 *  when hook_metadata is Some: with None it falls back to its default hook and charges 10.178 STRK. No approve; the
 *  mailbox's required merkle hook still records the message, so validators sign it. */
export function sellCallsB(p: { sToken: string; box: Address; amount: bigint; zeroFeeHook: string }): SnCall[] {
  if (p.amount <= 0n) throw new Error("Nothing to sell.");
  return [{ contract_address: hexFelt(BigInt(p.sToken)), entry_point: SN_ENTRY.transferRemote, calldata: [hexFelt(RH_CHAIN_ID), ...u256(BigInt(p.box)), ...u256(p.amount), ...u256(0n), ...zeroFeeHookTail(p.zeroFeeHook, "sale")] }];
}
/** hook_metadata Some(empty bytes) = [0, 0, 0], hook Some(ZeroFeeHook) = [0, hook]: the Hyperlane-fee-free tail of a sale
 *  and of a rescue request. A zero hook or the mailbox's default hook (10.178 STRK) is refused. */
export function zeroFeeHookTail(hook: string, what: "sale" | "rescue"): string[] {
  let h: bigint;
  try { h = BigInt(hook); } catch { h = 0n; }
  if (h === 0n || h === BigInt(SN_DEFAULT_HOOK) || h >= FELT_BOUND) throw new Error(`The ${what} must use the zero-fee hook.`);
  return ["0x0", "0x0", "0x0", "0x0", hexFelt(h)];
}
/** The sell call the browser must see, nothing else (design §11.2 step 4). */
export function sellCallsProblem(calls: SnCall[], want: { sToken: string; box: Address; amount: bigint; zeroFeeHook: string }): string | null {
  const exp = sellCallsB(want);
  return JSON.stringify(calls) === JSON.stringify(exp) ? null : "The sale isn't exactly one transfer of your S- tokens to your sell box.";
}

/** RhStockRoute.handle's rescue body (§5.7); `order` is abi.encode(BuyOrder) / abi.encode(SellOrder) / abi.encode(snUser). */
/** The `order` bytes RhStockRoute's rescue functions take: abi.encode(BuyOrder | SellOrder | bytes32 snUser). */
export const encodeOrder = (kind: number, order: BuyOrder | SellOrder | Hex): Hex =>
  kind === KIND_BUY ? encodeAbiParameters(BUY_ORDER_TUPLE, [order as BuyOrder])
    : kind === KIND_SELL ? encodeAbiParameters(SELL_ORDER_TUPLE, [order as SellOrder])
    : encodeAbiParameters([{ type: "bytes32" }], [order as Hex]);
export function rescueBody(p: { kind: number; order: BuyOrder | SellOrder | Hex; action: number; payTo?: Address; lsId?: Hex; lsReceiver?: Address; lsAmount?: bigint; lsExpiry?: bigint; seq?: bigint }): Hex {
  const order = encodeOrder(p.kind, p.order);
  const Z = "0x0000000000000000000000000000000000000000" as Address;
  // seq must exceed the box's rescueSeq: GET /rescue picks max(rescueSeq(box) + 1, unix ms) and returns it; build with that
  return encodeAbiParameters(rescueBodyParams, [p.kind, order, p.action, p.payTo ?? Z, p.lsId ?? `0x${"0".repeat(64)}`, p.lsReceiver ?? Z, p.lsAmount ?? 0n, p.lsExpiry ?? 0n, p.seq ?? 1n]);
}

/** A rescue's seq (STOCK_ROUTE_B_DEPLOY.md §8 items 2, 11): max(rescueSeq(box) + 1, unix ms), so a newer request
 *  always outranks an older one whatever order relayers deliver them in; never far in the future (a huge seq would lock
 *  out every later request for that box until a veto). `want` = the browser's choice, if any. */
export function rescueSeqFor(current: bigint, nowMs: number, want?: bigint | null): { seq?: bigint; problem?: string } {
  const ceiling = BigInt(nowMs) + 600_000n;
  if (want == null) return { seq: current + 1n > BigInt(nowMs) ? current + 1n : BigInt(nowMs) };
  if (want <= current) return { problem: "That rescue number is already used: ask again without it." };
  if (want > ceiling) return { problem: "That rescue number is too far ahead." };
  return { seq: want };
}

/** Hyperlane Bytes on Starknet: [size in bytes, word count, ...16-byte words] (the last word right-padded). */
export const snBytes = (hex: Hex): string[] => cairoBytes(hex).map((x) => hexFelt(BigInt(x))); // the relay's own encoder
/** The user's rescue request: EXACTLY ONE call from their own Starknet account (RhStockRoute.handle checks the sender is
 *  the order's snUser), with no Hyperlane fee and so no approve: mailbox.dispatch(Robinhood 4663, route u256, body
 *  Bytes, fee u256(0), hook_metadata Some(empty) = 0,0,0, hook Some(ZeroFeeHook) = 0,hook). The same tail as a sale;
 *  T-S4 measured a rescue through mainnet's mailbox with ZeroFeeHook at zero Hyperlane fee. */
export function rescueCalls(p: { mailbox: string; route: Address; body: Hex; zeroFeeHook: string }): SnCall[] {
  return [{
    contract_address: hexFelt(BigInt(p.mailbox)), entry_point: SN_ENTRY.dispatch,
    calldata: [hexFelt(RH_CHAIN_ID), ...u256(BigInt(p.route)), ...snBytes(p.body), ...u256(0n), ...zeroFeeHookTail(p.zeroFeeHook, "rescue")],
  }];
}

// ───────────────────────────── Hyperlane metadata (self-relay both ways) ─────────────────────────────

/** Who signed a checkpoint for message `m` (null = not a checkpoint of this message). */
export async function checkpointSigner(m: HypMessage, c: SignedCheckpoint): Promise<{ by: Address; key: string } | null> {
  const id = messageId(m), cp = c.value;
  if (cp.message_id.toLowerCase() !== id.toLowerCase() || cp.checkpoint.mailbox_domain !== m.origin) return null;
  const domainHash = keccak256(encodePacked(["uint32", "bytes32", "string"], [cp.checkpoint.mailbox_domain, cp.checkpoint.merkle_tree_hook_address, "HYPERLANE"]));
  const digest = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [domainHash, cp.checkpoint.root, cp.checkpoint.index, cp.message_id]));
  try {
    const by = getAddress(await recoverMessageAddress({ message: { raw: digest }, signature: c.serialized_signature }));
    return { by, key: `${cp.checkpoint.merkle_tree_hook_address.toLowerCase()}:${cp.checkpoint.root.toLowerCase()}:${cp.checkpoint.index}` };
  } catch {
    return null;
  }
}

/** Plain message-id multisig metadata: origin merkle hook (32) | root (32) | index (4) | `threshold` signatures in the
 *  ISM's validator order (each one must be a listed validator's, all over the same checkpoint). null = not enough yet. */
export async function messageIdMetadata(m: HypMessage, cps: (SignedCheckpoint | null)[], set: { validators: readonly string[]; threshold: number }): Promise<Hex | null> {
  const signed = new Map<string, Map<string, { sig: string; cp: SignedCheckpoint["value"] }>>();
  for (const c of cps) {
    if (!c) continue;
    const s = await checkpointSigner(m, c);
    if (!s || !set.validators.some((v) => v.toLowerCase() === s.by.toLowerCase())) continue;
    const g = signed.get(s.key) ?? new Map();
    g.set(s.by.toLowerCase(), { sig: c.serialized_signature.slice(2), cp: c.value });
    signed.set(s.key, g);
  }
  for (const g of signed.values()) {
    const ordered = set.validators.map((v) => g.get(v.toLowerCase())).filter((x): x is { sig: string; cp: SignedCheckpoint["value"] } => !!x);
    if (ordered.length < set.threshold) continue;
    const use = ordered.slice(0, set.threshold), c0 = use[0].cp.checkpoint;
    return `0x${c0.merkle_tree_hook_address.slice(2).padStart(64, "0")}${c0.root.slice(2)}${c0.index.toString(16).padStart(8, "0")}${use.map((x) => x.sig).join("")}`;
  }
  return null;
}

/** An ISM as a metadata builder sees it (the server reads the tree off the chain; Hyperlane's relayer does the same). */
export type IsmNode =
  | { type: "routing"; next: IsmNode }
  | { type: "aggregation"; modules: IsmNode[]; threshold: number }
  | { type: "messageId"; validators: string[]; threshold: number }
  | { type: "null" }
  | { type: "unsupported" };

/** Metadata for `node` (null = can't be satisfied yet). Aggregation: (start, end) u32 pairs then the parts; a module
 *  without metadata is (0, 0) and skipped; a NULL module (pausable) gets an empty, present range. */
export async function ismMetadata(node: IsmNode, m: HypMessage, cps: (SignedCheckpoint | null)[]): Promise<Hex | null> {
  if (node.type === "routing") return ismMetadata(node.next, m, cps);
  if (node.type === "messageId") return messageIdMetadata(m, cps, node);
  if (node.type === "null") return "0x";
  if (node.type === "unsupported") return null;
  const parts: (Hex | null)[] = [];
  for (const mod of node.modules) parts.push(await ismMetadata(mod, m, cps));
  let have = 0;
  for (const p of parts) if (p !== null) have++;
  if (have < node.threshold) return null;
  const head = node.modules.length * 8;
  let at = head, ranges = "", body = "";
  for (const p of parts) {
    if (p === null) { ranges += "0".repeat(16); continue; }
    const len = (p.length - 2) / 2;
    ranges += at.toString(16).padStart(8, "0") + (at + len).toString(16).padStart(8, "0");
    body += p.slice(2);
    at += len;
  }
  return `0x${ranges}${body}`;
}

/** Starknet event selectors (starknet_keccak of the name). */
export const SN_SELECTOR = { Dispatch: snHash.getSelectorFromName("Dispatch"), InsertedIntoTree: snHash.getSelectorFromName("InsertedIntoTree") };
export interface SnEvent { from_address: string; keys: string[]; data: string[] }
/** Starknet-origin messages a Starknet transaction dispatched, from its receipt events: the mailbox's Dispatch (Message
 *  in the data: version, nonce, origin, sender u256, destination, recipient u256, body Bytes) paired with the merkle
 *  hook's InsertedIntoTree(id u256, index). A message whose recomputed id doesn't match its tree insert is dropped, so a
 *  layout mistake can only make the relay skip a message, never relay a wrong one. */
export function snDispatches(events: SnEvent[], p: { mailbox: string; merkleHook?: string }): { msg: HypMessage; index: number }[] {
  const out: { msg: HypMessage; index: number }[] = [];
  const inserts = events.filter((e) => BigInt(e.keys[0] ?? 0) === BigInt(SN_SELECTOR.InsertedIntoTree) && (!p.merkleHook || BigInt(e.from_address) === BigInt(p.merkleHook)))
    .map((e) => ({ id: BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n), index: Number(BigInt(e.data[2])) }));
  for (const e of events) {
    if (!sameFelt(e.from_address, p.mailbox)) continue;
    const msg = snDispatchMessage(e);
    if (!msg) continue;
    const id = BigInt(messageId(msg));
    const ins = inserts.find((x) => x.id === id);
    if (ins) out.push({ msg, index: ins.index });
  }
  return out;
}
const sameFelt = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
/** One mailbox Dispatch event's message (layout above); null = not a Dispatch, or not one this code can read. */
export function snDispatchMessage(e: SnEvent): HypMessage | null {
  try {
    if (BigInt(e.keys[0] ?? 0) !== BigInt(SN_SELECTOR.Dispatch)) return null;
    const d = e.data.map((x) => BigInt(x));
    const size = Number(d[8]), words = Number(d[9]);
    if (!(d.length >= 10 + words)) return null;
    let body = "";
    for (let i = 0; i < words; i++) body += d[10 + i].toString(16).padStart(32, "0");
    return {
      version: Number(d[0]), nonce: Number(d[1]), origin: Number(d[2]), sender: `0x${(d[3] + (d[4] << 128n)).toString(16).padStart(64, "0")}`,
      destination: Number(d[5]), recipient: `0x${(d[6] + (d[7] << 128n)).toString(16).padStart(64, "0")}`, body: `0x${body.slice(0, size * 2)}`,
    };
  } catch {
    return null; // not a message we can read: skipped
  }
}
/** What makes a Starknet message THIS sale's burn (audit H1): sent by the sale's own S- token to its own collateral
 *  router on Robinhood Chain, for exactly the order's amount, into the order's own box. The box is a CREATE2 address of
 *  the order hash, so no other order (and no other account's hint) can match. */
export interface SnBurnExpect { mailbox: string; sToken: string; router: Address; box: Address; amount: bigint }
export function isSaleBurn(msg: HypMessage, e: SnBurnExpect): boolean {
  const w = warpBody(msg.body);
  return msg.origin === SN_DOMAIN && msg.destination === RH_CHAIN_ID && sameFelt(msg.sender, e.sToken) && sameFelt(msg.recipient, e.router)
    && !!w && sameFelt(w.recipient, e.box) && w.amount === e.amount;
}
/** The sale's burn among a Starknet receipt's events (with its merkle index, for the relay), or null. */
export function snBurnOf(events: SnEvent[], e: SnBurnExpect): { msg: HypMessage; index: number } | null {
  return snDispatches(events, { mailbox: e.mailbox }).find(({ msg }) => isSaleBurn(msg, e)) ?? null;
}
/** A buy's Starknet payment among a receipt's events: a USDC event that names the buyer's account and the order's
 *  exact amount (Transfer: keys or data hold from, to, amount low, amount high). Display only: a buy's state is read
 *  off the box and Layerswap's own record. */
export function snPaymentSeen(events: SnEvent[], e: { usdc: string; from: string; amount6: bigint }): boolean {
  return events.some((ev) => {
    if (!sameFelt(ev.from_address, e.usdc)) return false;
    const f = [...ev.keys.slice(1), ...ev.data];
    return f.some((x) => sameFelt(x, e.from)) && f.some((x) => sameFelt(x, `0x${e.amount6.toString(16)}`));
  });
}
/** A Warp transfer's body: recipient (32) | amount (32) | metadata. */
export function warpBody(body: Hex): { recipient: Hex; amount: bigint } | null {
  if (body.length < 2 + 128) return null;
  return { recipient: `0x${body.slice(2, 66)}`, amount: BigInt(`0x${body.slice(66, 130)}`) };
}
export { encodeMessage };

// ───────────────────────────── order states and the status timeline ─────────────────────────────

export type BuyState = "confirmed" | "submitted" | "ls_pending" | "funded" | "bought" | "relaying" | "delivered" | "ls_failed" | "ls_refunded"
  | "expired" | "refunding" | "refund_relaying" | "refunded" | "rescue_requested" | "rescue_ready" | "rescue_ls" | "rescued" | "abandoned";
export type SellState = "confirmed" | "submitted" | "burned" | "held" | "released" | "sold" | "ls_pending" | "delivered" | "returning" | "returned"
  | "ls_failed" | "home_refunded" | "flushing" | "refunded" | "rescue_requested" | "rescue_ready" | "rescue_ls" | "rescued" | "abandoned";
export type RouteBState = BuyState | SellState;

/** Final: nothing more will happen to the order. */
/** Robinhood -> Starknet lane health (STOCK_ROUTE_B_DEPLOY.md §8 item 11: offer a rescue BEFORE the deadline when the
 *  lane looks dead, because after the deadline a refund can run first and push the value into that dead lane).
 *  Rule, from data the server already keeps (KV orders): the lane LOOKS DEAD when the oldest route B order whose value
 *  has already left its Robinhood box for Starknet (its Robinhood transaction recorded: buy bought / relaying with
 *  txs.buy, refunding / refund_relaying with txs.refund; sell returning with txs.return, flushing with txs.flush) has
 *  waited more than LANE_DEAD_AFTER_MS, and no Hyperlane delivery to Starknet (with its Starknet success receipt) has
 *  landed since that order sent. Normal delivery is under a minute (3 of 4 validators sign within seconds; the
 *  self-relay polls every 400 ms), so 15 minutes is far past normal and still inside an order's 30-minute life.
 *  No traffic = no verdict (not dead): the page then waits for the deadline like before. */
export const LANE_DEAD_AFTER_MS = 15 * 60_000;
const RH_SN_SENT: Record<"buy" | "sell", Readonly<Record<string, string>>> = {
  buy: { bought: "buy", relaying: "buy", refunding: "refund", refund_relaying: "refund",  }, sell: { returning: "return", flushing: "flush" },
};
/** The order's value was delivered to Starknet over Hyperlane (with its Starknet receipt): sell "delivered" is
 *  Layerswap's output and a "nothing left" refund has no delivery, so neither counts. */
export const hypDeliveredToStarknet = (o: { side: "buy" | "sell"; state: string; receipts: Partial<Record<string, string>> }) =>
  (o.side === "buy" ? ["delivered", "refunded"] : ["returned", "refunded"]).includes(o.state) && !!o.receipts[o.state];
export interface LaneStatus { looksDead: boolean; waiting: number; oldestWaitingMs: number | null; lastDeliveredAt: number | null; deadAfterMs: number }
type LaneOrder = { side: "buy" | "sell"; state: string; history: readonly { state: string; at: number }[]; txs: Readonly<Record<string, string | undefined>> };
export function rhToSnLane(orders: readonly LaneOrder[], lastDeliveredAt: number | null, nowMs: number): LaneStatus {
  let oldest: number | null = null, waiting = 0;
  for (const o of orders) {
    const sent = RH_SN_SENT[o.side];
    const key = sent[o.state];
    if (!key || !o.txs[key]) continue; // the value hasn't provably left Robinhood yet
    const at = o.history.find((h) => sent[h.state] === key)?.at;
    if (typeof at !== "number") continue;
    waiting++;
    if (oldest === null || at < oldest) oldest = at;
  }
  const waited = oldest === null ? null : nowMs - oldest;
  const looksDead = oldest !== null && waited! > LANE_DEAD_AFTER_MS && (lastDeliveredAt === null || lastDeliveredAt < oldest);
  return { looksDead, waiting, oldestWaitingMs: waited, lastDeliveredAt, deadAfterMs: LANE_DEAD_AFTER_MS };
}

/** The order's value is in (or still headed to) its Robinhood box, so a rescue decides where it goes: buy until bought or
 *  refunded; sell until sold, or until its return transaction is recorded. A pending rescue on such an order shows as
 *  rescue_requested; on any other order it only pauses sweeps. */
const AT_BOX: Record<"buy" | "sell", ReadonlySet<string>> = {
  buy: new Set(["confirmed", "submitted", "ls_pending", "funded", "expired"]), sell: new Set(["confirmed", "submitted", "burned", "held", "released", "returning"]),
};
export const valueAtBox = (o: { side: "buy" | "sell"; state: string; txs?: Readonly<Record<string, string | undefined>> }) =>
  AT_BOX[o.side].has(o.state) && !(o.state === "returning" && o.txs?.return);
export const RESCUE_STATES: ReadonlySet<string> = new Set(["rescue_requested", "rescue_ready"]);
/** May the user request a rescue now (GET /rescue)? RhStockRoute accepts a request at any time and executes it only
 *  after the order expires (NotExpired: a buy's deadline; a sale's deadline OR its lsExpiry) and RESCUE_DELAY after
 *  delivery; while pending it freezes the box. So: open after expiry (as before), or before it when the Robinhood ->
 *  Starknet lane looks dead (rhToSnLane) and the order's value hasn't left Robinhood. `runsAfter` = the earliest unix
 *  second it can execute (the relay adds its own minutes). */
export function rescueOpen(p: { side: "buy" | "sell"; state: string; txs?: Readonly<Record<string, string | undefined>>; deadline: bigint; lsExpiry?: bigint; nowS: bigint; delayS: bigint; lane: LaneStatus | null }):
  { open: true; why: "expired" | "lane_dead"; runsAfter: bigint } | { open: false; problem: string } {
  const end = p.side === "sell" && p.lsExpiry !== undefined && p.lsExpiry < p.deadline ? p.lsExpiry : p.deadline;
  const runsAfter = (end + 1n > p.nowS + p.delayS ? end + 1n : p.nowS + p.delayS);
  if (p.nowS > end) return { open: true, why: "expired", runsAfter };
  // a pending request may be replaced (a newer seq), e.g. to fix the address it pays
  if (!valueAtBox(p) && p.state !== "rescue_requested") return { open: false, problem: "Before the deadline a rescue only covers an order whose value is still on the stock chain." };
  if (!p.lane?.looksDead) return { open: false, problem: "A rescue opens after the order's deadline, or earlier if deliveries to Starknet stall." };
  return { open: true, why: "lane_dead", runsAfter };
}

/** Layerswap's documented support path for a personal transfer (docs.layerswap.io/resources/support.md, read
 *  2026-12-10: the "Layerswap Help Center"; it asks for the swap id and the relevant transaction hash). */
export const LS_SUPPORT_URL = "https://layerswap.io/help";
/** A Layerswap rescue swap must leave the rescue at least this long to run between its earliest run and lsExpiry. */
export const LS_RESCUE_MARGIN_S = 30 * 60;

/** Where an order's money sits relative to its Layerswap legs, decided only from what was read (keyless Layerswap swap
 *  reads, USDG balances on Robinhood Chain). The legs: the buy (Starknet USDC -> buy box; Layerswap refunds to the
 *  user's Starknet wallet), the sale (sell box USDG -> Depository -> Starknet USDC; refunds to the home box) and a
 *  Layerswap rescue (buy box USDG -> Depository -> Starknet USDC; refunds to the home box).
 *  - box: USDG sits in the buy box: the Layerswap rescue (contract-pinned Depository, whitelisted receiver) can move it.
 *  - home: Layerswap's refund sits in the user's home box: the keeper sends it to Starknet as S-USDG (flushHome).
 *  - layerswap: Layerswap holds it. No contract can move it: Layerswap completes or refunds (support path given).
 *  - refunded: Layerswap already refunded it and it has moved on. Nothing to rescue (no double rescue).
 *  - unknown: Layerswap couldn't be read. Nothing is decided or sent.
 *  - none: no Layerswap leg holds anything for this order (why says where it is). */
export type LsLeg = "buy" | "sell" | "rescue";
export type LsHolding =
  | { where: "box"; box: Address; amount6: bigint }
  | { where: "home"; box: Address; amount6: bigint }
  | { where: "layerswap"; leg: LsLeg; swapId: string | null; status: string; refundTo: "starknet_wallet" | "home_box"; tx: string | null }
  | { where: "refunded"; leg: LsLeg; swapId: string; to: "starknet_wallet" | "home_box"; tx: string | null }
  | { where: "unknown"; leg: LsLeg; swapId: string }
  | { where: "none"; why: string };
const lsTx = (s: LsSwapView, type: string) => s.transactions?.find((t) => t.type === type)?.transaction_hash ?? null;
/** Sale states that never reached Layerswap (the stock stayed in the box, went back, or a pay rescue took it). */
const UNSOLD = new Set(["confirmed", "submitted", "burned", "held", "released", "returning", "returned", "abandoned", "rescue_requested", "rescue_ready", "rescued"]);
export function lsHolding(f: {
  side: "buy" | "sell"; state: string; txs?: Readonly<Record<string, string | undefined>>; box: Address; homeBox: Address;
  /** USDG on the buy box (0 for a sale) and on the user's home box; dust = below this counts as empty */
  boxUsdg: bigint; homeUsdg: bigint; dust: bigint;
  /** the order's own Layerswap swap; null = unreadable */
  swapId: string; swap: LsSwapView | null;
  /** set once a Layerswap rescue ran: its swap (swapId null = STARKPad has none on record; swap null = unreadable) */
  rescue?: { swapId: string | null; swap: LsSwapView | null; tx: string };
}): LsHolding {
  if (f.rescue) {
    const { swapId, swap: r, tx } = f.rescue;
    if (!swapId) return { where: "layerswap", leg: "rescue", swapId: null, status: "-", refundTo: "home_box", tx };
    if (!r) return { where: "unknown", leg: "rescue", swapId };
    if (r.status === "completed") return { where: "none", why: "The Layerswap rescue delivered USDC to your Starknet wallet." };
    if (r.status === "refunded") return f.homeUsdg >= f.dust ? { where: "home", box: f.homeBox, amount6: f.homeUsdg }
      : { where: "refunded", leg: "rescue", swapId, to: "home_box", tx: lsTx(r, "refund") };
    return { where: "layerswap", leg: "rescue", swapId, status: r.status ?? "-", refundTo: "home_box", tx };
  }
  if (f.side === "buy") {
    if (f.boxUsdg >= f.dust && (valueAtBox(f) || RESCUE_STATES.has(f.state))) return { where: "box", box: f.box, amount6: f.boxUsdg };
    const s = f.swap;
    if (!s) return { where: "unknown", leg: "buy", swapId: f.swapId };
    if (s.status === "refunded") return { where: "refunded", leg: "buy", swapId: f.swapId, to: "starknet_wallet", tx: lsTx(s, "refund") };
    if (s.status === "completed") return { where: "none", why: "Layerswap delivered your USDG to the buy box on the stock chain: it isn't in a Layerswap leg." };
    if (s.status === "ls_transfer_pending" || s.status === "pending_refund" || s.status === "failed")
      return { where: "layerswap", leg: "buy", swapId: f.swapId, status: s.status, refundTo: "starknet_wallet", tx: lsTx(s, "input") };
    return { where: "none", why: "Layerswap hasn't received your USDC: it isn't in a Layerswap leg." };
  }
  // the sale: Layerswap refunds land in the home box (its refund address)
  if (f.homeUsdg >= f.dust && (f.state === "ls_failed" || f.state === "home_refunded" || f.swap?.status === "refunded"))
    return { where: "home", box: f.homeBox, amount6: f.homeUsdg };
  if (UNSOLD.has(f.state)) return { where: "none", why: "The sale never reached Layerswap: your stock isn't in a Layerswap leg (the pay rescue or the automatic return covers it)." };
  const s = f.swap;
  if (!s) return { where: "unknown", leg: "sell", swapId: f.swapId };
  if (s.status === "completed") return { where: "none", why: "Layerswap delivered the sale's USDC to your Starknet wallet." };
  if (s.status === "refunded") return { where: "refunded", leg: "sell", swapId: f.swapId, to: "home_box", tx: lsTx(s, "refund") };
  return { where: "layerswap", leg: "sell", swapId: f.swapId, status: s.status ?? "-", refundTo: "home_box", tx: lsTx(s, "input") ?? f.txs?.sell ?? null };
}
/** What the user is told for each holding, in plain words. */
export function lsHoldingNote(h: LsHolding): string {
  if (h.where === "box") return "Your USDG is in your buy box on the stock chain: a Layerswap rescue can send it to your Starknet wallet as USDC.";
  if (h.where === "home") return "Layerswap's refund is in your home box on the stock chain: STARKPad sends it to your Starknet wallet as S-USDG. No rescue is needed.";
  if (h.where === "layerswap") {
    const back = h.refundTo === "starknet_wallet" ? "refunds it to your Starknet wallet" : "refunds it to your home box on the stock chain, and STARKPad sends it on to you as S-USDG";
    const id = h.swapId ? `swap ${h.swapId}, status ${h.status}` : "STARKPad has no swap id for it";
    const ask = [h.swapId ? `the swap id ${h.swapId}` : null, h.tx ? `the transaction ${h.tx}` : null].filter(Boolean).join(" and ");
    return `Layerswap holds this money (${id}). No contract can move it: Layerswap either completes the transfer or ${back}. `
      + `If it stays stuck, contact Layerswap at ${LS_SUPPORT_URL}${ask ? ` with ${ask}` : ""}.`;
  }
  if (h.where === "refunded") return h.to === "starknet_wallet"
    ? `Layerswap already refunded swap ${h.swapId} to your Starknet wallet${h.tx ? ` (transaction ${h.tx})` : ""}. Nothing is left to rescue.`
    : `Layerswap already refunded swap ${h.swapId} to your home box on the stock chain${h.tx ? ` (transaction ${h.tx})` : ""}, and it has left the box since. Nothing is left to rescue.`;
  if (h.where === "unknown") return `Couldn't reach Layerswap to check swap ${h.swapId}. Nothing was decided or sent: try again shortly.`;
  return h.why;
}
/** The holding as JSON (amounts as strings) for the API and the page. */
export const lsHoldingWire = (h: LsHolding) =>
  ({ ...h, ...("amount6" in h ? { amount6: h.amount6.toString() } : {}), note: lsHoldingNote(h), support: h.where === "layerswap" || h.where === "unknown" ? LS_SUPPORT_URL : null });

/** The Layerswap rescue's own swap (Robinhood USDG -> Starknet USDC through the Depository, destination the user,
 *  refunds to the home box): every sale check (checkSellSwap: networks, tokens, destination, Depository, deposit call,
 *  USDG, sequence id, receiver whitelist) plus: the amount is the box's USDG (never above it, at most 0.1% below), within
 *  the route's per-deposit cap, and the swap's lsExpiry (created + LS_EXPIRY_S) leaves the rescue room to run. */
export function checkLsRescueSwap(s: LsSwapView, a: LsAction, e: {
  snUser: string; homeBox: Address; lsDepository: Address; receivers?: readonly string[] | null;
  balance: bigint; cap: bigint; runsAfter: bigint; nowS: bigint;
}): Checked & { args: ReturnType<typeof sellDepositArgs>; lsExpiry: bigint } {
  const chk = checkSellSwap(s, a, { snUser: e.snUser, homeBox: e.homeBox, lsDepository: e.lsDepository, receivers: e.receivers });
  const problems = [...chk.problems];
  const ms = Date.parse(s.created_date ?? "");
  // created_date missing: the swap was created just now (this request), so now is a safe floor for its expiry
  const created = Number.isFinite(ms) ? BigInt(Math.floor(ms / 1000)) : e.nowS;
  const lsExpiry = created + BigInt(LS_EXPIRY_S);
  if (created > e.nowS + 300n) problems.push("creation time");
  if (lsExpiry < e.runsAfter + BigInt(LS_RESCUE_MARGIN_S)) problems.push("expiry");
  if (chk.args) {
    if (chk.args.amount > e.balance) problems.push("amount above the box's USDG");
    else if (chk.args.amount * 10_000n < e.balance * 9_990n) problems.push("amount");
    if (chk.args.amount > e.cap) problems.push("route cap");
  }
  return { problems, unchecked: chk.unchecked, args: chk.args, lsExpiry };
}

export const FINAL_STATES: ReadonlySet<RouteBState> = new Set(["delivered", "refunded", "returned", "rescued", "ls_refunded", "abandoned"]);
/** Owner rule: a trade row, chart point or balance change exists only for these, and only with the Starknet success
 *  receipt of the delivery (buy: Mailbox.process of the S- mint; sell: Layerswap's output transfer on Starknet). */
export const ROW_STATES: ReadonlySet<RouteBState> = new Set(["delivered", "refunded", "returned"]);

const LABELS: Record<RouteBState, string> = {
  confirmed: "Waiting for your signature", submitted: "Sent from your wallet", ls_pending: "Layerswap is moving your USDC", funded: "USDG arrived: buying",
  bought: "Stock bought", relaying: "On its way to Starknet", delivered: "Delivered", ls_failed: "Layerswap failed: refund under way",
  ls_refunded: "Layerswap refunded your USDC", expired: "Not bought in time", refunding: "Refunding", refund_relaying: "Refund on its way to Starknet",
  refunded: "Refunded", rescue_requested: "Rescue requested", rescue_ready: "Rescue ready", rescue_ls: "Rescue with Layerswap", rescued: "Rescued", abandoned: "Not started (nothing moved)",
  burned: "Burned on Starknet", held: "Waiting for release room", released: "Released: selling", sold: "Sold",
  returning: "Not sold in time: returning", returned: "Returned to Starknet", home_refunded: "Refunded to your home box", flushing: "Refund on its way to Starknet",
};
export const stateLabel = (s: RouteBState) => LABELS[s] ?? "-";

export interface TimelineEntry { state: RouteBState; at: number; tx?: string; chain?: "starknet" | "robinhood" | "layerswap"; note?: string }
/** The status timeline the UI shows, and whether the trade/balance row may appear (owner rule above). */
export function timeline(o: { state: RouteBState; history: TimelineEntry[]; receipts?: Partial<Record<RouteBState, string>> }) {
  const steps = o.history.map((h) => ({ ...h, label: stateLabel(h.state) }));
  const receipt = o.receipts?.[o.state];
  return { state: o.state, label: stateLabel(o.state), final: FINAL_STATES.has(o.state), steps, showRow: ROW_STATES.has(o.state) && !!receipt, receipt: receipt ?? null };
}
