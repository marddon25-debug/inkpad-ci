"use client";
import { type Address } from "viem";
import { writeContract, waitForTransactionReceipt, switchChain, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { getChain, solanaChain, solanaExplorerUrl } from "@/lib/chains";
import { familyOfChain, kolSupplyTypedData, sameAddr, type BudgetView, type DealAction, type Vesting } from "@/lib/kolSupply";

// Client half of KOL supply deals (server: lib/server/kolSupply.ts, rules: lib/kolSupply.ts).

export type SupplyView = BudgetView & { owner: string };
/** 0x hex (EVM), base64 (Solana) or felt[] (Starknet). */
export type Sig = string | string[];

async function json<T>(r: Response): Promise<T> {
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j as { error?: string })?.error) throw new Error((j as { error?: string })?.error ?? `request failed (${r.status})`);
  return j as T;
}
const post = (body: unknown) =>
  fetch(withBase("/api/kol/supply"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => json<BudgetView>(r));

export const loadSupply = (chain: string, token: string) =>
  fetch(withBase(`/api/kol/supply?action=budget&chain=${encodeURIComponent(chain)}&token=${encodeURIComponent(token)}`), { cache: "no-store" }).then((r) => json<SupplyView>(r));

/** Budgets with operator work pending (posts to check, tranches to release, refunds to pay). */
export const loadSupplyQueue = () =>
  fetch(withBase("/api/kol/supply?action=queue"), { cache: "no-store" }).then((r) => json<{ owner: string; budgets: BudgetView[] }>(r)).then((x) => x.budgets);

/** Budgets taking offers (for approved KOLs). */
export const loadOpenBudgets = () =>
  fetch(withBase("/api/kol/supply?action=open"), { cache: "no-store" }).then((r) => json<{ budgets: BudgetView[] }>(r)).then((x) => x.budgets);
/** Tokens the connected wallets launched (EVM chains, STARKPad, UniPad Solana). */
export const loadMyTokens = (evm: string, starknet: string, solana = "") =>
  fetch(withBase(`/api/kol/supply?action=mine&evm=${encodeURIComponent(evm)}&starknet=${encodeURIComponent(starknet)}&solana=${encodeURIComponent(solana)}`), { cache: "no-store" })
    .then((r) => json<{ tokens: { chain: string; token: string; symbol: string; creator: string }[] }>(r)).then((x) => x.tokens);

export const saveBudget = (i: { chain: string; token: string; perDealBps: number; capBps: number; vesting: Vesting; open: boolean; issuedAt: number; signature: Sig }) =>
  post({ action: "budget", ...i });
export const recordDeposit = (chain: string, token: string, txHash: string) => post({ action: "deposit", chain, token, txHash });
export const sendOffer = (i: { budgetId: string; kol: string; payout?: string; handle: string; bps: number; terms: string; issuedAt: number; signature: Sig }) =>
  post({ action: "offer", ...i });
export const actOnDeal = (i: { id: string; act: DealAction; signer: string; signature: Sig; detail?: string }) => post({ action: "deal", ...i });
export const askRefund = (i: { budgetId: string; amount: string; issuedAt: number; signature: Sig }) => post({ action: "refund.request", ...i });
export const recordRefund = (i: { budgetId: string; refundId: string; txHash: string; owner: string; signature: Sig }) => post({ action: "refund.record", ...i });

const ERC20_TRANSFER = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

/** Send `amount` raw of `token` from the connected wallet (must be `from`) to `to`, on `chain`.
 *  Used for the creator's deposit and, when the operator is connected AS the escrow wallet, a release/refund. */
export async function sendToken(chain: string, token: string, from: string, to: string, amount: bigint): Promise<`0x${string}`> {
  const c = getChain(chain);
  const acct = getAccount(wagmiConfig);
  if (!acct.address || acct.address.toLowerCase() !== from.toLowerCase()) throw new Error(`Connect ${from} first.`);
  // Sending on the wrong network moves real tokens to an address that may not be ours there.
  if (acct.chainId !== c.chainId) await switchChain(wagmiConfig, { chainId: c.chainId });
  const hash = await writeContract(wagmiConfig, { chainId: c.chainId, address: token as Address, abi: ERC20_TRANSFER, functionName: "transfer", args: [to as Address, amount] });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: c.chainId });
  return hash;
}

/** A Starknet or Solana deployer's signature over `text`, from a wallet in this browser whose
 *  address IS the deployer (Starknet signs SNIP-12 typed data wrapping the text). */
export async function signDeployer(family: "starknet" | "solana", creator: string, text: string): Promise<Sig> {
  const { walletsFor, connect, signCommunity, ensureStarknetMainnet } = await import("@/lib/client/communityWallets");
  const name = family === "solana" ? "Solana" : "Starknet";
  const found = walletsFor(family);
  if (!found.length) throw new Error(`No ${name} wallet found in this browser.`);
  let conn = null;
  for (const w of found) {
    try {
      const c = await connect(w, { silent: true });
      if (sameAddr(family, c.address, creator)) { conn = c; break; }
    } catch { /* not connected silently: next */ }
  }
  if (!conn) {
    const c = await connect(found[0]);
    if (!sameAddr(family, c.address, creator)) throw new Error(`Switch ${found[0].name} to the deployer's ${name} account (${creator.slice(0, 8)}…).`);
    conn = c;
  }
  if (family === "starknet") await ensureStarknetMainnet(conn);
  return (await signCommunity(conn, text, { typed: kolSupplyTypedData(text), nonce: "" })) as Sig;
}

/** An explorer link for a transaction on the budget's chain, or "" when there is none. */
export function txUrl(chain: string, hash: string): string {
  const f = familyOfChain(chain);
  if (f === "starknet") return `https://voyager.online/tx/${hash}`;
  if (f === "solana") {
    const c = solanaChain(chain);
    return c ? solanaExplorerUrl(c, "tx", hash) : "";
  }
  const ex = getChain(chain).explorer?.replace(/\/$/, "") ?? "";
  return ex ? `${ex}/tx/${hash}` : "";
}
