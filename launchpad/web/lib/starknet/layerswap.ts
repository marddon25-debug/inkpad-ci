// Layerswap's Starknet deposit (bridging OUT of Starknet, the wallet-transfer flow): two calls in ONE transaction,
//   1. token.transfer(<Layerswap deposit wallet>, amount)
//   2. <Layerswap watchdog>.watch(sequence_number)        (the swap's metadata.sequence_number, an int64)
// Confirmed 2026-12-10:
//   - watchdog: Layerswap GET /api/v2/networks -> STARKNET_MAINNET.metadata.watchdog_contract, and
//     docs/STOCK_ROUTE_B_LAYERSWAP.md §3 (one function, watch(felt252), no upgrade entry point);
//   - deposit wallets: the transfer recipient in Layerswap's own Starknet deposits, read on chain (45 watch events,
//     blocks 19,239,490-19,259,490): 0x019252b1… in 18 of the 21 plain multicalls (many senders, every route,
//     STARKPad's own bridge-outs included; the one in the doc), 0x04c3c8a1… in 3 (one sender). Every sampled
//     transaction is the input of a completed swap in Layerswap's explorer API.
// Pure (no imports): the STARKPad account's signing guard (client), the bridge server and the tests share it.

export const LAYERSWAP_API = "https://api.layerswap.io/api/v2";
export const LAYERSWAP_SN_WATCHDOG = "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4";
export const LAYERSWAP_SN_DEPOSIT_WALLETS: readonly string[] = [
  "0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a",
  "0x04c3c8a1c1c100b76688433d0e35ad1830b72c1757dca5d3ce4bea4ad28120a9",
];

const felt = (v: unknown): bigint | null => {
  try {
    const s = String(v ?? "").trim();
    if (!/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(s)) return null;
    return BigInt(s);
  } catch {
    return null;
  }
};
const same = (a: unknown, b: string) => { const x = felt(a); return x !== null && x === BigInt(b); };
export const isLayerswapDepositWallet = (a: unknown): boolean => LAYERSWAP_SN_DEPOSIT_WALLETS.some((w) => same(a, w));
export const isLayerswapWatchdog = (a: unknown): boolean => same(a, LAYERSWAP_SN_WATCHDOG);

/** A swap's sequence number (int64, above 0) from Layerswap's record or a felt, or null. */
export function layerswapSequence(v: unknown): bigint | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null;
  if (typeof v === "bigint") return v > 0n && v < 1n << 63n ? v : null;
  const n = felt(v);
  return n !== null && n > 0n && n < 1n << 63n ? n : null;
}

/**
 * The server's check of Layerswap's Starknet deposit (Layerswap's `call_data`, before it reaches a wallet): exactly
 * [token.transfer(a known deposit wallet, raw), watchdog.watch(the swap's sequence number)]. "" when it is, else the
 * reason (said in "the bridge's deposit didn't check out (<reason>)").
 */
export function layerswapDepositProblem(calls: unknown, w: { token: string | null; raw: bigint; sequence: unknown }): string {
  if (!Array.isArray(calls) || calls.length !== 2) return "call count";
  const [t, watch] = calls as { contractAddress?: unknown; entrypoint?: unknown; calldata?: unknown }[];
  const td = Array.isArray(t?.calldata) ? t.calldata : [];
  if (!w.token || !same(t?.contractAddress, w.token) || t.entrypoint !== "transfer" || td.length !== 3) return "token transfer";
  const lo = felt(td[1]), hi = felt(td[2]);
  if (lo === null || hi === null || lo + (hi << 128n) !== w.raw) return "amount";
  if (!isLayerswapDepositWallet(td[0])) return "deposit address";
  const wd = Array.isArray(watch?.calldata) ? watch.calldata : [];
  if (watch?.entrypoint !== "watch" || wd.length !== 1) return "watch call";
  if (!isLayerswapWatchdog(watch.contractAddress)) return "watch contract";
  const seq = layerswapSequence(w.sequence);
  if (seq === null || felt(wd[0]) !== seq) return "swap id";
  return "";
}

interface CallLike { contract_address: string; entry_point: string; calldata: string[] }
/** The sequence number a call list's Layerswap watch carries (a bridge-out), or null when it has none. */
export function watchedSequence(calls: readonly CallLike[]): bigint | null {
  const w = calls.filter((c) => isLayerswapWatchdog(c.contract_address) && c.entry_point === "watch");
  return w.length === 1 && w[0].calldata.length === 1 ? layerswapSequence(w[0].calldata[0]) : null;
}

/** The same destination address in its network's own form (hex case-blind, Solana's base58 exact). Networks whose
 *  addresses have several valid spellings (TON's bounceable forms, bech32 case) are not compared: a false "different
 *  address" would block a good send, and the server's own checks stand. */
function sameDest(got: string, want: string, type: string): boolean {
  if (type === "starknet") { const a = felt(got), b = felt(want); return a !== null && a === b; }
  if (type === "evm") return got.toLowerCase() === want.toLowerCase();
  if (type === "solana") return got === want;
  return true;
}

/**
 * The browser's check of Layerswap's swap record (GET /swaps/{id}) against what the user chose: the destination
 * address and the sequence number the signed watch carries. "" when they match, else what differs. A field the
 * record doesn't carry is not compared (the server's own check stands for it).
 */
export function swapRecordProblem(record: unknown, want: { dest: string; type: string; sequence: bigint | null }): string {
  const swap = (record as { data?: { swap?: unknown } } | null)?.data?.swap as { destination_address?: unknown; metadata?: { sequence_number?: unknown } | null } | undefined;
  if (!swap || typeof swap !== "object") return "";
  const dest = typeof swap.destination_address === "string" ? swap.destination_address.trim() : "";
  if (dest && want.dest && !sameDest(dest, want.dest.trim(), want.type)) return "destination";
  const seq = layerswapSequence(swap.metadata?.sequence_number);
  if (seq !== null && want.sequence !== null && seq !== want.sequence) return "swap id";
  return "";
}
