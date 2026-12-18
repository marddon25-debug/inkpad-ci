// The browser's own check of a bridge-out before any wallet signs it: the transaction must pay out where the user
// chose. Circle CCTP: the mint recipient sits in the burn's calldata. Layerswap: the swap record (keyless
// GET /swaps/{id}, CORS *) names the destination and the sequence number the signed watch carries.
// Best effort, never an alert by itself: a record the browser can't read (a swap the server made with its partner key
// is app-scoped, so the keyless read answers 404; a timeout; a network error) is skipped quietly and the server's own
// checks stand (lib/server/starknet/bridge.ts checkDeposit). Only a PROVEN mismatch stops the send.
import { LAYERSWAP_API, isLayerswapDepositWallet, swapRecordProblem, watchedSequence } from "@/lib/starknet/layerswap";
import { expectLayerswapDeposit } from "@/lib/starknet/signPolicy";

interface Call { contract_address: string; entry_point: string; calldata: string[] }

export const OUT_DEST_MISMATCH = "This bridge would pay a different address than the one you entered, so STARKPad stopped it. Nothing was sent.";

/** The EVM address a Circle burn mints to (its u256 mint_recipient), or null when the calls hold no single burn. */
export function cctpMintRecipient(calls: readonly Call[]): string | null {
  const b = calls.filter((c) => c.entry_point === "deposit_for_burn_with_hook" || c.entry_point === "deposit_for_burn");
  if (b.length !== 1) return null;
  try {
    const v = BigInt(b[0].calldata[3]) + (BigInt(b[0].calldata[4]) << 128n);
    return v > 0n && v < 1n << 160n ? "0x" + v.toString(16).padStart(40, "0") : null;
  } catch {
    return null;
  }
}

const verified = new Map<string, { sequence: bigint; at: number }>();
/** How long a record this browser read stays good for registering its deposit (the user signs right after). */
export const VERIFIED_TTL_MS = 5 * 60_000;
/** Stocks audit round 2 M-10 (Starknet M3): the bridge registers its Layerswap deposit with the signing policy, so a
 *  deposit above the per-swap cap signs without the extra sheet, only when ALL hold: outDestinationProblem read this
 *  swap's record in this browser and its destination and sequence matched; the calls hold exactly one transfer to a
 *  known Layerswap deposit wallet plus that watch; the transfer is in the token the user chose and at most the amount
 *  they entered (`want`). Anything else registers nothing: the cap or the sheet decides, as before. true = registered. */
export function expectVerifiedLayerswap(self: string, made: { id: string; calls: readonly Call[] }, want: { token: string; maxRaw: bigint | null }, now: number = Date.now()): boolean {
  const v = verified.get(made.id);
  if (!v || now - v.at > VERIFIED_TTL_MS || want.maxRaw === null || want.maxRaw <= 0n) return false;
  const seq = watchedSequence(made.calls);
  if (seq === null || seq !== v.sequence) return false;
  const pays = made.calls.filter((c) => c.entry_point === "transfer" && c.calldata.length === 3 && isLayerswapDepositWallet(c.calldata[0]));
  if (pays.length !== 1) return false;
  let raw: bigint, token: bigint;
  try { raw = BigInt(pays[0].calldata[1]) + (BigInt(pays[0].calldata[2]) << 128n); token = BigInt(pays[0].contract_address); } catch { return false; }
  try { if (token !== BigInt(want.token)) return false; } catch { return false; }
  if (raw <= 0n || raw > want.maxRaw) return false;
  expectLayerswapDeposit(self, { token: pays[0].contract_address, raw, to: pays[0].calldata[0], sequence: seq }, now);
  verified.delete(made.id);
  return true;
}

/** "" when the transaction pays the address the user entered (or that can't be read), else the sentence to show. */
export async function outDestinationProblem(made: { id: string; calls: readonly Call[] }, want: { dest: string; type: string }, fetcher: typeof fetch = fetch): Promise<string> {
  const dest = want.dest.trim();
  if (!dest) return "";
  const mint = cctpMintRecipient(made.calls);
  if (mint !== null) return want.type === "evm" && mint !== dest.toLowerCase() ? OUT_DEST_MISMATCH : "";
  const sequence = watchedSequence(made.calls);
  if (sequence === null || !/^[0-9a-f-]{36}$/i.test(made.id)) return "";
  try {
    const r = await fetcher(`${LAYERSWAP_API}/swaps/${made.id}`, { cache: "no-store", signal: AbortSignal.timeout(4_000) });
    if (!r.ok) return "";
    const rec = await r.json();
    if (swapRecordProblem(rec, { dest, type: want.type, sequence })) return OUT_DEST_MISMATCH;
    // stocks audit round 2 M-10 (Starknet M3): remember a record this browser read whose destination and sequence
    // both matched (a record missing either is not remembered), for expectVerifiedLayerswap below
    const swap = (rec as { data?: { swap?: { destination_address?: unknown; metadata?: { sequence_number?: unknown } | null } } } | null)?.data?.swap;
    if (typeof swap?.destination_address === "string" && swap.destination_address.trim() && swap.metadata?.sequence_number !== undefined && swap.metadata?.sequence_number !== null) {
      verified.set(made.id, { sequence, at: Date.now() });
      if (verified.size > 16) verified.delete(verified.keys().next().value as string);
    }
    return "";
  } catch {
    return "";
  }
}
