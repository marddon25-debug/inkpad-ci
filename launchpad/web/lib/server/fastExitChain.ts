import "server-only";
// What the two chains say about the fast-exit pairs (lib/bridge/fastExit.ts): is a pair deployed, which orders are
// open, how much of each HyperEVM has already paid. One incremental reader per asset: the first read covers the last
// ~2.5 h of Elysium blocks (an order lives at most 1 h), every later read only the new blocks. Shared by the public
// order list (lib/server/fastExitOrders.ts) and UniPad's own reserve (lib/server/fastExitFiller.ts).
import { createPublicClient, defineChain, fallback, http, keccak256, type Address } from "viem";
import { ELYSIUM_PUBLIC_RPC } from "@/lib/elysium/rpcProxy";
import { FAST_EXIT_L2_ABI, FAST_EXIT_PAIRS, FAST_EXIT_RX_ABI, orderKey, type FastAsset } from "@/lib/bridge/fastExit";

export const hyperevmChain = defineChain({ id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } } });
export const elysiumChain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [ELYSIUM_PUBLIC_RPC] } } });
// FASTEXIT_HYPEREVM_RPC / FASTEXIT_ELYSIUM_RPC (server env): use ONLY that endpoint for the chain. For a private RPC in
// production (the public ones rate-limit), and for the fork rehearsal (scripts/fastexit-filler-rehearse.mjs), where
// falling back to a public node would mix a fork with mainnet.
const only = (k: string) => { const u = process.env[k]?.trim(); return u && /^https?:\/\//.test(u) ? u : null; };
/** Where a signed Elysium transaction is posted (the sequencer's RPC). */
export const ELYSIUM_SEND_RPC = only("FASTEXIT_ELYSIUM_RPC") ?? ELYSIUM_PUBLIC_RPC;
export const hyperevmTransport = only("FASTEXIT_HYPEREVM_RPC")
  ? http(only("FASTEXIT_HYPEREVM_RPC")!, { timeout: 15_000 })
  : fallback([http("https://rpc.hyperliquid.xyz/evm", { timeout: 8_000 }), http("https://rpc.hypurrscan.io", { timeout: 8_000 }), http("https://hyperliquid.drpc.org", { timeout: 8_000 })]);
export const elysiumTransport = only("FASTEXIT_ELYSIUM_RPC")
  ? http(only("FASTEXIT_ELYSIUM_RPC")!, { timeout: 15_000 })
  : fallback([http(ELYSIUM_PUBLIC_RPC, { timeout: 8_000 }), http("https://rpc-live.boxa.club", { timeout: 8_000 })]);
export const hyperevm = createPublicClient({ chain: hyperevmChain, transport: hyperevmTransport });
export const elysium = createPublicClient({ chain: elysiumChain, transport: elysiumTransport });
/** Multicall3, deployed on both chains (read 2026-11-10). */
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** Elysium makes blocks on demand: 4.29M in the 22 days to 2026-11-10 = 2.25/s on average, so 20k blocks ≈ 2.5 h,
 *  which still covers the longest wait a user can pick (1 h) when the chain runs twice as busy. */
const LOOKBACK = 20_000n;
const WINDOW = 2_000n; // the public node refuses much wider getLogs ranges

export interface KnownOrder { id: bigint; user: Address; recipient: Address; amount: bigint; deadline: bigint; block: bigint }
interface Book { next: bigint | null; orders: Map<string, KnownOrder>; at: number; run: Promise<void> | null }
/** "ok": both chains hold exactly the reviewed code. "absent": not deployed (yet). "mismatch": some OTHER code sits at
 *  the address on a chain: never used, and shown to the owner. "unread": a chain didn't answer. */
export type PairCode = "ok" | "absent" | "mismatch" | "unread";
const G = globalThis as { __fastExitChain?: { live: Partial<Record<FastAsset, { at: number; v: PairCode }>>; book: Partial<Record<FastAsset, Book>> } };
const S = (G.__fastExitChain ??= { live: {}, book: {} });

/** What sits at the pair's address on both chains, compared by hash with the reviewed contracts
 *  (FAST_EXIT_PAIRS[asset].codeHash). "ok" is remembered for good (code can't change); anything else for 30 s. */
export async function pairCode(asset: FastAsset): Promise<PairCode> {
  const hit = S.live[asset];
  if (hit && (hit.v === "ok" || Date.now() - hit.at < 30_000)) return hit.v;
  const pair = FAST_EXIT_PAIRS[asset];
  let v: PairCode = "unread";
  try {
    const [a, b] = await Promise.all([hyperevm.getCode({ address: pair.address }), elysium.getCode({ address: pair.address })]);
    const has = (c: string | undefined) => (c?.length ?? 0) > 2;
    if (!has(a) || !has(b)) v = "absent";
    else v = keccak256(a!) === pair.codeHash[999] && keccak256(b!) === pair.codeHash[99901] ? "ok" : "mismatch";
  } catch { /* unread: not live, and asked again soon */ }
  S.live[asset] = { at: Date.now(), v };
  return v;
}
/** The pair may be used: both halves are deployed AND are exactly the reviewed code. */
export const pairLive = async (asset: FastAsset): Promise<boolean> => (await pairCode(asset)) === "ok";

/** Every order opened in the last ~2.5 h, from Elysium's own Opened logs. Reads at most once per 2 s per asset. */
export async function syncBook(asset: FastAsset): Promise<KnownOrder[]> {
  const b = (S.book[asset] ??= { next: null, orders: new Map(), at: 0, run: null });
  if (!b.run && Date.now() - b.at >= 2_000) {
    b.run = (async () => {
      const address = FAST_EXIT_PAIRS[asset].address;
      const head = await elysium.getBlockNumber();
      const floor = head > LOOKBACK ? head - LOOKBACK : 0n;
      const opened = FAST_EXIT_L2_ABI.find((x) => x.type === "event" && x.name === "Opened")!;
      for (let f = b.next !== null && b.next > floor ? b.next : floor; f <= head; f += WINDOW) {
        const to = f + WINDOW - 1n > head ? head : f + WINDOW - 1n;
        const logs = (await elysium.getLogs({ address, event: opened as never, fromBlock: f, toBlock: to })) as unknown as { blockNumber: bigint; args: { id: bigint; user: Address; recipient: Address; amount: bigint; deadline: bigint } }[];
        for (const l of logs) b.orders.set(l.args.id.toString(), { ...l.args, block: l.blockNumber });
        b.next = to + 1n; // a window that failed is read again next time: the cursor only passes what was read
      }
      const now = BigInt(Math.floor(Date.now() / 1000));
      for (const [k, o] of b.orders) if (o.deadline + 10_800n < now) b.orders.delete(k);
      b.at = Date.now();
    })().finally(() => { b.run = null; });
  }
  if (b.run) await b.run;
  return [...b.orders.values()];
}

/** HyperEVM's filled(key) for each order: what its recipient has already been paid. null = that read didn't answer. */
export async function filledOnHyperEvm(asset: FastAsset, orders: KnownOrder[]): Promise<(bigint | null)[]> {
  if (!orders.length) return [];
  const address = FAST_EXIT_PAIRS[asset].address;
  const res = await hyperevm.multicall({ multicallAddress: MULTICALL3, allowFailure: true, contracts: orders.map((o) => ({ address, abi: FAST_EXIT_RX_ABI, functionName: "filled", args: [orderKey(address, o)] }) as const) });
  return res.map((r) => (r.status === "success" ? (r.result as bigint) : null));
}
