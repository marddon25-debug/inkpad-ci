// Linked Starknet wallets (lib/starknet/linkedAccount.ts, lib/client/linkedStarknet.ts): OFF unless the build sets
// NEXT_PUBLIC_STARKNET_LINKED_WALLET=1. Tiny module so callers can check it without loading starknet.js.
//
// ONE ADDRESS PER WALLET (owner 2026-12-10): a linked account is a SECOND Starknet address for the same EVM wallet
// (Eip191 owner = the EVM address), next to the STARKPad account that wallet's signature opens
// (lib/starknet/virtualAccount.ts). The two must never show together, so the linked feature never runs on a host that
// offers the STARKPad account (lib/starknet/virtualHost.ts: starkpad.fun and local dev), flag or test opt-in alike.
import { isVirtualHost } from "@/lib/starknet/virtualHost";

export const STARKNET_LINKED_WALLET = process.env.NEXT_PUBLIC_STARKNET_LINKED_WALLET === "1";

/** Per-browser opt-in for testing with the build flag still off (nobody else sees the feature): in the browser console
 *  on the site run  localStorage.setItem("starkpad:linked-wallet", "1")  and reload; removeItem turns it off again. */
export const LINKED_TEST_KEY = "starkpad:linked-wallet";

/** The rule, pure: on (flag or opt-in) AND not a host where the STARKPad account is offered. */
export function linkedAllowed(o: { flag: boolean; optIn: boolean; host: string }): boolean {
  return (o.flag || o.optIn) && !isVirtualHost(o.host);
}

export function linkedEnabledHere(): boolean {
  if (typeof window === "undefined") return false;
  let optIn = false;
  try { optIn = window.localStorage.getItem(LINKED_TEST_KEY) === "1"; } catch { optIn = false; }
  return linkedAllowed({ flag: STARKNET_LINKED_WALLET, optIn, host: window.location.host });
}
