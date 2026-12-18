// Chain reads + wallet writes for the UniPad LayerZero route (lib/multichain/lz.ts holds the pure rules).
// Reads go through the app's wagmi transports when the chain is configured there, else LayerZero-table public RPCs.
import { createPublicClient, decodeEventLog, erc20Abi, http, maxUint256, pad, parseEventLogs, type Address, type Hex, type PublicClient } from "viem";
import { getPublicClient, readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { canonicalRoute, hubOf, routesForHomeToken, walletKnows } from "@/lib/client/multichain";
import { HUB_ABI } from "@/lib/generated/uniWarpHub";
import { LZ_ENDPOINT_ABI, LZ_FACTORY_ABI, LZ_OFT_ABI } from "./lzAbi";
import { HYPEREVM_CHAIN_ID, LZ_RPC, lzChainById, lzChainByEid } from "./lzChains";
import { LZ_FACTORY_ADDRESS, PLATFORM_OWNER_LZ, decodePacket, lzEnabled, eidOf, isNative, lzRouteAddress, lzSalt, lzStatus, lzTokenOn, NO_EXTRA_OPTIONS, pickCanonicalLz, specArg, type LzFoundRoute, type LzMoveStatus, type LzPacket, type LzSpec } from "./lz";

const fallback: Record<number, PublicClient> = {};
export function lzClient(chainId: number): PublicClient {
  if (walletKnows(chainId)) {
    const pc = getPublicClient(wagmiConfig, { chainId });
    if (pc) return pc as PublicClient;
  }
  const url = LZ_RPC[chainId];
  if (!url) throw new Error(`No RPC for chain ${chainId}.`);
  return (fallback[chainId] ??= createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 2 }) }));
}

/** Always the LayerZero-table public RPC (HyperEVM's eth_usingBigBlocks / eth_bigBlockGasPrice are not on every proxy). */
function lzRpcClient(chainId: number): PublicClient {
  const url = LZ_RPC[chainId];
  if (!url) throw new Error(`No RPC for chain ${chainId}.`);
  return (fallback[chainId] ??= createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 2 }) }));
}

/** true / false from the chain; null = could not read (never treated as "no"). */
export async function hasCodeLz(chainId: number, a: Address): Promise<boolean | null> {
  return lzClient(chainId).getCode({ address: a }).then((c) => !!c && c !== "0x").catch(() => null);
}

export const lzFactoryLive = (chainId: number) => hasCodeLz(chainId, LZ_FACTORY_ADDRESS);

/** The routes `creators` recorded on `chainId` for `key` (home token, or the OFT itself for a native launch), read from
 *  the factory's PER-CREATOR list (strangers' routes, recorded under their own names, cannot crowd these out), each
 *  rebuilt from its RouteCreated log and checked against its salt. Throws when any of them cannot be read: a route that
 *  exists but did not load is "unknown", never "none". */
export async function lzRoutesFor(chainId: number, key: Address, creators: readonly string[]): Promise<LzFoundRoute[]> {
  const pc = lzClient(chainId);
  const out: LzFoundRoute[] = [];
  for (const c of [...new Set(creators.map((x) => x.toLowerCase()))]) {
    const salts = (await pc.readContract({ address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "routesBy", args: [key, c as Address] })) as readonly Hex[];
    for (const salt of salts) {
      const block = (await pc.readContract({ address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "createdAt", args: [salt] })) as bigint;
      const logs = await pc.getLogs({ address: LZ_FACTORY_ADDRESS, fromBlock: block, toBlock: block });
      let hit: LzFoundRoute | null = null;
      for (const l of logs) {
        try {
          const ev = decodeEventLog({ abi: LZ_FACTORY_ABI, data: l.data, topics: l.topics });
          if (ev.eventName !== "RouteCreated" || ev.args.salt !== salt) continue;
          const s = ev.args.spec;
          const spec: LzSpec = { homeChainId: Number(s.homeChainId), homeToken: s.homeToken, creator: s.creator, name: s.name, symbol: s.symbol, supply: s.supply, chains: s.chains.map(Number), limit: s.limit, window: Number(s.window) };
          if (lzSalt(spec) === salt) hit = { spec, salt, oapp: ev.args.oapp, chainId };
        } catch { /* another event */ }
      }
      if (!hit) throw new Error(`Route ${salt} could not be read.`);
      out.push(hit);
    }
  }
  return out;
}

/** The token's canonical LayerZero route as read on its home chain: route, none (null), or unknown (undefined). */
export async function lzCanonical(homeChainId: number, token: Address, creator?: string | null): Promise<LzFoundRoute | null | undefined> {
  if (!lzChainById(homeChainId)) return null;
  const live = await lzFactoryLive(homeChainId);
  if (live === null) return undefined;
  if (!live) return null;
  const who = [PLATFORM_OWNER_LZ, ...(creator ? [creator] : [])];
  try { return pickCanonicalLz(await lzRoutesFor(homeChainId, token, who), homeChainId, token, creator); } catch { return undefined; }
}

/** Does the token have a canonical Hyperlane (UniWarpHub) route? true / false from the chain, null = could not tell
 *  (every failed read is null, never "no": the shared hub loader swallows errors, so it is only trusted when it loaded
 *  as many routes as it could have). */
export async function hyperlaneTaken(homeChainId: number, token: Address, creator?: string | null): Promise<boolean | null> {
  const hub = hubOf(homeChainId);
  if (!hub) return false; // no Hyperlane hub serves this chain
  if (!walletKnows(homeChainId)) return null;
  const code = await hasCodeLz(homeChainId, hub.address);
  if (code !== true) return code === false ? false : null;
  let salts: readonly Hex[];
  try { salts = (await lzClient(homeChainId).readContract({ address: hub.address, abi: HUB_ABI, functionName: "routesOf", args: [pad(token, { size: 32 })] })) as readonly Hex[]; } catch { return null; }
  if (!salts.length) return false;
  try {
    const found = await routesForHomeToken(homeChainId, token, creator);
    if (canonicalRoute(found, homeChainId, token, creator).route) return true;
    return found.length < Math.min(salts.length, 12) ? null : false;
  } catch { return null; }
}

export interface LzMemberState { chainId: number; live: boolean | null; token: Address; supply: bigint | null; mine: bigint | null; outRoom: Record<number, bigint | null> }
export interface LzRouteState { members: LzMemberState[]; locked: bigint | null }

/** Each chain of the route: does its side exist, its OFT supply (remotes) and the viewer's balance; the lock at home. */
export async function lzRouteState(spec: LzSpec, viewer?: Address): Promise<LzRouteState> {
  let locked: bigint | null = null;
  const members = await Promise.all(spec.chains.map(async (chainId): Promise<LzMemberState> => {
    const oapp = lzRouteAddress(spec, chainId);
    const token = lzTokenOn(spec, chainId);
    const pc = lzClient(chainId);
    const live = await hasCodeLz(chainId, oapp);
    const home = chainId === spec.homeChainId;
    const supply = live && !(home && !isNative(spec)) ? await pc.readContract({ address: oapp, abi: LZ_OFT_ABI, functionName: "totalSupply" }).catch(() => null) : null;
    if (home && !isNative(spec) && live) locked = await pc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [oapp] }).catch(() => null);
    const mine = viewer && (live || home) ? await pc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [viewer] }).catch(() => null) : null;
    const outRoom: Record<number, bigint | null> = {};
    if (live) {
      for (const d of spec.chains) {
        if (d === chainId) continue;
        outRoom[d] = await pc.readContract({ address: oapp, abi: LZ_OFT_ABI, functionName: "outboundAvailable", args: [eidOf(d)] }).catch(() => null);
      }
    }
    return { chainId, live, token, supply, mine, outRoom };
  }));
  return { members, locked };
}

const sendParam = (to: number, recipient: Address, amount: bigint, minAmount: bigint) => ({
  dstEid: eidOf(to), to: pad(recipient, { size: 32 }), amountLD: amount, minAmountLD: minAmount, extraOptions: NO_EXTRA_OPTIONS, composeMsg: "0x" as Hex, oftCmd: "0x" as Hex,
});

/** The LayerZero fee of a move, in the source chain's native coin (wei), read from the route before anything is signed. */
export async function lzQuote(spec: LzSpec, from: number, to: number, amount: bigint, recipient: Address): Promise<bigint> {
  const f = await lzClient(from).readContract({ address: lzRouteAddress(spec, from), abi: LZ_OFT_ABI, functionName: "quoteSend", args: [sendParam(to, recipient, amount, 0n), false] });
  return f.nativeFee;
}

export interface LzSent { hash: Hex; packet: LzPacket | null; at: number }

/** Send `amount` (already rounded to 6 decimals) from `from` to `to`. From an adapter home it approves the lock once.
 *  `minAmount` protects against a transfer tax eating more than the sender allows. Pays exactly the fresh quote. */
export async function lzSend(p: { spec: LzSpec; from: number; to: number; amount: bigint; minAmount: bigint; account: Address; recipient: Address; onStage?: (s: string) => void }): Promise<LzSent> {
  const oapp = lzRouteAddress(p.spec, p.from);
  const [here, there] = await Promise.all([hasCodeLz(p.from, oapp), hasCodeLz(p.to, lzRouteAddress(p.spec, p.to))]);
  if (here !== true) throw new Error("This chain is not turned on for the token yet.");
  if (there !== true) throw new Error("The destination chain is not turned on for the token yet.");
  await ensureChain(p.from);
  if (p.from === p.spec.homeChainId && !isNative(p.spec)) {
    const allowance = await readContract(wagmiConfig, { chainId: p.from, address: p.spec.homeToken, abi: erc20Abi, functionName: "allowance", args: [p.account, oapp] });
    if (allowance < p.amount) {
      p.onStage?.("Approve in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId: p.from, account: p.account, address: p.spec.homeToken, abi: erc20Abi, functionName: "approve", args: [oapp, maxUint256] } as Parameters<typeof writeContract>[1]);
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.from, hash: h });
      if (rc.status !== "success") throw new Error("The approval reverted.");
    }
  }
  const sp = sendParam(p.to, p.recipient, p.amount, p.minAmount);
  const fee = await lzClient(p.from).readContract({ address: oapp, abi: LZ_OFT_ABI, functionName: "quoteSend", args: [sp, false] });
  p.onStage?.("Confirm in your wallet…");
  const hash = await writeContract(wagmiConfig, {
    chainId: p.from, account: p.account, address: oapp, abi: LZ_OFT_ABI, functionName: "send", args: [sp, fee, p.account], value: fee.nativeFee,
  } as unknown as Parameters<typeof writeContract>[1]);
  p.onStage?.("Sending…");
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.from, hash });
  if (rc.status !== "success") throw new Error("The transfer reverted.");
  const ev = parseEventLogs({ abi: LZ_ENDPOINT_ABI, logs: rc.logs, eventName: "PacketSent" });
  return { hash, packet: ev[0] ? decodePacket(ev[0].args.encodedPayload) : null, at: Date.now() };
}

/** Where a sent message is, read on the DESTINATION endpoint. Only "landed" means the tokens are there. */
export async function lzMoveStatus(packet: LzPacket, sentAt: number): Promise<LzMoveStatus | null> {
  const dst = lzChainByEid(packet.dstEid);
  if (!dst) return null;
  const receiver = `0x${packet.receiver.slice(26)}` as Address;
  const pc = lzClient(dst.chainId);
  try {
    const [lazy, hash] = await Promise.all([
      pc.readContract({ address: dst.endpoint, abi: LZ_ENDPOINT_ABI, functionName: "lazyInboundNonce", args: [receiver, packet.srcEid, packet.sender] }),
      pc.readContract({ address: dst.endpoint, abi: LZ_ENDPOINT_ABI, functionName: "inboundPayloadHash", args: [receiver, packet.srcEid, packet.sender, packet.nonce] }),
    ]);
    return lzStatus(BigInt(lazy), hash, packet.nonce, (Date.now() - sentAt) / 1000);
  } catch { return null; }
}

/** Create this chain's side of the route (the creator on home; anyone elsewhere). Simulated first so a bad spec never
 *  costs gas. */
export async function lzCreate(spec: LzSpec, chainId: number, account: Address): Promise<Address> {
  const big = chainId === HYPEREVM_CHAIN_ID ? await hyperBigBlockFees(account) : null;
  await ensureChain(chainId);
  const pc = lzClient(chainId);
  // explicit gas: a create is 3.4-3.7M, above HyperEVM's small-block cap, so never let an RPC default cap the simulation
  await pc.simulateContract({ account, address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "create", args: [specArg(spec)], gas: LZ_CREATE_GAS_CAP });
  const hash = await writeContract(wagmiConfig, {
    chainId, account, address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "create", args: [specArg(spec)], gas: LZ_CREATE_GAS_CAP, ...(big ?? {}),
  } as unknown as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, timeout: big ? 300_000 : undefined });
  if (rc.status !== "success") throw new Error("Creating the route reverted.");
  return lzRouteAddress(spec, chainId);
}

/** Gas limit sent with a create. Measured on forks: 3-chain route 3.39M home / 3.65M remote; 6-chain route 4.69M home /
 *  4.89M remote (review 2026-12-05). Unused gas is not charged. */
export const LZ_CREATE_GAS_CAP = 6_000_000n;

/** HyperEVM: does this account's traffic go to big blocks (needed above 3M gas)? null = unread. */
export async function hyperUsesBigBlocks(account: Address): Promise<boolean | null> {
  return lzRpcClient(HYPEREVM_CHAIN_ID).request({ method: "eth_usingBigBlocks", params: [account] } as never).then((v) => v === true).catch(() => null);
}

/** Fee fields for a HyperEVM big-block transaction (2x the big-block base price as the cap). Throws, in plain words, when
 *  the account is not on big blocks: the transaction could never fit a small block. */
export async function hyperBigBlockFees(account: Address): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  const on = await hyperUsesBigBlocks(account);
  if (on === null) throw new Error("Could not read whether your HyperEVM account uses big blocks. Try again.");
  if (!on) throw new Error("HyperEVM needs big blocks for this (it is more gas than a small block holds). Switch your account to big blocks first (Hyperliquid's evmUserModify action, usingBigBlocks: true), then try again.");
  const p = await lzRpcClient(HYPEREVM_CHAIN_ID).request({ method: "eth_bigBlockGasPrice", params: [] } as never).then((h) => BigInt(h as string));
  return { maxFeePerGas: p * 2n, maxPriorityFeePerGas: 0n };
}

/** Gas price on a chain (null = unreadable). */
export const lzGasPrice = (chainId: number, bigBlock = false): Promise<bigint | null> =>
  (bigBlock ? lzRpcClient(chainId) : lzClient(chainId)).request({ method: bigBlock ? "eth_bigBlockGasPrice" : "eth_gasPrice", params: [] } as never).then((h) => BigInt(h as string)).catch(() => null);

/** USD per whole gas coin: Arc pays gas in USDC ($1); the others from this site's price endpoint (null = unknown). */
export async function lzNativeUsd(chainId: number): Promise<number | null> {
  const c = lzChainById(chainId);
  if (!c) return null;
  if (c.native === "USDC") return 1;
  const sym = c.native === "ETH" ? "WETH" : c.native === "BNB" ? "WBNB" : c.native;
  const { withBase } = await import("@/lib/basePath");
  const r = await fetch(withBase(`/api/dev/price?symbol=${sym}`)).then((x) => x.json()).catch(() => null);
  const v = Number(r?.usd);
  return v > 0 ? v : null;
}

/** For the Hyperlane panel: true when this token has a canonical LayerZero route (so Hyperlane must not be offered),
 *  false when it has none (or LayerZero is off), null when unread. */
export async function lzTaken(homeChainId: number, token: string, creator?: string | null): Promise<boolean | null> {
  if (!lzEnabled()) return false;
  const r = await lzCanonical(homeChainId, token as Address, creator);
  return r === undefined ? null : !!r;
}

/** The destination side of a move: how much its inbound bucket can take now, and its cap settings (null = unread). */
export async function lzInboundRoom(packet: LzPacket): Promise<{ available: bigint; rateLimit: bigint; window: number } | null> {
  const dst = lzChainByEid(packet.dstEid);
  if (!dst) return null;
  const receiver = `0x${packet.receiver.slice(26)}` as Address;
  const pc = lzClient(dst.chainId);
  try {
    const [available, rateLimit, window] = await Promise.all([
      pc.readContract({ address: receiver, abi: LZ_OFT_ABI, functionName: "inboundAvailable", args: [packet.srcEid] }),
      pc.readContract({ address: receiver, abi: LZ_OFT_ABI, functionName: "RATE_LIMIT" }),
      pc.readContract({ address: receiver, abi: LZ_OFT_ABI, functionName: "RATE_WINDOW" }),
    ]);
    return { available, rateLimit, window: Number(window) };
  } catch { return null; }
}

/** Retry delivery of a verified message that did not execute (e.g. stopped by the inbound rate limit): EndpointV2.lzReceive
 *  is permissionless, so any wallet can execute the stored payload on the destination once the bucket has room. */
export async function lzRetry(packet: LzPacket, account: Address): Promise<Hex> {
  const dst = lzChainByEid(packet.dstEid);
  if (!dst) throw new Error("Unknown destination.");
  const receiver = `0x${packet.receiver.slice(26)}` as Address;
  await ensureChain(dst.chainId);
  const args = [{ srcEid: packet.srcEid, sender: packet.sender, nonce: packet.nonce }, receiver, packet.guid, packet.message, "0x"] as const;
  await lzClient(dst.chainId).simulateContract({ account, address: dst.endpoint, abi: LZ_ENDPOINT_ABI, functionName: "lzReceive", args });
  const hash = await writeContract(wagmiConfig, { chainId: dst.chainId, account, address: dst.endpoint, abi: LZ_ENDPOINT_ABI, functionName: "lzReceive", args } as unknown as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: dst.chainId, hash });
  if (rc.status !== "success") throw new Error("The retry reverted.");
  return hash;
}
