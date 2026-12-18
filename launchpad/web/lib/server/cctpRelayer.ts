import "server-only";
import crypto from "node:crypto";
import { createPublicClient, createWalletClient, defineChain, fallback, http, nonceManager, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KV_ENABLED, KV_STORAGE_AVAILABLE, kvClaim, kvClaimOwner, kvMutate, kvUnclaim } from "./kv";
import { safeArcBroadcastUrl } from "./arcBroadcast";
import { ARB_STACK_CHAIN_IDS, ARC_CHAIN_ID, ARC_DOMAIN, ARC_LANE, ARC_PUBLIC_RPC, CCTP_V2, RPC_ALTERNATES, messageHeader, messageTransmitterV2Abi, type CctpLane } from "../cctp";
import { CCTP_SOURCE_CHAINS } from "../generated/cctpChains";

// Server side of the mint step. Two jobs:
//   1. READ any lane's chain (was this message's nonce consumed? is the head past an expiry
//      block? what became of a submitted mint?) - Arc through the keyed server RPC, so the
//      browser never sees a provider key; other chains through their public endpoints with
//      the same fallbacks the browser uses;
//   2. OPTIONALLY pay the gas for `receiveMessage` ON ARC from a relayer wallet. On Arc the gas
//      coin is USDC itself, so a first-time recipient owns nothing that could pay for their own
//      mint - somebody with Arc USDC has to submit it. That somebody can be this wallet. Mints
//      on other chains are never relayed: their recipients hold gas there, and this server
//      holds no funded key anywhere but Arc.
// What the relayer CANNOT do: redirect funds. `receiveMessage` mints to the `mintRecipient`
// sealed inside the Circle-attested message; the submitter only pays gas. The worst case for
// the operator is spent gas, so the key here should hold gas money and nothing else. The
// relayer is OFF unless ARC_RELAYER_PRIVATE_KEY is set (server env, never NEXT_PUBLIC).
//
// Serverless reality: every guard has a KV-backed form (Vercel KV / Upstash via lib/server/kv.ts)
// used in production. The in-process fallback is restricted to local development; production
// without valid KV must not multiply a spending budget across independent server instances.

export class RelayError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// ── lanes ──
export const laneByDomain = (domain: number): CctpLane | undefined => (domain === ARC_DOMAIN ? ARC_LANE : CCTP_SOURCE_CHAINS.find((c) => c.domain === domain));
export const laneByChainId = (chainId: number): CctpLane | undefined => (chainId === ARC_CHAIN_ID ? ARC_LANE : CCTP_SOURCE_CHAINS.find((c) => c.id === chainId));

/** Server-selected Arc transport. May carry a provider key in the URL - that is exactly why it
 *  lives here and is never echoed to a client. */
export function arcRpcUrl(): string {
  const raw = (process.env.ARC_READ_RPC_URL ?? process.env.SERVER_RPC_ARC_MAINNET ?? "").trim() || ARC_PUBLIC_RPC;
  let u: URL;
  try { u = new URL(raw); } catch { throw new RelayError(503, "Arc RPC is misconfigured."); }
  if (u.protocol !== "https:") throw new RelayError(503, "Arc RPC must be HTTPS.");
  return raw;
}
/** Where the relayer BROADCASTS on Arc - deliberately not `arcRpcUrl()`. Measured 2026-09-16:
 *  dRPC's Arc endpoint accepts eth_sendRawTransaction, returns a hash, and never broadcasts it,
 *  so a relayed mint sent there reads as "submitted" for ever while nothing is minted. The read
 *  transport is free to be dRPC (it answers reads correctly); the send transport never is.
 *  ARC_BROADCAST_RPC_URL overrides it, and a dRPC host there is ignored rather than trusted. */
export function arcBroadcastUrl(): string {
  const raw = safeArcBroadcastUrl(process.env.ARC_BROADCAST_RPC_URL);
  if (raw) {
    try {
      if (new URL(raw).protocol === "https:") return raw;
    } catch {
      // malformed: fall through to the measured public endpoint
    }
  }
  return ARC_PUBLIC_RPC;
}
export const arcChain = defineChain({
  id: ARC_CHAIN_ID, name: "Arc",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: [ARC_PUBLIC_RPC] } },
});
const clients = new Map<number, PublicClient>();
/** Read client for any lane. Arc: the keyed endpoint first, then the public ones. Others: the
 *  lane's own endpoint, then the shared alternates. Fallback semantics come from viem. */
export function publicClientFor(chainId: number): PublicClient {
  const hit = clients.get(chainId);
  if (hit) return hit;
  const lane = laneByChainId(chainId);
  if (!lane) throw new RelayError(400, "Unsupported chain.");
  const urls = chainId === ARC_CHAIN_ID ? [arcRpcUrl(), ...(RPC_ALTERNATES[chainId] ?? [])] : [lane.rpc, ...(RPC_ALTERNATES[chainId] ?? [])];
  const chain = chainId === ARC_CHAIN_ID ? arcChain : defineChain({
    id: chainId, name: lane.name, nativeCurrency: { name: "native", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [lane.rpc] } },
    ...(lane.multicall3 ? { contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" as const } } } : {}),
  });
  const transport = fallback(urls.map((u) => http(u, { timeout: 8_000, fetchOptions: { cache: "no-store" } })), { rank: false });
  const c = createPublicClient({ chain, transport });
  clients.set(chainId, c);
  return c;
}
export const arcPublicClient = () => publicClientFor(ARC_CHAIN_ID);

const headCache = new Map<number, { at: number; head: bigint }>();
/** Current head of the clock a lane's CCTP `expirationBlock` counts in, cached for 2 s. That is
 *  the chain's own block everywhere except ARB-stack chains, where the EVM's `block.number` - the
 *  one MessageTransmitterV2 compares - is Ethereum's. Their RPCs put it on every block as
 *  `l1BlockNumber` (Arbitrum and Plume both checked 2026-09-27); comparing the L2 height instead
 *  made every fast message into them read as expired on arrival. */
export async function headOf(chainId: number): Promise<bigint> {
  const hit = headCache.get(chainId);
  if (hit && Date.now() - hit.at < 2_000) return hit.head;
  let head: bigint;
  if (ARB_STACK_CHAIN_IDS.has(chainId)) head = await l1HeadOf(chainId);
  else head = await publicClientFor(chainId).getBlockNumber();
  headCache.set(chainId, { at: Date.now(), head });
  return head;
}
export const arcHead = () => headOf(ARC_CHAIN_ID);
/** An ARB-stack chain's L1 head, from the first of its endpoints that reports `l1BlockNumber`.
 *  The field is non-standard: an endpoint that answers WITHOUT it is not an error to a fallback
 *  transport, so each endpoint is asked in turn rather than trusting the first to answer. */
async function l1HeadOf(chainId: number): Promise<bigint> {
  const lane = laneByChainId(chainId);
  if (!lane) throw new RelayError(400, "Unsupported chain.");
  const urls = [...new Set([lane.rpc, ...(RPC_ALTERNATES[chainId] ?? [])])];
  for (const url of urls) {
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }) });
      const block = (await response.json().catch(() => null))?.result as { l1BlockNumber?: unknown } | null | undefined;
      if (typeof block?.l1BlockNumber === "string" && /^0x[0-9a-fA-F]{1,16}$/.test(block.l1BlockNumber)) return BigInt(block.l1BlockNumber);
    } catch { /* the next endpoint */ }
  }
  throw new Error("the chain did not report its L1 block");
}

/** `usedNonces(nonce) != 0` on the destination's MessageTransmitterV2: the mint has happened. */
export async function isNonceUsedOn(chainId: number, nonce: Hex): Promise<boolean> {
  const used = await publicClientFor(chainId).readContract({ address: CCTP_V2.messageTransmitter, abi: messageTransmitterV2Abi, functionName: "usedNonces", args: [nonce] });
  return (used as bigint) !== 0n;
}
export const isNonceUsed = (nonce: Hex) => isNonceUsedOn(ARC_CHAIN_ID, nonce);
/** Where a submitted mint tx stands. "pending" also covers "the node has never seen it". */
export async function receiptStatusOn(chainId: number, hash: Hex): Promise<"pending" | "success" | "reverted"> {
  try {
    const r = await publicClientFor(chainId).getTransactionReceipt({ hash });
    return r.status === "success" ? "success" : "reverted";
  } catch { return "pending"; }
}
export const arcReceiptStatus = (hash: Hex) => receiptStatusOn(ARC_CHAIN_ID, hash);

/** Like `receiptStatusOn`, plus "unknown": no receipt AND the node does not know the hash at
 *  all - neither mined nor in its mempool. That is what a DROPPED mint looks like, and it is the
 *  one state in which "wait, don't send another" is wrong advice. A transport error is still
 *  "pending": failing to ask is not evidence the transaction is gone. */
export async function mintTxStateOn(chainId: number, hash: Hex): Promise<"pending" | "success" | "reverted" | "unknown"> {
  const c = publicClientFor(chainId);
  const notFound = (e: unknown) => /NotFoundError$/.test(String((e as { name?: string })?.name ?? ""));
  try {
    const r = await c.getTransactionReceipt({ hash });
    return r.status === "success" ? "success" : "reverted";
  } catch (e) {
    if (!notFound(e)) return "pending";
  }
  try {
    await c.getTransaction({ hash });
    return "pending";
  } catch (e) {
    return notFound(e) ? "unknown" : "pending";
  }
}

// ── configuration, parsed lazily and defensively (a typo must not take the route down) ──
function config() {
  const capRaw = (process.env.CCTP_RELAYER_HOURLY_CAP ?? "").trim();
  // Unset → 200/h. A number → that number (0 disables). Anything unparsable → DISABLED, never
  // silently 200: a cap the operator meant to lower must not fail open.
  const cap = capRaw === "" ? 200 : Number.isFinite(Number(capRaw)) && Number(capRaw) >= 0 ? Math.floor(Number(capRaw)) : 0;
  const gweiRaw = Number((process.env.CCTP_RELAYER_MAX_GAS_PRICE_GWEI ?? "").trim());
  const maxGasWei = Number.isFinite(gweiRaw) && gweiRaw > 0 ? BigInt(Math.round(gweiRaw * 1e9)) : 500n * 1_000_000_000n;
  return { cap, capMisconfigured: capRaw !== "" && !(Number.isFinite(Number(capRaw)) && Number(capRaw) >= 0), maxGasWei };
}
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
let account: ReturnType<typeof privateKeyToAccount> | null | undefined;
export function relayerAccount() {
  if (account !== undefined) return account;
  const k = (process.env.ARC_RELAYER_PRIVATE_KEY ?? "").trim();
  // viem's nonce manager serialises this account's nonces across concurrent sends in this
  // process, so two mints submitted in the same second get consecutive nonces instead of one
  // replacing the other.
  account = KEY_RE.test(k) ? privateKeyToAccount(k as Hex, { nonceManager }) : null;
  return account;
}

/** How the server keeps working while no tab is open. "interval" = a long-lived node runs the
 *  5 s sweeper; "cron" = Vercel cron with CRON_SECRET; "none" = nothing will (the UI must not
 *  promise it). Durable storage = shared KV in production; .data is development-only. */
export function sweeperMode(): "interval" | "cron" | "none" {
  if (!KV_STORAGE_AVAILABLE || process.env.CCTP_SWEEPER === "off") return "none";
  if (!process.env.VERCEL) return "interval";
  // On a serverless deployment nothing sweeps unless a scheduler actually calls
  // /api/cctp/sweep. Having KV and a CRON_SECRET only means it COULD - Vercel's Hobby plan
  // caps crons at once per day, which is not a bridge, so the schedule may well live
  // elsewhere or not exist. The operator confirms it with CCTP_SWEEP_CRON=1; until then this
  // says "none" and the UI stops promising that transfers finish while the tab is closed.
  const scheduled = (process.env.CCTP_SWEEP_CRON ?? "").trim() === "1";
  return scheduled && KV_ENABLED && (process.env.CRON_SECRET ?? "").trim() ? "cron" : "none";
}

/** Below this the relayer reports itself unfunded and refuses, so a user is told up-front to
 *  finalize from their own wallet instead of watching an auto-mint fail. ~10 mints at 50 gwei. */
const MIN_RELAYER_WEI = 50_000_000_000_000_000n; // 0.05 USDC (18-dec native)
export interface RelayerStatus { enabled: boolean; address?: Hex; funded?: boolean | null; guards?: "kv" | "process"; sweeper: "interval" | "cron" | "none"; reason?: string }
let statusCache: { at: number; value: RelayerStatus } | null = null;
/** Cached 15 s. `funded: null` = the key is set but Arc could not be read right now - the UI
 *  must treat that as "unknown, retrying", never as "not configured". No balance number is
 *  published (it would let a stranger time a drain). */
export async function relayerStatus(): Promise<RelayerStatus> {
  if (!KV_STORAGE_AVAILABLE) return { enabled: false, sweeper: "none", reason: "Shared storage is not configured. Automatic minting is unavailable; finalize from your wallet." };
  if (statusCache && Date.now() - statusCache.at < 15_000) return statusCache.value;
  const a = relayerAccount();
  const sweeper = sweeperMode();
  const guards = KV_ENABLED ? "kv" as const : "process" as const;
  let value: RelayerStatus;
  if (!a) value = { enabled: false, sweeper };
  else {
    const { cap, capMisconfigured } = config();
    if (cap === 0) value = { enabled: true, address: a.address, funded: false, guards, sweeper, reason: capMisconfigured ? "CCTP_RELAYER_HOURLY_CAP is not a number (relayer disabled)" : "hourly cap is 0 (disabled by the operator)" };
    else {
      try {
        const bal = await arcPublicClient().getBalance({ address: a.address });
        value = { enabled: true, address: a.address, funded: bal >= MIN_RELAYER_WEI, guards, sweeper, ...(bal < MIN_RELAYER_WEI ? { reason: "relayer wallet is out of Arc gas" } : {}) };
      } catch { value = { enabled: true, address: a.address, funded: null, guards, sweeper, reason: "Arc unreadable right now" }; }
    }
  }
  statusCache = { at: Date.now(), value };
  return value;
}

// ── budget + idempotency guards ──
// Anyone can hand this endpoint a genuine Circle attestation for a burn they did NOT make
// (attestations are public), which would make this wallet pay for strangers' mints. That is
// generosity, not theft, but it is bounded: a global hourly cap plus the per-IP limit in the
// route. Both the cap and the per-nonce lock live in KV when KV is configured.
const WINDOW_KEY = "cctp-relayer-window";
const memWindow: number[] = [];
async function takeBudget(cap: number): Promise<boolean> {
  const now = Date.now();
  if (KV_ENABLED) {
    return kvMutate<number[], boolean>(WINDOW_KEY, () => [], (cur) => {
      const w = cur.filter((t) => now - t < 3_600_000);
      if (w.length >= cap) return { result: false };
      return { next: [...w, now], result: true };
    });
  }
  while (memWindow.length && now - memWindow[0] > 3_600_000) memWindow.shift();
  if (memWindow.length >= cap) return false;
  memWindow.push(now);
  return true;
}
// Per-nonce single-flight. The claim id is PER CALL (not per process), so a second caller in
// the same process - the browser's auto-relay and the 5 s sweeper both react to the same
// attestation within a second - is refused with `inProgress`. The claim is HELD after a
// successful send (its value becomes the submitted hash) until the mint is proven or the TTL
// lapses; it is released only when no transaction went out.
const LOCK_TTL_S = 600;
const memLocks = new Map<string, { token: string; arcTx?: Hex; at: number }>();
async function lockNonce(nonce: string, token: string): Promise<{ ok: true } | { ok: false; arcTx?: Hex }> {
  if (KV_ENABLED) {
    if (await kvClaim(`cctp-mint:${nonce}`, token, LOCK_TTL_S)) return { ok: true };
    const held = (await kvClaimOwner(`cctp-mint-sent:${nonce}`).catch(() => null)) as Hex | null;
    return { ok: false, arcTx: held ?? undefined };
  }
  const held = memLocks.get(nonce);
  if (held && Date.now() - held.at < LOCK_TTL_S * 1000) return { ok: false, arcTx: held.arcTx };
  memLocks.set(nonce, { token, at: Date.now() });
  return { ok: true };
}
async function releaseNonce(nonce: string, token: string): Promise<void> {
  if (KV_ENABLED) await kvUnclaim(`cctp-mint:${nonce}`, token).catch(() => {});
  else if (memLocks.get(nonce)?.token === token) memLocks.delete(nonce);
}
async function markSent(nonce: string, token: string, arcTx: Hex): Promise<void> {
  if (KV_ENABLED) {
    // The lock stays held (it expires on its own TTL); the hash goes under a SIDE key so any instance
    // that finds the lock held learns it. Releasing and re-taking the lock (as before) left a gap in
    // which the other machine's sweeper could take it, simulate OK (tx still pending) and mint again.
    await kvClaim(`cctp-mint-sent:${nonce}`, arcTx, LOCK_TTL_S).catch(() => {});
  } else {
    memLocks.set(nonce, { token, arcTx, at: Date.now() });
  }
}
/** Mints this process submitted, kept until Arc confirms the nonce consumed (or 10 min), so a
 *  repeat request during the pending window gets the SAME hash instead of a second tx. */
const sent = new Map<string, { arcTx: Hex; at: number }>();
export function submittedMint(nonce: string): { arcTx: Hex; at: number } | undefined {
  const s = sent.get(nonce);
  if (s && Date.now() - s.at > 10 * 60_000) { sent.delete(nonce); return undefined; }
  return s;
}
/** One send at a time from the relayer key ACROSS machines (KV claim, 20 s TTL), waiting up to ~6 s for the other. */
async function withSendLock<T>(token: string, fn: () => Promise<T>): Promise<T> {
  if (!KV_ENABLED) return fn();
  for (let i = 0; i < 30; i++) {
    if (await kvClaim("cctp-relayer-send", token, 20)) {
      try { return await fn(); } finally { await kvUnclaim("cctp-relayer-send", token); }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new RelayError(503, "The relayer is busy. Retrying shortly, or finalize from your wallet.");
}
// One send at a time from the relayer account in this process: a mutex (the KV send lock covers both machines).
let sendChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const p = sendChain.then(fn, fn);
  sendChain = p.catch(() => {});
  return p;
}

export type RelayResult = { arcTx: Hex; pending: true } | { alreadyMinted: true } | { inProgress: true; arcTx?: Hex };

/** Submit `receiveMessage(message, attestation)` ON ARC from the relayer wallet. Single-flight
 *  per nonce (per-call token, in-process map or KV), simulated before sending so a bad
 *  attestation, a replay or a paused transmitter never costs gas, refused when the wallet
 *  cannot afford it, and idempotent until the mint is proven. */
export async function relayMint(message: Hex, attestation: Hex): Promise<RelayResult> {
  if (!KV_STORAGE_AVAILABLE) throw new RelayError(503, "Shared storage is not configured. Finalize from your wallet.");
  const h = messageHeader(message);
  if (h.destinationDomain !== ARC_DOMAIN) throw new RelayError(400, "The relayer only mints on Arc. Finalize this transfer from your wallet on the destination chain.");
  const acct = relayerAccount();
  if (!acct) throw new RelayError(503, "The relayer is not configured on this server.");
  const prior = submittedMint(h.nonce);
  if (prior) {
    const st = await arcReceiptStatus(prior.arcTx);
    if (st === "pending") return { inProgress: true, arcTx: prior.arcTx };
    if (st === "success") return { alreadyMinted: true };
    sent.delete(h.nonce); // reverted: fall through and try again (the nonce check below decides)
  }
  if (await isNonceUsed(h.nonce)) return { alreadyMinted: true };
  const { cap, maxGasWei } = config();
  if (cap === 0) throw new RelayError(503, "The relayer is disabled by the operator. Finalize from your wallet.");
  const token = crypto.randomUUID();
  const lock = await lockNonce(h.nonce, token);
  if (!lock.ok) return { inProgress: true, arcTx: lock.arcTx };
  let sentTx: Hex | null = null;
  let dispatched = false;
  try {
    const client = arcPublicClient();
    const [fees, balance] = await Promise.all([client.estimateFeesPerGas(), client.getBalance({ address: acct.address })]);
    const maxFeePerGas = fees.maxFeePerGas ?? 0n;
    if (maxFeePerGas > maxGasWei) throw new RelayError(503, "Arc gas is above the relayer's cap right now. Finalize from your wallet, or retry later.");
    // Simulate with the relayer as sender: a bad attestation, a replay, or a paused
    // transmitter reverts HERE, before any gas is spent.
    let request;
    try {
      ({ request } = await client.simulateContract({
        account: acct, address: CCTP_V2.messageTransmitter, abi: messageTransmitterV2Abi, functionName: "receiveMessage", args: [message, attestation],
        maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      }));
    } catch (e: any) {
      if (await isNonceUsed(h.nonce)) return { alreadyMinted: true };
      throw new RelayError(422, `Arc rejected the mint in simulation: ${String(e?.shortMessage ?? e?.message ?? e).slice(0, 160)}`);
    }
    const gas = (request.gas ?? 250_000n) * 12n / 10n;
    if (balance < gas * maxFeePerGas + MIN_RELAYER_WEI / 5n) throw new RelayError(503, "The relayer is out of Arc gas. Finalize from your wallet.");
    // Inside the send mutex: re-check the nonce (another submitter may have landed while we
    // simulated), then take budget and broadcast.
    const arcTx = await serialized(() => withSendLock(token, async () => {
      if (await isNonceUsed(h.nonce)) return null;
      if (!(await takeBudget(cap))) throw new RelayError(429, "The relayer has hit its hourly budget. Finalize from your wallet, or retry later.");
      const wallet = createWalletClient({ account: acct, chain: arcChain, transport: http(arcBroadcastUrl(), { timeout: 8_000, fetchOptions: { cache: "no-store" } }) });
      // Both machines send from this key: the nonce comes from the chain's pending count under the
      // cross-machine send lock, not from this process's nonce manager (which never sees the other's sends).
      const nonce = await client.getTransactionCount({ address: acct.address, blockTag: "pending" });
      dispatched = true; // from here a failure does NOT prove nothing went out (a broadcast timeout)
      return wallet.writeContract({ ...request, gas, nonce });
    }));
    if (!arcTx) return { alreadyMinted: true };
    sentTx = arcTx;
    sent.set(h.nonce, { arcTx, at: Date.now() });
    await markSent(h.nonce, token, arcTx);
    statusCache = null; // balance moved
    return { arcTx, pending: true };
  } finally {
    // Released only when no transaction can have gone out. After a dispatch that errored (timeout),
    // the lock is kept to its TTL and the nonce check decides on the next attempt.
    if (!sentTx && !dispatched) await releaseNonce(h.nonce, token);
  }
}
