"use client";
// MULTI-CHAIN TOKENS, wallet side (UniWarpHub + Hyperlane Warp). The pure math is lib/multichain/core.ts; this file reads
// the chains, turns a chain of a route on (one transaction there) and moves a holder's tokens between chains.
import { decodeEventLog, erc20Abi, maxUint256, pad, parseEventLogs, type Address, type Hex } from "viem";
import { getBytecode, getPublicClient, readContract, sendTransaction, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import {
  hubRouterAddresses, pickCanonical, specSalt, toBytes32, type HubChain, type HubNet, type RouteSpec,
} from "@/lib/multichain/core";
import {
  HUB_ABI, HUB_MAINNET, HUB_MAINNET_CHAINS, HUB_MAINNET_DEPLOY_DATA, HUB_TESTNET, HUB_TESTNET_CHAINS, HUB_TESTNET_DEPLOY_DATA, HUB_DEPLOYER,
} from "@/lib/generated/uniWarpHub";
import { UNIWARP_ROUTER_ABI, HYPERLANE_MAILBOX_ABI } from "@/lib/generated/uniWarp";

export interface Hub { net: HubNet; address: Address; chains: readonly HubChain[]; deployData: Hex }
export const HUBS: Record<HubNet, Hub> = {
  mainnet: { net: "mainnet", address: HUB_MAINNET, chains: HUB_MAINNET_CHAINS, deployData: HUB_MAINNET_DEPLOY_DATA },
  testnet: { net: "testnet", address: HUB_TESTNET, chains: HUB_TESTNET_CHAINS, deployData: HUB_TESTNET_DEPLOY_DATA },
};
/** The hub network a chain belongs to (null = no hub serves it). */
export function hubOf(chainId: number): Hub | null {
  for (const h of Object.values(HUBS)) if (h.chains.some((c) => c.chainId === chainId)) return h;
  return null;
}
export const hubChain = (chainId: number): HubChain | undefined => hubOf(chainId)?.chains.find((c) => c.chainId === chainId);
/** This build's wallet layer can talk to the chain (it is in NEXT_PUBLIC_CHAINS or a bridge/asset chain). */
export const walletKnows = (chainId: number) => wagmiConfig.chains.some((c) => c.id === chainId);

let codeP: Promise<typeof import("@/lib/generated/hyperlaneCode")> | null = null;
const code = () => (codeP ??= import("@/lib/generated/hyperlaneCode"));

export async function routeRouters(spec: RouteSpec, hub: Hub): Promise<Record<number, Address>> {
  const { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } = await code();
  return hubRouterAddresses(spec, hub.chains, hub.address, HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE);
}

const hasCode = (chainId: number, address: Address) =>
  walletKnows(chainId) ? getBytecode(wagmiConfig, { chainId, address }).then((c) => !!c && c !== "0x").catch(() => null) : Promise.resolve(null);

export interface MemberState {
  domain: number;
  hub: boolean | null; // the hub is deployed on this chain (null = unread / chain not in this build)
  router: Address;
  live: boolean | null; // this route's router is deployed here
  balance: bigint | null; // the viewer's balance on this chain
}
export interface RouteRead { members: MemberState[]; locked: bigint | null; maxWalletActive: boolean }

/** Every EVM member at once: hub + router code, the viewer's balance, and what is locked on home. */
export async function readRoute(spec: RouteSpec, hub: Hub, viewer?: Address): Promise<RouteRead> {
  const routers = await routeRouters(spec, hub);
  const homeToken = `0x${spec.homeToken.slice(26)}` as Address;
  const homeIsEvm = spec.evm.includes(spec.home);
  const members = await Promise.all(spec.evm.map(async (d): Promise<MemberState> => {
    const router = routers[d];
    const [hubLive, live] = await Promise.all([hasCode(d, hub.address), hasCode(d, router)]);
    const asset = d === spec.home ? homeToken : router;
    const balance = viewer && (d === spec.home || live) && walletKnows(d)
      ? await readContract(wagmiConfig, { chainId: d, address: asset, abi: erc20Abi, functionName: "balanceOf", args: [viewer] }).catch(() => null)
      : live === false ? 0n : null;
    return { domain: d, hub: hubLive, router, live, balance };
  }));
  const home = members.find((m) => m.domain === spec.home);
  const locked = homeIsEvm && home?.live && walletKnows(spec.home)
    ? await readContract(wagmiConfig, { chainId: spec.home, address: homeToken, abi: erc20Abi, functionName: "balanceOf", args: [home.router] }).catch(() => null)
    : home?.live === false ? 0n : null;
  // LaunchToken's max-wallet window caps what any non-exempt address may hold, the home router included.
  const maxWalletActive = homeIsEvm && walletKnows(spec.home)
    ? await readContract(wagmiConfig, { chainId: spec.home, address: homeToken, abi: [{ type: "function", name: "maxWalletActive", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] }] as const, functionName: "maxWalletActive" }).catch(() => false)
    : false;
  return { members, locked, maxWalletActive };
}

/** Turn `domain` of the route on: one deployRoute there (deploy + enroll every member + renounce). Anyone may. */
export async function deployMember(spec: RouteSpec, hub: Hub, domain: number, account: Address): Promise<Hex> {
  const { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } = await code();
  await ensureChain(domain);
  const hash = await writeContract(wagmiConfig, {
    chainId: domain, account, address: hub.address, abi: HUB_ABI, functionName: "deployRoute",
    args: [HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE, specArg(spec)],
  } as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: domain, hash });
  if (rc.status !== "success") throw new Error("Turning this chain on reverted.");
  return hash;
}

/** Owner / anyone: put the (ownerless) hub on `domain` through the deterministic deployer - same address everywhere. */
export async function deployHub(hub: Hub, domain: number, account: Address): Promise<Hex> {
  await ensureChain(domain);
  const hash = await sendTransaction(wagmiConfig, { chainId: domain, account, to: HUB_DEPLOYER, data: hub.deployData });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: domain, hash });
  if (rc.status !== "success") throw new Error("Hub deploy reverted.");
  return hash;
}

const specArg = (s: RouteSpec) => ({ ...s, ext: s.ext.map((m) => ({ ...m })) });

// ───────────────────────────── finding a token's route on chain ─────────────────────────────

export interface FoundRoute { spec: RouteSpec; salt: Hex; deployer: Address; router: Address; chainId: number }

/** Rebuild a route from what the hub on `chainId` recorded: the salt, the deploy block, and the spec in that block's
 *  RouteDeployed log (checked against the salt - a log that does not hash to it is ignored). */
async function routeBySalt(hub: Hub, chainId: number, salt: Hex): Promise<FoundRoute | null> {
  const [block, deployer, router] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: hub.address, abi: HUB_ABI, functionName: "deployedAt", args: [salt] }) as Promise<bigint>,
    readContract(wagmiConfig, { chainId, address: hub.address, abi: HUB_ABI, functionName: "deployerOf", args: [salt] }) as Promise<Address>,
    readContract(wagmiConfig, { chainId, address: hub.address, abi: HUB_ABI, functionName: "routerOfSalt", args: [salt] }) as Promise<Address>,
  ]);
  if (!block) return null;
  const pc = getPublicClient(wagmiConfig, { chainId });
  if (!pc) return null;
  const logs = await pc.getLogs({ address: hub.address, fromBlock: block, toBlock: block });
  for (const l of logs) {
    try {
      const ev = decodeEventLog({ abi: HUB_ABI, data: l.data, topics: l.topics });
      if (ev.eventName !== "RouteDeployed") continue;
      const a = ev.args as unknown as { salt: Hex; spec: { home: number; homeToken: Hex; deployer: Address; name: string; symbol: string; decimals: number; evm: readonly number[]; ext: readonly { domain: number; router: Hex; gas: bigint }[] } };
      const spec: RouteSpec = { ...a.spec, evm: [...a.spec.evm], ext: a.spec.ext.map((x) => ({ ...x })) };
      if (a.salt === salt && specSalt(spec) === salt) return { spec, salt, deployer, router, chainId };
    } catch {
      /* another event */
    }
  }
  return null;
}

/** Routes the hub on the token's home chain deployed for it: the creator's first, then the oldest others. Every
 *  salt's deployer is read (cheap), but specs (one log read each) only for the creator's and up to 8 others, so
 *  junk routes deployed by anyone cannot push the creator's out of view. */
export async function routesForHomeToken(chainId: number, token: Address, creator?: string | null): Promise<FoundRoute[]> {
  const hub = hubOf(chainId);
  if (!hub || !walletKnows(chainId) || !(await hasCode(chainId, hub.address))) return [];
  const salts = (await readContract(wagmiConfig, { chainId, address: hub.address, abi: HUB_ABI, functionName: "routesOf", args: [toBytes32(token)] }).catch(() => [])) as readonly Hex[];
  const scan = salts.slice(0, 256);
  const deployers = await Promise.all(scan.map((salt) =>
    (readContract(wagmiConfig, { chainId, address: hub.address, abi: HUB_ABI, functionName: "deployerOf", args: [salt] }) as Promise<Address>).catch(() => null)));
  const c = creator?.toLowerCase();
  const mine = scan.filter((_, i) => !!c && deployers[i]?.toLowerCase() === c);
  const rest = scan.filter((s) => !mine.includes(s)).slice(0, 8);
  const out = await Promise.all([...mine.slice(0, 4), ...rest].map((s) => routeBySalt(hub, chainId, s).catch(() => null)));
  return out.filter((r): r is FoundRoute => !!r);
}

/** The route a bridged copy belongs to, from its own chain. */
export async function routeForRouter(chainId: number, router: Address): Promise<FoundRoute | null> {
  const hub = hubOf(chainId);
  if (!hub || !walletKnows(chainId) || !(await hasCode(chainId, hub.address))) return null;
  const salt = (await readContract(wagmiConfig, { chainId, address: hub.address, abi: HUB_ABI, functionName: "saltOfRouter", args: [router] }).catch(() => null)) as Hex | null;
  if (!salt || /^0x0+$/.test(salt)) return null;
  return routeBySalt(hub, chainId, salt).catch(() => null);
}

/** The canonical route (lib/multichain/core.ts pickCanonical): the creator's; else the oldest one with no supplied
 *  (non-EVM) router - only hub-computed, ownerless members - whose home really is this token on this chain. */
export function canonicalRoute(found: FoundRoute[], home: number, token: string, creator?: string | null): { route: FoundRoute | null; byCreator: boolean } {
  return pickCanonical(found, home, token, creator);
}

// ───────────────────────────── moving ─────────────────────────────

export function quoteMove(from: number, to: number, router: Address): Promise<bigint> {
  return readContract(wagmiConfig, { chainId: from, address: router, abi: UNIWARP_ROUTER_ABI, functionName: "quoteGasPayment", args: [to] });
}

export interface MoveResult { hash: Hex; messageId: Hex | null }
/** Move `amount` from chain `from` to chain `to` for `recipient`. From home it locks (approve once), elsewhere it burns.
 *  Pays the quoted interchain gas plus 10% headroom. */
export async function moveTokens(p: { spec: RouteSpec; routers: Record<number, Address>; from: number; to: number; amount: bigint; account: Address; recipient: Hex; onStage?: (s: string) => void }): Promise<MoveResult> {
  const router = p.routers[p.from];
  if (!router) throw new Error("This chain is not part of the route.");
  if (p.to === p.from) throw new Error("Pick another chain.");
  // never approve or send into a router that does not exist (yet) on either end
  const [hereLive, thereLive] = await Promise.all([hasCode(p.from, router), p.routers[p.to] ? hasCode(p.to, p.routers[p.to]) : Promise.resolve(true)]);
  if (hereLive !== true) throw new Error("This chain is not turned on for the token yet.");
  if (thereLive === false) throw new Error("The destination chain is not turned on for the token yet.");
  await ensureChain(p.from);
  if (p.from === p.spec.home) {
    const token = `0x${p.spec.homeToken.slice(26)}` as Address;
    const allowance = await readContract(wagmiConfig, { chainId: p.from, address: token, abi: erc20Abi, functionName: "allowance", args: [p.account, router] });
    if (allowance < p.amount) {
      p.onStage?.("Approve in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId: p.from, account: p.account, address: token, abi: erc20Abi, functionName: "approve", args: [router, maxUint256] } as Parameters<typeof writeContract>[1]);
      await waitForTransactionReceipt(wagmiConfig, { chainId: p.from, hash: h });
    }
  }
  const fee = await quoteMove(p.from, p.to, router);
  p.onStage?.("Confirm in your wallet…");
  const hash = await writeContract(wagmiConfig, {
    chainId: p.from, account: p.account, address: router, abi: UNIWARP_ROUTER_ABI, functionName: "transferRemote",
    args: [p.to, p.recipient.length === 66 ? p.recipient : pad(p.recipient, { size: 32 }), p.amount], value: fee + fee / 10n,
  });
  p.onStage?.("Sending…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.from, hash });
  if (rc.status !== "success") throw new Error("The transfer reverted.");
  const ids = parseEventLogs({ abi: HYPERLANE_MAILBOX_ABI, logs: rc.logs, eventName: "DispatchId" });
  return { hash, messageId: (ids[0]?.args.messageId as Hex | undefined) ?? null };
}

export function deliveredOn(to: number, messageId: Hex): Promise<boolean> {
  const c = hubChain(to);
  if (!c) return Promise.resolve(false);
  return readContract(wagmiConfig, { chainId: to, address: c.mailbox as Address, abi: HYPERLANE_MAILBOX_ABI, functionName: "delivered", args: [messageId] });
}

/** Live gas price on a chain (for the setup cost estimate); null when the chain is not reachable. */
export async function gasPriceOn(chainId: number): Promise<bigint | null> {
  if (!walletKnows(chainId)) return null;
  const pc = getPublicClient(wagmiConfig, { chainId });
  // explicit empty params: the Arc proxy (/api/arc/rpc) refuses a request without a params array
  return pc ? Promise.resolve().then(() => pc.request({ method: "eth_gasPrice", params: [] } as never)).then((h) => BigInt(h as string)).catch(() => null) : null;
}

