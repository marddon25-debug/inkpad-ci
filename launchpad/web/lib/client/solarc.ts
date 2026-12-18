"use client";
// The public Solana ⇄ Arc tool (/tools): every chain call, made from the BROWSER. Keys never leave the tab:
// the Arc wallets are derived from the visitor's Solana-wallet signature (lib/solarc/plan.ts), Solana burns
// are signed by the visitor's own wallet (lib/sol/wallet.ts). Circle (fees, attestations, forwarding state)
// and the Arc / Solana RPCs are read directly — all of them answer browsers (CORS), measured 2026-10-29.
import { withBase } from "@/lib/basePath";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, fallback, http, pad, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairFromPrivateKeyBytes, generateKeyPair, getAddressEncoder, getAddressFromPublicKey, getBase58Decoder, type Address as SolAddress } from "@solana/kit";
import { ARC_EXPLORER as ARC_EXPLORER_URL, CCTP_V2, tokenMessengerV2Abi, erc20Abi, ARC_USDC } from "@/lib/cctp";
import { prepareTx, signAndSendAll, walletSign, type PreparedTx, type SolanaWalletState } from "@/lib/sol/wallet";
import { MAX_TX_BYTES, SIMULATION_LIFETIME, addKeyPairSignatures, compileTx, sendAndConfirm, txWireBytes } from "@/lib/sol/padSol";
import { solRpc, type Lifetime, type SolRpc } from "@/lib/sol/padSol";
import type { Transaction } from "@solana/kit";
import { createAtaIx, tokenTransferIx } from "@/lib/solarc/tokenIx";
import {
  ARC_CCTP_DOMAIN, FINALITY, MESSAGE_SENT_SPACE, SOLANA_CCTP_DOMAIN, SOLANA_CCTP_V2, SOL_BURN_CU, computeBudgetIxs, evmRecipient32, forwardHookData, fundMiddleIxs, solDepositForBurnWithHookIx, systemTransferIx, usdcAta,
} from "@/lib/solarc/solCctp";
import { MULTISEND_CHUNK, SOLARC_FEE_WALLET, TRANSFER_GAS_UNITS, midLamports, solMidKeyAt } from "@/lib/solarc/plan";

export const ARC_EXPLORER = ARC_EXPLORER_URL;
export const SOLSCAN = "https://solscan.io";
/** In the browser the tools talk to the site's own Solana door (app/api/sol-rpc: our endpoint first, then public
 *  ones, with failover), because a busy tab gets HTTP 429 from any single public endpoint. Node (tests) goes direct. */
export const SOL_RPC_URL = typeof window !== "undefined" ? withBase("/api/sol-rpc") : "https://solana-rpc.publicnode.com";
const IRIS = "https://iris-api.circle.com";
const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const SCALE = 10n ** 12n;

export const arcChain = defineChain({
  id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.blockdaemon.mainnet.arc.io"] } },
  contracts: { multicall3: { address: MULTICALL3 } },
});
// Three doors: one throttled endpoint must not stall a run (rpc.mainnet.arc.io answered 429 in bursts, 2026-10-29).
// The public three throttle per visitor IP, and a visitor whose IP is busy elsewhere (bots, other tabs) can find all
// three refusing at once ("Arc balances unread", 2026-11-03), so UniPad's own read proxy is the last door: it reads
// from the server's IP through its own provider chain (reads only; sends never go through it).
const ARC_READ_PROXY = typeof window !== "undefined" ? `${window.location.origin}${withBase("/api/arc/rpc")}` : null;
// Each door answers once (no inner retries: viem's default 3 per door stacked to seconds before the next was tried).
const door = (url: string) => http(url, { retryCount: 0, timeout: 6_000 });
// Order = reliability measured from a busy visitor IP (2026-11-03): blockdaemon and the proxy answered every call,
// quicknode and arc.io 429'd most of a 16-call burst, so they come last (each refused call cost a round trip first).
const transport = fallback([door("https://rpc.blockdaemon.mainnet.arc.io"), ...(ARC_READ_PROXY ? [door(ARC_READ_PROXY)] : []), door("https://rpc.quicknode.mainnet.arc.io"), door("https://rpc.mainnet.arc.io")], { retryCount: 2, retryDelay: 300 });
export const arc = createPublicClient({ chain: arcChain, transport });
let sol: SolRpc | null = null;
export const solana = (): SolRpc => (sol ??= solRpc(SOL_RPC_URL));

const multicallAbi = parseAbi([
  "function getEthBalance(address) view returns (uint256)",
  "function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
]);

/** Native USDC (18 dp) per Arc wallet, through Multicall3 in chunks. A failed read is absent, never 0. */
/** Arc USDC (18 dp native) on many wallets: one eth_call per 100 (viem otherwise splits a batch into 1 KB pieces,
 *  and with allowFailure a rate-limited piece comes back as quiet per-wallet failures: the read "succeeded" with
 *  holes, and those rows showed "-"). Wallets missing after a pass are read again, twice. Absent = unread. */
export async function arcBalances(addresses: readonly Address[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  let todo = [...addresses];
  for (let pass = 0; pass < 3 && todo.length; pass++) {
    if (pass) await new Promise((r) => setTimeout(r, 600 * pass));
    // batches of 50 read at once (200 wallets: ~0.3 s, MEASURED 2026-11-03; one after another took 2.6 s)
    const chunks: Address[][] = [];
    for (let i = 0; i < todo.length; i += 50) chunks.push(todo.slice(i, i + 50));
    await Promise.all(chunks.map(async (chunk) => {
      const res = await arc.multicall({ contracts: chunk.map((a) => ({ address: MULTICALL3, abi: multicallAbi, functionName: "getEthBalance", args: [a] })), allowFailure: true, batchSize: 16_384 }).catch(() => []);
      res.forEach((r, j) => { if (r.status === "success") out.set(chunk[j].toLowerCase(), r.result as bigint); });
    }));
    todo = todo.filter((a) => !out.has(a.toLowerCase()));
  }
  if (!out.size && addresses.length) throw new Error("Arc did not answer; retrying");
  return out;
}
/** Arc's gas price with 20% headroom (a legacy-priced send never sits under the base fee). */
// retried like the balance reads: one call that every door refused at once surfaced as a bare "HTTP request failed." on Review
export const arcGasPrice = async (): Promise<bigint> => {
  for (let attempt = 0; ; attempt++) {
    try { return ((await arc.getGasPrice()) * 120n + 99n) / 100n; }
    catch (e) { if (attempt >= 2) throw new Error(`Arc's gas price could not be read (${(e as { shortMessage?: string })?.shortMessage ?? (e as Error).message}); try again in a few seconds`); await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); }
  }
};

const wallet = (key: Hex) => createWalletClient({ account: privateKeyToAccount(key), chain: arcChain, transport });
/** Wait for an Arc receipt; a failed READ (rate limit, dropped connection) is "not yet", never a failure. Only a
 *  mined receipt with status "reverted" fails; 5 minutes of silence says so honestly (the transfer may still land). */
async function confirmed(hash: Hex): Promise<void> {
  const until = Date.now() + 300_000;
  for (let delay = 500; ; delay = Math.min(delay * 1.4, 5_000)) {
    const r = await arc.getTransactionReceipt({ hash }).catch(() => null);
    if (r) { if (r.status !== "success") throw new Error(`Arc transaction ${hash.slice(0, 10)}… reverted.`); return; }
    if (Date.now() > until) throw new Error(`Sent, not confirmed yet: Arc has not confirmed ${hash.slice(0, 10)}… to us; check the explorer.`);
    await new Promise((res) => setTimeout(res, delay));
  }
}

/** A plain native USDC transfer, signed by `key`. Returns the hash at once; `done` resolves on the receipt. */
export async function arcSend(key: Hex, to: Address, valueWei: bigint, gasPrice: bigint, nonce?: number): Promise<{ hash: Hex; done: Promise<void> }> {
  const hash = await wallet(key).sendTransaction({ to, value: valueWei, gas: TRANSFER_GAS_UNITS, gasPrice, ...(nonce !== undefined ? { nonce } : {}) });
  return { hash, done: confirmed(hash) };
}

/** The hub pays many wallets in one transaction per 100 (Multicall3 aggregate3Value, atomic per chunk). */
export async function arcMultisend(hubKey: Hex, payouts: ReadonlyArray<{ to: Address; amount: bigint }>, gasPrice: bigint, onChunk: (hash: Hex, recipients: Address[]) => void): Promise<void> {
  const client = wallet(hubKey);
  let nonce = await arc.getTransactionCount({ address: client.account.address, blockTag: "pending" });
  for (let i = 0; i < payouts.length; i += MULTISEND_CHUNK) {
    const chunk = payouts.slice(i, i + MULTISEND_CHUNK);
    const calls = chunk.map((p) => ({ target: p.to, allowFailure: false, value: p.amount * SCALE, callData: "0x" as Hex }));
    const value = calls.reduce((s, c) => s + c.value, 0n);
    const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3Value", args: [calls] });
    const gas = await arc.estimateGas({ account: client.account, to: MULTICALL3, data, value, gasPrice });
    const hash = await client.sendTransaction({ to: MULTICALL3, data, value, gas: (gas * 125n) / 100n, gasPrice, nonce: nonce++ });
    onChunk(hash, chunk.map((p) => p.to));
    await confirmed(hash);
  }
}

/** The hub's one burn to Solana: approve exactly the amount, then depositForBurnWithHook, forwarded. */
export async function arcBurnToSolana(hubKey: Hex, p: { burn: bigint; maxFee: bigint; recipient: SolAddress; createAccount: boolean; gasPrice: bigint }, onHash: (kind: "approve" | "burn", hash: Hex) => void): Promise<Hex> {
  const client = wallet(hubKey);
  const ata = await usdcAta(p.recipient);
  const enc = getAddressEncoder();
  const mintRecipient = `0x${Array.from(new Uint8Array(enc.encode(ata)), (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
  const owner = new Uint8Array(enc.encode(p.recipient));
  const approve = await client.writeContract({ address: ARC_USDC, abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger as Address, p.burn], gasPrice: p.gasPrice });
  onHash("approve", approve);
  await confirmed(approve);
  const burn = await client.writeContract({
    address: CCTP_V2.tokenMessenger as Address, abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook",
    args: [p.burn, SOLANA_CCTP_DOMAIN, mintRecipient, ARC_USDC, pad("0x", { size: 32 }), p.maxFee, FINALITY.standard, forwardHookData(p.createAccount ? owner : undefined)],
    gasPrice: p.gasPrice,
  });
  onHash("burn", burn);
  await confirmed(burn);
  return burn;
}

/** The visitor's ONE Solana burn to the Arc hub: Fast Transfer, forwarded, signed by their wallet + a fresh event key. */
export async function solBurnToArc(p: { signer: ReturnType<SolanaWalletState["capture"]>; walletChain: string; amount: bigint; maxFee: bigint; hub: Address; onSent: (sig: string) => void }): Promise<string> {
  const rpc = solana();
  const event = await generateKeyPair();
  const eventAccount = await getAddressFromPublicKey(event.publicKey);
  const priority = await solPriorityFee();
  const ix = await solDepositForBurnWithHookIx({
    owner: p.signer.address, eventAccount, amount: p.amount, destinationDomain: ARC_CCTP_DOMAIN, mintRecipient: evmRecipient32(p.hub),
    maxFee: p.maxFee, minFinalityThreshold: FINALITY.fast, hookData: forwardHookData(),
  });
  const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, p.signer.address, [...computeBudgetIxs(SOL_BURN_CU, priority), ix]);
  const [done] = await signAndSendAll({ rpc, programId: SOLANA_CCTP_V2.tokenMessengerMinter, walletChain: p.walletChain, signer: p.signer, prepared: [prepared], extraSigners: [[event]], onSent: (_i, sig) => p.onSent(sig) });
  return done.signature;
}

/** Recent priority fees, the 75th percentile, floored at 10,000 µ-lamports/CU: lands in the next slots. */
export async function solPriorityFee(): Promise<bigint> {
  try {
    const rows = await solana().call<Array<{ prioritizationFee: number }>>("getRecentPrioritizationFees", [[SOLANA_CCTP_V2.tokenMessengerMinter]]);
    const fees = rows.map((r) => r.prioritizationFee).sort((a, b) => a - b);
    const p75 = fees.length ? fees[Math.floor(fees.length * 0.75)] : 0;
    return BigInt(Math.min(2_000_000, Math.max(10_000, p75)));
  } catch { return 50_000n; }
}
/** USDC (6 dp) and SOL on the visitor's Solana wallet; null where unread. */
export async function solBalances(owner: SolAddress): Promise<{ usdc: bigint | null; lamports: bigint | null }> {
  const rpc = solana();
  const [usdc, lamports] = await Promise.all([
    // getAccountInfo, not getTokenAccountBalance: public RPCs gate the latter as an "indexed" request
    // (publicnode: "Indexed requests require a personal token", 2026-10-29). An SPL token account holds
    // its amount as a little-endian u64 at byte 64; no account means no USDC.
    usdcAta(owner).then((ata) => rpc.getAccount(ata)).then((a) => (a ? (a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true) : null) : 0n)).catch(() => null),
    rpc.getBalance(owner).catch(() => null),
  ]);
  return { usdc, lamports };
}
/** Does the recipient already have a USDC account? (false → Circle creates it, at its higher quote). null = unread. */
export async function solUsdcAccountExists(owner: SolAddress): Promise<boolean | null> {
  try { return (await solana().getAccount(await usdcAta(owner))) !== null; } catch { return null; }
}

// ── Circle ──
export interface CircleFees { fastBps: number | null; standardBps: number; forward: { low: bigint; med: bigint; high: bigint } | null }
export async function circleFees(src: number, dst: number, recipientSetup = false): Promise<CircleFees> {
  const r = await fetch(`${IRIS}/v2/burn/USDC/fees/${src}/${dst}?forward=true${recipientSetup ? "&includeRecipientSetup=true" : ""}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`Circle's fee service answered HTTP ${r.status}.`);
  const rows = (await r.json()) as Array<{ finalityThreshold: number; minimumFee: number; forwardFee?: { low: number; med: number; high: number } }>;
  const fast = rows.find((x) => x.finalityThreshold === 1000), std = rows.find((x) => x.finalityThreshold === 2000);
  const fwd = (fast ?? std)?.forwardFee;
  return { fastBps: fast ? fast.minimumFee : null, standardBps: std?.minimumFee ?? 0, forward: fwd ? { low: BigInt(fwd.low), med: BigInt(fwd.med), high: BigInt(fwd.high) } : null };
}
export interface CircleMessage { status: "complete" | "pending_confirmations" | "unknown"; forwardState: string | null; forwardTxHash: string | null; delayReason: string | null }
/** Circle's view of a burn by its source transaction (a Solana signature or an Arc hash). null = not seen yet. */
export async function circleMessage(src: number, tx: string): Promise<CircleMessage | null> {
  const r = await fetch(`${IRIS}/v2/messages/${src}?transactionHash=${encodeURIComponent(tx)}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Circle answered HTTP ${r.status}.`);
  const m = ((await r.json()) as { messages?: Array<{ status: string; forwardState?: string; forwardTxHash?: string; delayReason?: string | null }> }).messages?.[0];
  if (!m) return null;
  return { status: m.status === "complete" ? "complete" : m.status === "pending_confirmations" ? "pending_confirmations" : "unknown", forwardState: m.forwardState ?? null, forwardTxHash: m.forwardTxHash ?? null, delayReason: m.delayReason ?? null };
}
export const usdcWeiToMicro = (wei: bigint) => wei / SCALE;
export const feeWallet = SOLARC_FEE_WALLET;

// ── Solana → many Solana → many Arc ───────────────────────────────────────────────────────────
const hexBytes = (h: Hex) => Uint8Array.from((h.slice(2).match(/../g) ?? []).map((b) => parseInt(b, 16)));
export interface MidWallet { index: number; address: SolAddress; keys: CryptoKeyPair }
/** Middle Solana wallet #i, derived from the visitor's seed; its signing key never leaves WebCrypto. */
export async function midWallet(seed: Hex, index: number): Promise<MidWallet> {
  const keys = await createKeyPairFromPrivateKeyBytes(hexBytes(solMidKeyAt(seed, index)), false);
  return { index, address: await getAddressFromPublicKey(keys.publicKey), keys };
}
/** Its 64-byte secret as base58 (the Phantom / Solflare import format): nothing is ever stranded on a middle wallet. */
export async function midSecret(seed: Hex, index: number): Promise<string> {
  const priv = hexBytes(solMidKeyAt(seed, index));
  const kp = await createKeyPairFromPrivateKeyBytes(priv, true);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const all = new Uint8Array(64); all.set(priv); all.set(pub, 32);
  return getBase58Decoder().decode(all);
}
/** SOL each middle wallet needs, from the chain's live rent (measured 2026-10-30: 650,240 for 0 bytes). */
export async function midLamportsLive(): Promise<bigint> {
  const rpc = solana();
  const [msg, zero] = await Promise.all([rpc.call<number>("getMinimumBalanceForRentExemption", [MESSAGE_SENT_SPACE]), rpc.call<number>("getMinimumBalanceForRentExemption", [0])]);
  return midLamports(BigInt(msg), BigInt(zero));
}
/** publicnode answers getMultipleAccounts for at most 10 accounts (HTTP 403 "A maximum of 10 accounts is allowed",
 *  measured 2026-10-31), so balances are read 10 wallets per call pair, 4 pairs at a time. */
export const SOL_MULTI_ACCOUNTS_MAX = typeof window !== "undefined" ? 50 : 10; // the site's door splits for publicnode itself
/** Rent a new USDC account holds (165 bytes), read live: 1,488,440 lamports on 2026-11-01 (it was 2,039,280).
 *  It is a deposit, not a fee: closing the empty account returns it. */
let usdcRent: bigint | null = null;
export async function solUsdcAccountRent(): Promise<bigint> {
  if (usdcRent === null) usdcRent = BigInt(await solana().call<number>("getMinimumBalanceForRentExemption", [165]).catch(() => 2_039_280));
  return usdcRent;
}
/** Circle's MessageSent account a Solana burn creates (460 bytes): 2,987,040 lamports on 2026-11-01, held by Circle. */
let msgRent: bigint | null = null;
export async function solMessageRent(): Promise<bigint> {
  if (msgRent === null) msgRent = BigInt(await solana().call<number>("getMinimumBalanceForRentExemption", [MESSAGE_SENT_SPACE]).catch(() => 3_000_000));
  return msgRent;
}
const SOL_READ_PARALLEL = 2; // 2 × (2 reads of 50) at once stays under mainnet-beta's per-method limit while a run also polls
/** SOL + USDC on many Solana wallets in two batched reads per 10. Absent = unread. */
export async function solManyBalances(owners: readonly SolAddress[]): Promise<Map<string, { usdc: bigint; lamports: bigint; hasUsdcAccount: boolean }>> {
  const rpc = solana();
  const out = new Map<string, { usdc: bigint; lamports: bigint; hasUsdcAccount: boolean }>();
  const chunks: SolAddress[][] = [];
  for (let i = 0; i < owners.length; i += SOL_MULTI_ACCOUNTS_MAX) chunks.push(owners.slice(i, i + SOL_MULTI_ACCOUNTS_MAX));
  const read = async (chunk: SolAddress[]) => {
    const atas = await Promise.all(chunk.map((o) => usdcAta(o)));
    const [main, tok] = await Promise.all([rpc.getAccounts(chunk), rpc.getAccounts(atas)]);
    chunk.forEach((o, j) => {
      const t = tok[j];
      out.set(o, { lamports: main[j]?.lamports ?? 0n, hasUsdcAccount: !!t, usdc: t && t.data.length >= 72 ? new DataView(t.data.buffer, t.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n });
    });
  };
  for (let i = 0; i < chunks.length; i += SOL_READ_PARALLEL) await Promise.all(chunks.slice(i, i + SOL_READ_PARALLEL).map(read));
  return out;
}

/** Step 1: the visitor's wallet funds every middle wallet, packed into as few transactions as fit (≤1232 bytes),
 *  every one simulated first, ALL signed in one wallet prompt, then sent 8 at a time. */
export async function solFundMiddles(p: {
  signer: ReturnType<SolanaWalletState["capture"]>; walletChain: string; legs: ReadonlyArray<{ to: SolAddress; usdc: bigint; lamports: bigint }>;
  onSent: (recipients: SolAddress[], sig: string) => void; onDone: (recipients: SolAddress[], error: string | null) => void;
  /** Any other token instead of USDC: legs' `usdc` is then that token's raw amount. */
  token?: { mint: string; program: string; decimals: number };
}): Promise<void> {
  const rpc = solana();
  const priority = await solPriorityFee();
  const groups: Array<{ to: SolAddress[]; ixs: Awaited<ReturnType<typeof fundMiddleIxs>> }> = [];
  let cur: (typeof groups)[number] = { to: [], ixs: [] };
  const fits = (ixs: (typeof cur)["ixs"]) => txWireBytes(compileTx(p.signer.address, [...computeBudgetIxs(200_000, priority), ...ixs], SIMULATION_LIFETIME)).length <= MAX_TX_BYTES;
  for (const leg of p.legs) {
    const ixs = p.token
      ? [...(leg.lamports > 0n ? [systemTransferIx(p.signer.address, leg.to, leg.lamports)] : []),
        ...(leg.usdc > 0n ? [await createAtaIx(p.signer.address, leg.to, p.token.mint, p.token.program), await tokenTransferIx(p.signer.address, leg.to, p.token.mint, p.token.program, leg.usdc, p.token.decimals)] : [])]
      : await fundMiddleIxs(p.signer.address, leg.to, leg.usdc, leg.lamports);
    if (cur.to.length && !fits([...cur.ixs, ...ixs])) { groups.push(cur); cur = { to: [], ixs: [] }; }
    cur.to.push(leg.to); cur.ixs.push(...ixs);
  }
  if (cur.to.length) groups.push(cur);
  const lifetime = await rpc.getLatestBlockhash();
  const prepared: PreparedTx[] = [];
  for (let i = 0; i < groups.length; i += 8) {
    prepared.push(...await Promise.all(groups.slice(i, i + 8).map((g) => prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, p.signer.address, [...computeBudgetIxs(40_000 * g.to.length + 20_000, priority), ...g.ixs], { lifetime }))));
  }
  const signed = await walletSign(p.signer, p.walletChain, prepared.map((x) => x.tx));
  await solSendAll(rpc, signed, lifetime, { sent: (k, sig) => p.onSent(groups[k].to, sig), done: (k, err) => p.onDone(groups[k].to, err) });
}

/**
 * Send every signed transaction at once, then confirm them ALL with one batched getSignatureStatuses a second (256
 * signatures per read). Measured 2026-11-01: a 200-wallet run polled each transaction on its own (status + block
 * height every 500 ms, 8 at a time), hit the rate limit, and called a transaction that had LANDED "expired".
 * Here a failed read never fails a transfer, and "expired" needs three successful reads after the blockhash died
 * that still do not know the signature.
 */
export async function solSendAll(rpc: SolRpc, txs: readonly Transaction[], lifetime: Lifetime,
  on: { sent: (i: number, sig: string) => void; done: (i: number, error: string | null) => void }): Promise<void> {
  const sigs: Array<string | null> = new Array(txs.length).fill(null);
  for (let i = 0; i < txs.length; i += 4) {
    await Promise.all(txs.slice(i, i + 4).map(async (tx, j) => {
      const k = i + j;
      try { sigs[k] = await rpc.send(tx); on.sent(k, sigs[k]!); }
      catch (e) { on.done(k, e instanceof Error ? e.message.split("\n")[0] : String(e)); }
    }));
  }
  const open = new Set(sigs.flatMap((s, k) => (s ? [k] : [])));
  let deadReads = 0;
  for (let round = 0; open.size && round < 600; round++) {
    await new Promise((r) => setTimeout(r, 1_000));
    const idx = [...open];
    let statuses: Array<{ err: unknown; confirmationStatus?: string | null } | null> | null = [];
    try {
      for (let c = 0; c < idx.length; c += 256) {
        const r = await rpc.call<{ value: Array<{ err: unknown; confirmationStatus?: string | null } | null> }>("getSignatureStatuses", [idx.slice(c, c + 256).map((k) => sigs[k]), { searchTransactionHistory: true }]);
        statuses.push(...r.value);
      }
    } catch { statuses = null; }
    if (statuses) idx.forEach((k, j) => {
      const st = statuses![j];
      if (!st) return;
      if (st.err) { open.delete(k); on.done(k, `Solana refused this transfer (${JSON.stringify(st.err)}). Nothing was moved.`); }
      else if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") { open.delete(k); on.done(k, null); }
    });
    if (!open.size || !statuses) continue;
    const height = await rpc.getBlockHeight().catch(() => null);
    if (height !== null && height > lifetime.lastValidBlockHeight && ++deadReads >= 3) {
      for (const k of open) on.done(k, `The transaction expired before it landed (${sigs[k]}). Nothing was spent.`);
      return;
    }
  }
  for (const k of open) on.done(k, `Sent, not confirmed yet (${sigs[k]}); check the link.`);
}

/** Step 2, one leg: middle wallet → its Arc wallet, the middle paying its own fee (forwarded Fast Transfer). */
export async function midBurnToArc(p: { mid: MidWallet; amount: bigint; maxFee: bigint; to: Address; onSent: (sig: string) => void }): Promise<string> {
  const rpc = solana();
  const event = await generateKeyPair();
  const eventAccount = await getAddressFromPublicKey(event.publicKey);
  const ix = await solDepositForBurnWithHookIx({
    owner: p.mid.address, eventAccount, amount: p.amount, destinationDomain: ARC_CCTP_DOMAIN, mintRecipient: evmRecipient32(p.to),
    maxFee: p.maxFee, minFinalityThreshold: FINALITY.fast, hookData: forwardHookData(),
  });
  const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, p.mid.address, [...computeBudgetIxs(SOL_BURN_CU, await solPriorityFee()), ix]);
  const tx = await addKeyPairSignatures(prepared.tx, [p.mid.keys, event]);
  return (await sendAndConfirm(rpc, tx, prepared.lifetime, SOLANA_CCTP_V2.tokenMessengerMinter, { onSent: p.onSent })).signature;
}
