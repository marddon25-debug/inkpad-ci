"use client";
// CROSS-CHAIN UNIPAD TOKENS (Hyperlane Warp Routes via UniWarpFactory). An Arc launch stays locked on Arc; Robinhood
// Chain and BNB Chain each get a 1:1 synthetic that is minted on arrival and burned on departure, so the total across
// the three never changes. Every route address is a pure function of (factory, token identity, chain mailbox), so it
// is computed here locally - no call to find it - and each chain's router is turned on with ONE transaction there.
import { erc20Abi, maxUint256, pad, parseEventLogs, type Address, type Hex } from "viem";
import { warpRouterAddresses } from "@/lib/uniWarpCore";
import { getBytecode, readContract, sendTransaction, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import {
  UNIWARP_CHAINS, UNIWARP_HOME, UNIWARP_FACTORY, UNIWARP_DEPLOYER, UNIWARP_FACTORY_DEPLOY_DATA, UNIWARP_FACTORY_ABI,
  UNIWARP_ROUTER_ABI, HYPERLANE_MAILBOX_ABI,
} from "@/lib/generated/uniWarp";

export type WarpChain = (typeof UNIWARP_CHAINS)[number];
export const WARP_CHAINS: readonly WarpChain[] = UNIWARP_CHAINS;
export const warpChain = (id: number) => WARP_CHAINS.find((c) => c.chainId === id)!;
export interface TokenMeta { address: Address; name: string; symbol: string; decimals: number }

let codeP: Promise<typeof import("@/lib/generated/hyperlaneCode")> | null = null;
const code = () => (codeP ??= import("@/lib/generated/hyperlaneCode"));

/** Every chain's router address for this token (deployed or not). */
export async function routeAddresses(t: TokenMeta): Promise<Record<number, Address>> {
  const { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } = await code();
  return warpRouterAddresses(t, WARP_CHAINS, UNIWARP_HOME, UNIWARP_FACTORY, HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE);
}

const hasCode = (chainId: number, address: Address) =>
  getBytecode(wagmiConfig, { chainId, address }).then((c) => !!c && c !== "0x").catch(() => null);

export interface ChainState {
  chainId: number;
  factory: boolean | null; // the factory is deployed on this chain (null = unread)
  router: Address;
  live: boolean | null; // this token's route is turned on here
  balance: bigint | null; // the viewer's balance of the token on this chain
}
export interface RouteState { chains: ChainState[]; locked: bigint | null; maxWalletActive: boolean }

/** The route on every chain, plus the viewer's balances and what is locked on Arc. All chains read at once. */
export async function readRoute(t: TokenMeta, viewer?: Address): Promise<RouteState> {
  const addrs = await routeAddresses(t);
  const chains = await Promise.all(WARP_CHAINS.map(async (c): Promise<ChainState> => {
    const router = addrs[c.chainId];
    const [factory, live] = await Promise.all([hasCode(c.chainId, UNIWARP_FACTORY), hasCode(c.chainId, router)]);
    const asset = c.domain === UNIWARP_HOME ? t.address : router;
    const balance = viewer && (c.domain === UNIWARP_HOME || live)
      ? await readContract(wagmiConfig, { chainId: c.chainId, address: asset, abi: erc20Abi, functionName: "balanceOf", args: [viewer] }).catch(() => null)
      : live === false ? 0n : null;
    return { chainId: c.chainId, factory, router, live, balance };
  }));
  const home = chains.find((c) => c.chainId === UNIWARP_HOME)!;
  const locked = home.live
    ? await readContract(wagmiConfig, { chainId: UNIWARP_HOME, address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [home.router] }).catch(() => null)
    : 0n;
  // LaunchToken's max-wallet window caps what any non-exempt address may hold, the Arc router included.
  const maxWalletActive = await readContract(wagmiConfig, { chainId: UNIWARP_HOME, address: t.address, abi: [{ type: "function", name: "maxWalletActive", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] }] as const, functionName: "maxWalletActive" }).catch(() => false);
  return { chains, locked, maxWalletActive };
}

/** Turn the route on for `chainId` (one transaction there). Anyone may; the route has no owner afterwards. */
export async function enableRoute(t: TokenMeta, chainId: number, account: Address): Promise<Hex> {
  const { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } = await code();
  await ensureChain(chainId);
  const hash = await writeContract(wagmiConfig, {
    chainId, account, address: UNIWARP_FACTORY, abi: UNIWARP_FACTORY_ABI, functionName: "deployRoute",
    args: [HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE, t.address, t.name, t.symbol, t.decimals],
  });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error("Turning on the route reverted.");
  return hash;
}

/** Owner: deploy the (ownerless) factory on `chainId` through the deterministic deployer - same address everywhere. */
export async function deployFactory(chainId: number, account: Address): Promise<Hex> {
  await ensureChain(chainId);
  const hash = await sendTransaction(wagmiConfig, { chainId, account, to: UNIWARP_DEPLOYER, data: UNIWARP_FACTORY_DEPLOY_DATA });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error("Factory deploy reverted.");
  return hash;
}

/** The interchain gas the origin's Hyperlane hook charges (native coin of the origin). */
export function quoteBridge(from: number, to: number, router: Address): Promise<bigint> {
  return readContract(wagmiConfig, { chainId: from, address: router, abi: UNIWARP_ROUTER_ABI, functionName: "quoteGasPayment", args: [warpChain(to).domain] });
}

export interface BridgeResult { hash: Hex; messageId: Hex | null }
/** Move `amount` of the token from `from` to `to` for `recipient`. From Arc it locks (approve once), elsewhere it
 *  burns. Pays the quoted interchain gas plus 10% headroom (the hook refunds nothing it does not need to charge). */
export async function bridge(p: { from: number; to: number; amount: bigint; account: Address; recipient: Address; routers: Record<number, Address>; token: Address; onStage?: (s: string) => void }): Promise<BridgeResult> {
  const router = p.routers[p.from];
  await ensureChain(p.from);
  if (p.from === UNIWARP_HOME) {
    const allowance = await readContract(wagmiConfig, { chainId: p.from, address: p.token, abi: erc20Abi, functionName: "allowance", args: [p.account, router] });
    if (allowance < p.amount) {
      p.onStage?.("Approve in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId: p.from, account: p.account, address: p.token, abi: erc20Abi, functionName: "approve", args: [router, maxUint256] } as Parameters<typeof writeContract>[1]);
      await waitForTransactionReceipt(wagmiConfig, { chainId: p.from, hash: h });
    }
  }
  const fee = await quoteBridge(p.from, p.to, router);
  p.onStage?.("Confirm in your wallet…");
  const hash = await writeContract(wagmiConfig, {
    chainId: p.from, account: p.account, address: router, abi: UNIWARP_ROUTER_ABI, functionName: "transferRemote",
    args: [warpChain(p.to).domain, pad(p.recipient, { size: 32 }), p.amount], value: fee + fee / 10n,
  });
  p.onStage?.("Sending…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.from, hash });
  if (rc.status !== "success") throw new Error("The transfer reverted.");
  const ids = parseEventLogs({ abi: HYPERLANE_MAILBOX_ABI, logs: rc.logs, eventName: "DispatchId" });
  return { hash, messageId: (ids[0]?.args.messageId as Hex | undefined) ?? null };
}

/** Has the destination Mailbox processed this message? */
export function delivered(to: number, messageId: Hex): Promise<boolean> {
  return readContract(wagmiConfig, { chainId: to, address: warpChain(to).mailbox, abi: HYPERLANE_MAILBOX_ABI, functionName: "delivered", args: [messageId] });
}

/** Resolve once delivered (polled every 2 s), or reject after `ms`. */
export async function waitDelivered(to: number, messageId: Hex, ms = 30 * 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await delivered(to, messageId).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error("Not delivered yet - it will still arrive; check the Hyperlane explorer.");
}

export const hyperlaneExplorer = (messageId: Hex) => `https://explorer.hyperlane.xyz/message/${messageId}`;
