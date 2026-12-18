import "server-only";
import { hexFelt, sameAddress, type SnCall } from "../../starknet/encode";
import { selector, snNonce, snRpc, StarknetRpcError } from "./rpc";

/**
 * Dry-runs a multicall from an account on CURRENT mainnet state (signature and fee skipped) so
 * the user sees what will happen, and a launch or swap that would revert never reaches the
 * wallet. Nothing is signed or sent here.
 */
export interface SnEvent {
  from: string;
  keys: string[];
  data: string[];
}

export interface Simulation {
  ok: boolean;
  revertReason?: string;
  /** The sender's own account contract refused the dry run in every calldata layout (an old
   *  account class). Still a failed check: it blocks like any other. */
  accountRejected?: boolean;
  /** Fee the transaction would cost, STRK base units (FRI). */
  feeFri: bigint;
  events: SnEvent[];
}

export const executeCalldata = (calls: SnCall[]): string[] => [
  hexFelt(calls.length),
  ...calls.flatMap((c) => [hexFelt(BigInt(c.contract_address)), selector(c.entry_point), hexFelt(c.calldata.length), ...c.calldata.map((x) => hexFelt(BigInt(x)))]),
];

/** Cairo-0 accounts (old Argent/Braavos proxies) take `__execute__(call_array, calldata)`:
 *  [n, (to, selector, offset, len) x n, total, ...all calldata]. Measured 2026-12-06: such an
 *  account fails every v3 dry run with the Cairo-1 layout and passes with this one (the node no
 *  longer accepts v1 transactions at all). */
export const executeCalldataLegacy = (calls: SnCall[]): string[] => {
  const head: string[] = [];
  const data: string[] = [];
  for (const c of calls) {
    head.push(hexFelt(BigInt(c.contract_address)), selector(c.entry_point), hexFelt(data.length), hexFelt(c.calldata.length));
    data.push(...c.calldata.map((x) => hexFelt(BigInt(x))));
  }
  return [hexFelt(calls.length), ...head, hexFelt(data.length), ...data];
};

/** The failure is raised inside the sender's own account and nowhere deeper (every frame of the
 *  trace is the sender: its proxy, then its implementation by library call). A route or token
 *  revert always has a frame at another contract. */
export function failedInAccountOnly(raw: string, sender: string): boolean {
  // The account ran the calls and one of them failed inside it (Argent wraps that as multicall-failed with the inner
  // reason after it; a short balance reads the same in any account): the trade failed, the account didn't refuse the
  // layout. Measured 2026-12-09: a 20 STRK buy from an Argent wallet holding 16.4 showed only the account's own frame
  // and was told "account version can't be checked" instead of "not enough STRK".
  if (/multicall-failed|insufficient balance|u256_sub Overflow/i.test(raw)) return false;
  const addrs = [...raw.matchAll(/contract address: (0x[0-9a-fA-F]+)/g)].map((m) => m[1]);
  if (!addrs.length) return false;
  try { return addrs.every((a) => BigInt(a) === BigInt(sender)); } catch { return false; }
}

/** Raw node text (traces, class hashes, pc offsets) is never shown to a user. */
export const RAW_RPC_TEXT = /Transaction execution has failed|Error in the called contract|Error in a library call|Cairo traceback|Error at pc=|class hash: 0x|Unknown location \(pc=/i;
export const SIM_FAILED_SENTENCE = "This trade would fail on chain right now. Try a smaller amount or another token.";
export const ACCOUNT_VERSION_SENTENCE = "Your wallet's account version can't be checked here yet. Update or upgrade the account in your wallet app, then try again.";
/** Sentences callers pass through as they are (no "would fail:" prefix); translated on the client. */
export const SIM_SENTENCES = new Set([SIM_FAILED_SENTENCE, ACCOUNT_VERSION_SENTENCE]);

/** Which calldata layout an account takes (learned from its first dry run). */
const layout = new Map<string, "legacy">();

export class AccountNotDeployedError extends Error {
  status = 409;
  expose = true;
  constructor() {
    super("your Starknet account isn't deployed yet - send any transaction from your wallet once (Argent and Braavos deploy it then), then try again");
  }
}

export async function simulateCalls(sender: string, calls: SnCall[]): Promise<Simulation> {
  const nonce = await snNonce(sender);
  if (nonce === null) throw new AccountNotDeployedError();
  const k = hexFelt(BigInt(sender));
  const first = layout.get(k) === "legacy" ? "legacy" : "modern";
  const a = await simulateOnce(sender, nonce, calls, first);
  if (a.sim.ok || !failedInAccountOnly(a.raw, sender)) return a.sim;
  // The account itself refused it: try the other calldata layout once.
  const other = first === "legacy" ? "modern" : "legacy";
  const b = await simulateOnce(sender, nonce, calls, other);
  if (b.sim.ok || !failedInAccountOnly(b.raw, sender)) {
    if (other === "legacy") layout.set(k, "legacy");
    else layout.delete(k);
    if (layout.size > 5_000) layout.delete(layout.keys().next().value!);
    return b.sim;
  }
  return { ok: false, accountRejected: true, revertReason: ACCOUNT_VERSION_SENTENCE, feeFri: 0n, events: [] };
}

async function simulateOnce(sender: string, nonce: bigint, calls: SnCall[], kind: "modern" | "legacy"): Promise<{ sim: Simulation; raw: string }> {
  const big = { max_amount: "0x0", max_price_per_unit: "0x0" };
  const tx = {
    type: "INVOKE",
    version: "0x3",
    sender_address: hexFelt(BigInt(sender)),
    calldata: kind === "legacy" ? executeCalldataLegacy(calls) : executeCalldata(calls),
    signature: [],
    nonce: hexFelt(nonce),
    resource_bounds: { l1_gas: big, l1_data_gas: big, l2_gas: { max_amount: "0x2540be400", max_price_per_unit: "0x0" } },
    tip: "0x0",
    paymaster_data: [],
    account_deployment_data: [],
    nonce_data_availability_mode: "L1",
    fee_data_availability_mode: "L1",
  };
  let out: Array<{ transaction_trace?: { execute_invocation?: Invocation & { revert_reason?: string } }; fee_estimation?: { overall_fee?: string } }>;
  try {
    // Against the block being built (pre_confirmed): the app treats a pre-confirmed transaction as landed, so a
    // follow-up (the next bundle chunk, a sell right after a buy) must see it, with the nonce snNonce read there.
    const sim = (block_id: string) => snRpc<typeof out>("starknet_simulateTransactions", { block_id, transactions: [tx], simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"] }, { timeoutMs: 20_000 });
    out = await sim("pre_confirmed").catch((e) => {
      // a node without pre_confirmed (block not found / invalid params): "latest"
      if (e instanceof StarknetRpcError && (e.code === 24 || e.code === -32602)) return sim("latest");
      throw e;
    });
  } catch (e) {
    // Node-level execution failures (code 41) are reverts with a reason, not outages.
    if (e instanceof StarknetRpcError) {
      const raw = JSON.stringify(e.data ?? e.message);
      return { sim: { ok: false, revertReason: readable(raw), feeFri: 0n, events: [] }, raw };
    }
    throw e;
  }
  const inv = out?.[0]?.transaction_trace?.execute_invocation;
  if (!inv) return { sim: { ok: false, revertReason: "the node returned no trace", feeFri: 0n, events: [] }, raw: "" };
  if (inv.revert_reason) return { sim: { ok: false, revertReason: readable(inv.revert_reason), feeFri: 0n, events: [] }, raw: inv.revert_reason };
  const events: SnEvent[] = [];
  walk(inv, events);
  return { sim: { ok: true, feeFri: BigInt(out[0].fee_estimation?.overall_fee ?? "0x0"), events }, raw: "" };
}

interface Invocation {
  contract_address: string;
  events?: { keys: string[]; data: string[]; order?: number }[];
  calls?: Invocation[];
}
function walk(inv: Invocation, out: SnEvent[]) {
  const mine = (inv.events ?? []).map((e) => ({ ...e, from: inv.contract_address }));
  const kids: SnEvent[] = [];
  for (const c of inv.calls ?? []) walk(c, kids);
  // Keep execution order: events carry an `order` within their call; children run in between.
  out.push(...[...mine, ...kids]);
}

/** Pulls the human part out of a Cairo panic ("0x...('UNAUTHORIZED')" / short-string felts). */
export function readable(s: string): string {
  // The innermost meaningful reason: nested calls wrap it in generic markers that carry no
  // information (ENTRYPOINT_FAILED, multicall failed), which used to win and hide it.
  const GENERIC = /^(ENTRYPOINT_FAILED|ENTRYPOINT_NOT_FOUND|argent\/multicall-failed|multicall-failed|Failure)$/i;
  const quoted = [...s.matchAll(/\('([^']{2,80})'\)/g)].map((m) => m[1]).filter((x) => !GENERIC.test(x.trim()));
  if (quoted.length) return quoted[quoted.length - 1];
  const strings = [...s.matchAll(/"([A-Za-z][A-Za-z0-9_ :.-]{3,80})"/g)].map((m) => m[1]).filter((x) => !/^(0x|execution|Error|Revert)/i.test(x));
  const last = strings[strings.length - 1];
  if (last && !RAW_RPC_TEXT.test(last)) return last.slice(0, 200);
  // Nothing readable: never the raw trace.
  return RAW_RPC_TEXT.test(s) || s.length > 200 ? SIM_FAILED_SENTENCE : s;
}

const TRANSFER = selector("Transfer");

/** Net token movement for `owner` across events: both ERC-20 Transfer layouts (Cairo 1 keys
 *  [Transfer, from, to] data [low, high]; Cairo 0 keys [Transfer] data [from, to, low, high]). */
export function tokenDeltas(events: SnEvent[], owner: string): Map<string, bigint> {
  const d = new Map<string, bigint>();
  for (const e of events) {
    if (!e.keys.length || BigInt(e.keys[0]) !== BigInt(TRANSFER)) continue;
    let from: string, to: string, lo: string, hi: string;
    if (e.keys.length === 3 && e.data.length === 2) [from, to, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) [from, to, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
    else continue; // an ERC-721 Transfer (token id in keys) or something else
    const amt = BigInt(lo) + (BigInt(hi) << 128n);
    const k = "0x" + BigInt(e.from).toString(16).padStart(64, "0");
    if (sameAddress(to, owner)) d.set(k, (d.get(k) ?? 0n) + amt);
    if (sameAddress(from, owner)) d.set(k, (d.get(k) ?? 0n) - amt);
  }
  return d;
}
