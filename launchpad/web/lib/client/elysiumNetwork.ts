"use client";
// The connected wallet onto Elysium, added first if it has never seen it (lib/elysium/network.ts says why), then wagmi
// told where it is - every Elysium write calls this (lib/client/exec.ts ensureChain routes 99901 here).
import { getAccount, switchChain } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumOn, type Eip1193 } from "@/lib/elysium/network";

export const ELYSIUM_CHAIN = 99901;

/** A WalletConnect session approves a fixed list of chains: a wallet that left Elysium out (custom chains are optional
 *  in the session) refuses every Elysium request. Said plainly, with Trust Wallet's steps. */
export const WC_ELYSIUM_MISSING = "Reconnect your wallet with Elysium enabled: your WalletConnect session doesn't include Elysium (chain 99901). In Trust Wallet: Settings → WalletConnect → disconnect this site, add Elysium (Settings → Networks → +, RPC https://elyspad-api.fly.dev/rpc, chain ID 99901, symbol HYPE), then connect again.";
function wcLacksElysium(p: unknown): boolean {
  const ns = (p as { session?: { namespaces?: Record<string, { accounts?: string[]; chains?: string[] }> } })?.session?.namespaces?.eip155;
  if (!ns) return false; // not a WalletConnect provider, or no session yet
  const listed = [...(ns.chains ?? []), ...(ns.accounts ?? [])];
  return listed.length > 0 && !listed.some((c) => c === `eip155:${ELYSIUM_CHAIN}` || c.startsWith(`eip155:${ELYSIUM_CHAIN}:`));
}

export async function ensureElysiumNetwork(): Promise<void> {
  const a = getAccount(wagmiConfig);
  if (!a.connector) throw new Error("Connect a wallet first.");
  const p = (await a.connector.getProvider()) as Eip1193 | undefined;
  if (wcLacksElysium(p)) throw new Error(WC_ELYSIUM_MISSING);
  if (a.chainId === ELYSIUM_CHAIN) return;
  if (p?.request) await ensureElysiumOn(p);
  // wagmi follows the wallet's chainChanged; make sure it has before a write names chainId 99901
  if (getAccount(wagmiConfig).chainId !== ELYSIUM_CHAIN) await switchChain(wagmiConfig, { chainId: ELYSIUM_CHAIN });
}
