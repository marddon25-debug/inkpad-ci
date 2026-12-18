import "server-only";
import { decodeEventLog, parseAbiItem, zeroAddress } from "viem";
import { CHAINS } from "../chains";
import { clientsFor } from "./client";
import { getToken, type TokenSummary } from "./read";
import { platformAddresses } from "./padWiring";
import { launchMeta } from "./board";
import { MULTICALL3 } from "./cache";
import { launchBlockOf } from "./launchBlock";
import { PLATFORM_OWNER } from "./verify";
import { getLaunch, type StarknetLaunch } from "./starknet/launches";
import { curveIndex, curveTrades, readCurve } from "./starknet/curve";
import { feeConfig } from "./starknet/fees";
import { V2 } from "../starknet/v2";
import { canonical, linkedFromLaunchTransfers, type DevWallets } from "../devWallets";
import { suiDevWallets } from "./sui/devWallets";
import { aptosDevWallets } from "./aptos/devWallets";

/**
 * Resolve a launch's dev wallets (definition: lib/devWallets.ts). Shared by the token stats
 * ("Dev sold") and the chart (dev trade markers, via GET /api/dev-wallets).
 *
 *   EVM       the launch tx (from the board's memoised Launched sweep), else the token's first
 *             transfers on Blockscout, which all share the launch tx hash, else the mint's tx in
 *             the token's deploy block (lib/server/launchBlock.ts)
 *   Starknet  the launches registry: the creator plus its non-fee allocations
 *   others    the creator only (linkedRead: false)
 *
 * A launch transaction never changes, so a READ answer is memoised for the life of the process; a
 * failed read is not, and is retried on the next ask.
 */

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const DEAD = "0x000000000000000000000000000000000000dead";
const memo = new Map<string, DevWallets>();
const remember = (k: string, v: DevWallets) => {
  if (v.linkedRead) {
    memo.set(k, v);
    if (memo.size > 5000) memo.delete(memo.keys().next().value!);
  }
  return v;
};

/** The pad's plumbing and the platform's fee wallets on an EVM chain: never "dev". */
async function evmSystem(chainKey: string, t: TokenSummary): Promise<Set<string>> {
  const c = clientsFor(chainKey);
  const infra = await platformAddresses(c).catch(() => [] as string[]);
  const fee = [
    process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT, process.env.KYC_TREASURY_EVM, process.env.KYC_FEE_RECIPIENT_EVM, process.env.STARKPAD_FEE_RECIPIENT_EVM,
    process.env[`CORE_FEE_RECIPIENT_${c.cfg.key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`], PLATFORM_OWNER,
  ];
  return new Set(
    [...Object.values(c.addr), ...infra, ...fee, t.pool, t.vault, t.address, t.quote, DEAD, zeroAddress, MULTICALL3]
      .map((a) => String(a ?? "").toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
  );
}

/** EVM: from a known launch summary (and, when the caller has it, the launch tx hash). */
export async function evmDevWallets(chainKey: string, t: TokenSummary, launchTx?: string): Promise<DevWallets> {
  const key = `${chainKey}:${t.address.toLowerCase()}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const c = clientsFor(chainKey);
  if (!launchTx) launchTx = (await launchMeta(chainKey, [t]).catch(() => null))?.launchTx.get(t.address.toLowerCase());
  let transfers: { from: string; to: string }[] | null = null;
  let source = "launch tx";
  if (launchTx) {
    const rc = await c.publicClient.getTransactionReceipt({ hash: launchTx as `0x${string}` }).catch(() => null);
    if (rc) {
      transfers = [];
      for (const log of rc.logs) {
        if (log.address.toLowerCase() !== t.address.toLowerCase()) continue;
        try {
          const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
          const a = ev.args as { from: string; to: string };
          transfers.push({ from: a.from, to: a.to });
        } catch { /* not a Transfer */ }
      }
    }
  }
  if (!transfers && c.blockscout) {
    // No Launched sweep on this chain (or another launcher made it): the token's first transfers,
    // oldest first, all share the launch transaction's hash.
    try {
      const r = await fetch(`${c.blockscout}/api?module=account&action=tokentx&contractaddress=${t.address}&sort=asc&page=1&offset=300`, {
        signal: AbortSignal.timeout(6000), headers: { accept: "application/json" }, cache: "no-store",
      });
      if (r.ok) {
        const j = (await r.json()) as { result?: { hash?: string; from?: string; to?: string; contractAddress?: string }[] };
        if (Array.isArray(j.result)) {
          const rows = j.result.filter((x) => String(x.contractAddress ?? "").toLowerCase() === t.address.toLowerCase());
          const first = rows[0]?.hash;
          // No rows = not indexed yet, not "no dev wallets": leave it unread so the next fallback (or ask) reads it.
          if (first) {
            transfers = rows.filter((x) => x.hash === first).map((x) => ({ from: String(x.from), to: String(x.to) }));
            source = "launch tx (Blockscout)";
          }
        }
      }
    } catch { /* unread */ }
  }
  if (!transfers) {
    // Neither the sweep nor Blockscout: find the deploy block and read the mint's transaction.
    // Bounded: the search keeps running behind a timeout and is memoised when it lands.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lb = await Promise.race([launchBlockOf(chainKey, t.address), new Promise<null>((r) => { timer = setTimeout(() => r(null), 9_000); })]).finally(() => clearTimeout(timer));
    if (lb) {
      transfers = lb.transfers;
      source = "launch tx (deploy block)";
    }
  }
  const base = { chain: chainKey, token: t.address, creator: t.creator };
  if (!transfers) return { ...base, linked: [], linkedRead: false, source: "creator only (launch tx unread)" };
  const linked = linkedFromLaunchTransfers(transfers, t.creator, await evmSystem(chainKey, t)).slice(0, 400);
  return remember(key, { ...base, linked, linkedRead: true, source });
}

/** A STARKPad launch's non-fee allocation wallets (team/reserve), canonical. The platform fee wallet
 *  is excluded whether or not the record flags it (older records did not). */
export function starknetLinked(l: Pick<StarknetLaunch, "creator" | "allocations">): string[] {
  // STARKPad's platform wallet (lib/starknet/v2.json platformRecipient) and the configured fee
  // wallet: a launch fee allocation, never the dev - older records do not carry the `fee` flag.
  const platform = [feeConfig().starknet, V2.platformRecipient].filter(Boolean).map(canonical);
  const linked = (l.allocations ?? [])
    .filter((a) => !a.fee && !platform.includes(canonical(a.to)))
    .map((a) => canonical(a.to))
    .filter((a) => a !== canonical(l.creator));
  return [...new Set(linked)];
}

/** Starknet: the registry's creator and non-fee allocations. */
export async function starknetDevWallets(token: string): Promise<DevWallets | null> {
  const l = await getLaunch(token);
  if (!l) return curveDevWallets(token);
  return { chain: "starknet", token: l.token, creator: l.creator, linked: starknetLinked(l), linkedRead: true, source: "registry allocations" };
}

/** A STARKPad bonding-curve launch (not in the registry): its creator, the wallet that launched it, and every
 *  wallet either of them paid a curve buy for (the launch bundle, and any later bundle funded from them). */
async function curveDevWallets(token: string): Promise<DevWallets | null> {
  const c = await readCurve(token).catch(() => null);
  if (!c) return null;
  const insiders = new Set([canonical(c.launch.creator), canonical(c.launch.launcher)]);
  const from = (await curveIndex().catch(() => [])).find((e) => canonical(e.token) === canonical(token))?.block;
  const trades = await curveTrades(token, from).catch(() => null);
  const linked = new Set<string>();
  // a buy the creator / launcher paid for, and any buy in the same transaction as one of their trades
  // (a bundle sent as one transaction where each wallet pays for itself)
  const insiderTx = new Set((trades ?? []).filter((t) => insiders.has(canonical(t.user)) || insiders.has(canonical(t.recipient))).map((t) => t.tx.toLowerCase()));
  for (const t of trades ?? []) {
    if (t.isBuy && (insiders.has(canonical(t.user)) || insiderTx.has(t.tx.toLowerCase()))) linked.add(canonical(t.recipient));
  }
  for (const a of insiders) linked.add(a);
  linked.delete(canonical(c.launch.creator));
  linked.delete("0x0");
  return { chain: "starknet", token: canonical(token), creator: c.launch.creator, linked: [...linked], linkedRead: trades !== null, source: "curve buys paid by the creator" };
}

/** Any network, by chain key + token address (the API's entry point). Null = not a launch here. */
export async function devWalletsFor(chain: string, address: string, known?: TokenSummary): Promise<DevWallets | null> {
  if (chain === "starknet") return starknetDevWallets(address);
  const c = CHAINS.find((x) => x.key === chain);
  if (c && c.kind !== "move") {
    const t = known ?? (await getToken(chain, address).catch(() => null));
    return t ? evmDevWallets(chain, t) : null;
  }
  if (!known) return null;
  if (c?.move?.vm === "sui") return suiDevWallets(chain, known);
  if (c?.move?.vm === "aptos") return aptosDevWallets(chain, known);
  return { chain, token: known.address, creator: known.creator, linked: [], linkedRead: false, source: "creator only" };
}
