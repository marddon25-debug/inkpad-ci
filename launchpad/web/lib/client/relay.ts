"use client";
// "Pay from any chain" in the browser: ask the server for a CHECKED Relay quote, have the
// paying wallet sign the one origin deposit (an EVM wallet through wagmi, or a Solana wallet
// through the Wallet Standard), then follow Relay's fill until the tokens land. Every
// transaction comes from /api/relay, where lib/server/relay.ts validated it against Relay's own
// contracts and the quoted amounts; this file re-checks the target chain, the sender and the
// amounts once more before the wallet sees them. Non-custodial: the user's wallet signs, Relay's
// solver fills, tokens go to the user's own address.
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { getAccount, readContract, switchChain } from "wagmi/actions";
import { getWallets } from "@wallet-standard/app";
import type { WalletAccount } from "@wallet-standard/base";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { isFeeFree } from "@/lib/bulk/feeFree";
import { sessionHeaders } from "@/lib/client/account";
import { sendCode, warmSend } from "@/lib/client/sending";
import { walletWriteGuard } from "@/lib/client/walletWriteGuard";
import { refusedByOwner } from "@/lib/inkpad/swap/refused";
import { getHub } from "@/lib/client/wallets/hub";
import { evmCovers } from "@/lib/client/wallets/core";
import { encodeFunctionData } from "viem";
import { sendBridgeTx, BridgeTxError, type BridgeTxFailure } from "@/lib/client/bridgeTx";
import { RELAY_API, RELAY_ORIGINS, RELAY_SOLANA, NATIVE_EVM, type RelayOrigin } from "@/lib/relayBuy";
import { ELYSIUM_CHAIN, ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";

export type { RelayOrigin };

export interface RelayQuote {
  requestId: string;
  origin: RelayOrigin;
  destChainId: number;
  in: { amount: string; usd: number | null };
  out: { amount: string; usd: number | null; symbol: string; decimals: number };
  fees: { relayerUsd: number | null; gasUsd: number | null; appUsd: number };
  gasTopupUsd: number | null;
  seconds: number;
  venue?: "curve" | "router" | "pair";
  minOut?: string;
  /** The app's 0.3% (lib/appFee.ts) in the destination quote asset's units, sent to the fee wallet
   *  by the destination calls; "0" on the bonding curve (exempt). */
  appFee?: string;
  /** The uniform 1% platform bridge fee (a plain transfer's `appFees`), in the fee currency's units. */
  platformFee?: string;
  /** The platform bridge-fee rate in bps Relay actually charged (0 when none was taken). */
  platformFeeBps?: number;
  /** True when the UniPad fee was waived for the owner's wallets (lib/bridge/feeWaiver.ts). */
  feeWaived?: boolean;
  /** True on a route where UniPad takes no fee for anyone (lib/bridge/fee.ts RELAY_FEE_FREE_ORIGINS). */
  routeFree?: boolean;
  recipient: string;
  /** Native coin that comes along to the buyer (a wallet with none there), in wei; "0" or absent = none. */
  gas?: string;
  steps:
    | { kind: "evm"; chainId: number; approval: { token: string; spender: string; amount: string } | null; txs: { to: string; data: string; value: string; chainId: number }[] }
    | { kind: "svm"; tx: string; lastValidBlockHeight: number };
  /** Only the figures (`look` was asked for): there is nothing to sign in it. */
  look?: true;
  quotedAt: number;
}

export class RelayError extends Error {
  fallback: boolean;
  requote: boolean;
  /** Set when a transaction was sent: its hash, and how it ended (see lib/client/bridgeTx.ts). */
  hash?: string;
  kind?: BridgeTxFailure;
  /** No answer at all (too many questions, a service that is down): worth asking again. */
  busy: boolean;
  constructor(m: string, o: { fallback?: boolean; requote?: boolean; hash?: string; kind?: BridgeTxFailure; busy?: boolean } = {}) {
    super(m);
    this.busy = !!o.busy;
    this.fallback = !!o.fallback;
    this.requote = !!o.requote;
    this.hash = o.hash;
    this.kind = o.kind;
  }
}

async function post<T>(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<T> {
  const r = await fetch(withBase("/api/relay"), { method: "POST", headers: { "content-type": "application/json", ...extraHeaders }, body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(45_000) })
    .catch((e: { name?: string }) => { throw e?.name === "TimeoutError" ? new RelayError("Relay took too long to answer. Try again.", { busy: true }) : e; });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string; fallback?: boolean; requote?: boolean; ask?: { door?: string; question?: unknown; till?: string } };
  // Relay counts its answers by address, and the site's is the same for all visitors. When it has had its share, the question
  // comes back, is put to Relay from here, and the site reads and checks that answer like one of its own.
  const answer = j.ask && !("answer" in body) ? await askFromHere(j.ask) : null;
  if (answer) return post<T>({ ...body, answer, ...(j.ask!.till ? { till: j.ask!.till } : {}) }, extraHeaders);
  // (502 with our own words: Relay did answer, and what it said did not pass the check)
  if (!r.ok || j.error) throw new RelayError(j.error ?? `Relay quote failed (${r.status})`, { fallback: j.fallback, requote: j.requote, busy: r.status === 429 || (r.status >= 500 && !(r.status === 502 && j.error)) });
  return j;
}

/** A question of the site's own server, put to Relay from this browser's address. null: no answer here either. */
async function askFromHere(ask: { door?: string; question?: unknown }): Promise<{ status: number; body: unknown } | null> {
  if (ask.door !== "quote" && ask.door !== "price") return null;
  const r = await fetch(`${RELAY_API}/${ask.door}`, { method: "POST", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", headers: { "content-type": "application/json" }, body: JSON.stringify(ask.question), signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const said = r && r.status !== 429 ? await r.json().catch(() => null) : null;
  return said ? { status: r!.status, body: said } : null;
}

/** At the press of a button: asked again while Relay is only busy, for about forty seconds. `wait`: it is being waited for. `still`:
 *  does the press still stand? */
export async function patient<T>(ask: () => Promise<T>, wait: () => void, still: () => boolean = () => true, rests: readonly number[] = [4_000, 8_000, 12_000, 16_000]): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await ask(); } catch (e) {
      if (!(e instanceof RelayError && e.busy) || i >= rests.length || !still()) throw e;
      wait();
      await new Promise((r) => setTimeout(r, rests[i]));
      if (!still()) throw e;
    }
  }
}

// ── Which chains Relay fills on (our pad chains) ─────────────────────────────────────────
let chainsP: Promise<{ key: string; chainId: number; label: string; relay: boolean }[]> | null = null;
export function relayPadChains() {
  chainsP ??= post<{ chains: { key: string; chainId: number; label: string; relay: boolean }[] }>({ op: "chains" }).then((j) => j.chains).catch((e) => { chainsP = null; throw e; });
  return chainsP;
}

// ── Who pays ──────────────────────────────────────────────────────────────────────────────
/** The connected address that can pay from this origin, or null. */
export function payerFor(o: RelayOrigin): string | null {
  const h = getHub();
  if (o.vm === "svm") return h.conns.solana?.address ?? null;
  const evm = h.conns.evm;
  if (!evm) return null;
  return evmCovers(evm.brand, o.chainId) ? evm.address : null;
}

/** Origins the user can pay from right now (a connected wallet that signs on that chain),
 *  excluding the destination chain itself (that is the direct buy). */
export function usableOrigins(destChainId: number): RelayOrigin[] {
  return RELAY_ORIGINS.filter((o) => o.chainId !== destChainId && !!payerFor(o));
}

/** The EVM address the tokens land in: the connected EVM wallet's. */
export function evmRecipient(): Address | null {
  const a = getHub().conns.evm?.address;
  return a && isAddress(a) ? getAddress(a) : null;
}

/** Timed by this browser's own clock: a server's clock and a visitor's can be minutes apart, and `signOrigin` counts from here. */
const timed = (j: { quote: RelayQuote }): RelayQuote => { warmSend(); return { ...j.quote, quotedAt: Date.now() }; };

// ── Quotes ────────────────────────────────────────────────────────────────────────────────
export function quoteBuy(p: { chain: string; token: string; amountIn: bigint; minOut: bigint; origin: RelayOrigin; user: string; recipient: string; maxIn?: string; /** the buyer has no native coin there: a little comes along */ gas?: boolean; /** only the figures, for the page */ look?: boolean }): Promise<RelayQuote> {
  return post<{ quote: RelayQuote }>({
    op: "buy", chain: p.chain, token: p.token, amountIn: p.amountIn.toString(), minOut: p.minOut.toString(),
    origin: { chainId: p.origin.chainId, currency: p.origin.currency }, user: p.user, recipient: p.recipient, ...(p.maxIn ? { maxIn: p.maxIn } : {}), ...(p.gas ? { gas: true } : {}), ...(p.look ? { look: true } : {}),
  }).then(timed);
}

export function quoteBridge(p: { chain: string; purpose: "fund" | "gas"; origin: RelayOrigin; user: string; recipient: string; amount?: bigint; currency?: string; maxIn?: string }): Promise<RelayQuote> {
  return post<{ quote: RelayQuote }>({
    op: "bridge", chain: p.chain, purpose: p.purpose, origin: { chainId: p.origin.chainId, currency: p.origin.currency },
    user: p.user, recipient: p.recipient, ...(p.amount ? { amount: p.amount.toString() } : {}), ...(p.currency ? { currency: p.currency } : {}), ...(p.maxIn ? { maxIn: p.maxIn } : {}),
  }).then(timed);
}

/**
 * The universal bridge (any ⇄ Arc, both directions): a plain bridge of one curated token to the
 * user's own address on the destination chain. EXACT_INPUT - `amount` is what the user sends on
 * the origin, in that token's own decimals; `minDeliver` (on the re-quote before signing) refuses
 * a rate that dropped the delivery past what was shown. Every (chain, token) offered is one a live
 * Relay quote fills both ways with Arc (verified 2026-10-22); a token Relay can't route is never
 * added to RELAY_ORIGINS, so the picker can't offer one.
 */
export function quoteTransfer(p: { origin: RelayOrigin; dest: RelayOrigin; user: string; recipient: string; amount: bigint; minDeliver?: bigint; purpose?: "bundle-fund"; /** only the figures, for the page */ look?: boolean }): Promise<RelayQuote> {
  return post<{ quote: RelayQuote }>({
    op: "transfer", origin: { chainId: p.origin.chainId, currency: p.origin.currency }, dest: { chainId: p.dest.chainId, currency: p.dest.currency },
    user: p.user, recipient: p.recipient, amount: p.amount.toString(), ...(p.minDeliver ? { minDeliver: p.minDeliver.toString() } : {}), ...(p.purpose ? { purpose: p.purpose } : {}), ...(p.look ? { look: true } : {}),
  }, feeWalletSession(p.user)).then(timed);
}

/** The fee wallet's sign-in session, sent with its quotes so the server waives the UniPad fee to ANY recipient
 *  (lib/bridge/feeWaiver.ts). Nothing for any other wallet. */
export const feeWalletSession = (user: string | null | undefined): Record<string, string> => (isFeeFree(user) ? sessionHeaders(user) : {});

/** The Solana address that signs an SVM origin deposit / receives on a Solana destination. */
export function solanaAddress(): string | null {
  return getHub().conns.solana?.address ?? null;
}

// ── Signing the origin deposit ──────────────────────────────────────────────────────────────
const ERC20 = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

/** Signs and sends the origin step(s) of a checked quote; resolves with the deposit tx id. */
/** `expectedUser`: the address the quote was made for; the deposit is refused if the wallet switched since. */
/** `onHash`: told the deposit's hash the moment it is sent (before it confirms), so the caller can
 *  show and record it even if confirming then fails or the page closes. */
/** `onAsk`: called as the wallet is asked for the payment itself. From then on the money may be on its way, whatever the wallet
 *  answers: an error of kind "unknown" says that nobody can tell. */
export async function signOrigin(q: RelayQuote, onStage?: (s: string) => void, expectedUser?: string, onHash?: (hash: string) => void, onAsk?: () => void): Promise<string> {
  if (Date.now() - q.quotedAt > 60_000) throw new RelayError("This quote is over a minute old. Refresh it before signing.", { requote: true });
  if (q.look || !q.requestId) throw new RelayError("This is only a price. Ask for the route before signing.", { requote: true });
  const s = q.steps;
  if (s.kind === "svm") { const sig = await signSolana(s.tx, onAsk); onHash?.(sig); return sig; }
  // Belt and braces over the server's checks: the right chain, the user's own account, and
  // value only when paying in the native coin, at exactly the quoted input.
  if (s.chainId !== q.origin.chainId) throw new RelayError("The route's chain doesn't match the payment chain.");
  const native = q.origin.currency === NATIVE_EVM;
  const total = s.txs.reduce((a, t) => a + BigInt(t.value), 0n);
  if (total !== (native ? BigInt(q.in.amount) : 0n)) throw new RelayError("The route's value doesn't match the quote.");
  if (s.approval && BigInt(s.approval.amount) > BigInt(q.in.amount)) throw new RelayError("The route asks for a larger approval than the quote.");
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new RelayError("Connect the paying wallet first.");
  // The deposit must come from the account the quote was made for: refuse if it changed mid-flow.
  if (expectedUser && acct.address.toLowerCase() !== expectedUser.toLowerCase()) throw new RelayError("Your wallet account changed since the quote. Refresh it and try again.", { requote: true });
  // Elysium: a wallet may not know the chain yet - add it (with ElysPad's relay as its RPC) and switch, as Elysium pages do
  if (s.chainId === ELYSIUM_CHAIN) { if (acct.chainId !== s.chainId) onStage?.("Switch your wallet to Elysium…"); await ensureElysiumNetwork(); }
  else if (acct.chainId !== s.chainId) { onStage?.(`Switch your wallet to ${q.origin.chain}…`); await switchChain(wagmiConfig, { chainId: s.chainId, connector: acct.connector }); }
  const { sendTransaction } = await sendCode();
  const guard = walletWriteGuard(s.chainId, acct.address);
  const owner = guard.binding.account;
  // Every transaction is simulated with its exact fees first and confirmed with a deadline
  // (lib/client/bridgeTx.ts); a failure says which step, and carries the hash once one exists.
  const send = (req: { to: Address; data: Hex; value: bigint }, asking: () => void) => guard.run(async (b) => { asking(); return sendTransaction(wagmiConfig, { ...b, ...req }); });
  const onCheck = () => onStage?.("Checking if it was sent…");
  const fail = (e: unknown, step: string): never => {
    if (e instanceof BridgeTxError) throw new RelayError(e.message, { requote: e.requote, hash: e.hash, kind: e.kind });
    throw e instanceof Error ? e : new RelayError(`The ${step} failed.`);
  };
  let approved = false;
  if (s.approval) {
    const have = (await readContract(wagmiConfig, { chainId: s.chainId, address: s.approval.token as Address, abi: ERC20, functionName: "allowance", args: [owner, s.approval.spender as Address] })) as bigint;
    if (have < BigInt(s.approval.amount)) {
      onStage?.(`Approve ${q.origin.symbol} in your wallet…`);
      const data = encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.approval.spender as Address, BigInt(s.approval.amount)] });
      await sendBridgeTx({ chainId: s.chainId, account: owner, to: s.approval.token as Address, data, value: 0n, label: "approval", send, onCheck }).catch((e) => fail(e, "approval"));
      approved = true;
    }
  }
  let last = "";
  for (const t of s.txs) {
    onStage?.(`Confirm the payment in your wallet…`);
    last = await sendBridgeTx({
      chainId: s.chainId, account: owner, to: t.to as Address, data: t.data as Hex, value: BigInt(t.value), label: "payment", send,
      onHash: (h) => { onStage?.("Sent - waiting for it to confirm…"); onHash?.(h); }, onAsk, onCheck,
    }).catch((e) => {
      // The approval has landed: say so, so "approved but nothing moved" is never silent.
      if (approved && e instanceof BridgeTxError && !e.hash && e.kind !== "unknown") throw new RelayError(`Your approval went through, but the payment wasn't sent: ${e.message}`, { requote: e.requote, kind: e.kind });
      return fail(e, "payment");
    });
  }
  return last;
}

type SolSend = { signAndSendTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signature: Uint8Array }[]> };

async function signSolana(b64: string, onAsk?: () => void): Promise<string> {
  const conn = getHub().conns.solana;
  if (!conn) throw new RelayError("Connect your Solana wallet first.");
  const w = getWallets().get().find((x) => x.name === conn.name && "solana:signAndSendTransaction" in x.features);
  if (!w) throw new RelayError(`${conn.name} can't send Solana transactions from this page.`);
  const account = w.accounts.find((a) => a.address === conn.address);
  if (!account) throw new RelayError(`${conn.name} isn't on the connected account any more. Reconnect it.`);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const f = w.features["solana:signAndSendTransaction"] as SolSend;
  onAsk?.();
  const [out] = await f.signAndSendTransaction({ account, transaction: bytes, chain: "solana:mainnet" }).catch((e: unknown) => {
    // (there is no count to compare on Solana: an error that is no refusal leaves it open)
    if (refusedByOwner(e) || /reject|denied|declin|cancell?ed/i.test(String((e as Error)?.message ?? ""))) throw new RelayError("You declined the payment in your wallet - nothing was sent.", { kind: "rejected" });
    throw new RelayError("Your wallet may have sent the payment. Look at it there before you try again.", { kind: "unknown" });
  });
  const { getBase58Decoder } = await import("@solana/kit");
  return getBase58Decoder().decode(out.signature);
}

// ── Following the fill ────────────────────────────────────────────────────────────────────
export type FillState = "waiting" | "pending" | "success" | "failure" | "refund" | "unknown";
/** `onState` may answer false: there is nothing left to wait for. */
export async function waitFill(requestId: string, onState?: (s: FillState) => void | boolean, timeoutMs = 240_000): Promise<{ status: FillState; outTx?: string }> {
  const t0 = Date.now();
  for (;;) {
    const r = await post<{ status: string; outTx?: string }>({ op: "status", requestId }).catch(() => ({ status: "unknown" } as { status: string; outTx?: string }));
    const st = (["waiting", "pending", "success", "failure", "refund"].includes(r.status) ? r.status : r.status === "submitted" || r.status === "delayed" ? "pending" : "unknown") as FillState;
    const on = onState?.(st);
    if (st === "success" || st === "failure" || st === "refund") return { status: st, outTx: r.outTx };
    if (on === false || Date.now() - t0 > timeoutMs) return { status: st };
    await new Promise((res) => setTimeout(res, 2500));
  }
}

/** One status read for a sent Relay transfer (for the history watcher). `sol`: a payment signed on Solana; while Relay has
 *  not seen it, the answer says what Solana knows of it. */
export const relayTransferStatus = (requestId: string, sol?: { sig: string; until?: number }) =>
  post<{ status?: string; inTx?: string; outTx?: string; details?: string; sol?: "landed" | "failed" | "gone" | "open" }>({ op: "status", requestId, ...(sol ? { sol } : {}) });

export const isSolanaOrigin = (o: RelayOrigin) => o.chainId === RELAY_SOLANA;

/** Display: a raw amount in its decimals, 4 significant digits. */
export function fmtUnits(raw: string | bigint, decimals: number): string {
  const v = typeof raw === "bigint" ? raw : BigInt(raw || "0");
  const n = Number(v) / 10 ** decimals;
  if (!Number.isFinite(n) || n === 0) return "0";
  if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString(undefined, { maximumFractionDigits: 4 });
  return n.toLocaleString(undefined, { maximumSignificantDigits: 4 });
}
