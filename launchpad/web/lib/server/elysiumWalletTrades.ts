import "server-only";
// Client of the ElysPad indexer's per-wallet trades (GET elyspad-api /api/wallet/<address>/trades, lib/elysiumWalletTrades.ts):
// every launchpad's swaps by this wallet on Elysium. 404, or the indexer's page fallback (200 text/html) = not served yet
// ("available: false": the profile shows what it knew before); any other failure throws (the caller marks it unread).
import { getAddress } from "viem";
import { parseWalletTrades, type WalletTrades } from "@/lib/elysiumWalletTrades";

const UPSTREAM = () => (/^https:\/\/\S+$/.test(process.env.ELYSPAD_API?.trim() ?? "") ? process.env.ELYSPAD_API!.trim().replace(/\/$/, "") : "https://elyspad-api.fly.dev");

export async function elysiumWalletTrades(wallet: string): Promise<WalletTrades> {
  const w = getAddress(wallet).toLowerCase();
  const r = await fetch(`${UPSTREAM()}/api/wallet/${w}/trades`, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
  if (r.status === 404 || (r.ok && !/json/i.test(r.headers.get("content-type") ?? ""))) {
    return { trades: [], tokens: new Map(), hypeUsd: null, complete: true, truncated: false, limit: null, available: false };
  }
  if (!r.ok) throw new Error(`elyspad-api ${r.status}`);
  return parseWalletTrades(await r.json());
}
