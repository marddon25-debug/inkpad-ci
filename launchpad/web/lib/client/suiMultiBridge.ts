"use client";
// SUI <-> EVM MULTI-WALLET BRIDGE (browser side): one -> many, many -> one, many -> many between Sui
// (SUI, USDC) and the EVM majors, through LI.FI (Relay has no Sui). Every pair's route is quoted AND
// checked by /api/sui/bridge in one batched request (lib/sui/bridge.ts has the checks).
// Senders:
//   - pasted keys (Sui suiprivkey1… / 32-byte, or EVM 0x) held in THIS TAB'S MEMORY only; distinct
//     wallets sign and broadcast in parallel. One wallet's own transfers go one after another and each
//     after the first is re-quoted (a Sui tx pins its gas-coin versions; an EVM wallet its nonce);
//   - the connected wallet (Sui via dapp-kit, EVM via the app's wagmi wallet), one popup at a time.
// Sui is MAINNET here even though the pad itself is on testnet: bridges only exist on mainnet.
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { withBase } from "@/lib/basePath";
import { assetChainById } from "@/lib/assets";
import { NATIVE_EVM } from "@/lib/relayBuy";
import { planPairs, toRaw, type Mode } from "@/lib/client/multiBridge";
import { executeAssetBridge, type AssetQuote } from "@/lib/client/assetBridge";
import { getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { executeSuiTx, suiGraphql, type SuiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import {
  LIFI_SUI, SUI_GRAPHQL_MAINNET, SUI_KEEP_BACK, SUI_RPC_MAINNET, SUI_TYPE, checkEvmLifiTx, checkSuiTxStatic, suiKeypairOf,
  type BridgeAsset, type EvmAsset, type SuiKeyWallet,
} from "@/lib/sui/bridge";

export { toRaw };
export type { Mode };

/** A minimal mainnet "launchpad" config: only the network + endpoints are used (wallet provider, GraphQL, execute). */
export const SUI_MAINNET_LP: SuiLaunchpadConfig = {
  network: "mainnet", graphqlUrl: SUI_GRAPHQL_MAINNET, rpcUrl: SUI_RPC_MAINNET,
  packageId: "0x0", launchpadObject: "0x0", decimals: 6, nativeDecimals: 9,
};

export type BKey = SuiKeyWallet | { vm: "evm"; address: string; secret: string; amount?: string };
export type BPair = { from: string; to: string; amount: bigint; key: BKey | null };
export type BQuote = {
  tool: string; fromAmount: string; toAmount: string; toAmountMin: string; toDecimals: number; toSymbol: string;
  executionDuration: number; feeCostUSD: string; gasCostUSD: string; platformFeeBps: number; quotedAt: number; approvalAddress?: string;
  tx: { kind: "evm"; to: string; data: string; value: string; chainId: number } | { kind: "sui"; bytes: string };
};
export type BRow = { phase: "idle" | "quoting" | "signing" | "sent" | "filling" | "done" | "failed"; note?: string; quote?: BQuote; tx?: string; outTx?: string };
type QRes = { quote: BQuote } | { error: string };

/** The pairs a mode makes (multiBridge's planner; the sources here may be Sui keys). */
export function planBridge(mode: Mode, p: { sources: BKey[]; connected: string | null; dests: { address: string; amount?: string }[]; each: string; decimals: number }): { pairs: BPair[]; error?: string } {
  // planPairs only reads address/amount from a source and hands it back as `key`
  const r = planPairs(mode, { ...p, sources: p.sources as never });
  return { pairs: r.pairs.map((x) => ({ ...x, key: (x.key as unknown as BKey | null) ?? null })), error: r.error };
}

async function api<T>(body: unknown): Promise<T> {
  const r = await fetch(withBase("/api/sui/bridge"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok || j.error) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

/** Checked quotes for every pair, ≤100 per request. */
export async function quoteBridge(pairs: BPair[], from: BridgeAsset, to: BridgeAsset): Promise<QRes[]> {
  const out: QRes[] = [];
  for (let s = 0; s < pairs.length; s += 100) {
    const r = await api<{ results: QRes[] }>({ op: "quotes", from: from.key, to: to.key, pairs: pairs.slice(s, s + 100).map((p) => ({ from: p.from, to: p.to, amount: p.amount.toString() })) });
    out.push(...r.results);
  }
  return out;
}

// ── signing ──────────────────────────────────────────────────────────────────────────────
/** A connected Sui wallet's signer (from components/move/SuiTrade's useSuiSigner + signAndExecute). */
export type SuiWalletSign = (address: string, bytesB64: string) => Promise<string>;

function evmChain(chainId: number) {
  const c = assetChainById(chainId);
  if (!c?.rpc) throw new Error(`no RPC for chain ${chainId}`);
  return defineChain({ id: chainId, name: c.name, nativeCurrency: { name: c.coin ?? "ETH", symbol: c.coin ?? "ETH", decimals: 18 }, rpcUrls: { default: { http: [c.rpc] } } });
}

/** Belt and braces over the server's checks, right before signing. */
function recheck(q: BQuote, pair: BPair, src: BridgeAsset) {
  if (Date.now() - q.quotedAt > 90_000) throw new Error("quote expired - send again");
  if (q.tx.kind === "sui") {
    const st = checkSuiTxStatic(q.tx.bytes, { from: pair.from, evmRecipient: pair.to });
    if (!st.ok) throw new Error(st.reason);
  } else {
    const e = src as EvmAsset;
    const ck = checkEvmLifiTx({ tx: q.tx, approvalAddress: q.approvalAddress, chainId: e.chainId, native: e.currency === NATIVE_EVM, amount: pair.amount, from: pair.from, suiRecipient: pair.to });
    if (!ck.ok) throw new Error(ck.reason);
  }
}

async function signOne(q: BQuote, pair: BPair, src: BridgeAsset, suiWallet: SuiWalletSign | null): Promise<string> {
  recheck(q, pair, src);
  if (q.tx.kind === "sui") {
    if (pair.key) {
      if (pair.key.vm !== "sui") throw new Error("this route needs a Sui key");
      const kp = suiKeypairOf(pair.key.secret);
      if (kp.toSuiAddress() !== pair.from) throw new Error("key mismatch");
      const bytes = Uint8Array.from(atob(q.tx.bytes), (c) => c.charCodeAt(0));
      const signed = await kp.signTransaction(bytes);
      return (await executeSuiTx(SUI_MAINNET_LP, signed.bytes, signed.signature)).digest;
    }
    if (!suiWallet) throw new Error("Connect a Sui wallet first.");
    return suiWallet(pair.from, q.tx.bytes);
  }
  const e = src as EvmAsset;
  if (!pair.key) {
    // the connected EVM wallet: the app's existing LI.FI executor (switch chain, approve, send)
    if (getAccount(wagmiConfig).address?.toLowerCase() !== pair.from.toLowerCase()) throw new Error("Your wallet account changed since the quote - send again.");
    const aq: AssetQuote = {
      tool: q.tool, toolName: q.tool, fromAmount: q.fromAmount, toAmount: q.toAmount, toAmountMin: q.toAmountMin, executionDuration: q.executionDuration,
      approvalAddress: q.approvalAddress ?? "", gasCostUSD: q.gasCostUSD, feeCostUSD: q.feeCostUSD, fromAmountUSD: "", toAmountUSD: "", tx: q.tx,
    };
    return executeAssetBridge(aq, e.currency);
  }
  if (pair.key.vm !== "evm") throw new Error("this route needs an EVM key");
  const account = privateKeyToAccount(pair.key.secret as Hex);
  if (account.address.toLowerCase() !== pair.from.toLowerCase()) throw new Error("key mismatch");
  const chain = evmChain(q.tx.chainId);
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account, chain, transport: http() });
  if (e.currency !== NATIVE_EVM) {
    const spender = q.approvalAddress as Address;
    const have = await pub.readContract({ address: e.currency as Address, abi: erc20Abi, functionName: "allowance", args: [account.address, spender] });
    if (have < pair.amount) {
      const h = await wallet.writeContract({ address: e.currency as Address, abi: erc20Abi, functionName: "approve", args: [spender, pair.amount] });
      const rc = await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 500 });
      if (rc.status !== "success") throw new Error("approval reverted");
    }
  }
  const h = await wallet.sendTransaction({ to: q.tx.to as Address, data: q.tx.data as Hex, value: BigInt(q.tx.value) });
  const rc = await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 1_000 });
  if (rc.status !== "success") throw new Error(`deposit ${h} reverted`);
  return h;
}

/** Sign + send every quoted pair. Distinct key wallets run in parallel; one wallet's pairs run in
 *  order (each after the first re-quoted); connected-wallet pairs go one popup at a time. */
export async function sendBridge(pairs: BPair[], quotes: QRes[], src: BridgeAsset, dst: BridgeAsset, onRow: (i: number, s: Partial<BRow>) => void, suiWallet: SuiWalletSign | null): Promise<void> {
  const groups = new Map<string, number[]>();
  pairs.forEach((p, i) => {
    const q = quotes[i];
    if (!q || "error" in q) { onRow(i, { phase: "failed", note: q && "error" in q ? q.error : "no quote" }); return; }
    const g = `${p.key ? "k" : "w"}:${p.from.toLowerCase()}`;
    groups.set(g, [...(groups.get(g) ?? []), i]);
  });
  const runGroup = async (idx: number[]) => {
    for (const [n, i] of idx.entries()) {
      let q = (quotes[i] as { quote: BQuote }).quote;
      try {
        if (n > 0) { // the previous transfer moved this wallet's coins / nonce: fresh route
          onRow(i, { phase: "quoting" });
          const [r] = await quoteBridge([pairs[i]], src, dst);
          if ("error" in r) throw new Error(r.error);
          q = r.quote;
        }
        onRow(i, { phase: "signing", quote: q });
        const tx = await signOne(q, pairs[i], src, suiWallet);
        onRow(i, { phase: "sent", quote: q, tx });
      } catch (e) {
        onRow(i, { phase: "failed", quote: q, note: (e as { shortMessage?: string }).shortMessage ?? (e as Error).message?.slice(0, 140) });
      }
    }
  };
  const keyed = [...groups.entries()].filter(([g]) => g.startsWith("k:")).map(([, v]) => runGroup(v));
  for (const [g, v] of groups) if (g.startsWith("w:")) await runGroup(v);
  await Promise.all(keyed);
}

/** Every sent transfer to delivery: one batched LI.FI status request every 3 s, up to 40 min (Mayan ~20). */
export async function trackBridge(ids: { i: number; txHash: string }[], src: BridgeAsset, dst: BridgeAsset, onRow: (i: number, s: Partial<BRow>) => void, stop?: () => boolean): Promise<void> {
  const chainOf = (a: BridgeAsset) => (a.side === "sui" ? LIFI_SUI : String(a.chainId));
  let open = ids.slice();
  const t0 = Date.now();
  while (open.length && Date.now() - t0 < 40 * 60_000 && !stop?.()) {
    await new Promise((r) => setTimeout(r, 3_000));
    let res: { status: string; substatus?: string; outTx?: string }[] = [];
    try { res = (await api<{ results: typeof res }>({ op: "status", items: open.slice(0, 100).map((x) => ({ txHash: x.txHash, fromChain: chainOf(src), toChain: chainOf(dst) })) })).results; } catch { continue; }
    const still: typeof open = open.slice(100);
    open.slice(0, 100).forEach((x, k) => {
      const st = res[k]?.status ?? "UNKNOWN";
      if (st === "DONE") onRow(x.i, res[k].substatus === "REFUNDED" ? { phase: "failed", note: "refunded to the sender" } : { phase: "done", outTx: res[k].outTx });
      else if (st === "FAILED" || st === "INVALID") onRow(x.i, { phase: "failed", note: res[k].substatus || st.toLowerCase() });
      else { onRow(x.i, { phase: "filling" }); still.push(x); }
    });
    open = still;
  }
}

/** Spendable Sui balances (raw) of `coinType` per address, for "Max" (whole balance minus gas when SUI). */
export async function suiBalancesOf(addresses: string[], coinType: string): Promise<bigint[]> {
  const out: bigint[] = new Array(addresses.length).fill(0n);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, addresses.length) }, async () => {
    while (next < addresses.length) {
      const i = next++;
      try {
        const d = await suiGraphql<{ address: { balance: { totalBalance: string } | null } | null }>(SUI_MAINNET_LP,
          "query($a: SuiAddress!, $t: String!) { address(address: $a) { balance(coinType: $t) { totalBalance } } }", { a: addresses[i], t: coinType });
        out[i] = BigInt(d.address?.balance?.totalBalance ?? "0");
      } catch { /* unknown: 0 */ }
    }
  }));
  return out;
}
export const suiKeepBack = (coinType: string) => (coinType === SUI_TYPE ? SUI_KEEP_BACK : 0n);
export { toRaw as toRawAmount };
