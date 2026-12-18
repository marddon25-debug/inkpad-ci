import "server-only";
import crypto from "node:crypto";
import { decodeEventLog, getAddress, parseAbiItem } from "viem";
import { CHAINS, isDeployed, quotesFor } from "../chains";
import { clientsFor } from "./client";
import { getToken } from "./read";
import { quoteUsdInfo } from "./prices";
import { kvClaim, kvClaimOwner, kvMutate, kvRead, kvUnclaim } from "./kv";
import { PLATFORM_OWNER, verifySignature } from "./verify";
import { approvedCreators } from "./kycPayments";
import { getLaunch } from "./starknet/launches";
import { feeConfig } from "./starknet/fees";
import { quoteUsd as snQuoteUsd } from "./starknet/prices";
import { selector, snRpc } from "./starknet/rpc";
import { STRK, USDC as SN_USDC } from "../starknet/constants";
import {
  canon, checkPayment, cleanFields, feeAmount, kycFeeUsd, kycListMessage, kycReviewMessage, listSignatureFresh,
  type KycDecision, type KycFields, type KycPublicStatus, type PayAssetKind, type PaymentCheck, type ReadTransfer,
} from "../kycApply";

/**
 * KYC applications, per token (the pure rules are in lib/kycApply.ts).
 *
 * REPLACES the retired creator-level $199 fee (lib/server/kycPayments.ts, /api/kyc-fee, now
 * read-only; its approved creators keep their badge via approvedTokens()). Built on it: the same
 * receipt-first verification and the same one-tx-one-application claim, now bound to a TOKEN, with
 * the application form, the platform fee wallet as the recipient, Starknet as well as EVM, and an
 * owner decision that carries the badge itself (an approved token shows "KYC" everywhere).
 *
 * PRIVACY: the application (contact, team links, documents link) is returned ONLY on the owner's
 * signed listing. The public status is the decision and, for a rejection, the owner's reason.
 * Nothing here logs an application's fields.
 */

export type Family = "evm" | "starknet";

export interface KycApplication {
  id: string;
  chain: string;
  family: Family;
  /** Checksummed EVM address / canonical Starknet felt. */
  token: string;
  tokenName: string;
  tokenSymbol: string;
  creator: string;
  fields: KycFields;
  payment: { asset: PayAssetKind; symbol: string; txHash: string; amount: number; usd: number; recipient: string };
  status: "pending" | "approved" | "rejected";
  reason?: string;
  createdAt: number;
  reviewedAt?: number;
}

type Store = { apps: Record<string, KycApplication>; byToken: Record<string, string>; seen: Record<string, string> };
const KEY = "kyc:applications:v1";
const empty = (): Store => ({ apps: {}, byToken: {}, seen: {} });
const seenKey = (h: string) => `kyc:app:seen:${h.toLowerCase()}`;
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status, expose: true });

export const feeUsd = () => kycFeeUsd(process.env.KYC_FEE_USD);
const tokenKey = (chain: string, token: string) => `${chain}:${canon(token)}`;

/** The family a chain key pays on, or null where applications cannot be paid and verified. */
export function familyOf(chain: string): Family | null {
  if (chain === "starknet") return "starknet";
  const c = CHAINS.find((x) => x.key === chain);
  return c && c.kind !== "move" && isDeployed(c) ? "evm" : null;
}

/** The fee wallet per family. Missing = applications closed there (the UI says so). */
export function recipientFor(family: Family): string {
  if (family === "starknet") return feeConfig().starknet || "";
  const raw = (process.env.KYC_FEE_RECIPIENT_EVM || process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT || "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(raw) && !/^0x0{40}$/i.test(raw) ? getAddress(raw) : "";
}

interface AssetInfo { kind: PayAssetKind; symbol: string; token: string; decimals: number }

/** The two ways to pay on a chain: its native coin and USDC (when the chain has it). */
export function assetsFor(chain: string): AssetInfo[] {
  const fam = familyOf(chain);
  if (fam === "starknet") {
    return [
      { kind: "native", symbol: "STRK", token: STRK.address, decimals: 18 },
      { kind: "usdc", symbol: "USDC", token: SN_USDC.address, decimals: 6 },
    ];
  }
  if (fam !== "evm") return [];
  const c = CHAINS.find((x) => x.key === chain)!;
  const out: AssetInfo[] = [];
  const usdc = quotesFor(c).find((q) => q.symbol.toUpperCase() === "USDC");
  // Arc pays gas in USDC: its "native coin" IS USDC, so one USDC option (the ERC-20 interface).
  if (!(usdc && c.nativeSymbol.toUpperCase() === "USDC")) out.push({ kind: "native", symbol: c.nativeSymbol, token: "native", decimals: 18 });
  if (usdc) out.push({ kind: "usdc", symbol: "USDC", token: usdc.address, decimals: usdc.decimals });
  return out;
}

/** USD per unit of a payment asset. Only a LIVE price prices a payment: an anchor or a stale cache
 *  would under- or over-charge with the record still saying "paid". */
async function unitUsd(chain: string, a: AssetInfo): Promise<number> {
  if (a.kind === "usdc") return 1;
  if (familyOf(chain) === "starknet") {
    const p = await snQuoteUsd(STRK.address, 18).catch(() => 0);
    if (!(p > 0)) throw bad("Could not read a live STRK price. Try again, or pay in USDC.");
    return p;
  }
  const { usd, live } = await quoteUsdInfo(a.symbol);
  if (!live || !(usd > 0)) throw bad(`Could not read a live ${a.symbol} price. Try again, or pay in USDC.`);
  return usd;
}

/** The token as the chain records it: its creator decides who may apply and pay. */
async function tokenOf(chain: string, family: Family, token: string): Promise<{ token: string; creator: string; name: string; symbol: string }> {
  if (family === "starknet") {
    const l = await getLaunch(token);
    if (!l) throw bad("That token is not a STARKPad launch.", 404);
    return { token: canon(l.token), creator: l.creator, name: l.name, symbol: l.symbol };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) throw bad("Bad token address.");
  const t = await getToken(chain, token);
  if (!t) throw bad("That token is not a launch on this network.", 404);
  return { token: getAddress(t.address), creator: getAddress(t.creator), name: t.name, symbol: t.symbol };
}

export async function quote(chain: string, token: string, kind: PayAssetKind) {
  const family = familyOf(chain);
  if (!family) throw bad("KYC applications are paid on EVM networks and Starknet only.");
  const a = assetsFor(chain).find((x) => x.kind === kind);
  if (!a) throw bad("That payment asset is not available on this network.");
  const t = await tokenOf(chain, family, token);
  const fee = feeUsd();
  const unit = await unitUsd(chain, a);
  return {
    chain, family, token: t.token, creator: t.creator, feeUsd: fee, asset: a.kind, symbol: a.symbol, assetAddress: a.token,
    decimals: a.decimals, unitUsd: unit, amount: feeAmount(fee, unit, a.decimals <= 6 ? 2 : 6), payTo: recipientFor(family),
    assets: assetsFor(chain).map((x) => ({ kind: x.kind, symbol: x.symbol })),
  };
}

// ─── reading a payment ──────────────────────────────────────────────────────────────────────

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

async function readEvmPayment(chain: string, txHash: string): Promise<PaymentCheck> {
  const c = clientsFor(chain);
  const hash = txHash as `0x${string}`;
  const rc = await c.publicClient.getTransactionReceipt({ hash }).catch(() => null);
  if (!rc) throw bad("Transaction not found on this network (yet). Wait for it to confirm and retry.", 404);
  const [tx, block] = await Promise.all([c.publicClient.getTransaction({ hash }), c.publicClient.getBlock({ blockNumber: rc.blockNumber })]);
  const transfers: ReadTransfer[] = [];
  if (tx.to && tx.value > 0n) transfers.push({ token: "native", from: tx.from, to: tx.to, value: tx.value });
  for (const log of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
      const x = ev.args as { from: string; to: string; value: bigint };
      transfers.push({ token: log.address, from: x.from, to: x.to, value: x.value });
    } catch { /* not a Transfer */ }
  }
  return { sender: rc.from, succeeded: rc.status === "success", time: Number(block.timestamp), transfers };
}

const SN_TRANSFER = BigInt(selector("Transfer"));

export async function readStarknetPayment(txHash: string): Promise<PaymentCheck> {
  type Rc = { execution_status?: string; block_number?: number; events?: { from_address: string; keys: string[]; data: string[] }[] };
  const [rc, tx] = await Promise.all([
    snRpc<Rc>("starknet_getTransactionReceipt", { transaction_hash: txHash }).catch(() => null),
    snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash }).catch(() => null),
  ]);
  if (!rc || !tx) throw bad("Transaction not found on Starknet (yet). Wait for it to be accepted and retry.", 404);
  if (typeof rc.block_number !== "number") throw bad("That transaction is not in a block yet. Retry in a minute.", 409);
  const block = await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: rc.block_number } });
  const transfers: ReadTransfer[] = [];
  for (const e of rc.events ?? []) {
    if (!e.keys?.length || BigInt(e.keys[0]) !== SN_TRANSFER) continue;
    let from: string, to: string, lo: string, hi: string;
    if (e.keys.length === 3 && e.data.length === 2) [from, to, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) [from, to, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
    else continue;
    transfers.push({ token: e.from_address, from, to, value: BigInt(lo) + (BigInt(hi) << 128n) });
  }
  return { sender: tx.sender_address ?? "", succeeded: rc.execution_status === "SUCCEEDED", time: Number(block.timestamp), transfers };
}

// ─── applying ───────────────────────────────────────────────────────────────────────────────

/** A store call whose failure the applicant should be told about (their payment is safe and the
 *  same transaction can be submitted again). */
async function store<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if ((e as { status?: number })?.status && (e as { status: number }).status < 500) throw e;
    throw bad("The application store could not be reached. Your payment is safe: submit the same transaction again in a minute.", 503);
  }
}

async function load(): Promise<Store> {
  const r = await kvRead<Store>(KEY, empty());
  if (!r.read) throw bad("The application store could not be read. Try again in a minute.", 503);
  return { apps: r.v.apps ?? {}, byToken: r.v.byToken ?? {}, seen: r.v.seen ?? {} };
}

export async function apply(input: { chain: unknown; token: unknown; asset: unknown; txHash: unknown; fields: unknown }): Promise<KycPublicStatus & { id: string }> {
  const chain = String(input.chain ?? "");
  const family = familyOf(chain);
  if (!family) throw bad("KYC applications are paid on EVM networks and Starknet only.");
  const kind = input.asset === "usdc" ? "usdc" : input.asset === "native" ? "native" : null;
  if (!kind) throw bad("asset must be native or usdc");
  const a = assetsFor(chain).find((x) => x.kind === kind);
  if (!a) throw bad("That payment asset is not available on this network.");
  const txHash = String(input.txHash ?? "").trim();
  if (family === "evm" ? !/^0x[0-9a-fA-F]{64}$/.test(txHash) : !/^0x[0-9a-fA-F]{1,64}$/.test(txHash)) throw bad("Bad transaction hash.");
  let fields: KycFields;
  try {
    fields = cleanFields(input.fields);
  } catch (e) {
    throw bad((e as Error).message);
  }
  const recipient = recipientFor(family);
  if (!recipient) throw bad("KYC applications are closed on this deployment: no fee wallet is configured.");
  const t = await tokenOf(chain, family, String(input.token ?? ""));
  const tk = tokenKey(chain, t.token);

  // The chain first: every answer about the payment itself comes from its receipt.
  const read = family === "evm" ? await readEvmPayment(chain, txHash) : await readStarknetPayment(txHash);
  const verdict = checkPayment(read, {
    creator: t.creator, recipient, token: a.token, decimals: a.decimals, unitUsd: await unitUsd(chain, a), feeUsd: feeUsd(), nowSec: Math.floor(Date.now() / 1000),
  });
  if (!verdict.ok) throw bad(verdict.error, 402);

  // One payment, one application; one open application per token.
  if (await store(() => kvClaimOwner(seenKey(txHash)))) throw bad("That transaction has already been used for an application.", 409);
  const cur = await load();
  const open = cur.byToken[tk] ? cur.apps[cur.byToken[tk]] : undefined;
  if (open && open.status !== "rejected") throw bad(open.status === "approved" ? "This token is already KYC approved." : "This token already has an application under review.", 409);

  const app: KycApplication = {
    id: crypto.randomUUID(), chain, family, token: t.token, tokenName: t.name.slice(0, 96), tokenSymbol: t.symbol.slice(0, 32), creator: t.creator, fields,
    payment: { asset: kind, symbol: a.symbol, txHash, amount: Number(verdict.amount.toFixed(8)), usd: Number(verdict.usd.toFixed(2)), recipient },
    status: "pending", createdAt: Math.floor(Date.now() / 1000),
  };
  // Claim AFTER verification: a hash burned by a submission that then failed its checks would
  // lock the honest payer out of retrying their own payment.
  const claim = seenKey(txHash);
  if (!(await store(() => kvClaim(claim, app.id)))) throw bad("That transaction has already been used for an application.", 409);
  try {
    const stored = await store(() => kvMutate<Store, KycApplication | null>(KEY, empty, (s) => {
      s.apps ??= {}; s.byToken ??= {}; s.seen ??= {};
      if (s.seen[txHash.toLowerCase()]) return { result: null };
      const prev = s.byToken[tk] ? s.apps[s.byToken[tk]] : undefined;
      if (prev && prev.status !== "rejected") return { result: null };
      s.apps[app.id] = app;
      s.byToken[tk] = app.id;
      s.seen[txHash.toLowerCase()] = app.id;
      return { next: s, result: app };
    }));
    if (!stored) throw bad("That payment or this token already has an application.", 409);
  } catch (e) {
    if ((e as { status?: number })?.status !== 409) await kvUnclaim(claim, app.id);
    throw e;
  }
  approvedMemo = null;
  return { id: app.id, status: "pending", at: app.createdAt };
}

// ─── public status + the badge set ──────────────────────────────────────────────────────────

/** A token with no application here may already carry the badge: its creator was attested by the
 *  owner (verify.ts registry), approved under the retired creator-level fee, or (Starknet) marked
 *  by STARKPad's owner. Such a creator is not asked to pay again. */
async function alreadyBadged(chain: string, token: string): Promise<boolean> {
  const family = familyOf(chain);
  try {
    if (family === "starknet") return (await getLaunch(token))?.kyc?.verified === true;
    if (family !== "evm" || !/^0x[0-9a-fA-F]{40}$/.test(token)) return false;
    const t = await getToken(chain, token);
    if (!t) return false;
    if (t.kyc) return true;
    return isApprovedIn(await approvedTokens(), chain, t.address, t.creator);
  } catch {
    return false;
  }
}

export async function statusOf(chain: string, token: string): Promise<KycPublicStatus> {
  const s = await load();
  const id = s.byToken[tokenKey(chain, token)];
  const a = id ? s.apps[id] : undefined;
  if (!a) return (await alreadyBadged(chain, token)) ? { status: "approved", legacy: true } : { status: "none" };
  return { status: a.status, at: a.reviewedAt ?? a.createdAt, ...(a.status === "rejected" && a.reason ? { reason: a.reason } : {}) };
}

/** Who carries the KYC badge from an approval: tokens approved through this flow ("chain:token",
 *  canonical) and creators approved under the retired creator-level fee (lowercase; their badge is
 *  honoured on every launch of theirs, as it was granted). */
export interface KycBadges { tokens: Set<string>; creators: Set<string> }

let approvedMemo: { at: number; v: KycBadges } | null = null;
/** The badge set, or null when neither store read (the caller then leaves the existing badge state
 *  alone rather than stripping badges). A store that did not read contributes its last good set.
 *  Cached 20 s. */
export async function approvedTokens(): Promise<KycBadges | null> {
  if (approvedMemo && Date.now() - approvedMemo.at < 20_000) return approvedMemo.v;
  const [apps, legacy] = await Promise.all([load().catch(() => null), approvedCreators().catch(() => null)]);
  if (!apps && !legacy) return approvedMemo?.v ?? null;
  const v: KycBadges = {
    tokens: apps ? new Set(Object.values(apps.apps).filter((a) => a.status === "approved").map((a) => tokenKey(a.chain, a.token))) : approvedMemo?.v.tokens ?? new Set(),
    creators: legacy ?? approvedMemo?.v.creators ?? new Set(),
  };
  approvedMemo = { at: Date.now(), v };
  return v;
}
export const isApprovedIn = (set: KycBadges | null, chain: string, token: string, creator?: string) =>
  !!set && (set.tokens.has(tokenKey(chain, token)) || (!!creator && set.creators.has(creator.toLowerCase())));

// ─── the owner ──────────────────────────────────────────────────────────────────────────────

async function requireOwner(owner: unknown, message: string, signature: unknown) {
  const o = String(owner ?? "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(o) || o.toLowerCase() !== PLATFORM_OWNER.toLowerCase()) throw bad("Only the platform owner can do this.", 403);
  if (!(await verifySignature(o, message, signature))) throw bad("That signature is not the platform owner's.", 403);
}

/** Every application with its private fields - the owner's signed listing only. */
export async function listForOwner(b: { owner: unknown; issuedAt: unknown; signature: unknown }): Promise<KycApplication[]> {
  const issuedAt = Number(b.issuedAt);
  if (!listSignatureFresh(issuedAt, Math.floor(Date.now() / 1000))) throw bad("That listing signature has expired. Sign again.", 403);
  await requireOwner(b.owner, kycListMessage(issuedAt), b.signature);
  const s = await load();
  return Object.values(s.apps).sort((x, y) => y.createdAt - x.createdAt);
}

export async function review(b: { id: unknown; decision: unknown; reason: unknown; owner: unknown; signature: unknown }): Promise<KycPublicStatus & { id: string }> {
  const id = String(b.id ?? "");
  const decision = b.decision === "approved" || b.decision === "rejected" ? (b.decision as KycDecision) : null;
  if (!decision) throw bad("decision must be approved or rejected");
  const reason = String(b.reason ?? "").trim().slice(0, 300);
  if (decision === "rejected" && reason.length < 3) throw bad("Give the applicant a reason for the rejection.");
  await requireOwner(b.owner, kycReviewMessage(id, decision, reason), b.signature);
  const at = Math.floor(Date.now() / 1000);
  const out = await kvMutate<Store, KycApplication | null>(KEY, empty, (s) => {
    const a = s.apps?.[id];
    if (!a) return { result: null };
    a.status = decision;
    a.reason = reason || undefined;
    a.reviewedAt = at;
    return { next: s, result: a };
  });
  if (!out) throw bad("Application not found.", 404);
  approvedMemo = null;
  return { id, status: out.status, at, ...(out.reason ? { reason: out.reason } : {}) };
}
