"use client";
// MULTI-CHAIN TOKENS, the Starknet member (lib/multichain/starknet.ts): reads through the app's Starknet relay
// (/api/starknet/rpc, mainnet) and sends through the user's Starknet wallet. Nothing here holds a key.
import { hash } from "starknet";
import { withBase } from "@/lib/basePath";
import { executeStarknet, type Connected } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { decodeString, hexFelt, u256, type SnCall } from "@/lib/starknet/encode";
import { STARKNET_WARP, type StarknetMemberRead } from "@/lib/multichain/starknet";
import type { HubNet } from "@/lib/multichain/core";

const sel = new Map<string, string>();
const selector = (fn: string) => { let s = sel.get(fn); if (!s) { s = hash.getSelectorFromName(fn); sel.set(fn, s); } return s; };

async function rpc<T>(net: HubNet, method: string, params: unknown): Promise<T> {
  // the relay serves mainnet; a testnet copy is never offered (STARKNET_WARP.testnet.relayed is false)
  if (net !== "mainnet") throw new Error("Starknet Sepolia isn't served by this page.");
  const r = await fetch(withBase("/api/starknet/rpc"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(String(j.error.message ?? "Starknet read failed")), { code: j.error.code });
  return j.result as T;
}
export const snCall = (net: HubNet, to: string, fn: string, calldata: (string | bigint | number)[] = []) =>
  rpc<string[]>(net, "starknet_call", { request: { contract_address: to, entry_point_selector: selector(fn), calldata: calldata.map((x) => hexFelt(BigInt(x))) }, block_id: "latest" });
const asU256 = (r: string[], i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);

/** The copy's class hash, or null when nothing is deployed there (any other failure throws: unread is not "absent"). */
async function classAt(net: HubNet, addr: string): Promise<string | null> {
  try {
    return await rpc<string>(net, "starknet_getClassHashAt", { block_id: "latest", contract_address: addr });
  } catch (e) {
    if ((e as { code?: number }).code === 20 || /not found/i.test(String((e as Error).message))) return null;
    throw e;
  }
}

/** Everything checkStarknetMember needs, read from the chain. null = not deployed. */
export async function readStarknetMember(net: HubNet, addr: string, evm: readonly number[]): Promise<StarknetMemberRead | null> {
  const classHash = await classAt(net, addr);
  if (!classHash) return null;
  const one = (fn: string, cd: (string | number)[] = []) => snCall(net, addr, fn, cd).catch(() => null);
  const [owner, ism, hook, mailbox, dec, name, symbol, domains, ts] = await Promise.all(
    ["owner", "interchain_security_module", "get_hook", "mailbox", "decimals", "name", "symbol", "domains", "total_supply"].map((f) => one(f)));
  const per = await Promise.all(evm.map(async (d) => [d, await one("routers", [d]), await one("destination_gas", [d])] as const));
  return {
    classHash, owner: owner?.[0] ?? null, ism: ism?.[0] ?? null, hook: hook?.[0] ?? null, mailbox: mailbox?.[0] ?? null,
    decimals: dec ? Number(dec[0]) : null, name: name ? decodeString(name) : null, symbol: symbol ? decodeString(symbol) : null,
    domains: domains ? domains.slice(1).map(Number) : null,
    routers: Object.fromEntries(per.map(([d, r]) => [d, r ? hexFelt(asU256(r)) : null])),
    gas: Object.fromEntries(per.map(([d, , g]) => [d, g ? asU256(g) : null])),
    totalSupply: ts ? asU256(ts) : null,
  };
}

export const snBalance = (net: HubNet, token: string, owner: string) => snCall(net, token, "balance_of", [owner]).then((r) => asU256(r));
export const quoteOut = (net: HubNet, copy: string, to: number) => snCall(net, copy, "quote_gas_payment", [to]).then((r) => asU256(r));
export const deliveredOnStarknet = (net: HubNet, messageId: string) =>
  snCall(net, STARKNET_WARP[net].mailbox, "delivered", u256(BigInt(messageId))).then((r) => BigInt(r[0]) !== 0n);

let strkP: { at: number; p: Promise<number | null> } | null = null;
/** STRK in USD (null = unread), shared for 30 s. */
export function strkUsd(): Promise<number | null> {
  if (!strkP || Date.now() - strkP.at > 30_000) {
    strkP = { at: Date.now(), p: fetch(withBase("/api/multichain/starknet")).then((r) => r.json()).then((j) => (j?.strkUsd > 0 ? Number(j.strkUsd) : null)).catch(() => null) };
  }
  return strkP.p;
}

/** One multicall through the wallet, waited for. Throws with the chain's reason on a revert. */
export async function sendStarknet(conn: Connected, calls: SnCall[]): Promise<string> {
  const h = await executeStarknet(conn, calls);
  const r = await waitStarknetTx(h);
  if (r.state === "reverted") throw new Error(`Starknet reverted it${r.reason ? `: ${String(r.reason).slice(0, 160)}` : ""}`);
  if (r.state === "timeout") throw new Error("Starknet hasn't confirmed it yet; check again in a minute.");
  return h;
}
