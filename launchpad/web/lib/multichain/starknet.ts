// A STARKNET MEMBER of a multi-chain route (UniWarpHub `RouteSpec.ext`). Pure: no wallet, no fetch; unit-tested in
// scripts/multichain-starknet.test.mjs and run against the real mainnet classes on a starknet-devnet fork
// (scripts/multichain-starknet-fork.mjs).
//
// Each token gets its own contract of Hyperlane's Cairo synthetic (HypErc20), whose class is already declared on
// Starknet mainnet and Sepolia and shared by every Starknet synthetic in Hyperlane's registry (pinned below). The
// creator's Starknet account deploys it through the Universal Deployer in ONE multicall:
//   1. deploy (decimals, mailbox, supply 0, name, symbol, hook = the mailbox's protocol-fee hook, ISM 0 = the mailbox's
//      default, owner = the creator's account) with `unique` on, so only that account can ever deploy at this address;
//   2. enroll every EVM router of the route (the hub's CREATE2 addresses);
//   3. set the delivery gas per EVM chain;
//   4. renounce ownership: nobody (the creator included) can then upgrade it, enroll a router or change its ISM or hook.
// The address is known before the deploy, so it goes into the spec first; `checkStarknetMember` verifies all of the
// above from the chain, and no EVM router is turned on before it passes (an unchecked contract could mint copies with
// nothing locked behind them).
//
// No pool of its own: every chain trades against UniPad's oracle-anchored pool quoting the home price (owner's model,
// 2026-10-29; its Cairo version is coordinated with the keeper session).
import { hash } from "starknet";
import { encodeAbiParameters, keccak256, type Hex } from "viem";
import { STARKNET_REFUSES_ORIGIN, specProblem, type HubNet } from "./core";
import { byteArray, hexFelt, i129, u256, type SnCall } from "../starknet/encode";
import { mirrorStock } from "../mirrors";

// ───────────────────────────── the chain ─────────────────────────────

export interface StarknetWarpNet {
  net: HubNet;
  /** Hyperlane domain id (registry metadata.yaml). */
  domain: number;
  chainId: string;
  name: string;
  mailbox: string;
  /** The mailbox's default hook (the protocol fee hook), set on the copy explicitly: with hook 0 the copy's own
   *  `quote_gas_payment` reverts (the mailbox's quote_dispatch does not fall back to its default; measured on a fork). */
  hook: string;
  /** Hyperlane's Cairo HypErc20 (synthetic) class, declared on chain. */
  syntheticClass: string;
  /** OpenZeppelin Universal Deployer (Cairo 1). */
  udc: string;
  /** The token the mailbox charges per outgoing message (the protocol fee hook): STRK. */
  feeToken: string;
  ekubo: { core: string; positions: string; positionsNft: string; router: string };
  /** STRK, the pool's other side. */
  strk: string;
  explorer: string;
  /** Hyperlane's own relayer delivers INTO this chain today (explorer.hyperlane.xyz, read 2026-10-29). */
  relayed: boolean;
  /** The ISM new copies are built with; "0x0" = the mailbox's default (which refuses Arc and Robinhood). The UniPad ISM
   *  (scripts/multichain-starknet-ism-fork.mjs) goes here once scripts/multichain-starknet-arc-probe.mjs has shown
   *  Hyperlane's relayer delivering Arc -> Starknet, together with dropping 5042/4663 from STARKNET_REFUSES_ORIGIN. */
  ism: string;
}

export const STARKNET_WARP: Record<HubNet, StarknetWarpNet> = {
  mainnet: {
    net: "mainnet", domain: 358974494, chainId: "0x534e5f4d41494e", name: "Starknet",
    mailbox: "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8",
    hook: "0x03de4fa3b415b90bd11749f6c0e5fc610a02db2ff903182c446c965975988869",
    syntheticClass: "0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d",
    udc: "0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125",
    feeToken: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    ekubo: {
      core: "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b",
      positions: "0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067",
      positionsNft: "0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30",
      router: "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e",
    },
    strk: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    explorer: "https://voyager.online",
    // Base -> Starknet delivered in 26-35 s, Starknet -> Ethereum in 30 s (Sept-Oct 2026)
    relayed: true,
    // UniPad's ownerless Arc/Robinhood ISM (scripts/multichain-starknet-arc-probe.mjs): Arc -> Starknet DELIVERED on
    // mainnet 2026-11-03 in 31 s (Arc tx 0x3f159eb9…e0de, message 0x30169968…9f38); every other origin follows the
    // mailbox's current default ISM through it
    ism: "0x00e643f844fff55bb23ff3ddcf5843b9afaba151943ad52e70d682b5a1bab2fc",
  },
  testnet: {
    net: "testnet", domain: 23448591, chainId: "0x534e5f5345504f4c4941", name: "Starknet Sepolia",
    mailbox: "0x03c725cd6a4463e4a9258d29304bcca5e4f1bbccab078ffd69784f5193a6d792",
    hook: "0x06b8d2eb08b05b28798b4f3937ec2d3c0762e57abaa90e2bfdc1e16dc4aeec3a",
    syntheticClass: "0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d",
    udc: "0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125",
    feeToken: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    ekubo: {
      core: "0x0444a09d96389aa7148f1aada508e30b71299ffe650d9c97fdaae38cb9a23384",
      positions: "0x06a2aee84bb0ed5dded4384ddd0e40e9c1372b818668375ab8e3ec08807417e5",
      positionsNft: "0x04afc78d6fec3b122fc1f60276f074e557749df1a77a93416451be72c435120f",
      router: "0x0045f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763",
    },
    strk: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
    explorer: "https://sepolia.voyager.online",
    // Nothing from an EVM testnet has been delivered into Starknet Sepolia since April 2026: Base Sepolia (Aug) and
    // Sepolia (Jul) messages sit undelivered. And the Arbitrum/Base Sepolia IGPs have no gas oracle for it ("IGP: no gas
    // oracle for domain 23448591", 2026-10-29), so a move there can't even be sent.
    relayed: false,
    ism: "0x0",
  },
};

/** Origins Starknet's DEFAULT ISM refuses ("Origin not found", read 2026-10-28/29): a copy in a route with one of these
 *  needs UniPad's ISM (STARKNET_WARP.mainnet.ism). */
export const DEFAULT_ISM_REFUSES: ReadonlySet<number> = new Set([5042, 4663]);
export const isStarknetDomain = (d: number) => d === STARKNET_WARP.mainnet.domain || d === STARKNET_WARP.testnet.domain;
export const starknetNetOf = (d: number): StarknetWarpNet | null => Object.values(STARKNET_WARP).find((s) => s.domain === d) ?? null;

/** Destination gas the EVM routers pay Starknet's delivery with: what Hyperlane's own live Ethereum <-> Starknet route
 *  uses (pumpBTC.stk, `destinationGas(358974494)` = 64,000 on Ethereum, read 2026-10-29). */
export const GAS_TO_STARKNET = 64_000n;
/** Delivery gas the copy records per EVM chain (hook metadata only: Starknet's outgoing fee is a flat protocol fee). */
export const STARKNET_GAS_TO_HOME = 250_000n;
export const STARKNET_GAS_TO_REMOTE = 120_000n;
/** Mainnet's flat protocol fee per message out of Starknet (protocol fee hook `get_protocol_fee`, 2026-10-29). Read live
 *  at send time (`quote_gas_payment`); this is for estimates only. */
export const STARKNET_OUT_FEE_STRK = 10.178;

/** Gas of the copy's setup (STRK, for the picker's estimate): the multicall estimated on mainnet (starknet_estimateFee,
 *  2026-10-29) at 0.246 STRK (12.8M L2 gas), rounded up for headroom. */
export const STARKNET_SETUP_STRK = 0.3;

/** Why Starknet can't be in this route (null = it can). Mirrors what the chain accepts, plus what was rehearsed. */
export function starknetRouteProblem(net: HubNet, evm: readonly number[], ext: readonly number[] = []): string | null {
  const s = STARKNET_WARP[net];
  if (!s.relayed) return `Not on ${s.name} yet: Hyperlane's testnet relayer hasn't delivered anything into ${s.name} since April 2026, and the testnet gas paymasters can't pay for it.`;
  if (ext.some((d) => d !== s.domain)) return "Starknet and Solana can't be in the same route yet (that pair isn't rehearsed).";
  if (!evm.length) return "Starknet needs at least one EVM chain in the route.";
  return null;
}

/** Starknet is offered to creators only when NEXT_PUBLIC_MULTICHAIN_STARKNET=1 (off until trading on Starknet exists:
 *  the Cairo oracle pool). Routes that already include Starknet keep working and showing their card either way. */
export const STARKNET_ENABLED = process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET === "1";
/** Arc -> Starknet works on mainnet: UniPad's ISM is set (the default one refuses Arc) and Arc is no longer refused. Set
 *  both only after scripts/multichain-starknet-arc-probe.mjs delivered on mainnet. Moving only: no trading needed. */
export const starknetArcReady = (net: HubNet = "mainnet") =>
  STARKNET_WARP[net].relayed && BigInt(STARKNET_WARP[net].ism) !== 0n && !STARKNET_REFUSES_ORIGIN.has(5042);
export const STARKNET_OFF_REASON = "Soon: Starknet copies move today, but trading on Starknet isn't live yet.";

/** The full check the picker AND the token page run before planning Starknet: the lane (starknetRouteProblem), then what
 *  Starknet's security module accepts next to these EVM chains (specProblem). A non-null answer leaves Starknet out of
 *  the plan; it never sinks the other chains. */
export function starknetPlanProblem(net: HubNet, home: number, evm: readonly number[], ext: readonly number[], served: readonly number[]): string | null {
  const sn = STARKNET_WARP[net].domain;
  return starknetRouteProblem(net, evm, ext.includes(sn) ? ext : [...ext, sn]) ?? specProblem({ home, evm: [...evm], ext: [sn] }, served);
}

/** Pool sizes for the rollout without any Starknet entry: a Starknet copy has no pool of its own (every chain trades
 *  against UniPad's oracle-anchored pool), so no rollout step may wait on one. */
export const dropStarknetPools = (poolUsd: Record<number, number>): Record<number, number> =>
  Object.fromEntries(Object.entries(poolUsd).filter(([d]) => !isStarknetDomain(Number(d))));

// ───────────────────────────── the copy ─────────────────────────────

/** The route's EVM side, everything the copy's address may depend on (the spec itself can't: it holds the address). */
export interface CopyPlanInput {
  home: number;
  homeToken: string;
  deployer: string; // the EVM creator (the spec's deployer)
  name: string;
  symbol: string;
  decimals: number;
  evm: readonly number[];
}

const MASK250 = (1n << 250n) - 1n;
/** UDC salt: the token, its creator, the EVM chains of the route and a replan counter. A different set of EVM chains
 *  gets a different address, so an abandoned plan never blocks the next one. */
export function copySalt(p: CopyPlanInput, nonce = 0): string {
  const h = keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "uint32" }, { type: "bytes32" }, { type: "address" }, { type: "uint32[]" }, { type: "uint256" }],
    ["UniPad.mc.starknet.v1", p.home, pad32(p.homeToken), p.deployer as Hex, [...p.evm].sort((a, b) => a - b), BigInt(nonce)],
  ));
  return hexFelt(BigInt(h) & MASK250);
}

const pad32 = (a: string): Hex => `0x${BigInt(a).toString(16).padStart(64, "0")}` as Hex;
/** A Starknet address as the bytes32 router the EVM routers enroll. */
export const starknetRouter = (a: string): Hex => pad32(a).toLowerCase() as Hex;
export const normSn = (a: string) => "0x" + BigInt(a).toString(16).padStart(64, "0");

/** Owner rule 2026-12-09 for tokenized stocks on Starknet: the Starknet copy of a Uni stock is named "S-" + company and
 *  "S-" + ticker (Uni NVIDIA / UniNVDA on Arc -> S-NVIDIA / S-NVDA on Starknet; company and ticker are the mirror
 *  catalog's `name` and `symbol`, lib/mirrors.ts). Only the copy takes these: the Arc side and the route spec keep the
 *  Arc token's own name (the hub checks the home router's spec against it, `WrongMetadata`). Every other token's copy
 *  keeps home's name and symbol, exactly as before. A copy's name is fixed at construction and its address hashes the
 *  constructor, so planning (planCopy) and checking (checkStarknetMember) both go through this one function. */
export const STOCK_COPY_PREFIX = "S-";
const evmAddressOf = (a: string): string | null => {
  try {
    const v = BigInt(a); // an address or the spec's bytes32 form
    return v > 0n && v >> 160n === 0n ? `0x${v.toString(16).padStart(40, "0")}` : null;
  } catch { return null; }
};
export function starknetCopyMeta(t: { home: number; homeToken: string; name: string; symbol: string }): { name: string; symbol: string; stock: boolean } {
  const token = evmAddressOf(t.homeToken);
  const s = token ? mirrorStock(t.home, token) : null;
  if (!s) return { name: t.name, symbol: t.symbol, stock: false };
  return { name: `${STOCK_COPY_PREFIX}${s.name}`, symbol: `${STOCK_COPY_PREFIX}${s.symbol}`, stock: true };
}

/** Constructor calldata of the synthetic: (decimals, mailbox, total_supply 0, name, symbol, hook, ism, owner). */
export function copyCtor(net: HubNet, t: { name: string; symbol: string; decimals: number }, owner: string): string[] {
  if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 77) throw new Error("decimals out of range");
  const s = STARKNET_WARP[net];
  return [hexFelt(t.decimals), hexFelt(BigInt(s.mailbox)), ...u256(0n), ...byteArray(t.name), ...byteArray(t.symbol), hexFelt(BigInt(s.hook)), hexFelt(BigInt(s.ism)), hexFelt(BigInt(owner))];
}

/** Where the UDC puts it (`unique`: the deployer account is mixed into the salt, so nobody else can take the address). */
export function copyAddress(net: HubNet, account: string, salt: string, ctor: string[]): string {
  const s = STARKNET_WARP[net];
  return normSn(hash.calculateContractAddressFromHash(hash.computePedersenHash(hexFelt(BigInt(account)), salt), s.syntheticClass, ctor, s.udc));
}

/** `name` / `symbol`: what the copy is constructed with (starknetCopyMeta: S- names for a Uni stock, else home's). */
export interface CopyPlan { net: HubNet; account: string; salt: string; nonce: number; ctor: string[]; address: string; name: string; symbol: string }
export function planCopy(net: HubNet, p: CopyPlanInput, account: string, nonce = 0): CopyPlan {
  const salt = copySalt(p, nonce);
  const meta = starknetCopyMeta(p);
  const ctor = copyCtor(net, { name: meta.name, symbol: meta.symbol, decimals: p.decimals }, account);
  return { net, account: normSn(account), salt, nonce, ctor, address: copyAddress(net, account, salt, ctor), name: meta.name, symbol: meta.symbol };
}

/** The gas the copy records per EVM chain. */
export const gasToEvm = (home: number, d: number) => (d === home ? STARKNET_GAS_TO_HOME : STARKNET_GAS_TO_REMOTE);

/** The whole setup, ONE multicall: deploy, enroll the EVM routers, set their gas, renounce. If any call fails, nothing
 *  happens; a second send reverts at the deploy (the address is taken), never half-configures a copy. */
export function copySetupCalls(plan: CopyPlan, home: number, routers: Record<number, string>): SnCall[] {
  const s = STARKNET_WARP[plan.net];
  const domains = Object.keys(routers).map(Number).sort((a, b) => a - b);
  if (!domains.length) throw new Error("The route has no EVM router to enroll.");
  const addrs = domains.flatMap((d) => u256(BigInt(routers[d])));
  const gas = domains.flatMap((d) => [hexFelt(d), ...u256(gasToEvm(home, d))]);
  return [
    { contract_address: s.udc, entry_point: "deploy_contract", calldata: [hexFelt(BigInt(s.syntheticClass)), plan.salt, "0x1", hexFelt(plan.ctor.length), ...plan.ctor] },
    { contract_address: plan.address, entry_point: "enroll_remote_routers", calldata: [hexFelt(domains.length), ...domains.map(hexFelt), hexFelt(domains.length), ...addrs] },
    // set_destination_gas(Option<Array<GasRouterConfig>> = Some, Option<u32> = None, Option<u256> = None)
    { contract_address: plan.address, entry_point: "set_destination_gas", calldata: ["0x0", hexFelt(domains.length), ...gas, "0x1", "0x1"] },
    { contract_address: plan.address, entry_point: "renounce_ownership", calldata: [] },
  ];
}

// ───────────────────────────── the on-chain check ─────────────────────────────

/** What the chain says about the copy (null = could not read). */
export interface StarknetMemberRead {
  classHash: string | null;
  owner: string | null;
  ism: string | null;
  hook: string | null;
  mailbox: string | null;
  decimals: number | null;
  name: string | null;
  symbol: string | null;
  domains: number[] | null;
  routers: Record<number, string | null>;
  gas: Record<number, bigint | null>;
  totalSupply: bigint | null;
}

export interface StarknetExpect {
  net: HubNet;
  home: number;
  /** Home's token (address or the spec's bytes32). With it, a Uni stock's copy must carry the S- names
   *  (starknetCopyMeta); without it, or for any other token, the copy must carry `name` / `symbol` (home's). */
  homeToken?: string;
  name: string;
  symbol: string;
  decimals: number;
  routers: Record<number, string>;
  /** Copies that may exist now: 0 before home is live; home's lock minus the other chains' copies after (null = unread,
   *  which fails the check: no supply claim is made on a read that didn't happen). */
  maxSupply: bigint | null;
}

/** Every reason this copy is NOT the ownerless, fixed contract the route needs ([] = it is). */
export function checkStarknetMember(r: StarknetMemberRead | null, e: StarknetExpect): string[] {
  if (!r || r.classHash === null) return ["Not deployed on Starknet yet."];
  const s = STARKNET_WARP[e.net];
  const p: string[] = [];
  const eq = (a: string | null, b: string) => a !== null && BigInt(a) === BigInt(b);
  if (!eq(r.classHash, s.syntheticClass)) p.push("It is not Hyperlane's synthetic class.");
  if (!eq(r.owner, "0x0")) p.push(r.owner === null ? "Its owner could not be read." : "It still has an owner (it can be changed).");
  // the mailbox's default ISM (0x0), or UniPad's ownerless Arc/Robinhood ISM once it is set (s.ism); the default one
  // refuses Arc and Robinhood, so a copy in a route with either of them must use UniPad's
  const ownIsm = BigInt(s.ism) !== 0n && eq(r.ism, s.ism);
  if (!eq(r.ism, "0x0") && !ownIsm) p.push("It uses its own security module instead of the mailbox's default.");
  else if (!ownIsm && Object.keys(e.routers).some((d) => DEFAULT_ISM_REFUSES.has(Number(d)))) p.push("Its security module refuses messages from Arc and Robinhood.");
  if (!eq(r.hook, s.hook)) p.push("It uses another hook than the mailbox's protocol-fee hook.");
  if (!eq(r.mailbox, s.mailbox)) p.push("It talks to another mailbox.");
  if (r.decimals !== e.decimals) p.push("Its decimals differ from home's.");
  const named = e.homeToken ? starknetCopyMeta({ home: e.home, homeToken: e.homeToken, name: e.name, symbol: e.symbol }) : { name: e.name, symbol: e.symbol, stock: false };
  if (r.name !== named.name || r.symbol !== named.symbol) p.push(named.stock ? `Its name or symbol isn't the Starknet stock name (${named.name} / ${named.symbol}).` : "Its name or symbol differs from home's.");
  const want = Object.keys(e.routers).map(Number).sort((a, b) => a - b);
  const got = r.domains ? [...r.domains].sort((a, b) => a - b) : null;
  if (!got || got.join(",") !== want.join(",")) p.push("It is connected to other chains than the route's.");
  for (const d of want) {
    if (!eq(r.routers[d] ?? null, e.routers[d])) p.push(`Chain ${d}: not the route's router.`);
    if (r.gas[d] !== gasToEvm(e.home, d)) p.push(`Chain ${d}: delivery gas differs.`);
  }
  if (r.totalSupply === null || e.maxSupply === null) p.push("Its supply could not be verified.");
  else if (r.totalSupply > e.maxSupply) p.push("More copies exist than are locked on home.");
  return p;
}

// ───────────────────────────── moving ─────────────────────────────

/** Out of Starknet, ONE multicall: approve the fee (STRK) to the copy, then transfer_remote. The copy pulls `fee` and
 *  pays the mailbox's protocol fee hook with it. `fee` MUST be a fresh `quote_gas_payment(destination)`, never padded:
 *  Hyperlane's router pulls the whole `value` but the mailbox takes only the quote, and the rest stays in the ownerless
 *  copy for good (reproduced on a fork). */
export function moveOutCalls(net: HubNet, copy: string, to: number, recipient: Hex, amount: bigint, fee: bigint): SnCall[] {
  if (amount <= 0n) throw new Error("Nothing to move.");
  const s = STARKNET_WARP[net];
  return [
    { contract_address: s.feeToken, entry_point: "approve", calldata: [hexFelt(BigInt(copy)), ...u256(fee)] },
    // transfer_remote(destination, recipient u256, amount u256, value u256, hook_metadata: None, hook: None)
    { contract_address: copy, entry_point: "transfer_remote", calldata: [hexFelt(to), ...u256(BigInt(recipient)), ...u256(amount), ...u256(fee), "0x1", "0x1"] },
  ];
}
