// LAYERZERO ROUTE (contracts/src/crosschain/lz/UniLzFactory.sol). Pure: no wagmi, unit-tested in scripts/lz.test.mjs.
//
// One token, one supply, over LayerZero V2 instead of Hyperlane - a per-token choice, NEVER both (`bridgeConflict`).
// Home chain: the existing token is LOCKED in a UniLzAdapter (or, for a native LayerZero launch, the token IS a UniLzOFT);
// every other chain of the route gets a UniLzOFT, minted on arrival and burned on departure. Each chain's side is created
// by one call to the ownerless factory, which wires peers, pins LayerZero Labs + Twinstake as the 2-of-2 DVNs, pins the
// libraries and executor, sets enforced gas, and renounces owner + delegate in the same call.
import { encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { LZ_ADAPTER_HASH, LZ_FACTORY_ADDRESS, LZ_OFT_HASH } from "./lzCode";
import { LZ_CHAINS, lzChainById, type LzChain } from "./lzChains";

export { LZ_FACTORY_ADDRESS };
export const PLATFORM_OWNER_LZ = "0xa6274c9b22c127143b201294eddc51c344444444";

/** LayerZero OFT shared decimals: every amount crossing chains is rounded DOWN to 6 decimals. */
export const SHARED_DECIMALS = 6;
export const MIN_WINDOW = 3600;
export const MAX_WINDOW = 7 * 86400;

/** The web switch: off until the owner's dust round trip Arc -> Base -> Arc has landed (see /owner/layerzero). */
export const lzEnabled = (): boolean => process.env.NEXT_PUBLIC_MULTICHAIN_LZ === "1" || process.env.NEXT_PUBLIC_MULTICHAIN_LZ === "true";

export interface LzSpec {
  homeChainId: number;
  homeToken: Address; // 0x0 = native LayerZero launch
  creator: Address;
  name: string;
  symbol: string;
  supply: bigint; // native only
  chains: number[]; // ascending chain ids
  limit: bigint; // per lane per window, local decimals (inbound 2x)
  window: number; // seconds
}

export const ZERO = "0x0000000000000000000000000000000000000000" as Address;

const SPEC_ABI = [{
  type: "tuple", components: [
    { name: "homeChainId", type: "uint256" }, { name: "homeToken", type: "address" }, { name: "creator", type: "address" },
    { name: "name", type: "string" }, { name: "symbol", type: "string" }, { name: "supply", type: "uint256" },
    { name: "chains", type: "uint256[]" }, { name: "limit", type: "uint256" }, { name: "window", type: "uint256" },
  ],
}] as const;

/** The struct as the factory takes it (viem argument). */
export const specArg = (s: LzSpec) => ({ ...s, homeChainId: BigInt(s.homeChainId), chains: s.chains.map(BigInt), window: BigInt(s.window) });

export function lzSalt(s: LzSpec): Hex {
  return keccak256(encodeAbiParameters(SPEC_ABI, [specArg(s)]));
}

function create2(salt: Hex, codeHash: Hex, factory: Address = LZ_FACTORY_ADDRESS): Address {
  const h = keccak256(`0xff${factory.slice(2)}${salt.slice(2)}${codeHash.slice(2)}` as Hex);
  return getAddress(`0x${h.slice(26)}`);
}

export const isNative = (s: Pick<LzSpec, "homeToken">) => /^0x0{40}$/i.test(s.homeToken);

/** This route's contract on `chainId` (the factory's routeAddress, computed locally). */
export function lzRouteAddress(s: LzSpec, chainId: number, factory: Address = LZ_FACTORY_ADDRESS): Address {
  const salt = lzSalt(s);
  return chainId === s.homeChainId && !isNative(s) ? create2(salt, LZ_ADAPTER_HASH, factory) : create2(salt, LZ_OFT_HASH, factory);
}

/** The address holders see as "the token" on a chain: the real token at home (adapter mode), the OFT elsewhere. */
export function lzTokenOn(s: LzSpec, chainId: number): Address {
  return chainId === s.homeChainId && !isNative(s) ? getAddress(s.homeToken) : lzRouteAddress(s, chainId);
}

/** Why this spec cannot be created (null = it can). Mirrors UniLzFactory.checkSpec, plus the web's batch-1 chain list. */
export function lzSpecProblem(s: LzSpec, offered: readonly number[] = LZ_CHAINS.filter((c) => c.live).map((c) => c.chainId)): string | null {
  if (s.chains.length < 2) return "Pick at least one other chain.";
  for (let i = 1; i < s.chains.length; i++) if (s.chains[i] <= s.chains[i - 1]) return "Chains out of order.";
  if (!s.chains.includes(s.homeChainId)) return "The home chain must be one of the chains.";
  for (const c of s.chains) if (!offered.includes(c)) return `${lzChainById(c)?.name ?? `Chain ${c}`} is not offered over LayerZero yet.`;
  if (/^0x0{40}$/i.test(s.creator)) return "The route needs its creator.";
  if (!s.name || !s.symbol) return "The token needs a name and a symbol.";
  if (s.window < MIN_WINDOW || s.window > MAX_WINDOW) return "The rate-limit window must be 1 hour to 7 days.";
  if (s.limit <= 0n || s.limit > (1n << 128n) - 1n) return "Set a rate limit above zero.";
  if (isNative(s)) {
    if (s.supply <= 0n || s.supply > 18446744073709551615n * 10n ** 12n) return "Supply out of range.";
  } else if (s.supply !== 0n) return "An existing token takes no supply here.";
  return null;
}

/** A spec for an existing home token (adapter mode), with the default cap: 10% of supply per lane per hour. */
export function buildLzSpec(p: { homeChainId: number; token: string; creator: string; name: string; symbol: string; chains: number[]; totalSupply: bigint; limitPct?: number; window?: number }): LzSpec {
  const chains = [...new Set([...p.chains, p.homeChainId])].sort((a, b) => a - b);
  const pct = BigInt(Math.round((p.limitPct ?? 10) * 100));
  const limit = removeDust((p.totalSupply * pct) / 10_000n).sent || 1n;
  return { homeChainId: p.homeChainId, homeToken: getAddress(p.token), creator: getAddress(p.creator), name: p.name, symbol: p.symbol, supply: 0n, chains, limit, window: p.window ?? 3600 };
}

/** A native LayerZero launch: the OFT itself is the token on every chain, `supply` minted once to the creator at home. */
export function buildNativeLzSpec(p: { homeChainId: number; creator: string; name: string; symbol: string; chains: number[]; supply: bigint; limitPct?: number; window?: number }): LzSpec {
  const chains = [...new Set([...p.chains, p.homeChainId])].sort((a, b) => a - b);
  const pct = BigInt(Math.round((p.limitPct ?? 10) * 100));
  const limit = removeDust((p.supply * pct) / 10_000n).sent || 1n;
  return { homeChainId: p.homeChainId, homeToken: ZERO, creator: getAddress(p.creator), name: p.name, symbol: p.symbol, supply: p.supply, chains, limit, window: p.window ?? 3600 };
}

// ───────────────────────────── amounts ─────────────────────────────

/** 6-decimal rounding of an 18-decimal amount: what crosses (`sent`) and what stays in the wallet (`dust`). */
export function removeDust(amount: bigint, localDecimals = 18): { sent: bigint; dust: bigint } {
  if (amount <= 0n) return { sent: 0n, dust: 0n };
  const rate = 10n ** BigInt(localDecimals - SHARED_DECIMALS);
  const dust = amount % rate;
  return { sent: amount - dust, dust };
}

/** One message can carry at most uint64 shared units. */
export const MAX_SEND = 18446744073709551615n * 10n ** 12n;

// ───────────────────────────── which bridge ─────────────────────────────

export type Bridge = "hyperlane" | "layerzero";
/** A token has ONE canonical bridge. `has` = what is already live for it (canonical routes only: creator's or the
 *  platform owner's), `want` = what is being offered. null = fine; otherwise the reason to refuse. Unknown (null read)
 *  refuses too: a check that did not run is not a pass. */
export function bridgeConflict(has: { hyperlane: boolean | null; layerzero: boolean | null }, want: Bridge): string | null {
  const other: Bridge = want === "layerzero" ? "hyperlane" : "layerzero";
  const v = has[other];
  if (v === null) return `Could not check whether this token already moves over ${other === "hyperlane" ? "Hyperlane" : "LayerZero"}. Try again.`;
  if (v) return `This token already moves between chains over ${other === "hyperlane" ? "Hyperlane" : "LayerZero"}. One token, one bridge: a second one would split its supply into two locks.`;
  return null;
}

export interface LzFoundRoute { spec: LzSpec; salt: Hex; oapp: Address; chainId: number }

/** Which recorded route counts for a token: the creator's, else the platform owner's, else none. Anyone can record a
 *  route (their own spec with themselves as creator), so nothing else is shown. */
export function pickCanonicalLz<T extends { spec: LzSpec }>(found: T[], homeChainId: number, token: string, creator?: string | null): T | null {
  const t = token.toLowerCase();
  const ours = found.filter((r) => r.spec.homeChainId === homeChainId && (isNative(r.spec) ? lzRouteAddress(r.spec, homeChainId).toLowerCase() === t : r.spec.homeToken.toLowerCase() === t));
  const c = creator?.toLowerCase();
  return (c && ours.find((r) => r.spec.creator.toLowerCase() === c)) || ours.find((r) => r.spec.creator.toLowerCase() === PLATFORM_OWNER_LZ) || null;
}

// ───────────────────────────── messages ─────────────────────────────

/** The packet a send emitted (EndpointV2 PacketSent.encodedPayload): enough to find it on the destination. */
export interface LzPacket { nonce: bigint; srcEid: number; sender: Hex; dstEid: number; receiver: Hex; guid: Hex; message: Hex }

export function decodePacket(encoded: Hex): LzPacket {
  const b = encoded.slice(2);
  const at = (o: number, n: number) => b.slice(o * 2, (o + n) * 2);
  return {
    nonce: BigInt(`0x${at(1, 8)}`),
    srcEid: Number(BigInt(`0x${at(9, 4)}`)),
    sender: `0x${at(13, 32)}` as Hex,
    dstEid: Number(BigInt(`0x${at(45, 4)}`)),
    receiver: `0x${at(49, 32)}` as Hex,
    guid: `0x${at(81, 32)}` as Hex,
    message: `0x${b.slice(113 * 2)}` as Hex,
  };
}

/** Status of a move. Only "landed" may change a balance shown; "sent" is a status, never a row. */
export type LzMoveStatus = "sent" | "verified" | "landed" | "stuck";
/** From the destination endpoint: lazyInboundNonce >= nonce and no payload hash left = executed. A hash present = verified,
 *  waiting for (or failed) execution. */
export function lzStatus(lazyNonce: bigint, payloadHash: Hex, nonce: bigint, ageSec: number): LzMoveStatus {
  const empty = /^0x0{64}$/i.test(payloadHash);
  if (lazyNonce >= nonce && empty) return "landed";
  if (!empty) return ageSec > 1800 ? "stuck" : "verified";
  return "sent";
}

/** The amount an OFT message carries (OFTMsgCodec: bytes32 to + uint64 amountSD), in 18-decimal local units. */
export function messageAmount(message: Hex): bigint | null {
  const b = message.slice(2);
  if (b.length < 80) return null;
  return BigInt(`0x${b.slice(64, 80)}`) * 10n ** 12n;
}

/** How a status reads to a holder. "landed" is the only state that ever becomes a row or a balance; the rest is a status
 *  line. null (unread) = "-". */
export function lzStatusText(s: LzMoveStatus | null): string {
  if (s === "landed") return "landed";
  if (s === "sent") return "verifying";
  if (s === "verified") return "delivering";
  if (s === "stuck") return "waiting for retry";
  return "-";
}

/** Seconds until the destination's inbound bucket (cap = 2 x RATE_LIMIT, draining linearly over RATE_WINDOW) has room
 *  for `amount`. 0 = it fits now; null = it can never fit in one go (more than the whole inbound cap). */
export function inboundWaitSec(amount: bigint, available: bigint, rateLimit: bigint, window: number): number | null {
  const cap = rateLimit * 2n;
  if (amount > cap) return null;
  if (amount <= available) return 0;
  const need = amount - available;
  return Number((need * BigInt(window) + cap - 1n) / cap);
}

/** Type-3 options with no extra gas: the route's enforced options already carry the arrival gas. */
export const NO_EXTRA_OPTIONS = "0x" as Hex;

export const chainName = (chainId: number): string => lzChainById(chainId)?.name ?? `Chain ${chainId}`;
export const eidOf = (chainId: number): number => {
  const c = lzChainById(chainId);
  if (!c) throw new Error(`Chain ${chainId} has no LayerZero route.`);
  return c.eid;
};
export type { LzChain };
