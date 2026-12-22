"use client";
// The bulk mover's chain calls, made from the BROWSER (/tools): balances, Circle CCTP V2 transfers out of any chain in
// lib/bulk/chains.ts into any other (Solana included), and the connected EVM wallet (EIP-6963). Keys never leave
// the tab: generated and routing wallets are derived from the visitor's signature, and the connected wallets sign
// in their own extension. Every RPC here answers browsers (CORS measured 2026-10-31).
import { createPublicClient, createWalletClient, custom, defineChain, encodeFunctionData, fallback, http, keccak256, pad, parseAbi, type Address, type Chain, type EIP1193Provider, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { generateKeyPair, getAddressEncoder, getAddressFromPublicKey, type Address as SolAddress } from "@solana/kit";
import { CCTP_V2, erc20Abi, tokenMessengerV2Abi } from "@/lib/cctp";
import { prepareTx, walletSign, type PreparedTx, type SolanaWalletState } from "@/lib/sol/wallet";
import { addKeyPairSignatures, sendAndConfirm } from "@/lib/sol/padSol";
import { OTC_FEE_WALLET_SOL } from "@/lib/otc/config";
import {
  FINALITY, SOLANA_CCTP_V2, SOL_BURN_CU, computeBudgetIxs, createUsdcAtaIdempotentIx, evmRecipient32, forwardHookData, solDepositForBurnWithHookIx, systemTransferIx, usdcAta, usdcTransferIx,
} from "@/lib/solarc/solCctp";
import { SOLARC_FEE_WALLET } from "@/lib/solarc/plan";
import { createAtaIx, tokenTransferIx } from "@/lib/solarc/tokenIx";
import { bulkChain, type BulkChain } from "@/lib/bulk/chains";
import { withBase } from "@/lib/basePath";
import { inboxFailure, queueForInbox } from "@/lib/client/inbox";
import { INK_CHAIN_ID, inkNodes } from "@/lib/inkpad/nodes";
import { arcGasPrice, solPriorityFee, solSendAll, solUsdcAccountExists, solana, type MidWallet } from "@/lib/client/solarc";

const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** UniPad's fee wallets: the same EVM address on every EVM chain, and the Solana one the OTC desk uses. */
export const FEE_WALLET_EVM: Address = SOLARC_FEE_WALLET;
export const FEE_WALLET_SOL = OTC_FEE_WALLET_SOL as SolAddress;
/** Gas a routing or generated wallet spends per action, padded (measured CCTP V2 burns: ~150-190k on L2s). */
import { GAS_UNITS, arcGasKeep, gasNeed } from "@/lib/bulk/gas";
export { GAS_UNITS, arcGasKeep, gasNeed };

const chains = new Map<string, Chain>();
export function viemChain(c: BulkChain): Chain {
  if (!c.chainId) throw new Error(`${c.name} is not an EVM chain.`);
  let v = chains.get(c.key);
  if (!v) {
    v = defineChain({ id: c.chainId, name: c.name, nativeCurrency: { name: c.gasSymbol, symbol: c.gasSymbol, decimals: 18 }, rpcUrls: { default: { http: [c.rpc] } }, contracts: { multicall3: { address: MULTICALL3 } } });
    chains.set(c.key, v);
  }
  return v;
}
const pubs = new Map<string, PublicClient>();
export function evmClient(c: BulkChain): PublicClient {
  let p = pubs.get(c.key);
  if (!p) {
    // Arc: three public doors, the next one answering when one rate-limits (each throttles in bursts), so reads stay fast
    const transport = c.key === "elysium" && typeof window !== "undefined"
      ? fallback([http(`${window.location.origin}${withBase("/api/elysium/rpc")}`, { retryCount: 1, timeout: 10_000 }), http(c.rpc, { retryCount: 1, timeout: 10_000 })], { retryCount: 2, retryDelay: 400 })
      : c.key === "arc"
      // + UniPad's own read proxy last: the public doors throttle per visitor IP and can all refuse at once
      // (quicknode and arc.io answered 429 to most calls from one busy IP, 2026-11-03); the proxy reads from the server.
      // order = reliability from a busy visitor IP: blockdaemon (c.rpc) and the proxy first, the 429-prone two last
      ? fallback([http(c.rpc, { retryCount: 0, timeout: 6_000 }), ...(typeof window !== "undefined" ? [http(`${window.location.origin}${withBase("/api/arc/rpc")}`, { retryCount: 0, timeout: 8_000 })] : []),
        http("https://rpc.quicknode.mainnet.arc.io", { retryCount: 0, timeout: 6_000 }), http("https://rpc.mainnet.arc.io", { retryCount: 0, timeout: 6_000 })], { retryCount: 2, retryDelay: 300 })
      : c.chainId === INK_CHAIN_ID ? inkNodes(c.rpc)
      : http(c.rpc, { retryCount: 5, retryDelay: 600 });
    p = createPublicClient({ chain: viemChain(c), transport, ...(NO_MULTICALL.has(c.key) ? {} : { batch: { multicall: true } }) }) as PublicClient; pubs.set(c.key, p);
  }
  return p;
}
const mcAbi = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
const transferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
const MULTISEND_ABI = parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);

/** USDC's on-chain units per app unit (the app counts USDC in 6 dp; BNB Chain's is 18 dp). */
const usdcScale = (c: BulkChain) => 10n ** BigInt((c.usdcDecimals ?? 6) - 6);
/** zkSync-stack chains keep Multicall3 elsewhere; read those one wallet at a time. */
const NO_MULTICALL = new Set(["zksync", "abstract"]);

/** USDC (6 dp) and gas coin (wei) per wallet on an EVM chain, 100 per multicall. A failed read is absent, never 0. */
export async function evmBalances(c: BulkChain, addrs: readonly Address[]): Promise<Map<string, { usdc: bigint; gas: bigint }>> {
  const client = evmClient(c);
  const out = new Map<string, { usdc: bigint; gas: bigint }>();
  // a gas-only chain (Elysium: no USDC we vouch for) still has Multicall3: one call per 50 wallets, not one per wallet
  if (NO_MULTICALL.has(c.key)) {
    for (let pass = 0, todo = [...addrs]; pass < 2 && todo.length; pass++, todo = todo.filter((a) => !out.has(a.toLowerCase())))
    for (let i = 0; i < todo.length; i += 10) {
      await Promise.all(todo.slice(i, i + 10).map(async (a) => {
        try {
          const [u, g] = await Promise.all([c.usdc ? client.readContract({ address: c.usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] }) as Promise<bigint> : 0n, client.getBalance({ address: a })]);
          out.set(a.toLowerCase(), { usdc: u / usdcScale(c), gas: g });
        } catch { /* absent = unread */ }
      }));
    }
    return out;
  }
  // one eth_call per 50 wallets (no silent 1 KB splitting), all batches at once; wallets missing after a pass are read again, twice
  let todo = [...addrs];
  for (let pass = 0; pass < 3 && todo.length; pass++) {
    if (pass) await new Promise((r) => setTimeout(r, 600 * pass));
    const chunks: Address[][] = [];
    for (let i = 0; i < todo.length; i += 50) chunks.push(todo.slice(i, i + 50));
    await Promise.all(chunks.map(async (chunk) => {
      const res = await client.multicall({
        allowFailure: true,
        batchSize: 16_384,
        contracts: chunk.flatMap((a) => [
          ...(c.usdc ? [{ address: c.usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] } as const] : []),
          { address: MULTICALL3, abi: mcAbi, functionName: "getEthBalance", args: [a] } as const,
        ]),
      }).catch(() => []);
      const per = c.usdc ? 2 : 1;
      chunk.forEach((a, j) => {
        const u = c.usdc ? res[per * j] : null, g = res[per * j + per - 1];
        if ((!c.usdc || u?.status === "success") && g?.status === "success") out.set(a.toLowerCase(), { usdc: u ? (u.result as bigint) / usdcScale(c) : 0n, gas: g.result as bigint });
      });
    }));
    todo = todo.filter((a) => !out.has(a.toLowerCase()));
  }
  if (!out.size && addrs.length) throw new Error(`${c.name} did not answer; retrying`);
  return out;
}
/** The chain's gas price with headroom (Arc: its own pricing, tip 0; see lib/client/solarc arcGasPrice). */
export async function evmGasPrice(c: BulkChain): Promise<bigint> {
  if (c.key === "arc") return arcGasPrice();
  return ((await evmClient(c).getGasPrice()) * 150n + 99n) / 100n;
}

// ── where a transfer lands ──
export interface Landing { recipient32: Hex; hook: Hex; createsAccount: boolean }
/** An EVM recipient is its address; a Solana recipient is its USDC account, created by Circle when missing. */
export async function landingFor(to: BulkChain, address: string): Promise<Landing> {
  if (to.family === "evm") return { recipient32: pad(address.toLowerCase() as Hex, { size: 32 }), hook: forwardHookData(), createsAccount: false };
  const owner = address as SolAddress;
  const enc = getAddressEncoder();
  const ata = await usdcAta(owner);
  const exists = await solUsdcAccountExists(owner);
  const createsAccount = exists !== true;
  const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;
  return { recipient32: hex(new Uint8Array(enc.encode(ata))), hook: forwardHookData(createsAccount ? new Uint8Array(enc.encode(owner)) : undefined), createsAccount };
}
const bytes32 = (h: Hex) => Uint8Array.from((h.slice(2).match(/../g) ?? []).map((b) => parseInt(b, 16)));

// ── EVM: a key in this tab sends ──
/** Starts every "sent, but no receipt read yet" message, so the page shows it as sent (never as failed). */
export const UNCONFIRMED = "Sent, not confirmed yet";
export const isUnconfirmed = (msg: string | null | undefined) => !!msg && msg.startsWith(UNCONFIRMED);
/**
 * Wait for a receipt, treating every read error as "not yet". Measured 2026-11-01: publicnode's Polygon and BNB
 * endpoints answer 403 ("archive requests require a token") for a hash they have not mined yet, and mainnet.base.org
 * answers 429 under polling, so viem's waitForTransactionReceipt threw on transfers that then landed. Only a mined
 * receipt with status "reverted" is a failure; five minutes of no answer is "sent, not confirmed yet".
 */
/** Waits for the receipt; throws on a revert or when the chain never confirms. */
export async function evmConfirm(c: BulkChain, hash: Hex, waitMs = 300_000) { return confirmed(c, hash, waitMs); }
async function confirmed(c: BulkChain, hash: Hex, waitMs = 300_000) {
  const client = evmClient(c);
  const until = Date.now() + waitMs;
  for (let delay = 1_000; ; delay = Math.min(delay * 1.4, 6_000)) {
    const r = await client.getTransactionReceipt({ hash }).catch(() => null);
    if (r) { if (r.status !== "success") throw new Error(`${c.name} transaction ${hash.slice(0, 10)}… reverted.`); return; }
    if (c.inbox) { const why = inboxFailure(hash); if (why) throw new Error(`not sent: ${why}`); }
    if (Date.now() > until) throw new Error(`${UNCONFIRMED}: ${c.name} has not confirmed ${hash.slice(0, 10)}… to us; check the explorer link.`);
    await new Promise((res) => setTimeout(res, delay + Math.random() * 400));
  }
}
/** A receipt wait that never throws (Collect reads balances afterwards anyway). */
export const evmWaitReceipt = (c: BulkChain, hash: Hex) => confirmed(c, hash, 180_000).catch(() => undefined);
/** Confirm many hashes, a few at a time (public RPCs rate-limit a burst of receipt polls). */
async function confirmEach<T>(items: readonly T[], run: (x: T, i: number) => Promise<void>, at = 4) {
  for (let i = 0; i < items.length; i += at) await Promise.all(items.slice(i, i + at).map((x, j) => run(x, i + j)));
}
/** A key in this tab signing on `c`. On an inbox chain (Elysium) a signed tx is not broadcast: it is queued for the
 *  visitor's wallet to post on the parent chain (lib/client/inbox.ts), and its hash is returned at once. */
export const keyWalletFor = (c: BulkChain, key: Hex) => keyWallet(c, key);
/** Arc's broadcast doors, most reliable first. A signed tx sent to a second door after the first refused or failed
 *  is the SAME transaction (same nonce, same hash): it can be included once at most, so moving on is safe. */
const ARC_SEND_DOORS = ["https://rpc.blockdaemon.mainnet.arc.io", "https://rpc.quicknode.mainnet.arc.io", "https://rpc.mainnet.arc.io"];
/** A node's verdict on the transaction itself: another door would say the same, so it is the answer. */
const SEND_VERDICT = /nonce too low|nonce too high|insufficient funds|intrinsic gas|underpriced|exceeds block gas|invalid sender|invalid signature|execution reverted/i;
const keyWallet = (c: BulkChain, key: Hex) => {
  // Arc: reads through the reader's fallback (proxy included) and the send tried on every door. Sending through
  // blockdaemon alone left a funded routing wallet unable to pay anyone when that door refused the visitor (2026-11-03).
  if (c.key === "arc") {
    const reads = evmClient(c);
    return createWalletClient({
      account: privateKeyToAccount(key), chain: viemChain(c),
      transport: custom({
        async request({ method, params }: { method: string; params?: unknown }) {
          if (method !== "eth_sendRawTransaction") return reads.request({ method, params } as never);
          const raw = (params as Hex[])[0];
          let last: unknown;
          // UniPad's proxy last: it broadcasts from the server's IP when ARC_BROADCAST_RPC_URL is set (else it refuses, harmlessly)
          for (const url of [...ARC_SEND_DOORS, ...(typeof window !== "undefined" ? [`${window.location.origin}${withBase("/api/arc/rpc")}`] : [])]) {
            try { return await http(url, { retryCount: 0, timeout: 12_000 })({ chain: viemChain(c) }).request({ method, params } as never); }
            catch (e) {
              const text = String((e as { details?: string; message?: string })?.details ?? (e as Error)?.message ?? e);
              if (/already known|known transaction|already imported/i.test(text)) return keccak256(raw);
              if (SEND_VERDICT.test(text)) throw e;
              last = e;
            }
          }
          throw last;
        },
      }),
    });
  }
  if (!c.inbox) return createWalletClient({ account: privateKeyToAccount(key), chain: viemChain(c), transport: c.chainId === INK_CHAIN_ID ? inkNodes(c.rpc) : http(c.rpc) });
  const rpc = evmClient(c); // reads through the chain's read doors (Elysium: the pinned-head proxy first)
  return createWalletClient({
    account: privateKeyToAccount(key), chain: viemChain(c),
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method !== "eth_sendRawTransaction") return rpc.request({ method, params } as never);
        const raw = (params as Hex[])[0];
        queueForInbox(c, bulkChain(c.inbox!.parent), raw).catch(() => { /* recorded by hash; the receipt wait reports it */ });
        return keccak256(raw);
      },
    }),
  });
};

/** One forwarded Circle transfer out of an EVM chain, signed by a key in this tab: approve (when short), then burn. */
export async function evmBurn(c: BulkChain, key: Hex, p: { amount: bigint; maxFee: bigint; destDomain: number; landing: Landing; gasPrice: bigint }, onHash: (kind: "approve" | "burn", h: Hex) => void): Promise<Hex> {
  const w = keyWallet(c, key);
  const me = w.account.address;
  const allowance = await evmClient(c).readContract({ address: c.usdc!, abi: erc20Abi, functionName: "allowance", args: [me, CCTP_V2.tokenMessenger as Address] }) as bigint;
  const fees = c.key === "arc" ? { gasPrice: p.gasPrice } : {};
  if (allowance < p.amount) {
    const h = await w.writeContract({ address: c.usdc!, abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger as Address, p.amount], ...fees });
    onHash("approve", h); await confirmed(c, h);
  }
  const h = await w.writeContract({
    address: CCTP_V2.tokenMessenger as Address, abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook",
    args: [p.amount, p.destDomain, p.landing.recipient32, c.usdc!, pad("0x", { size: 32 }), p.maxFee, FINALITY.fast, p.landing.hook], ...fees,
  });
  onHash("burn", h); await confirmed(c, h);
  return h;
}
/** A plain USDC transfer on an EVM chain from a key in this tab (UniPad's fee, payouts). */
export async function evmUsdcSend(c: BulkChain, key: Hex, to: Address, amount: bigint, gasPrice: bigint): Promise<Hex> {
  const w = keyWallet(c, key);
  const h = await w.writeContract({ address: c.usdc!, abi: transferAbi, functionName: "transfer", args: [to, amount * usdcScale(c)], ...(c.key === "arc" ? { gasPrice } : {}) });
  await confirmed(c, h);
  return h;
}
/** Any ERC-20 (raw units) from a key in this tab. */
export async function evmTokenSend(c: BulkChain, key: Hex, to: Address, token: Address, amount: bigint, gasPrice: bigint): Promise<Hex> {
  const w = keyWallet(c, key);
  const h = await w.writeContract({ address: token, abi: transferAbi, functionName: "transfer", args: [to, amount], ...(c.key === "arc" ? { gasPrice } : {}) });
  await confirmed(c, h);
  return h;
}
/** The chain's native coin from a key in this tab. */
export async function evmNativeSend(c: BulkChain, key: Hex, to: Address, wei: bigint, gasPrice: bigint): Promise<Hex> {
  const w = keyWallet(c, key);
  const h = await w.sendTransaction({ to, value: wei, ...(c.key === "arc" ? { gasPrice } : {}) });
  await confirmed(c, h);
  return h;
}

// ── EVM: the visitor's own wallet (EIP-6963) ──
export interface EvmWalletInfo { id: string; name: string; icon: string; provider: EIP1193Provider }
/** Every EVM wallet extension that announces itself (MetaMask, Rabby, Coinbase, Phantom EVM...). */
export function discoverEvmWallets(onFound: (w: EvmWalletInfo) => void): () => void {
  const handler = (e: Event) => {
    const d = (e as CustomEvent<{ info: { uuid: string; name: string; icon: string }; provider: EIP1193Provider }>).detail;
    if (d?.provider) onFound({ id: d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider });
  };
  window.addEventListener("eip6963:announceProvider", handler);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => window.removeEventListener("eip6963:announceProvider", handler);
}
export async function connectEvm(w: EvmWalletInfo): Promise<Address> {
  const [a] = (await w.provider.request({ method: "eth_requestAccounts" })) as Address[];
  if (!a) throw new Error(`${w.name} shared no account.`);
  return a;
}
/** Ask the wallet to switch to the chain, adding it first when it does not know it. */
export async function switchEvm(w: EvmWalletInfo, c: BulkChain): Promise<void> {
  const id = `0x${c.chainId!.toString(16)}` as const;
  try { await w.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] }); }
  catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await w.provider.request({ method: "wallet_addEthereumChain", params: [{ chainId: id, chainName: c.name, nativeCurrency: { name: c.gasSymbol, symbol: c.gasSymbol, decimals: 18 }, rpcUrls: [c.rpc], blockExplorerUrls: [c.explorer] }] });
  }
}
/** Your wallet hands the run to the routing wallet: the USDC (one approval), then the gas coin (a second one; on Arc
 *  gas IS USDC, so one approval covers both). Returns the transaction hashes. */
export async function fundRouting(w: EvmWalletInfo, from: Address, c: BulkChain, routing: Address, usdc: bigint, gasWei: bigint, onHash: (h: Hex) => void, token?: { address: Address }): Promise<void> {
  await switchEvm(w, c);
  const client = createWalletClient({ account: from, chain: viemChain(c), transport: custom(w.provider) });
  if (usdc > 0n) { const t = await client.writeContract({ address: token?.address ?? c.usdc!, abi: transferAbi, functionName: "transfer", args: [routing, token ? usdc : usdc * usdcScale(c)] }); onHash(t); await confirmed(c, t); }
  if (!c.gasInUsdc && gasWei > 0n) { const g = await client.sendTransaction({ to: routing, value: gasWei }); onHash(g); await confirmed(c, g); }
}

// ── Solana ──
/** One forwarded Circle transfer out of Solana, signed by a derived wallet in this tab (it pays its own fee). */
export async function solKeyBurn(p: { mid: MidWallet; amount: bigint; maxFee: bigint; destDomain: number; landing: Landing; onSent: (sig: string) => void }): Promise<string> {
  const rpc = solana();
  const event = await generateKeyPair();
  const ix = await solDepositForBurnWithHookIx({ owner: p.mid.address, eventAccount: await getAddressFromPublicKey(event.publicKey), amount: p.amount, destinationDomain: p.destDomain,
    mintRecipient: bytes32(p.landing.recipient32), maxFee: p.maxFee, minFinalityThreshold: FINALITY.fast, hookData: p.landing.hook });
  const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, p.mid.address, [...computeBudgetIxs(SOL_BURN_CU, await solPriorityFee()), ix]);
  return (await sendAndConfirm(rpc, await addKeyPairSignatures(prepared.tx, [p.mid.keys, event]), prepared.lifetime, SOLANA_CCTP_V2.tokenMessengerMinter, { onSent: p.onSent })).signature;
}
/** USDC from a derived Solana wallet to any Solana address (creates the recipient's USDC account when missing). */
export async function solKeyUsdcSend(mid: MidWallet, to: SolAddress, amount: bigint, onSent?: (sig: string) => void): Promise<string> {
  const rpc = solana();
  const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, mid.address, [...computeBudgetIxs(60_000, await solPriorityFee()), await createUsdcAtaIdempotentIx(mid.address, to), await usdcTransferIx(mid.address, to, amount)]);
  return (await sendAndConfirm(rpc, await addKeyPairSignatures(prepared.tx, [mid.keys]), prepared.lifetime, SOLANA_CCTP_V2.tokenMessengerMinter, onSent ? { onSent } : undefined)).signature;
}
/** UniPad's fee in USDC from a derived Solana wallet. */
export const solKeyFee = (mid: MidWallet, amount: bigint) => solKeyUsdcSend(mid, FEE_WALLET_SOL, amount);
/** Your Solana wallet pays every recipient: one transaction per transfer (+ one for UniPad's fee), every one simulated,
 *  ALL signed in ONE wallet prompt, then sent 8 at a time. Each transfer creates Circle's message account (~0.003 SOL,
 *  reclaimable after five days). */
export async function solWalletBurns(p: {
  signer: ReturnType<SolanaWalletState["capture"]>; walletChain: string; destDomain: number; fee: bigint;
  legs: ReadonlyArray<{ to: string; amount: bigint; maxFee: bigint; landing: Landing }>;
  onSent: (i: number, sig: string) => void; onDone: (i: number, error: string | null, sig: string | null) => void;
}): Promise<void> {
  const rpc = solana();
  const priority = await solPriorityFee();
  const lifetime = await rpc.getLatestBlockhash();
  const events = await Promise.all(p.legs.map(() => generateKeyPair()));
  const prepared: PreparedTx[] = [];
  for (let i = 0; i < p.legs.length; i += 8) {
    prepared.push(...await Promise.all(p.legs.slice(i, i + 8).map(async (l, j) => {
      const ix = await solDepositForBurnWithHookIx({ owner: p.signer.address, eventAccount: await getAddressFromPublicKey(events[i + j].publicKey), amount: l.amount, destinationDomain: p.destDomain,
        mintRecipient: bytes32(l.landing.recipient32), maxFee: l.maxFee, minFinalityThreshold: FINALITY.fast, hookData: l.landing.hook });
      return prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, p.signer.address, [...computeBudgetIxs(SOL_BURN_CU, priority), ix], { lifetime });
    })));
  }
  const feeTx = p.fee > 0n ? await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, p.signer.address,
    [...computeBudgetIxs(60_000, priority), await createUsdcAtaIdempotentIx(p.signer.address, FEE_WALLET_SOL), await usdcTransferIx(p.signer.address, FEE_WALLET_SOL, p.fee)], { lifetime }) : null;
  const signed = await walletSign(p.signer, p.walletChain, [...prepared.map((x) => x.tx), ...(feeTx ? [feeTx.tx] : [])]);
  if (feeTx) await sendAndConfirm(rpc, signed[signed.length - 1], lifetime, SOLANA_CCTP_V2.tokenMessengerMinter);
  const txs = await Promise.all(prepared.map((_, k) => addKeyPairSignatures(signed[k], [events[k]])));
  const sigs: string[] = [];
  await solSendAll(rpc, txs, lifetime, { sent: (k, s) => { sigs[k] = s; p.onSent(k, s); }, done: (k, err) => p.onDone(k, err, sigs[k] ?? null) });
}
export { evmRecipient32 };

/** Many forwarded Circle transfers from ONE key on an EVM chain (the routing wallet): one approval for the total, then
 *  every burn sent back to back with its own nonce (no waiting between them), then all receipts. */
export async function evmBurnMany(c: BulkChain, key: Hex, legs: ReadonlyArray<{ amount: bigint; maxFee: bigint; landing: Landing }>, destDomain: number, gasPrice: bigint,
  on: { sent: (i: number, h: Hex) => void; done: (i: number, error: string | null) => void }): Promise<void> {
  const w = keyWallet(c, key);
  const client = evmClient(c);
  const total = legs.reduce((s, l) => s + l.amount, 0n);
  const fees = c.key === "arc" ? { gasPrice } : {};
  const allowance = await client.readContract({ address: c.usdc!, abi: erc20Abi, functionName: "allowance", args: [w.account.address, CCTP_V2.tokenMessenger as Address] }) as bigint;
  if (allowance < total) await confirmed(c, await w.writeContract({ address: c.usdc!, abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger as Address, total], ...fees }));
  let nonce = await client.getTransactionCount({ address: w.account.address, blockTag: "pending" });
  const sent: Array<Hex | null> = [];
  for (let i = 0; i < legs.length; i++) {
    const l = legs[i];
    try {
      const h = await w.writeContract({
        address: CCTP_V2.tokenMessenger as Address, abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook", nonce: nonce++, gas: GAS_UNITS.burn,
        args: [l.amount, destDomain, l.landing.recipient32, c.usdc!, pad("0x", { size: 32 }), l.maxFee, FINALITY.fast, l.landing.hook], ...fees,
      });
      sent.push(h); on.sent(i, h);
    } catch (e) {
      sent.push(null); on.done(i, e instanceof Error ? e.message.split("\n")[0] : String(e));
      // ask the node, never assume: a send whose ANSWER failed may still have used the nonce, and stepping back
      // blindly then made every later leg "nonce too low" (audit 2026-11-02); same rule as the transfer loop below
      nonce = await client.getTransactionCount({ address: w.account.address, blockTag: "pending" }).catch(() => nonce - 1);
    }
  }
  await confirmEach(sent, async (h, i) => { if (!h) return; try { await confirmed(c, h); on.done(i, null); } catch (e) { on.done(i, e instanceof Error ? e.message.split("\n")[0] : String(e)); } });
}

/** Same-chain payouts from ONE key on an EVM chain (the routing wallet): each recipient gets its USDC and, when asked,
 *  some of the gas coin; every transaction sent back to back with its own nonce, then all receipts. */
export async function evmSendMany(c: BulkChain, key: Hex, payouts: ReadonlyArray<{ to: Address; usdc: bigint; gasWei: bigint }>, gasPrice: bigint,
  on: { sent: (i: number, h: Hex) => void; done: (i: number, error: string | null) => void }, token?: { address: Address }): Promise<void> {
  const w = keyWallet(c, key);
  const client = evmClient(c);
  const fees = c.key === "arc" ? { gasPrice } : {};
  let nonce = await client.getTransactionCount({ address: w.account.address, blockTag: "pending" });
  const sent: Array<Hex[] | null> = [];
  // Fast path: the gas of each KIND of payout is estimated ONCE (on the first payout, ×1.3), every tx is signed here
  // and only the signed bytes are broadcast, back to back. Preparing each send from scratch (estimate + fill, then
  // broadcast) paid 6–12 s per payout on Arc (MEASURED 2026-11-03: 100 payouts ≈ 12 min). zkSync-stack chains keep the
  // per-send estimate: their fee depends on the recipient.
  const tokenAddr = token?.address ?? c.usdc;
  // ONE transaction for the whole batch when every payout is the chain's own coin (on Arc that IS USDC): Multicall3's
  // aggregate3Value pays each recipient its value, all or nothing (allowFailure false, so no value is ever left in
  // Multicall3). 150 per transaction keeps far under Arc's 2^24 gas cap. A batch that reverts (a recipient contract
  // refusing the coin) falls back to one send per payout below; nothing was moved by the reverted one.
  const coinOnly = !token && !NO_MULTICALL.has(c.key) && payouts.length > 1 && (c.gasInUsdc ? payouts.every((p) => p.gasWei === 0n) : payouts.every((p) => p.usdc === 0n));
  const coinOf = (p: { usdc: bigint; gasWei: bigint }) => (c.gasInUsdc ? p.usdc * 10n ** 12n : p.gasWei);
  const rest: number[] = [];
  if (coinOnly) {
    for (let i = 0; i < payouts.length; i += 150) {
      const idx = payouts.slice(i, i + 150).map((_, k) => i + k);
      const calls = idx.map((j) => ({ target: payouts[j].to, allowFailure: false, value: coinOf(payouts[j]), callData: "0x" as Hex }));
      const value = calls.reduce((t, x) => t + x.value, 0n);
      try {
        const data = encodeFunctionData({ abi: MULTISEND_ABI, functionName: "aggregate3Value", args: [calls] });
        const gas = ((await client.estimateGas({ account: w.account.address, to: MULTICALL3, data, value })) * 13n) / 10n;
        const raw = await w.account.signTransaction({ chainId: c.chainId!, type: "legacy", gasPrice, nonce: nonce++, to: MULTICALL3, data, value, gas });
        const h = await w.sendRawTransaction({ serializedTransaction: raw });
        for (const j of idx) { sent[j] = [h]; on.sent(j, h); }
      } catch {
        nonce = await client.getTransactionCount({ address: w.account.address, blockTag: "pending" });
        rest.push(...idx);
      }
    }
    if (!rest.length) {
      await confirmEach([...new Set(sent.map((x) => x?.[0]).filter(Boolean))] as Hex[], async (h) => {
        let err: string | null = null;
        try { await confirmed(c, h); } catch (e) { err = e instanceof Error ? e.message.split("\n")[0] : String(e); }
        sent.forEach((x, j) => { if (x?.[0] === h) on.done(j, err); });
      }, 25);
      return;
    }
  }
  let fast: { usdcGas: bigint; coinGas: bigint } | null = null;
  if (!NO_MULTICALL.has(c.key) && payouts.length > 1) {
    try {
      const first = payouts.find((p) => p.usdc > 0n), firstCoin = payouts.find((p) => p.gasWei > 0n);
      const [usdcGas, coinGas] = await Promise.all([
        first && tokenAddr ? client.estimateGas({ account: w.account.address, to: tokenAddr, data: encodeFunctionData({ abi: transferAbi, functionName: "transfer", args: [freshAddress(), token ? first.usdc : first.usdc * usdcScale(c)] }) }) : 0n,
        firstCoin ? client.estimateGas({ account: w.account.address, to: freshAddress(), value: firstCoin.gasWei }) : 0n,
      ]);
      fast = { usdcGas: (usdcGas * 13n) / 10n, coinGas: (coinGas * 13n) / 10n };
    } catch { fast = null; /* the estimate refused (balance, token): fall back to preparing each send */ }
  }
  const signSend = async (tx: { to: Address; data?: Hex; value?: bigint; gas: bigint }) => {
    const raw = await w.account.signTransaction({ chainId: c.chainId!, type: "legacy", gasPrice, nonce: nonce++, ...tx });
    return w.sendRawTransaction({ serializedTransaction: raw });
  };
  const todo = coinOnly ? rest : payouts.map((_, i) => i);
  for (const i of todo) {
    const p = payouts[i];
    const hs: Hex[] = [];
    try {
      if (fast) {
        if (p.usdc > 0n) hs.push(await signSend({ to: tokenAddr!, data: encodeFunctionData({ abi: transferAbi, functionName: "transfer", args: [p.to, token ? p.usdc : p.usdc * usdcScale(c)] }), gas: fast.usdcGas }));
        if (p.gasWei > 0n) hs.push(await signSend({ to: p.to, value: p.gasWei, gas: fast.coinGas }));
        sent[i] = hs; on.sent(i, hs[0]);
        continue;
      }
      // gas left to the node's estimate: zkSync-stack chains price a transfer far above Ethereum's 21,000
      if (p.usdc > 0n) hs.push(await w.writeContract({ address: token?.address ?? c.usdc!, abi: transferAbi, functionName: "transfer", args: [p.to, token ? p.usdc : p.usdc * usdcScale(c)], nonce: nonce++, ...fees }));
      if (p.gasWei > 0n) hs.push(await w.sendTransaction({ to: p.to, value: p.gasWei, nonce: nonce++, ...fees }));
      sent[i] = hs; on.sent(i, hs[0]);
    } catch (e) {
      // a refused send never reached the chain: take the nonce back from the node before the next one
      nonce = await client.getTransactionCount({ address: w.account.address, blockTag: "pending" });
      sent[i] = hs.length ? hs : null;
      if (hs.length) on.sent(i, hs[0]); else on.done(i, e instanceof Error ? e.message.split("\n")[0] : String(e));
    }
  }
  await confirmEach(sent, async (hs, i) => { if (!hs) return; try { for (const h of hs) await confirmed(c, h); on.done(i, null); } catch (e) { on.done(i, e instanceof Error ? e.message.split("\n")[0] : String(e)); } }, 25);
}
/** SOL from a derived Solana wallet to any address (it pays its own 5,000-lamport fee). */
export async function solKeySolSend(mid: MidWallet, to: SolAddress, lamports: bigint, onSent?: (sig: string) => void): Promise<string> {
  const rpc = solana();
  const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, mid.address, [systemTransferIx(mid.address, to, lamports)]);
  return (await sendAndConfirm(rpc, await addKeyPairSignatures(prepared.tx, [mid.keys]), prepared.lifetime, SOLANA_CCTP_V2.tokenMessengerMinter, onSent ? { onSent } : undefined)).signature;
}
/** Any SPL / Token-2022 token from a derived Solana wallet (creates the recipient's token account when missing). */
export async function solKeyTokenSend(mid: MidWallet, to: SolAddress, t: { mint: string; program: string; decimals: number }, amount: bigint, onSent?: (sig: string) => void): Promise<string> {
  const rpc = solana();
  const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, mid.address, [...computeBudgetIxs(60_000, await solPriorityFee()), await createAtaIx(mid.address, to, t.mint, t.program), await tokenTransferIx(mid.address, to, t.mint, t.program, amount, t.decimals)]);
  return (await sendAndConfirm(rpc, await addKeyPairSignatures(prepared.tx, [mid.keys]), prepared.lifetime, SOLANA_CCTP_V2.tokenMessengerMinter, onSent ? { onSent } : undefined)).signature;
}

/** Everything a routing wallet holds on `c`, back to `to`, signed with its own key in this tab. On Arc gas IS USDC: ONE
 *  native send of the balance minus its own fee. Elsewhere: the USDC (token transfer), then the gas coin minus the fee.
 *  For a run that funded its routing wallet and then stopped before paying anyone (2026-11-03). Returns the hashes. */
export async function returnRouting(c: BulkChain, key: Hex, to: Address, onHash: (h: Hex) => void): Promise<Hex[]> {
  const w = keyWallet(c, key);
  const client = evmClient(c);
  const from = w.account.address;
  const hashes: Hex[] = [];
  const gp = await evmGasPrice(c);
  const fees = c.key === "arc" ? { gasPrice: gp } : {};
  if (!c.gasInUsdc && c.usdc) {
    const usdc = await client.readContract({ address: c.usdc, abi: erc20Abi, functionName: "balanceOf", args: [from] }) as bigint;
    if (usdc > 0n) { const h = await w.writeContract({ address: c.usdc, abi: transferAbi, functionName: "transfer", args: [to, usdc], ...fees } as never); onHash(h); await confirmed(c, h); hashes.push(h); }
  }
  const balance = await client.getBalance({ address: from });
  const gas = await client.estimateGas({ account: from, to, value: 1n }).catch(() => 21_000n);
  const fee = ((gas * 13n) / 10n) * gp;   // 30% gas headroom: whatever is not burned stays in the routing wallet
  if (balance > fee) {
    const h = await w.sendTransaction({ to, value: balance - fee, gas: (gas * 13n) / 10n, ...(c.key === "arc" ? { gasPrice: gp } : { gasPrice: gp }) } as never);
    onHash(h); await confirmed(c, h); hashes.push(h);
  }
  if (!hashes.length) throw new Error(`The routing wallet holds nothing on ${c.name} worth sending (its balance does not cover the network fee).`);
  return hashes;
}

/** A never-used address: a transfer to it is the WORST case (it writes a new balance slot). One shared gas limit is
 *  estimated against it, never against the first recipient, who may already hold the token: on Arc a funded recipient
 *  measured 64,139 x1.3 and a fresh one needs 74,634, so every leg to a fresh wallet ran out of gas (audit r5-ops-1). */
const freshAddress = (): Address => {
  const b = new Uint8Array(20); crypto.getRandomValues(b);
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Address;
};

/** Many generated wallets, one payment EACH (many → many / many → one within a chain), all at once: gas estimated
 *  once per kind of payment (on the first sender, ×1.3), every sender's nonce read in parallel, every tx signed here,
 *  broadcast 25 at a time WITHOUT waiting for receipts, then confirmed in parallel. Waves of 8 that each waited for
 *  their receipts made 100 wallets take a minute and more (2026-11-03). Distinct senders, so no nonce can race. */
export async function evmManySenders(c: BulkChain, legs: ReadonlyArray<{ key: Hex; to: Address; amount: bigint; kind: "usdc" | "native" | "token"; token?: Address }>, gasPrice: bigint,
  on: { sent: (i: number, h: Hex) => void; done: (i: number, error: string | null) => void }): Promise<void> {
  const client = evmClient(c);
  const call = (l: (typeof legs)[number]): { to: Address; data?: Hex; value?: bigint } =>
    l.kind === "native" ? { to: l.to, value: l.amount }
    : { to: (l.kind === "token" ? l.token : c.usdc)!, data: encodeFunctionData({ abi: transferAbi, functionName: "transfer", args: [l.to, l.kind === "token" ? l.amount : l.amount * usdcScale(c)] }) };
  const gasFor = new Map<string, bigint>();
  const kindKey = (l: (typeof legs)[number]) => `${l.kind}:${l.token ?? ""}`;
  for (const l of legs) {
    const k = kindKey(l);
    if (gasFor.has(k) || NO_MULTICALL.has(c.key)) continue;
    // against a fresh address (the worst case), not this leg's recipient: see freshAddress
    const probe = l.kind === "native" ? { to: freshAddress(), value: l.amount } : { to: call(l).to, data: encodeFunctionData({ abi: transferAbi, functionName: "transfer", args: [freshAddress(), l.kind === "token" ? l.amount : l.amount * usdcScale(c)] }) };
    try { gasFor.set(k, ((await client.estimateGas({ account: privateKeyToAccount(l.key).address, ...probe })) * 13n) / 10n); } catch { /* per-send estimate below */ }
  }
  const hashes: Array<Hex | null> = legs.map(() => null);
  const at = 25;
  for (let i = 0; i < legs.length; i += at) {
    await Promise.all(legs.slice(i, i + at).map(async (l, k) => {
      const j = i + k;
      try {
        const w = keyWallet(c, l.key);
        const gas = gasFor.get(kindKey(l));
        if (gas === undefined) {   // zkSync-stack chains, or a kind whose estimate failed: let the node prepare it
          hashes[j] = l.kind === "native" ? await w.sendTransaction({ to: l.to, value: l.amount, ...(c.key === "arc" ? { gasPrice } : {}) } as never)
            : await w.writeContract({ address: call(l).to, abi: transferAbi, functionName: "transfer", args: [l.to, l.kind === "token" ? l.amount : l.amount * usdcScale(c)], ...(c.key === "arc" ? { gasPrice } : {}) } as never);
        } else {
          const nonce = await client.getTransactionCount({ address: w.account.address, blockTag: "pending" });
          const raw = await w.account.signTransaction({ chainId: c.chainId!, type: "legacy", gasPrice, nonce, gas, ...call(l) });
          hashes[j] = await w.sendRawTransaction({ serializedTransaction: raw });
        }
        on.sent(j, hashes[j]!);
      } catch (e) { on.done(j, e instanceof Error ? e.message.split("\n")[0] : String(e)); }
    }));
  }
  await confirmEach(hashes, async (h, j) => { if (!h) return; try { await confirmed(c, h); on.done(j, null); } catch (e) { on.done(j, e instanceof Error ? e.message.split("\n")[0] : String(e)); } }, 25);
}
