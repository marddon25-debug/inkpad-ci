import { parseEther, getAddress, parseEventLogs, type Address } from "viem";
import { writeContract, readContract, waitForTransactionReceipt, switchChain, getAccount, getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { presaleVaultAbi } from "@/lib/generated/presaleVault.abi";
import { chunk } from "@/lib/addressList";
import { bigBlocksRefusal, needsBigBlocks, readUsingBigBlocks, type JsonRpcRequester } from "@/lib/client/bigBlocks";

// Client-side (connected-wallet) interactions with the on-chain PresaleVault - the
// fair-launch presale that escrows early-buyer deposits, then at finalize atomically
// launches the token on the curve and bootstrap-buys the reserved allocation.

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

function vaultAddr(chainKey: string): Address {
  const cfg = getChain(chainKey);
  const a = cfg.contracts.presaleVault;
  if (!a) throw new Error(`Presales aren't live on ${cfg.label} yet.`);
  return a as Address;
}
async function ensureChain(chainId: number) {
  const a = getAccount(wagmiConfig);
  if (a.chainId !== chainId) await switchChain(wagmiConfig, { chainId });
}
function requireAccount(): Address {
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  return a.address;
}

export interface PresaleLaunchConfig {
  name: string;
  symbol: string;
  metadataURI: string;
  taxBps: number; // steady creator tax
  lpMode: 0 | 1; // 0 LOCK, 1 BURN
  launchTaxBps: number; // anti-snipe launch tax (0 = none)
  launchTaxDuration: number; // seconds the launch tax decays over
  lockDuration: number; // LP lock secs (LOCK mode)
  category: 0 | 1; // 0 MEME, 1 UTILITY
}
export interface PresaleTerms {
  reservedBps: number; // share of supply reserved for early buyers (≤2500)
  perWalletCap: string; // max base per wallet, in ether ("0" = none)
  deadline: number; // unix seconds
  unlockRamp: number; // vest seconds (0 = instant)
  maxBuyWindow: number; // anti-snipe public per-tx cap window secs (0 = off)
  maxBuyBps: number; // anti-snipe public per-tx cap bps of supply (0 = off)
  whitelistOnly: boolean; // gate: only wallets the dev uploads may contribute
}

/** Create an on-chain presale for a CURVE launch. Returns the presale id. */
export async function createPresaleClient(
  chainKey: string,
  cfg: PresaleLaunchConfig,
  terms: PresaleTerms,
): Promise<{ id: bigint; txHash: `0x${string}` }> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  // Presale launches are CURVE-only, no fee-split (enforced by the contract too).
  const params = {
    name: cfg.name, symbol: cfg.symbol, metadataURI: cfg.metadataURI,
    mode: 1, category: cfg.category, taxBps: cfg.taxBps, lpMode: cfg.lpMode,
    launchTaxBps: cfg.launchTaxBps, launchTaxDuration: cfg.launchTaxDuration,
    quote: ZERO, lockDuration: cfg.lockDuration, holdersBps: 0, marketingBps: 0, marketing: ZERO,
  };
  const perWallet = terms.perWalletCap && Number(terms.perWalletCap) > 0 ? parseEther(terms.perWalletCap) : 0n;
  const args = [
    params, terms.reservedBps, perWallet, BigInt(terms.deadline),
    terms.unlockRamp, terms.maxBuyWindow, terms.maxBuyBps, terms.whitelistOnly,
  ] as const;
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "createPresale", args: args as any,
  });
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  const parsed = parseEventLogs({ abi: presaleVaultAbi, eventName: "PresaleCreated", logs: receipt.logs });
  const id = (parsed[0] as any)?.args?.id as bigint;
  return { id, txHash: hash };
}

/** Contribute native coin (wrapped to WETH internally); excess over caps is refunded. */
export async function contributeClient(chainKey: string, id: bigint | number | string, amountEth: string): Promise<`0x${string}`> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  const value = parseEther(amountEth);
  if (value === 0n) throw new Error("Enter an amount.");
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "contributeETH", args: [BigInt(id)], value,
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}

/** Fire the launch + bootstrap buy (callable by anyone once the deadline/hardcap is hit). */
export async function finalizeClient(chainKey: string, id: bigint | number | string): Promise<`0x${string}`> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  // Finalizing LAUNCHES the token, so on HyperEVM it only fits a big block (lib/client/bigBlocks.ts).
  if (needsBigBlocks(chain.chainId)) {
    const client = getPublicClient(wagmiConfig, { chainId: chain.chainId });
    const refusal = await bigBlocksRefusal(client && ((address) => readUsingBigBlocks(client as unknown as JsonRpcRequester, address)), requireAccount(), chain.label, "finalizing a presale");
    if (refusal) throw new Error(`${refusal} Anyone can finalize, so any wallet with big blocks on can do it.`);
  }
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "finalize", args: [BigInt(id)],
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}

/** Stuck-funds valve: withdraw the caller's deposit if the presale was never finalized
 *  and the deadline + 7-day grace has passed. */
export async function emergencyRefundClient(chainKey: string, id: bigint | number | string): Promise<`0x${string}`> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "emergencyRefund", args: [BigInt(id)],
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}

/** Claim the caller's vested share of the reserved allocation. */
export async function claimClient(chainKey: string, id: bigint | number | string): Promise<`0x${string}`> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  requireAccount();
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "claim", args: [BigInt(id)],
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}

export interface PresaleView {
  dev: Address; token: Address; reservedBps: number; deadline: number; unlockRamp: number;
  finalized: boolean; finalizedAt: number; maxBuyWindow: number; maxBuyBps: number;
  whitelistOnly: boolean; whitelistCount: number;
  reservedCap: bigint; baseHardcap: bigint; perWalletCap: bigint; totalRaised: bigint; reservedTokens: bigint;
}

/** Read a presale's on-chain state. */
export async function getPresaleView(chainKey: string, id: bigint | number | string): Promise<PresaleView> {
  const chain = getChain(chainKey);
  const vault = vaultAddr(chainKey);
  const v = (await readContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "getPresale", args: [BigInt(id)],
  })) as any;
  return {
    dev: v.dev, token: v.token, reservedBps: Number(v.reservedBps), deadline: Number(v.deadline),
    unlockRamp: Number(v.unlockRamp), finalized: v.finalized, finalizedAt: Number(v.finalizedAt),
    maxBuyWindow: Number(v.maxBuyWindow), maxBuyBps: Number(v.maxBuyBps),
    whitelistOnly: v.whitelistOnly, whitelistCount: Number(v.whitelistCount), reservedCap: v.reservedCap,
    baseHardcap: v.baseHardcap, perWalletCap: v.perWalletCap, totalRaised: v.totalRaised, reservedTokens: v.reservedTokens,
  };
}

/** A wallet's contributed base (wei) to a presale. */
export async function contributedOf(chainKey: string, id: bigint | number | string, wallet: string): Promise<bigint> {
  const chain = getChain(chainKey);
  const vault = vaultAddr(chainKey);
  return (await readContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "contributed", args: [BigInt(id), wallet as Address],
  })) as bigint;
}

/** Tokens a wallet can claim right now. */
export async function claimableOf(chainKey: string, id: bigint | number | string, wallet: string): Promise<bigint> {
  const chain = getChain(chainKey);
  const vault = vaultAddr(chainKey);
  return (await readContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "claimable", args: [BigInt(id), wallet as Address],
  })) as bigint;
}

/** A wallet's total allocation (vested + unvested) once finalized. */
export async function allocationOf(chainKey: string, id: bigint | number | string, wallet: string): Promise<bigint> {
  const chain = getChain(chainKey);
  const vault = vaultAddr(chainKey);
  return (await readContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "allocationOf", args: [BigInt(id), wallet as Address],
  })) as bigint;
}

// ---------------------------------------------------------------------------
//                          ALLOWLIST (bulk wallets)
// ---------------------------------------------------------------------------

/** Wallets per transaction. Each NEW wallet is one SSTORE (~24k gas), so 150 keeps a
 *  batch around 3.6M gas - inside a block on every supported chain but one. HyperEVM's regular
 *  blocks hold 3M (lib/client/bigBlocks.ts), so there a batch is 100 wallets (~2.4M): it lands
 *  in a regular block whether or not the wallet has big blocks on. Use `whitelistChunkFor`. */
export const WHITELIST_CHUNK = 150;
const WHITELIST_CHUNK_SMALL_BLOCKS = 100;
export function whitelistChunkFor(chainId: number): number {
  return needsBigBlocks(chainId) ? WHITELIST_CHUNK_SMALL_BLOCKS : WHITELIST_CHUNK;
}

/** Bulk add (or remove) wallets on a presale's allowlist. Large lists are split across
 *  several wallet transactions; `onProgress` fires after each so the UI can show
 *  "batch 2/7". Dev-only, before finalize (enforced on-chain). */
export async function setWhitelistClient(
  chainKey: string,
  id: bigint | number | string,
  wallets: string[],
  allowed: boolean,
  onProgress?: (done: number, total: number, batch: number, batches: number) => void,
): Promise<`0x${string}`[]> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  requireAccount();
  const batches = chunk(wallets.map((w) => getAddress(w) as Address), whitelistChunkFor(chain.chainId));
  const hashes: `0x${string}`[] = [];
  let done = 0;
  for (let i = 0; i < batches.length; i++) {
    const hash = await writeContract(wagmiConfig, {
      chainId: chain.chainId, address: vault, abi: presaleVaultAbi,
      functionName: "setWhitelist", args: [BigInt(id), batches[i], allowed],
    });
    await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
    hashes.push(hash);
    done += batches[i].length;
    onProgress?.(done, wallets.length, i + 1, batches.length);
  }
  return hashes;
}

/** Drop the allowlist gate so anyone can contribute. One-way (the contract has no
 *  path back) - a dev can widen access but never lock contributors out mid-presale. */
export async function openToPublicClient(chainKey: string, id: bigint | number | string): Promise<`0x${string}`> {
  const chain = getChain(chainKey);
  await ensureChain(chain.chainId);
  const vault = vaultAddr(chainKey);
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "openToPublic", args: [BigInt(id)],
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}

/** Is this wallet on the allowlist? (Independent of whether the sale is open.) */
export async function isWhitelisted(chainKey: string, id: bigint | number | string, wallet: string): Promise<boolean> {
  const chain = getChain(chainKey);
  const vault = vaultAddr(chainKey);
  return (await readContract(wagmiConfig, {
    chainId: chain.chainId, address: vault, abi: presaleVaultAbi, functionName: "whitelisted", args: [BigInt(id), wallet as Address],
  })) as boolean;
}
