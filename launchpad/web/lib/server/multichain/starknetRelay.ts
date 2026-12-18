// FAST LANE into Starknet, server side (lib/multichain/starknetRelay.ts has the why and the pure parts). Given an Arc
// transaction that moved a UniPad token to Starknet, wait for both validator signatures (polled every 400 ms), then
// deliver it with Mailbox.process from UniPad's relayer account. Hyperlane's own relayer stays the fallback: whoever
// delivers first wins, the other is a no-op. Only messages to copies that use UniPad's ISM are relayed (we pay their gas).
// Env: MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET + MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET (a Starknet account with STRK);
// optional MULTICHAIN_RELAY_ARC_RPC (default Arc's public endpoint: Tenderly's gateway refuses some calls).
import { Account, RpcProvider } from "starknet";
import { createPublicClient, http, parseAbi, parseEventLogs, type Hex } from "viem";
import { STARKNET_WARP } from "../../multichain/starknet";
import { checkpointUrls, decodeMessage, fastMetadata, messageId, processCalldata, FAST_ORIGINS, type HypMessage, type SignedCheckpoint } from "../../multichain/starknetRelay";
import { snCall, starknetNodes } from "../starknet/rpc";
import { u256 } from "../../starknet/encode";
import { redactUrls } from "../redactUrls";

const W = STARKNET_WARP.mainnet;
const ORIGIN_RPC: Record<number, string> = {
  5042: process.env.MULTICHAIN_RELAY_ARC_RPC || "https://rpc.mainnet.arc.io",
  4663: process.env.MULTICHAIN_RELAY_RH_RPC || "https://rpc.mainnet.chain.robinhood.com",
};
const EVENTS = parseAbi([
  "event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)",
  "event InsertedIntoTree(bytes32 messageId, uint32 index)",
]);

export interface RelayResult { messageId: Hex; delivered: boolean; by: "unipad" | "hyperlane" | null; signedMs: number | null; ms: number; tx?: string; error?: string }

export const relayerConfigured = () => !!(process.env.MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET && process.env.MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET);

const delivered = async (id: Hex) => BigInt((await snCall(W.mailbox, "delivered", u256(BigInt(id))))[0]) !== 0n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchCheckpoint(url: string): Promise<SignedCheckpoint | null> {
  const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(3_000) }).catch(() => null);
  if (!r || !r.ok) return null;
  return (await r.json().catch(() => null)) as SignedCheckpoint | null;
}

/** Every Starknet-bound message an origin transaction dispatched, each with its merkle index (a fast-lane send has two:
 *  the Warp transfer, then the intent). */
export async function readDispatches(origin: number, tx: Hex): Promise<{ msg: HypMessage; index: number }[]> {
  const rpc = ORIGIN_RPC[origin];
  if (!rpc) return [];
  const pc = createPublicClient({ transport: http(rpc) });
  const rc = await pc.getTransactionReceipt({ hash: tx });
  const logs = parseEventLogs({ abi: EVENTS, logs: rc.logs });
  const out: { msg: HypMessage; index: number }[] = [];
  for (const d of logs) {
    if (d.eventName !== "Dispatch" || Number(d.args.destination) !== W.domain) continue;
    const msg = decodeMessage(d.args.message);
    const id = messageId(msg);
    const ins = logs.find((l) => l.eventName === "InsertedIntoTree" && l.args.messageId.toLowerCase() === id.toLowerCase());
    if (ins && ins.eventName === "InsertedIntoTree") out.push({ msg, index: Number(ins.args.index) });
  }
  return out;
}

/** What we pay Starknet gas for (review 2026-11-03: a recipient merely CLAIMING UniPad's ISM is not enough - anyone
 *  could make us pay for their contract): a listed mirror copy, sent by ITS OWN Arc router; or the fast lane's intent,
 *  sent by the Arc lane. Everything else is left to Hyperlane's relayer. */
async function allowed(origin: number, m: HypMessage): Promise<boolean> {
  if (origin !== 5042) return false;
  const lane = process.env.MULTICHAIN_FASTLANE_STARKNET, arcLane = process.env.MULTICHAIN_FASTLANE_ARC;
  if (lane && arcLane && BigInt(m.recipient) === BigInt(lane) && BigInt(m.sender) === BigInt(arcLane)) return true;
  const { mirrorTokens } = await import("../starknet/mirrors");
  const mirrors = await mirrorTokens().catch(() => []);
  return mirrors.some((x) => BigInt(x.copy) === BigInt(m.recipient) && BigInt(x.arcRouter) === BigInt(m.sender));
}

const inFlight = new Map<string, Promise<RelayResult>>();

/** Deliver `tx`'s Starknet message as soon as it is signed (≤ `waitMs`). One run per message id at a time. */
export function relayToStarknet(origin: number, tx: Hex, waitMs = 150_000): Promise<RelayResult> {
  const key = `${origin}:${tx.toLowerCase()}`;
  let p = inFlight.get(key);
  if (!p) {
    p = run(origin, tx, waitMs).finally(() => setTimeout(() => inFlight.delete(key), 60_000));
    inFlight.set(key, p);
  }
  return p;
}

async function run(origin: number, tx: Hex, waitMs: number): Promise<RelayResult> {
  const t0 = Date.now();
  if (!FAST_ORIGINS[origin]) throw new Error("No fast lane from that chain.");
  if (!relayerConfigured()) throw new Error("The Starknet relayer isn't configured.");
  const found = await readDispatches(origin, tx);
  const mine = (await Promise.all(found.map(async (d) => ((await allowed(origin, d.msg)) ? d : null)))).filter((d): d is { msg: HypMessage; index: number } => !!d);
  if (!mine.length) throw new Error(found.length ? "Not a UniPad copy or lane: left to Hyperlane." : "That transaction sent nothing to Starknet.");
  const ids = mine.map((d) => messageId(d.msg));
  const base = { messageId: ids[ids.length - 1], signedMs: null as number | null };
  const metas: (Hex | null)[] = mine.map(() => null);
  const cps: (SignedCheckpoint | null)[][] = mine.map(() => []);
  // every message signed (both validators), or delivered by Hyperlane meanwhile
  while (Date.now() - t0 < waitMs) {
    const done = await Promise.all(ids.map((id) => delivered(id).catch(() => false)));
    if (done.every(Boolean)) return { ...base, delivered: true, by: "hyperlane", ms: Date.now() - t0 };
    await Promise.all(mine.map(async (d, i) => {
      if (metas[i] || done[i]) return;
      const urls = checkpointUrls(origin, d.index);
      cps[i] = await Promise.all(urls.map((u, k) => (cps[i][k] ? Promise.resolve(cps[i][k]) : fetchCheckpoint(u))));
      if (cps[i].every(Boolean)) {
        metas[i] = await fastMetadata(d.msg, cps[i] as SignedCheckpoint[]).catch(() => null);
        if (!metas[i]) cps[i] = []; // a stale or foreign checkpoint: read again
      }
    }));
    if (mine.every((_, i) => metas[i] || done[i])) break;
    await sleep(400);
  }
  const todo = mine.map((d, i) => ({ d, meta: metas[i], id: ids[i] })).filter((x) => x.meta);
  const pending = await Promise.all(todo.map((x) => delivered(x.id).catch(() => false)));
  const send = todo.filter((_, i) => !pending[i]);
  if (!send.length) {
    const all = (await Promise.all(ids.map((id) => delivered(id).catch(() => false)))).every(Boolean);
    return { ...base, delivered: all, by: all ? "hyperlane" : null, ms: Date.now() - t0, error: all ? undefined : "not signed in time" };
  }
  const signedMs = Date.now() - t0;
  const provider = new RpcProvider({ nodeUrl: starknetNodes()[0] });
  const acct = new Account({ provider, address: process.env.MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET!, signer: process.env.MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET! });
  try {
    // ONE transaction, in dispatch order (a fast-lane intent lands with its copies)
    const r = await acct.execute(send.map((x) => ({ contractAddress: W.mailbox, entrypoint: "process", calldata: processCalldata(x.meta!, x.d.msg) })));
    // pre-confirmed is enough to show it: the copy's balance reads it from the pending state
    const rc = await provider.waitForTransaction(r.transaction_hash, { retryInterval: 500, successStates: ["PRE_CONFIRMED", "ACCEPTED_ON_L2", "ACCEPTED_ON_L1"] as never });
    const ok = (rc as { execution_status?: string }).execution_status !== "REVERTED";
    const all = ok || (await Promise.all(ids.map((id) => delivered(id).catch(() => false)))).every(Boolean);
    return { ...base, delivered: all, by: ok ? "unipad" : "hyperlane", signedMs, ms: Date.now() - t0, tx: r.transaction_hash };
  } catch (e) {
    // Hyperlane's relayer got there first ("already delivered"), or our send failed: the chain decides
    const all = (await Promise.all(ids.map((id) => delivered(id).catch(() => false)))).every(Boolean);
    // (the signer's error can carry the node URL: logged redacted, answered generically - audit 2026-12-07 LOW-2)
    if (!all) console.error("[multichain] starknet relay send failed", redactUrls((e as Error)?.message));
    return { ...base, delivered: all, by: all ? "hyperlane" : null, signedMs, ms: Date.now() - t0, error: all ? undefined : "the relay transaction failed - Hyperlane's relayer will still deliver it" };
  }
}
