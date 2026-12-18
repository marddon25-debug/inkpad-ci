// MULTI-CHAIN TOKENS (UniWarpHub, contracts/src/crosschain/UniWarpHub.sol). Pure: no wagmi, unit-tested in
// scripts/multichain.test.mjs against the addresses the contract computes on mainnet forks.
//
// One token, one supply. It is launched on its HOME chain (curve or pool there, as today). Every other chain of its route
// gets a Hyperlane synthetic: moving to it locks the token on home (or burns it on another copy) and mints there; moving
// back burns the copy and releases on home. What exists off home is exactly what is locked on home. Each chain's router is
// deployed by anyone with ONE transaction on that chain, enrolls every other member, and renounces ownership in the same
// call: no admin, no upgrade, no fee switch. Security is Hyperlane's default validator set of each chain a message leaves.
import { encodeAbiParameters, getAddress, getContractAddress, keccak256, pad, type Address, type Hex } from "viem";

/** The platform owner (fee wallet): may manage any token's chains, and its routes count as the creator's. */
export const PLATFORM_OWNER = "0xa6274c9b22c127143b201294eddc51c344444444";

export type MemberKind = "evm" | "solana" | "starknet";
export type HubNet = "mainnet" | "testnet";

/** Hyperlane domain ids of the non-EVM chains (registry metadata.yaml, read 2026-10-28). */
export const SOLANA_DOMAIN = 1399811149;
export const STARKNET_DOMAIN = 358974494;
export const STARKNET_SEPOLIA_DOMAIN = 23448591;
/** HyperEVM: an EVM chain with Hyperlane that the hub does not serve (its list fixes the hub's address): it joins a route
 *  as an `ext` member deployed by UniWarpMember (contracts/src/crosschain/UniWarpMember.sol). Elysium hangs off it
 *  through Elysium's canonical bridge (lib/multichain/elysium.ts). */
export const HYPEREVM_DOMAIN = 999;
/** EVM chains that join a route through UniWarpMember (not hub-served). */
export const MEMBER_DOMAINS: readonly number[] = [HYPEREVM_DOMAIN];

export interface HubChain { domain: number; chainId: number; key: string; name: string; native: string; mailbox: string; explorer: string }

/** Hyperlane default ISM of each ORIGIN, as every destination checked sees it (registry multisigIsm.ts, 2026-10-28).
 *  A route is as safe as the weakest chain in it: m-of-n of these validators can sign a message out of that chain. */
export const ORIGIN_VALIDATORS: Record<number, { m: number; n: number }> = {
  1: { m: 6, n: 9 }, 10: { m: 3, n: 5 }, 56: { m: 4, n: 6 }, 137: { m: 2, n: 3 }, 143: { m: 2, n: 2 }, 4663: { m: 2, n: 2 },
  5042: { m: 2, n: 2 }, 8453: { m: 3, n: 5 }, 42161: { m: 3, n: 5 }, 43114: { m: 3, n: 4 },
  [SOLANA_DOMAIN]: { m: 3, n: 4 }, [STARKNET_DOMAIN]: { m: 2, n: 3 },
  [HYPEREVM_DOMAIN]: { m: 2, n: 3 }, // (Arc's default ISM for origin 999, read on chain 2026-11-03)
};

/** Origins whose messages Starknet's default ISM refuses ("Origin not found" from its routing ISM, read on chain
 *  2026-10-28 and again 2026-10-29 on mainnet and Sepolia). In a route every member can send to every other, so one of
 *  these next to Starknet would let a holder send into a lane nobody delivers (Hyperlane has no refund: the tokens would
 *  stay locked on the sending side). Lifting Arc/Robinhood needs a per-token ISM AND a relayer proven to deliver that
 *  lane: see MULTICHAIN_PLAN.md, "Starknet member", for why that is not done. */
// Arc lifted 2026-11-03: copies now use UniPad's ISM (STARKNET_WARP.mainnet.ism) and Hyperlane delivered Arc -> Starknet
// on mainnet. Robinhood stays until its own probe (--rh) delivers.
export const STARKNET_REFUSES_ORIGIN = new Set<number>([4663]);
export const STARKNET_REFUSES: Record<number, ReadonlySet<number>> = {
  [STARKNET_DOMAIN]: STARKNET_REFUSES_ORIGIN,
  [STARKNET_SEPOLIA_DOMAIN]: new Set<number>([5042002, 1399811151]), // Arc testnet, Solana devnet
};

/** A non-EVM member: its router is supplied (Solana program id / Starknet contract) with the gas its delivery needs. */
export interface ExtMember { domain: number; router: Hex; gas: bigint }

export interface RouteSpec {
  home: number;
  homeToken: Hex; // bytes32
  deployer: Address; // the only address that may turn the HOME chain on (the token's creator); part of the salt
  name: string;
  symbol: string;
  decimals: number;
  evm: number[]; // ascending
  ext: ExtMember[]; // ascending by domain
}

export interface TokenIdentity { home: number; token: string; name: string; symbol: string; decimals: number; deployer: string }

const SPEC_ABI = [{
  type: "tuple", components: [
    { name: "home", type: "uint32" }, { name: "homeToken", type: "bytes32" }, { name: "deployer", type: "address" }, { name: "name", type: "string" },
    { name: "symbol", type: "string" }, { name: "decimals", type: "uint8" }, { name: "evm", type: "uint32[]" },
    { name: "ext", type: "tuple[]", components: [{ name: "domain", type: "uint32" }, { name: "router", type: "bytes32" }, { name: "gas", type: "uint256" }] },
  ],
}] as const;

export const toBytes32 = (a: string): Hex => pad(a as Hex, { size: 32 }).toLowerCase() as Hex;
export const fromBytes32 = (b: Hex): Address => `0x${b.slice(26)}` as Address;

/** A spec the hub accepts (members sorted, duplicates dropped). Throws with a readable reason otherwise. */
export function buildSpec(t: TokenIdentity, evm: number[], ext: ExtMember[], served: readonly number[]): RouteSpec {
  const e = [...new Set(evm)].sort((a, b) => a - b);
  if (new Set(ext.map((m) => m.domain)).size !== ext.length) throw new Error("A chain is listed twice.");
  const x = [...ext].sort((a, b) => a.domain - b.domain);
  const problem = specProblem({ home: t.home, evm: e, ext: x.map((m) => m.domain) }, served);
  if (problem) throw new Error(problem);
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(t.token)) throw new Error("Not a token address.");
  // an EVM home token is an address: the hub refuses a homeToken with any of the top 96 bits set
  if (e.includes(t.home) && !/^0x[0-9a-fA-F]{1,40}$/.test(t.token.replace(/^0x0{24}/i, "0x"))) throw new Error("Not a token address.");
  if (!t.name || !t.symbol) throw new Error("The token needs a name and a symbol.");
  if (!/^0x[0-9a-fA-F]{40}$/.test(t.deployer) || /^0x0{40}$/.test(t.deployer)) throw new Error("The route needs its creator's address.");
  for (const m of x) {
    if (m.gas < 20_000n || m.gas > 2_000_000n) throw new Error("Delivery gas out of range.");
    if (!/^0x[0-9a-fA-F]{64}$/.test(m.router) || /^0x0{64}$/.test(m.router)) throw new Error("A chain's router is missing.");
  }
  return { home: t.home, homeToken: toBytes32(t.token), deployer: getAddress(t.deployer), name: t.name, symbol: t.symbol, decimals: t.decimals, evm: e, ext: x };
}

/** Why this set of chains cannot be one route (null = it can). Mirrors UniWarpHub.checkSpec plus the lanes that exist. */
export function specProblem(p: { home: number; evm: number[]; ext: number[] }, served: readonly number[]): string | null {
  const all = [...p.evm, ...p.ext];
  if (p.evm.length === 0) return "A route needs at least one EVM chain.";
  if (all.length < 2) return "Pick at least two chains.";
  if (all.length > 16) return "At most 16 chains in one route.";
  if (!all.includes(p.home)) return "The home chain must be one of the chains.";
  for (const d of p.evm) if (!served.includes(d)) return `Chain ${d} has no UniPad hub.`;
  for (const d of p.ext) if (served.includes(d)) return `Chain ${d} is an EVM member, not an external one.`;
  // a UniWarpMember salt covers every OTHER ext router, so two member-deployed chains would each name the other's
  // address: no spec can satisfy both (one deployMember always reverts, and Arc would lock what is sent there)
  if (p.ext.filter((d) => MEMBER_DOMAINS.includes(d)).length > 1) return "At most one HyperEVM-style member chain per route.";
  for (const sn of p.ext.filter((d) => STARKNET_REFUSES[d])) {
    const bad = [...p.evm, ...p.ext].filter((d) => STARKNET_REFUSES[sn].has(d));
    const names: Record<number, string> = { 5042: "Arc", 4663: "Robinhood Chain", 5042002: "Arc testnet", 1399811151: "Solana devnet" };
    if (bad.length) return `Starknet can't be in a route with ${bad.map((d) => names[d] ?? d).join(" or ")} yet: Starknet's Hyperlane security module doesn't accept messages from ${bad.length > 1 ? "them" : "it"}, so a transfer there would never arrive.`;
  }
  return null;
}

export function specSalt(spec: RouteSpec): Hex {
  return keccak256(encodeAbiParameters(SPEC_ABI, [{ ...spec, ext: spec.ext.map((m) => ({ ...m })) }]));
}

/** The router of `domain` (an EVM member) for this spec - the contract's routerAddress(), computed locally. */
export function hubRouterAddress(spec: RouteSpec, domain: number, mailbox: string, hub: Address, collateralCode: string, syntheticCode: string): Address {
  const isHome = domain === spec.home;
  const args = isHome
    ? encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }], [fromBytes32(spec.homeToken), 1n, 1n, mailbox as Address])
    : encodeAbiParameters([{ type: "uint8" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }], [spec.decimals, 1n, 1n, mailbox as Address]);
  const init = `${isHome ? collateralCode : syntheticCode}${args.slice(2)}` as Hex;
  return getContractAddress({ from: hub, salt: specSalt(spec), bytecode: init, opcode: "CREATE2" });
}

export function hubRouterAddresses(spec: RouteSpec, chains: readonly HubChain[], hub: Address, collateralCode: string, syntheticCode: string): Record<number, Address> {
  const out: Record<number, Address> = {};
  for (const d of spec.evm) {
    const c = chains.find((x) => x.domain === d);
    if (!c) throw new Error(`Chain ${d} has no UniPad hub.`);
    out[d] = hubRouterAddress(spec, d, c.mailbox, hub, collateralCode, syntheticCode);
  }
  return out;
}

/** Which of the routes recorded for a token to show. Anyone can record a route, so only these qualify:
 *  - its home is THIS token on THIS chain (a spec claiming another home skips the hub's metadata check on this chain);
 *  - its spec names the token creator as deployer (the hub lets only that address deploy the home router), or it has
 *    no supplied non-EVM router (every member is then a hub-computed, ownerless router; a supplied one could be an
 *    attacker's program able to release the home lock).
 *  The creator's wins; else the oldest that qualifies; else none. */
export function pickCanonical<T extends { spec: RouteSpec }>(found: T[], home: number, token: string, creator?: string | null): { route: T | null; byCreator: boolean } {
  const tok = toBytes32(token);
  const ours = found.filter((r) => r.spec.home === home && r.spec.homeToken.toLowerCase() === tok);
  const c = creator?.toLowerCase();
  const mine = c ? ours.find((r) => r.spec.deployer.toLowerCase() === c) : undefined;
  if (mine) return { route: mine, byCreator: true };
  // the platform owner may manage any token's chains ($UNIPAD's Starknet route is an /owner step): its route is trusted too
  const owners = ours.find((r) => r.spec.deployer.toLowerCase() === PLATFORM_OWNER);
  if (owners) return { route: owners, byCreator: true };
  return { route: ours.find((r) => r.spec.ext.length === 0) ?? null, byCreator: false };
}

/** The weakest validator set in the route: the one whose signers alone could forge a message (lowest m). */
export function weakestLink(spec: Pick<RouteSpec, "evm" | "ext">): { domain: number; m: number; n: number } | null {
  let worst: { domain: number; m: number; n: number } | null = null;
  for (const d of [...spec.evm, ...spec.ext.map((x) => x.domain)]) {
    const v = ORIGIN_VALIDATORS[d];
    if (!v) return { domain: d, m: 0, n: 0 }; // unknown = treat as the weakest, say so
    if (!worst || v.m < worst.m || (v.m === worst.m && v.n < worst.n)) worst = { domain: d, ...v };
  }
  return worst;
}

// ───────────────────────────── cost ─────────────────────────────

/** Gas of one deployRoute, measured on mainnet forks (UniWarpHubFork.t.sol, 2026-10-28) for a 4-member route: home
 *  (collateral) 5,183,969, remote (synthetic) 4,166,651, rounded up. Each further member adds one enroll + one
 *  destination-gas write (~50k). */
export const DEPLOY_GAS_HOME = 5_250_000n;
export const DEPLOY_GAS_REMOTE = 4_250_000n;
export const DEPLOY_GAS_PER_EXTRA_MEMBER = 50_000n;
/** Per-chain cap that matters: Arc refuses a transaction above 2^24 gas. */
export const ARC_TX_GAS_CAP = 16_777_216n;

export function deployGas(isHome: boolean, members: number): bigint {
  return (isHome ? DEPLOY_GAS_HOME : DEPLOY_GAS_REMOTE) + BigInt(Math.max(0, members - 4)) * DEPLOY_GAS_PER_EXTRA_MEMBER;
}

export interface MemberCost { domain: number; gas: bigint; nativeWei: bigint | null; usd: number | null }
/** Setup cost per chain: gas × gas price (wei), and USD when the native price is known. Moving later pays the
 *  origin's Hyperlane interchain gas per transfer (cents on most lanes), quoted live at send time. */
export function memberCost(domain: number, isHome: boolean, members: number, gasPriceWei: bigint | null, nativeUsd: number | null): MemberCost {
  const gas = deployGas(isHome, members);
  const nativeWei = gasPriceWei == null ? null : gas * gasPriceWei;
  const usd = nativeWei == null || nativeUsd == null ? null : (Number(nativeWei) / 1e18) * nativeUsd;
  return { domain, gas, nativeWei, usd };
}

/** The HyperEVM member's router for this spec (UniWarpMember.memberAddress, computed locally): Hyperlane's HypERC20
 *  CREATE2-deployed by `member` with the spec's member salt (the spec with this chain's own router entry zeroed). */
export function memberRouterAddress(spec: RouteSpec, domain: number, member: Address, mailbox: string, syntheticCode: string): Address {
  const zeroed = { ...spec, ext: spec.ext.map((m) => (m.domain === domain ? { ...m, router: `0x${"0".repeat(64)}` as Hex } : { ...m })) };
  const salt = keccak256(encodeAbiParameters([{ type: "bytes32" }, SPEC_ABI[0]], [keccak256(new TextEncoder().encode("unipad.warpmember.v1")), zeroed]));
  const args = encodeAbiParameters([{ type: "uint8" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }], [spec.decimals, 1n, 1n, mailbox as Address]);
  return getContractAddress({ from: member, salt, bytecode: `${syntheticCode}${args.slice(2)}` as Hex, opcode: "CREATE2" });
}
