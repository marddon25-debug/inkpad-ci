"use client";
import { parseUnits, type Address } from "viem";
import { writeContract, waitForTransactionReceipt, switchChain, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import type { AddonQuote, OrderStatus, SiteState } from "@/lib/listing/order";
import type { CreatorDetails, ListingData, SitePackage } from "@/lib/listing/package";
import type { SiteId } from "@/lib/listing/sites";

// Client half of "Get listed" (server: lib/server/listing/orders.ts).

export interface ListingDraft {
  chain: string;
  family: "evm" | "starknet";
  data: ListingData;
  packages: SitePackage[];
  digest: string;
  baseUsd: number;
  opFeeUsd: number;
  applicable: SiteId[];
  picked: SiteId[];
  applied: SiteId[];
  appliedAddons: string[];
  base: ListingData;
  affiliates: Record<string, string>;
  addons: AddonQuote[];
  totalUsd: number;
  pay: { to: string; asset: string; decimals: number; amount: string } | null;
  orders: ListingOrderView[];
}

export interface ListingOrderView {
  id: string;
  chain: string;
  token: string;
  creator: string;
  digest: string;
  addons: (AddonQuote & { purchased: boolean; ref?: string })[];
  payment: { txHash: string; amount: number; usd: number; recipient: string };
  baseUsd: number;
  picked: SiteId[];
  status: OrderStatus;
  sites: Partial<Record<SiteId, { state: SiteState; note?: string; url?: string; ref?: string; at: number; checkedAt?: number }>>;
  events: { at: number; text: string }[];
  createdAt: number;
  deliveredAt?: number;
  refund?: { usd: number; reasons: string[]; txHash?: string; at: number };
  refundPreview: { usd: number; reasons: string[] };
}

async function json<T>(r: Response): Promise<T> {
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j as { error?: string })?.error) throw new Error((j as { error?: string })?.error ?? `request failed (${r.status})`);
  return j as T;
}

const post = <T,>(body: unknown) =>
  fetch(withBase("/api/listing"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => json<T>(r));

export const listingDraft = (chain: string, token: string, details: CreatorDetails, addons: string[], sites: string[]) =>
  post<ListingDraft>({ action: "draft", chain, token, details, addons, sites });

export const listingAgent = (chain: string, token: string, details: CreatorDetails, sites: string[]) =>
  post<{ texts: Record<string, string>; ai: boolean }>({ action: "agent", chain, token, details, sites });

export const listingOrder = (input: { chain: string; token: string; details: CreatorDetails; addons: string[]; sites: string[]; digest: string; txHash: string }) =>
  post<ListingOrderView>({ action: "order", confirm: true, ...input });

export const listingOrders = (chain: string, token: string) =>
  fetch(withBase(`/api/listing?action=orders&chain=${encodeURIComponent(chain)}&token=${encodeURIComponent(token)}`), { cache: "no-store" })
    .then((r) => json<{ orders: ListingOrderView[] }>(r)).then((x) => x.orders);

export const listingPackages = (id: string) =>
  fetch(withBase(`/api/listing?action=packages&id=${encodeURIComponent(id)}`), { cache: "no-store" })
    .then((r) => json<{ order: ListingOrderView; packages: SitePackage[]; stale: boolean }>(r));

const ERC20_TRANSFER = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

/** Send the order total in USDC from the connected EVM wallet (which must be the creator). */
export async function payListingEvm(d: ListingDraft): Promise<`0x${string}`> {
  if (!d.pay || !/^0x[0-9a-fA-F]{40}$/.test(d.pay.to)) throw new Error("Orders are closed on this network: no fee wallet or no USDC.");
  const chain = getChain(d.chain);
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect the creator's wallet first.");
  if (acct.address.toLowerCase() !== d.data.creator.toLowerCase()) throw new Error("Only the token's creator wallet can order its listing package.");
  // Paying on the wrong network sends real funds to an address that may not be ours there.
  if (acct.chainId !== chain.chainId) await switchChain(wagmiConfig, { chainId: chain.chainId });
  const hash = await writeContract(wagmiConfig, {
    chainId: chain.chainId, address: d.pay.asset as Address, abi: ERC20_TRANSFER, functionName: "transfer", args: [d.pay.to as Address, parseUnits(d.pay.amount, d.pay.decimals)],
  });
  await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.chainId });
  return hash;
}
