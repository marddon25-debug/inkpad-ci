"use client";
import { type Address, encodeFunctionData } from "viem";
import { readContract, switchChain, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { feeWalletSession } from "@/lib/client/relay";
import { NATIVE, type AssetToken } from "@/lib/assets";
import { sendBridgeTx, BridgeTxError } from "@/lib/client/bridgeTx";

// Client side of the REAL-ASSET mainnet bridge. Every transaction is signed and paid by
// the USER's wallet; we never take custody. The route (and its calldata) comes from the
// server proxy, which sources it from LI.FI's aggregation of live mainnet bridges.

const erc20Abi = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export interface AssetQuote {
  tool: string;
  toolName: string;
  fromAmount: string;
  toAmount: string;
  toAmountMin: string;
  executionDuration: number;
  /** Only a slow bridge could carry it (the server tried faster ones first): warn before signing. */
  slow?: boolean;
  approvalAddress: string;
  gasCostUSD: string;
  feeCostUSD: string;
  fromAmountUSD: string;
  toAmountUSD: string;
  /** The uniform platform bridge fee (LI.FI integrator share), in bps; 0 when not yet applied. */
  platformFeeBps?: number;
  /** The platform fee's approximate USD value (from the input's USD), "" when none. */
  platformFeeUSD?: string;
  /** True when the UniPad fee was waived for the owner's wallets (lib/bridge/feeWaiver.ts). */
  feeWaived?: boolean;
  tx: { to: string; data: string; value: string; chainId: number };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Call the bridge proxy, retrying a rate-limit / upstream hiccup with backoff. A 100-row
 *  bulk batch fires many quotes back-to-back, so a transient 429/502 must not kill a row. */
async function api(qs: string, attempt = 0, headers: Record<string, string> = {}): Promise<any> {
  // Bounded: a hung upstream must end in a plain message, never an endless "Finding the best route…".
  let r: Response;
  try {
    r = await fetch(withBase(`/api/bridge?${qs}`), { cache: "no-store", headers, signal: AbortSignal.timeout(45_000) });
  } catch (e: any) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error("The route search timed out. Try again.");
    throw e;
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    if ((r.status === 429 || r.status === 502 || r.status === 504) && attempt < 3) {
      await sleep(600 * 2 ** attempt); // 0.6s, 1.2s, 2.4s
      return api(qs, attempt + 1, headers);
    }
    throw new Error(d?.error || `request failed (${r.status})`);
  }
  return d;
}

/** One token balance as the server reader returns it. */
export interface BridgeBalance { key: string; chainId: number; symbol: string; currency: string; decimals: number; raw: string }

/** Wallet balances for the unified bridge's "pick from what you hold". POST so the owner address
 *  rides the body, not the URL. A chain maps to null when it couldn't be read (UI shows "—", never
 *  0). `extra` carries any by-address tokens the user added. Never throws: returns {} on failure. */
export async function fetchBridgeBalances(req: { owner?: string; solOwner?: string; chains: number[]; extra?: unknown[] }): Promise<Record<number, BridgeBalance[] | null>> {
  try {
    const r = await fetch(withBase("/api/bridge"), { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ action: "balances", ...req }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return {};
    return (d?.balances as Record<number, BridgeBalance[] | null>) ?? {};
  } catch {
    return {};
  }
}

/** The bridgeable assets on a chain (addresses resolved server-side from LI.FI).
 *  `q` searches symbol / name / exact address across the chain's full token list. */
export async function assetTokens(chainId: number, q = ""): Promise<AssetToken[]> {
  const qs = `action=tokens&chain=${chainId}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  return (await api(qs)).tokens ?? [];
}

/** Resolve a single pasted token address to its on-chain metadata (symbol/decimals/name), via
 *  the server proxy (LI.FI /token — works for EVM tokens and Solana SPL mints). Returns null when
 *  no token exists at that address on the chain. The caller still route-checks with a live quote
 *  before offering it ("untested is not clean"). `chainId` is the unified catalog's id (Solana =
 *  Relay's 792703809; the proxy maps it to LI.FI's own id). */
export async function resolveBridgeToken(chainId: number, address: string): Promise<AssetToken | null> {
  try {
    const qs = `action=token&chain=${chainId}&token=${encodeURIComponent(address)}`;
    const r = await api(qs);
    return (r?.token as AssetToken) ?? null;
  } catch {
    return null;
  }
}

/** Address used to price a quote when no wallet is connected (or the user doesn't hold the
 *  asset). Quotes are read-only - LI.FI prices the route regardless of balance. */
export const QUOTE_PLACEHOLDER = "0x1111111111111111111111111111111111111111";

/** Live route + executable calldata for a cross-chain transfer of a real asset. */
export async function assetQuote(input: {
  fromChain: number; toChain: number;
  fromToken: string; toToken: string;
  fromAmount: bigint;
  fromAddress: string; toAddress: string;
}): Promise<AssetQuote> {
  const qs = new URLSearchParams({
    action: "quote",
    fromChain: String(input.fromChain), toChain: String(input.toChain),
    fromToken: input.fromToken, toToken: input.toToken,
    fromAmount: input.fromAmount.toString(),
    fromAddress: input.fromAddress, toAddress: input.toAddress,
  });
  return api(qs.toString(), 0, feeWalletSession(input.fromAddress));
}

/** The connected wallet's balance of an asset on a chain (native or ERC-20). */
export async function assetBalance(chainId: number, token: string, owner: string): Promise<bigint> {
  if (!owner) return 0n;
  if (token.toLowerCase() === NATIVE) {
    const { getBalance } = await import("wagmi/actions");
    const b = await getBalance(wagmiConfig, { address: owner as Address, chainId });
    return b.value;
  }
  return (await readContract(wagmiConfig, {
    chainId, address: token as Address, abi: erc20Abi, functionName: "balanceOf", args: [owner as Address],
  })) as bigint;
}

/** Execute a quote: switch chain, approve the bridge's spender if needed, then send the
 *  aggregator's transaction from the user's wallet. Returns the source tx hash once it CONFIRMED.
 *  Each transaction is simulated with its exact fees first and confirmed with a deadline
 *  (lib/client/bridgeTx.ts); failures throw a BridgeTxError naming the step and, once sent, the
 *  hash. `onHash` hears the bridge tx's hash the moment it is sent. */
export async function executeAssetBridge(q: AssetQuote, fromToken: string, o: { onHash?: (hash: `0x${string}`) => void; onStage?: (s: string) => void } = {}): Promise<`0x${string}`> {
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect a wallet first.");
  const account = acct.address;
  const chainId = q.tx.chainId;
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId });

  // ERC-20 legs need an allowance to the route's spender (native does not).
  let approved = false;
  if (fromToken.toLowerCase() !== NATIVE && q.approvalAddress) {
    const need = BigInt(q.fromAmount);
    const cur = (await readContract(wagmiConfig, {
      chainId, address: fromToken as Address, abi: erc20Abi, functionName: "allowance",
      args: [account, q.approvalAddress as Address],
    })) as bigint;
    if (cur < need) {
      // Exactly this transfer's amount: an unlimited allowance stays open to the bridge's contract after the transfer.
      const allow = (v: bigint) => sendBridgeTx({ chainId, account, to: fromToken as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [q.approvalAddress as Address, v] }), value: 0n, label: "approval" });
      o.onStage?.("Approve the token in your wallet…");
      // (Ethereum's USDT takes a new allowance only once the old one is back at zero)
      if (cur > 0n && chainId === 1 && fromToken.toLowerCase() === "0xdac17f958d2ee523a2206206994597c13d831ec7") await allow(0n);
      await allow(need);
      approved = true;
    }
  }

  o.onStage?.("Confirm the bridge in your wallet…");
  try {
    return await sendBridgeTx({
      chainId, account, to: q.tx.to as Address, data: q.tx.data as `0x${string}`, value: BigInt(q.tx.value || "0"), label: "bridge transaction",
      onHash: (h) => { o.onStage?.("Sent - waiting for it to confirm…"); o.onHash?.(h); },
    });
  } catch (e) {
    // "Approved but nothing moved" must never be silent.
    if (approved && e instanceof BridgeTxError && !e.hash && e.kind !== "unknown") throw new BridgeTxError(`Your approval went through, but the bridge transaction wasn't sent: ${e.message}`, e.kind, e.chainId);
    throw e;
  }
}

/** LI.FI's view of a sent transfer (via /api/bridge, which proxies LI.FI /status). */
export async function lifiTransferStatus(txHash: string, fromChain: number, toChain: number): Promise<{ status?: string; substatus?: string; substatusMessage?: string; receiving?: { txHash?: string } }> {
  return api(new URLSearchParams({ action: "status", txHash, fromChain: String(fromChain), toChain: String(toChain) }).toString());
}

/** LI.FI's public status page for a bridge transfer (works for every underlying bridge). */
export function lifiScanUrl(txHash: string): string {
  return `https://scan.li.fi/tx/${txHash}`;
}

/** The connected wallet's unfinished transfers, from LI.FI's and Relay's own records (POST: the
 *  address rides the body). Never throws; `checked` says which of the two answered. */
export async function fetchPendingTransfers(wallet: string): Promise<{ pending: import("@/lib/bridge/pending").PendingTransfer[]; checked: { lifi: boolean; relay: boolean } }> {
  const unread = { pending: [], checked: { lifi: false, relay: false } };
  try {
    const r = await fetch(withBase("/api/bridge"), { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ action: "pending", wallet }), signal: AbortSignal.timeout(30_000) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(d.pending)) return unread;
    return { pending: d.pending, checked: { lifi: !!d.checked?.lifi, relay: !!d.checked?.relay } };
  } catch {
    return unread;
  }
}
