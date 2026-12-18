"use client";
// Client for the on-chain ReferralPool: referrers withdraw their share, the owner funds the pool
// and publishes the payout root. All on Arc (chain 5042). Non-custodial — every write is the
// connected wallet's own signature; the server only builds the Merkle tree and serves proofs.
import { maxUint256, getAddress, type Address, type Hex } from "viem";
import { readContract, writeContract, deployContract, waitForTransactionReceipt, switchChain, signMessage, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { referralOwnerMessage } from "@/lib/referralTrade";
import { ARC_CHAIN_ID, ARC_USDC, referralPoolAbi, erc20Abi, referralPoolAddress } from "@/lib/referralPool";
import { REFERRAL_POOL_BYTECODE } from "@/lib/generated/referralPool.bytecode";

const HEX40 = /^0x[0-9a-fA-F]{40}$/;
let cachedAddr: Address | null | undefined;
/** The live pool address: the owner-set runtime value (API, survives a browser deploy without a
 *  rebuild), else the build-time env. Cached for the session; cleared after a deploy. */
export async function resolvePoolAddress(): Promise<Address | null> {
  if (cachedAddr !== undefined) return cachedAddr;
  try {
    const j = await get<{ address: string | null }>("pool-addr");
    if (j.address && HEX40.test(j.address)) { cachedAddr = getAddress(j.address); return cachedAddr; }
  } catch { /* fall back to env */ }
  cachedAddr = referralPoolAddress();
  return cachedAddr;
}
const clearPoolCache = () => { cachedAddr = undefined; };
async function poolOrThrow(): Promise<Address> {
  const a = await resolvePoolAddress();
  if (!a) throw new Error("The referral pool isn't live yet.");
  return a;
}
async function ensureArc(): Promise<void> {
  if (getAccount(wagmiConfig).chainId !== ARC_CHAIN_ID) await switchChain(wagmiConfig, { chainId: ARC_CHAIN_ID });
}

export interface PoolProof { cumulative: string; proof: Hex[]; root: string; at: number }
async function get<T>(qs: string): Promise<T> {
  const r = await fetch(withBase(`/api/referral?${qs}`), { cache: "no-store" });
  if (!r.ok) throw new Error(`request failed (${r.status})`);
  return r.json();
}

/** The referrer's proof against the published root (null-ish when they aren't in it). */
export const fetchPoolProof = (address: string) => get<PoolProof>(`pool-proof=${address.toLowerCase()}`);
export const fetchPoolRoot = () => get<{ root: string; at: number }>("pool-root");

export interface PoolView {
  live: boolean;
  onchainRoot: Hex;
  rootUpdatedAt: number;
  minClaim: bigint;
  poolBalance: bigint;
  /** the connected address's claimable right now (proof's cumulative − already claimed, ≥ min). */
  claimable: bigint;
  cumulative: bigint;
  proof: Hex[];
  /** true when the server's published root is ahead of the on-chain one (owner needs to publish). */
  rootStale: boolean;
}

/** Everything the UI needs for `who`: the on-chain pool state + this address's claimable share. */
export async function readPoolView(who: string | undefined): Promise<PoolView> {
  const addr = await resolvePoolAddress();
  const base: PoolView = { live: !!addr, onchainRoot: ("0x" + "00".repeat(32)) as Hex, rootUpdatedAt: 0, minClaim: 0n, poolBalance: 0n, claimable: 0n, cumulative: 0n, proof: [], rootStale: false };
  if (!addr) return base;
  const [onchainRoot, rootUpdatedAt, minClaim, poolBalance] = await Promise.all([
    readContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: addr, abi: referralPoolAbi, functionName: "root" }) as Promise<Hex>,
    readContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: addr, abi: referralPoolAbi, functionName: "rootUpdatedAt" }) as Promise<bigint>,
    readContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: addr, abi: referralPoolAbi, functionName: "minClaim" }) as Promise<bigint>,
    readContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: ARC_USDC, abi: erc20Abi, functionName: "balanceOf", args: [addr] }).catch(() => 0n) as Promise<bigint>,
  ]);
  const serverRoot = await fetchPoolRoot().catch(() => ({ root: onchainRoot, at: 0 }));
  let claimable = 0n, cumulative = 0n, proof: Hex[] = [];
  if (who) {
    const p = await fetchPoolProof(who).catch(() => null);
    if (p && BigInt(p.cumulative) > 0n) {
      cumulative = BigInt(p.cumulative); proof = p.proof as Hex[];
      // Only count it as claimable when the proof matches the root that is LIVE on-chain.
      if (p.root.toLowerCase() === onchainRoot.toLowerCase()) {
        claimable = await readContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: addr, abi: referralPoolAbi, functionName: "claimable", args: [who as Address, cumulative] }) as bigint;
      }
    }
  }
  return {
    live: true, onchainRoot, rootUpdatedAt: Number(rootUpdatedAt) * 1000, minClaim, poolBalance,
    claimable, cumulative, proof,
    rootStale: serverRoot.root.toLowerCase() !== onchainRoot.toLowerCase(),
  };
}

/** Referrer: withdraw everything owed (one tx, their signature). Returns the claim tx hash. */
export async function claimFromPool(who: string): Promise<Hex> {
  await ensureArc();
  const p = await fetchPoolProof(who);
  if (!p || BigInt(p.cumulative) <= 0n) throw new Error("Nothing to claim yet.");
  const h = await writeContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: await poolOrThrow(), abi: referralPoolAbi, functionName: "claim", args: [BigInt(p.cumulative), p.proof as Hex[]] });
  await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: ARC_CHAIN_ID, timeout: 3 * 60_000 }).catch(() => {});
  return h;
}

// ── owner ──────────────────────────────────────────────────────────────────────────────────────

/** Owner: rebuild + publish the payout root. Signs the owner message, the server snapshots the
 *  tree and returns the root, then the owner sets it on-chain. Returns the setRoot tx hash. */
export async function publishPoolRoot(): Promise<{ root: string; count: number; txHash: Hex }> {
  await ensureArc();
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the owner wallet.");
  const at = Date.now();
  const sig = await signMessage(wagmiConfig, { message: referralOwnerMessage("publish-root", at) });
  const r = await fetch(withBase("/api/referral"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pool-publish", at, sig }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.ok) throw new Error(j?.reason || "Couldn't build the root.");
  const txHash = await writeContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: await poolOrThrow(), abi: referralPoolAbi, functionName: "setRoot", args: [j.root as Hex] });
  await waitForTransactionReceipt(wagmiConfig, { hash: txHash, chainId: ARC_CHAIN_ID, timeout: 3 * 60_000 }).catch(() => {});
  return { root: j.root, count: j.count, txHash };
}

/** Owner: fund the pool with `amount` (6-dp USDC base units). Approves if needed, then funds. */
export async function fundPool(amount: bigint): Promise<Hex> {
  await ensureArc();
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the owner wallet.");
  const addr = await poolOrThrow();
  const allowance = await readContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: ARC_USDC, abi: erc20Abi, functionName: "allowance", args: [acct.address, addr] }) as bigint;
  if (allowance < amount) {
    const ah = await writeContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: ARC_USDC, abi: erc20Abi, functionName: "approve", args: [addr, maxUint256] });
    await waitForTransactionReceipt(wagmiConfig, { hash: ah, chainId: ARC_CHAIN_ID, timeout: 3 * 60_000 }).catch(() => {});
  }
  const h = await writeContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: addr, abi: referralPoolAbi, functionName: "fund", args: [amount] });
  await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: ARC_CHAIN_ID, timeout: 3 * 60_000 }).catch(() => {});
  return h;
}

/** OWNER: deploy the ReferralPool from the connected wallet (owner = the connected address, which
 *  should be the fee wallet). On-chain deploy via the compiled bytecode; then registers the address
 *  (owner-signed) so the app uses it immediately without a rebuild. Returns the new address. */
export async function deployReferralPool(): Promise<{ address: Address; txHash: Hex }> {
  await ensureArc();
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the owner wallet.");
  const owner = acct.address;
  const hash = await deployContract(wagmiConfig, {
    chainId: ARC_CHAIN_ID, abi: referralPoolAbi, bytecode: REFERRAL_POOL_BYTECODE,
    args: [ARC_USDC, owner, 10_000_000n], // token, owner, minClaim = 10 USDC
  });
  const rcpt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: ARC_CHAIN_ID, timeout: 5 * 60_000 });
  const address = rcpt.contractAddress as Address | null;
  if (!address) throw new Error("Deploy mined but returned no contract address.");
  // Register it so every client resolves it right away (owner signature gates the write).
  const at = Date.now();
  const sig = await signMessage(wagmiConfig, { message: referralOwnerMessage("set-pool", at, address.toLowerCase()) });
  await fetch(withBase("/api/referral"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pool-set-addr", address, at, sig }) }).catch(() => {});
  clearPoolCache();
  return { address, txHash: hash };
}

/** OWNER: recover USDC from the pool to `to` (defaults to the owner). The pool balance is the
 *  owner's; this is how excess (over what referrers are owed) comes back out. `amount` is 6-dp. */
export async function withdrawFromPool(amount: bigint, to?: string): Promise<Hex> {
  await ensureArc();
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the owner wallet.");
  const addr = await poolOrThrow();
  const dest = (to && HEX40.test(to) ? to : acct.address) as Address;
  const h = await writeContract(wagmiConfig, { chainId: ARC_CHAIN_ID, address: addr, abi: referralPoolAbi, functionName: "ownerWithdraw", args: [dest, amount] });
  await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: ARC_CHAIN_ID, timeout: 3 * 60_000 }).catch(() => {});
  return h;
}
