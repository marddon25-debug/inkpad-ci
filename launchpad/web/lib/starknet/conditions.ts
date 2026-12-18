// STARKNET ADVANCED ORDERS (stop / limit / take-profit + stop-loss / trailing / % move / DCA): the Starknet
// counterpart of UniPad's Arc orders, in its own files (Arc's lib/live/* and lib/server/live/* are untouched
// and only IMPORTED for their pure rules). Same model: the server watches armed orders against the market
// every 250 ms and flags a crossing; the page re-checks every 0.5 s and, the moment one fires, opens a fresh
// quote the user signs in their own wallet. Nothing is ever executed or signed by the server.
//
// Shared by the browser and the server: no I/O here.
import { validateCondition, type ConditionInput } from "../live/conditionTypes";

export const SN_ORDERS_CHAIN = "starknet";
/** One SNIP-12 signature per ~30 min authorizes this browser to place / list / cancel (no popups after). */
export const SN_COND_AUTH_TTL_MS = 30 * 60 * 1000;
export const SN_COND_AUTH_MAX_TTL_MS = 45 * 60 * 1000;
export const SN_ADDR = /^0x[0-9a-fA-F]{1,64}$/;

/** Canonical Starknet address: lowercase hex without leading zeros ("" when not an address). */
export const snKey = (a: unknown): string => {
  const s = String(a ?? "").trim().toLowerCase();
  if (!SN_ADDR.test(s)) return "";
  const v = BigInt(s);
  return v === 0n ? "" : "0x" + v.toString(16);
};

/** The typed data a Starknet wallet signs to manage its advanced orders (free, off-chain, never moves funds). */
/** The name a wallet shows in the signature prompt. STARKPad's own (owner 2026-12-08: UniPad's name never shows on
 *  STARKPad). Prompts signed before that carry the old name; the server still accepts those (SN_ORDERS_DOMAIN_LEGACY)
 *  so nobody with a tab open or a session saved has to sign again. */
export const SN_ORDERS_DOMAIN = "STARKPad orders";
export const SN_ORDERS_DOMAIN_LEGACY = "UniPad orders";
export function snCondAuthTypedData(maker: string, expMs: number, domainName: string = SN_ORDERS_DOMAIN) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      ManageOrders: [
        { name: "wallet", type: "ContractAddress" },
        { name: "action", type: "shortstring" },
        { name: "valid_until", type: "u128" },
      ],
    },
    primaryType: "ManageOrders",
    domain: { name: domainName, version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { wallet: snKey(maker), action: "manage advanced orders", valid_until: String(Math.floor(expMs)) },
  } as const;
}

// Arc's validator checks EVM address shapes; every other rule (kinds, sides, triggers, ranges, DCA) is the
// same on Starknet, so it runs on stand-in addresses after the Starknet ones are checked here.
const STAND_IN = "0x" + "1".repeat(40);
export function validateSnCondition(input: ConditionInput): string | null {
  if (!snKey(input.maker)) return "Connect a Starknet wallet first.";
  if (!snKey(input.token)) return "Choose a Starknet token.";
  // exactly what the trade planners accept, so an armed order can always be executed
  if (!/^\d{1,24}(\.\d{1,18})?$/.test(String(input.amount ?? "")) || !(Number(input.amount) > 0)) return "Enter an amount as a plain number (up to 18 decimals).";
  return validateCondition({ ...input, maker: STAND_IN, token: STAND_IN });
}

/** The watcher's KV layout (lib/live/shardWatch.ts): wallet blobs `sn:cond:<maker>` (unchanged), index
 *  entries "starknet|<maker>" in `sn:cond2:ix:<n>` + `sn:cond2:revs`, and the pre-shard index of bare
 *  makers (`sn:cond-index`, capped at 20k) it migrates. */
export const snWatchEntry = (maker: string) => `${SN_ORDERS_CHAIN}|${snKey(maker)}`;
export const SN_WATCH_KEYS = {
  prefix: "sn:cond2",
  legacyIndexKey: "sn:cond-index",
  walletKey: (entry: string) => `sn:cond:${snKey(entry.split("|").pop())}`,
  legacyEntry: (raw: string): string | null => (snKey(raw) ? snWatchEntry(raw) : null),
} as const;
