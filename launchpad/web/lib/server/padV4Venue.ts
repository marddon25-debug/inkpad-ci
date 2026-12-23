import "server-only";
// A pad v3.2 whose router is a PadV4Venue (Elysium, 2026-11-03) records the venue's fee HOOK as each launch's `pool`
// (getLaunch(token).pool = hook, for direct launches and pre-claimed curve graduations alike): a Uniswap v4 pool is not a
// contract, so slot0()/token0() on that address revert and the v3 readers dropped the launch from every surface ("not
// found" on the user's first Elysium launch). The pool lives in the PoolManager under venue.keyOf(token); its price is
// read with extsload (canonical v4 has no StateView on Elysium).
import { encodeAbiParameters, getAddress, keccak256, parseAbi, type Address, type Hex } from "viem";
import type { ChainClients } from "./client";
import { chainSaidNo } from "./chainAnswer";
import { shared } from "../within";

const PAD = parseAbi(["function router() view returns (address)"]);
const VENUE = parseAbi([
  "function hook() view returns (address)",
  "function poolManager() view returns (address)",
  "function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))",
  "function quoteOf(address token) view returns (address)",
]);
const PM = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
/** PoolManager's `_pools` mapping slot (v4-core StateLibrary.POOLS_SLOT). */
const POOLS_SLOT = 6n;
const KEY_TUPLE = [{ type: "tuple", components: [
  { name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" },
] }] as const;

export type V4Venue = { venue: Address; hook: Address; pm: Address; /** The venues of the pads this one replaced: their tokens trade on in the pools those opened. */ before?: V4Venue[] };
export type V4Key = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };

/** The v4 venue of one pad. Throws for a v3 / v2 pad and for a pad that could not be read. */
async function venueOfPad(c: ChainClients, pad: Address): Promise<V4Venue> {
  const venue = (await c.publicClient.readContract({ address: pad, abi: PAD, functionName: "router" })) as Address;
  const [hook, pm] = await Promise.all([
    c.publicClient.readContract({ address: venue, abi: VENUE, functionName: "hook" }),
    c.publicClient.readContract({ address: venue, abi: VENUE, functionName: "poolManager" }),
  ]);
  return { venue: getAddress(venue), hook: getAddress(hook as Address), pm: getAddress(pm as Address) };
}

const venues = new Map<number, { at: number; keep: number; v: V4Venue | null }>();
const asking = new Map<number, Promise<V4Venue | null>>();
const VENUE_KEEP_MS = 600_000;
/** How soon the question is put again when a node left part of it unanswered. */
const VENUE_SOON_MS = 5_000;
const keys = new Map<string, V4Key>();

/** This chain's v4 venue (pad.router() answering hook() + poolManager()), or null for a v3 / v2 pad. Cached 10 min.
 *  Null is only ever the chain's own answer. A read that did not come back THROWS: kept as "no venue" for ten minutes, it
 *  hid every token with a pool from the list and from its own page. */
export async function v4VenueOf(c: ChainClients): Promise<V4Venue | null> {
  const id = Number(c.cfg.chainId);
  const hit = venues.get(id);
  if (hit && Date.now() - hit.at < hit.keep) return hit.v;
  let asked = asking.get(id);
  if (!asked) {
    asked = shared(readVenue(c, id, hit?.v ?? null)).finally(() => asking.delete(id));
    asking.set(id, asked);
  }
  // (a pad's venue never changes: a known one answers at once while the question is put again)
  if (hit?.v) { asked.catch(() => {}); return hit.v; }
  return asked;
}

async function readVenue(c: ChainClients, id: number, known: V4Venue | null): Promise<V4Venue | null> {
  const keep = (v: V4Venue | null, ms: number) => { venues.set(id, { at: Date.now(), keep: ms, v }); return v; };
  if (!/^0x[0-9a-fA-F]{40}$/.test(c.addr.launchpad)) return keep(null, VENUE_KEEP_MS);
  const replaced = Promise.allSettled(c.addr.legacyLaunchpads.map((pad) => venueOfPad(c, pad)));
  let v: V4Venue;
  try {
    v = await venueOfPad(c, c.addr.launchpad as Address);
  } catch (e) {
    if (known) return keep(known, VENUE_SOON_MS); // a known venue stands over a blip
    if (chainSaidNo(e)) return keep(null, VENUE_KEEP_MS); // a v3 router has neither view: a v3 pad
    throw e;
  }
  const before = await replaced;
  v.before = before.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  // (a replaced pad that did not answer this time: what is known of it stays, and it is asked again soon)
  for (const x of known?.before ?? []) if (!v.before.some((y) => y.venue === x.venue)) v.before.push(x);
  const missed = before.some((r) => r.status === "rejected" && !chainSaidNo(r.reason));
  return keep(v, missed ? VENUE_SOON_MS : VENUE_KEEP_MS);
}

/** Whether `pool` (getLaunch(token).pool) is this chain's v4 venue hook rather than a v3 pool / v2 pair. */
export function isV4Hook(v: V4Venue | null, pool: string | null | undefined): boolean {
  return !!v && !!pool && [v, ...(v.before ?? [])].some((x) => x.hook.toLowerCase() === pool.toLowerCase());
}

const homes = new Map<string, V4Venue>();
/** The venue that opened the launch's pool: this pad's, or that of a pad it replaced. */
async function homeOf(c: ChainClients, v: V4Venue, token: Address): Promise<V4Venue> {
  if (!v.before?.length) return v;
  const ck = `${c.cfg.chainId}:${token.toLowerCase()}`, hit = homes.get(ck);
  if (hit) return hit;
  const all = [v, ...v.before];
  const quotes = await Promise.all(all.map((x) => c.publicClient.readContract({ address: x.venue, abi: VENUE, functionName: "quoteOf", args: [token] })));
  const home = all.find((_, i) => !/^0x0+$/.test(quotes[i] as string));
  if (home) homes.set(ck, home);
  return home ?? v;
}

export const poolIdOf = (k: V4Key): Hex => keccak256(encodeAbiParameters(KEY_TUPLE, [k]));

/** The launch's pool key (fixed for life: cached). */
export async function v4KeyOf(c: ChainClients, v: V4Venue, token: Address): Promise<V4Key> {
  const ck = `${c.cfg.chainId}:${token.toLowerCase()}`;
  const hit = keys.get(ck);
  if (hit) return hit;
  const k = (await c.publicClient.readContract({ address: (await homeOf(c, v, token)).venue, abi: VENUE, functionName: "keyOf", args: [token] })) as V4Key;
  const key = { currency0: getAddress(k.currency0), currency1: getAddress(k.currency1), fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) };
  keys.set(ck, key);
  return key;
}

/** slot0's sqrtPriceX96 (low 160 bits of the pool state's first word), from the PoolManager. */
export function sqrtFromSlot0Word(word: Hex): bigint {
  return BigInt(word) & ((1n << 160n) - 1n);
}

/** The launch's live price inputs, in the shape the v3 readers use: sqrtPriceX96 and whether the token is currency0. */
export async function v4Price(c: ChainClients, v: V4Venue, token: Address): Promise<{ sqrtPriceX96: bigint; isT0: boolean; poolId: Hex }> {
  const key = await v4KeyOf(c, v, token);
  const poolId = poolIdOf(key);
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, POOLS_SLOT]));
  const word = (await c.publicClient.readContract({ address: v.pm, abi: PM, functionName: "extsload", args: [slot] })) as Hex;
  return { sqrtPriceX96: sqrtFromSlot0Word(word), isT0: key.currency0.toLowerCase() === token.toLowerCase(), poolId };
}

const POSITION = parseAbi(["function positionOf(address token) view returns (int24 tickLower, int24 tickUpper, uint128 liquidity, uint64 unlockTime, bool released)"]);

/** Token and quote amounts of liquidity `L` over [tickLower, tickUpper] at sqrt price `sp` (Q96), as floats in raw
 *  units: v4's LiquidityAmounts, for a display figure (liquidity in USD), not for settlement. */
export function amountsForLiquidity(L: number, sp: number, tickLower: number, tickUpper: number): { a0: number; a1: number } {
  const Q96 = 2 ** 96;
  const sa = Math.sqrt(1.0001 ** tickLower) * Q96;
  const sb = Math.sqrt(1.0001 ** tickUpper) * Q96;
  if (sp <= sa) return { a0: (L * (sb - sa) * Q96) / (sb * sa), a1: 0 };
  if (sp >= sb) return { a0: 0, a1: (L * (sb - sa)) / Q96 };
  return { a0: (L * (sb - sp) * Q96) / (sb * sp), a1: (L * (sp - sa)) / Q96 };
}

/** The launch's locked position, valued at the live price: [quote, token] in raw units (the venue's whole liquidity for
 *  the launch: the pool is opened, and its liquidity added, only by the venue). Null once the position was released. */
export async function v4Reserves(c: ChainClients, v: V4Venue, token: Address): Promise<[number, number] | null> {
  const [pos, px] = await Promise.all([
    homeOf(c, v, token).then((home) => c.publicClient.readContract({ address: home.venue, abi: POSITION, functionName: "positionOf", args: [token] })) as Promise<readonly [number, number, bigint, bigint, boolean]>,
    v4Price(c, v, token),
  ]);
  if (pos[4]) return null;
  const { a0, a1 } = amountsForLiquidity(Number(pos[2]), Number(px.sqrtPriceX96), Number(pos[0]), Number(pos[1]));
  return px.isT0 ? [a1, a0] : [a0, a1];
}
