import "server-only";
// The pair-buyer keeper (owner 2026-11-02: "we don't need to approve them or sign manually"): a dedicated hot key, used
// ONLY to call PairBuyIntentFactory.execute(user, token, minOut, deadline) right after the instant desk delivers a Uni
// stock to the intent address, so a buyer of a Uni-stock-paired token signs ONCE. execute is permissionless and never
// reverts on a failed buy (the stock goes back to the buyer); the factory pays this key a tip (tipBps of the stock) for
// its gas. Its secret is the Fly secret PAIR_BUYER_KEEPER_KEY and nothing else; it holds no approvals. Never the mirror
// courier/fast keys (those stay single-purpose).
import { createWalletClient, getAddress, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { kvClaim, kvLoad, kvSave } from "./kv";
import { clientsFor } from "./client";
import { getArcContracts } from "./arcContracts";

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const FACTORY = parseAbi([
  "function predict(address user, address token, uint256 minOut, uint256 deadline) view returns (address)",
  "function execute(address user, address token, uint256 minOut, uint256 deadline) returns (address)",
]);
/** Below this the owner's health panel shows the keeper as down (≈ 15 first-time executes at Arc's ~20 gwei). */
export const PAIR_KEEPER_LOW_WEI = 5n * 10n ** 17n; // 0.5 USDC (Arc's native gas is 18-dp USDC)

export interface PairIntent { user: Address; token: Address; minOut: string; deadline: string; recipient: Address }

const key = (id: string) => `pair-intent:${id.toLowerCase()}`;

function keeperAccount() {
  const k = (process.env.PAIR_BUYER_KEEPER_KEY ?? "").trim();
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? privateKeyToAccount(k as Hex) : null;
}
export function pairKeeperAddress(): Address | null {
  return keeperAccount()?.address ?? null;
}

/** The registered factory, or null (one-signature pair buys are off until the owner deploys it from /owner). */
export async function pairBuyerFactory(): Promise<Address | null> {
  const a = (await getArcContracts().catch(() => null))?.pairBuyer;
  return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? getAddress(a) : null;
}

/** The intent address the instant desk must deliver to. minOut/deadline are decimal strings, kept byte-exact (predict hashes them). */
export async function predictPairIntent(factory: Address, user: Address, token: Address, minOut: string, deadline: string): Promise<Address> {
  const pub = clientsFor("arc-mainnet").publicClient;
  return getAddress(await pub.readContract({ address: factory, abi: FACTORY, functionName: "predict", args: [user, token, BigInt(minOut), BigInt(deadline)] }));
}

/** Remember an intent under every id the deliver poll may send (Relay requestId, v6 tag). Kept 2 days, then the row
 *  expires on KV (audit R4B-4: quotes are unauthenticated, so rows must not pile up forever). */
export async function savePairIntent(ids: (string | undefined)[], intent: PairIntent): Promise<void> {
  await Promise.all(ids.filter((x): x is string => !!x).map((id) => kvSave(key(id), { ...intent, at: Date.now() }, 2 * 86_400)));
}
export async function loadPairIntent(id: string | undefined): Promise<PairIntent | null> {
  if (!id) return null;
  const v = await kvLoad<(PairIntent & { at?: number }) | null>(key(id), null).catch(() => null);
  return v && Date.now() - (v.at ?? 0) < 2 * 86_400_000 ? v : null;
}

const running = new Map<string, Promise<Hex | null>>();
/** Intents this process already ran successfully: a repeat delivered-poll doesn't spend another ~250k gas. */
const done = new Set<string>();
/** Run the intent (idempotent: a rerun with nothing at the address is a no-op). null = no keeper key / factory, nothing
 *  of `stock` at the intent address, or another machine already ran it. The caller passes only an intent whose recipient
 *  is the address the courier just delivered to (audit R4B-1: never an intent named by an unchecked tag). */
export function executePairIntent(intent: PairIntent, stock: Address): Promise<Hex | null> {
  const id = intent.recipient.toLowerCase();
  if (done.has(id)) return Promise.resolve(null);
  const hit = running.get(id);
  if (hit) return hit;
  const p = (async () => {
    const account = keeperAccount();
    const factory = await pairBuyerFactory();
    if (!account || !factory) return null;
    const { publicClient: pub, viemChain, cfg } = clientsFor("arc-mainnet");
    // nothing delivered there = nothing to buy with: never spend the keeper's gas on an empty intent
    const bal = await pub.readContract({ address: getAddress(stock), abi: ERC20, functionName: "balanceOf", args: [getAddress(intent.recipient)] }).catch(() => 0n);
    if (bal === 0n) return null;
    // one execute per intent across every machine (the in-process sets only cover this one)
    if (!(await kvClaim(`pair-exec:${id}`, account.address.toLowerCase(), 3_600).catch(() => false))) return null;
    const args = [getAddress(intent.user), getAddress(intent.token), BigInt(intent.minOut), BigInt(intent.deadline)] as const;
    const { request } = await pub.simulateContract({ account, address: factory, abi: FACTORY, functionName: "execute", args });
    const wallet = createWalletClient({ account, chain: viemChain, transport: http(cfg.rpcUrl) });
    const hash = await wallet.writeContract(request);
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
    if (rc?.status === "success") { done.add(id); if (done.size > 5_000) done.delete(done.values().next().value!); }
    return hash;
  })().finally(() => setTimeout(() => running.delete(id), 30_000));
  running.set(id, p);
  return p;
}

/** For the owner's health panel: the keeper's address and gas balance, and whether it's running low. */
export async function pairKeeperStatus(): Promise<{ address: Address | null; balanceWei: bigint | null; low: boolean; factory: Address | null }> {
  const address = pairKeeperAddress();
  const factory = await pairBuyerFactory();
  if (!address) return { address: null, balanceWei: null, low: true, factory };
  const bal = await clientsFor("arc-mainnet").publicClient.getBalance({ address }).catch(() => null);
  return { address, balanceWei: bal, low: bal === null || bal < PAIR_KEEPER_LOW_WEI, factory };
}
