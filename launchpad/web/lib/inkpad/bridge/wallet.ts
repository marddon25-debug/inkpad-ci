"use client";
// All of the bridge that reads a node or asks the wallet. Every other file of this folder is handed what it needs, so this
// one can be replaced as a whole (the preview does). Reads that fail say null, never 0.
import { encodeFunctionData, getAddress, numberToHex, parseAbi } from "viem";
import { useAccount } from "wagmi";
import { getClient, multicall, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { walletWriteGuard } from "@/lib/client/walletWriteGuard";
import type { RecipientReader } from "@/lib/recipientSafety";
import { wagmiConfig } from "@/lib/wagmi";
import { small, type Small } from "../small";
import { chainOf, isNative, NATIVE, type Addr } from "./chains";
import { trialSays } from "./errors";
import { whyNever } from "./list";
import type { Eyes, Log } from "./follow";
import { isHash } from "./read";
import type { Trial } from "./send";
import type { Ask, Hex, Route } from "./types";

const MULTICALL: Addr = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ABI = parseAbi([
  "function getEthBalance(address) view returns (uint256)", "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)", "function approve(address, uint256) returns (bool)",
]);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const node = (chainId: number): Small | undefined => { const c = getClient(wagmiConfig, { chainId }); return c && small(c); };
const soft = <T>(p: Promise<T> | undefined): Promise<T | null> => (p ?? Promise.reject(new Error("no node"))).catch(() => null);

export const heldKey = (chainId: number, coin: string): string => `${chainId}:${coin.toLowerCase()}`;
/** Everything a wallet holds on one chain, with one question. What did not read is left out. */
export async function readHeld(chainId: number, owner: Addr): Promise<Map<string, bigint>> {
  const coins = chainOf(chainId)?.coins ?? [], out = new Map<string, bigint>();
  const asked: readonly { address: Addr }[] = coins.some((c) => isNative(c.address)) ? coins : [{ address: NATIVE }, ...coins];
  const contracts = asked.map((c) => (isNative(c.address) ? { address: MULTICALL, abi: ABI, functionName: "getEthBalance", args: [owner] } : { address: c.address, abi: ABI, functionName: "balanceOf", args: [owner] }));
  const r = (await soft(multicall(wagmiConfig, { chainId, allowFailure: true, multicallAddress: MULTICALL, contracts: contracts as never }) as Promise<unknown>)) as readonly { status: string; result?: unknown }[] | null;
  r?.forEach((x, i) => { if (x.status === "success" && typeof x.result === "bigint") out.set(heldKey(chainId, asked[i].address), x.result); });
  return out;
}
export const gasPrice = (chainId: number): Promise<bigint | null> => soft(node(chainId)?.getGasPrice());
export const allowance = (a: Ask, spender: Addr): Promise<bigint | null> => soft(node(a.from)?.readContract({ address: a.coin, abi: ABI, functionName: "allowance", args: [a.owner, spender] }));
const balance = (chainId: number, coin: Addr, who: Addr): Promise<bigint | null> =>
  soft(isNative(coin) ? node(chainId)?.getBalance({ address: who }) : node(chainId)?.readContract({ address: coin, abi: ABI, functionName: "balanceOf", args: [who] }));

/** Its transactions so far, those waiting in the node's queue counted too. */
async function count(chainId: number, who: Addr): Promise<number | null> {
  const n = node(chainId), [a, b] = await Promise.all([soft(n?.getTransactionCount({ address: who, blockTag: "latest" })), soft(n?.getTransactionCount({ address: who, blockTag: "pending" }))]);
  return a === null ? null : Math.max(a, b ?? 0);
}

/** The dry run of the exact transaction, just before the wallet opens, and what is needed to find it again afterwards. */
export async function tryOut(a: Ask, r: Route): Promise<Trial> {
  const n = node(a.from);
  if (!n) return { ok: false, why: "unread" };
  const [block, made, code, before] = await Promise.all([soft(n.getBlock({ blockTag: "latest" })), count(a.from, a.owner), soft(n.getCode({ address: a.owner }).then((c) => c ?? "0x")), balance(a.to, a.get, a.recipient)]);
  if (block && r.till !== null && r.till < Number(block.timestamp) + 120) return { ok: false, why: "late" };
  // (a wallet that is a contract, or acts through one, can send without its own count going up: it is looked for by its log)
  const nonce = code === "0x" ? made : null;
  for (let tries = 1; ; tries++) {
    try {
      const gas = await n.estimateGas({ account: a.owner, to: r.tx.to, data: r.tx.data, value: r.tx.value });
      return block || nonce !== null ? { ok: true, gas: (gas * 13n) / 10n + 30_000n, block: block?.number ?? null, nonce, before } : { ok: false, why: "unread" };
    } catch (e) {
      const why = trialSays(e);
      // (a node can still be a block behind the approval that just landed)
      if (why !== "poor" && tries < 3) { await pause(700); continue; }
      return { ok: false, why };
    }
  }
}

/** The wallet, for exactly this route. `opened` is called when nothing of this page can stop it any more. */
export async function openWallet(a: Ask, r: Route, gas: bigint | null, opened: () => void): Promise<Hex> {
  const guard = walletWriteGuard(a.from, a.owner);
  const hash = await guard.run((bound) => { opened(); return sendTransaction(wagmiConfig, { ...bound, to: r.tx.to, data: r.tx.data, value: r.tx.value, ...(gas ? { gas } : {}) }); });
  if (!isHash(hash)) throw new Error("The wallet gave no transaction number.");
  return hash;
}

/** An approval of exactly `total`, waited for and read back. Some dollar coins only take a new one from zero. */
export async function approve(a: Ask, spender: Addr, total: bigint): Promise<void> {
  const guard = walletWriteGuard(a.from, a.owner), n = node(a.from), coin = getAddress(a.coin);
  if (!n) throw new Error("No node answers for this network.");
  const call = (units: bigint) => encodeFunctionData({ abi: ABI, functionName: "approve", args: [spender, units] });
  const send = async (units: bigint) => {
    const hash = await guard.run((bound) => sendTransaction(wagmiConfig, { ...bound, to: coin, data: call(units), value: 0n }));
    const got = await waitForTransactionReceipt(wagmiConfig, { chainId: a.from, hash, timeout: 180_000 });
    if (got.status !== "success") throw new Error("The approval failed. Nothing was sent.");
  };
  const now = await allowance(a, spender);
  if (now && now < total && (await n.call({ account: a.owner, to: coin, data: call(total) }).then(() => false, (e) => trialSays(e) === "reverts"))) await send(0n);
  await send(total);
  for (let i = 0; i < 10; i++) { const x = await allowance(a, spender); if (x !== null && x >= a.amount) return; await pause(500); }
  throw new Error("Your wallet approved less than the amount.");
}

/** The network the wallet stands on. (A connection that knows a network the site does not is on none of ours.) */
export const useWalletChain = (): number | undefined => useAccount().chainId;
export async function switchTo(chainId: number): Promise<void> {
  // (a wallet that has to learn the network first gets its explorer too: the site's own list has none for some of them)
  const explorer = chainOf(chainId)?.explorer;
  await switchChain(wagmiConfig, { chainId, ...(explorer ? { addEthereumChainParameter: { blockExplorerUrls: [explorer] } } : {}) });
}

export interface Person {
  /** a contract stands there on the chain it goes to */
  contract: boolean;
  /** never used on that chain */
  blank: boolean;
  /** nothing may be sent there, and why; or something the person has to know first */
  stop: string | null; mind: string | null;
}
/** What the chain says about an address money goes to; null = it did not read. (The site's own list of burnt, published and
 *  stolen wallets is asked as well: lib/recipientSafety.ts, loaded when it is needed.) */
export async function lookAt(chainId: number, who: Addr): Promise<Person | null> {
  const n = node(chainId);
  if (!n) return null;
  const [code, made, holds, known] = await Promise.all([
    soft(n.getCode({ address: who }).then((c) => c ?? "0x")), soft(n.getTransactionCount({ address: who })), soft(n.getBalance({ address: who })),
    soft(import("@/lib/recipientSafety").then((m) => m.checkRecipients(n as unknown as RecipientReader, [who])).then((l) => l[0])),
  ]);
  if (code === null || !known) return null;
  const contract = code !== "0x" && !code.toLowerCase().startsWith("0xef0100");
  return { contract, blank: code === "0x" && made === 0 && holds === 0n, stop: known.level === "block" ? whyNever(known.reason) : null, mind: known.level === "warn" ? (contract ? "This is a coin's contract, not a wallet." : "This wallet runs code we do not know.") : null };
}

/** Logs, in smaller and smaller pieces when a node takes fewer blocks at once. */
async function logs(chainId: number, at: Addr, from: bigint, to: bigint, topics?: readonly (Hex | null)[]): Promise<readonly Log[] | null> {
  const n = node(chainId);
  if (!n) return null;
  type Raw = { address: string; topics: string[]; data: string; logIndex: string | null; transactionHash: string | null; blockHash: string | null };
  const ask = async (a: bigint, b: bigint): Promise<Log[]> => {
    try {
      const l = (await n.request({ method: "eth_getLogs", params: [{ address: at, fromBlock: numberToHex(a), toBlock: numberToHex(b), ...(topics ? { topics: [...topics] } : {}) }] } as never)) as Raw[];
      return l.map((x) => ({ ...x, logIndex: x.logIndex === null ? null : Number(x.logIndex) }));
    } catch (e) {
      if (b - a < 100n) throw e;
      const mid = (a + b) / 2n;
      return [...(await ask(a, mid)), ...(await ask(mid + 1n, b))];
    }
  };
  return soft(ask(from, to));
}

/** The chain's side of following a transfer. (An error on a receipt is "not there yet".) */
export const eyes: Omit<Eyes, "status" | "now"> = {
  receipt: async (chainId, hash) => {
    const r = await soft(node(chainId)?.getTransactionReceipt({ hash }));
    return r && { ok: r.status === "success", blockHash: r.blockHash, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex, blockHash: l.blockHash, transactionHash: l.transactionHash })) };
  },
  known: async (chainId, hash) => {
    try { return !!(await node(chainId)!.getTransaction({ hash })); }
    catch (e) { return (e as { name?: string } | null)?.name === "TransactionNotFoundError" ? false : null; }
  },
  count, height: (chainId) => soft(node(chainId)?.getBlockNumber({ cacheTime: 0 })), logs, balance,
};
