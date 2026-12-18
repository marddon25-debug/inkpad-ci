// Multi-wallet bundle buys on the UniPad NEAR pad (contracts/near/pad_launch), with NO contract
// change. A NEAR transaction's actions all go to ONE receiver and run in ONE receipt, atomically:
// if any action fails, every state change of the receipt is reverted and its deposits come back.
//
//   LAUNCH: the creator's opening buy (create_token's dev_buy, run by the market's `new` in the
//   creation receipt, so nobody can buy before it) buys for the creator AND every bundle wallet,
//   at one price. Each wallet's share is floor(tokens x its NEAR / total NEAR), computed before
//   the launch is signed from the market's own curve math. Delivery chunks then go to the market:
//   [storage_deposit(wallet) if not registered, ft_transfer(wallet, exact share)] x k. They move
//   tokens the creator already holds: no price risk, nothing to re-quote but registrations.
//
//   POST-LAUNCH: one transaction per chunk to the market: [buy(min_out) attaching the chunk's NEAR,
//   then storage_deposit + ft_transfer per wallet]. Each chunk is re-quoted (quote_buy for the
//   payer, buy_terms) right before signing; min_out = quote less slippage; the wallets' transfers
//   are pro rata of min_out and sum to at most min_out, so the chunk fails as a whole if the buy
//   returns less, and the payer keeps whatever the fill beats min_out by.
//
// Rules (token/src/lib.rs): the creator is exempt from the allowlist, the anti-snipe premium and
// the per-block max buy, for every buy of theirs; NEP-141 transfers are never taxed or blocked
// (only deposits into Ref before graduation). A bundle therefore adds no new power: the creator
// could already buy and transfer. A non-creator payer's ONE buy per chunk carries the whole
// chunk: it must be allowlisted, pays the premium, and the per-block cap binds the chunk total
// however many wallets it is spread over.
//
// App fee (markets since 2026-10-17, lib/near/appFee.ts atomicAppFeeBps): each chunk's ONE buy
// carries `app_fee_bps`, so the app fee is taken inside the chunk's own transaction (accrued to the
// market's treasury) and the minimum is on the tokens the buy returns after it; the opening buy of
// a launch bundle carries it as `dev_app_fee_bps`. Older markets: no argument (see appFee.ts).
//
// Limits, measured (contracts/near/pad_launch/sandbox/tests/bundle.rs, testnet, and
// EXPERIMENTAL_protocol_config on testnet + mainnet, protocol 86/87): 100 actions per receipt
// (101+ is refused at broadcast), 1 PGas max prepaid per tx (wallets assume 300 TGas: we stay
// under it). Burnt per action: storage_deposit 1.79 TGas, ft_transfer 2.00, buy 2.25. Attached:
// 3 / 3 / 20 TGas. 40 wallets per chunk = 80 actions (+1 buy), 240 (260) TGas attached, ~141 TGas
// burnt: 20% under the action cap and 13-20% under 300 TGas. 200 wallets = 5 chunks either way.
// Pure apart from the RPC reads in the exec helpers.
import {
  HOLDER_STORAGE_DEPOSIT, ONE_YOCTO, TGAS, devBuyTokens, isAccountId, outcomeHash, outcomeLogs, quoteBuyLocal, readBuyTerms, readFtBalance, readQuoteBuy,
  readStorageBalance, type CurveReserves, type NearCall, type NearOutcomeLike, type NearTx,
} from "./padNear";
import { parseEventLogs } from "./events";
import { maxBuyProblem, withSlippage, type BundleCapacity, type ChunkResult } from "../bundle/plan";
import type { NearConfig } from "@/lib/chains";

/** Protocol limit (max_actions_per_receipt), measured. */
export const NEAR_MAX_ACTIONS_PER_TX = 100;
/** The gas one bundle transaction may attach: what every NEAR wallet accepts. */
export const NEAR_BUNDLE_TX_GAS = 300n * TGAS;
export const GAS_BUNDLE_STORAGE = 3n * TGAS;
export const GAS_BUNDLE_TRANSFER = 3n * TGAS;
export const GAS_BUNDLE_BUY = 20n * TGAS;
/** Wallets per follow-up transaction (delivery or bulk-buy chunk). */
export const NEAR_BUNDLE_PER_CHUNK = 40;
/** NEAR's capacity for BundleWallets: every bundle buy is ONE buy (the opening buy at launch, one
 *  per chunk after), and the per-wallet legs are transfers in follow-up transactions. */
export const NEAR_BUNDLE_CAPACITY: BundleCapacity = { atLaunch: 0, perChunk: NEAR_BUNDLE_PER_CHUNK };
/** Network fee of one full chunk, generously (measured ~0.016 NEAR at 100 Mgas-price). */
export const NEAR_CHUNK_FEE = 25_000_000_000_000_000_000_000n; // 0.025 NEAR
/** NEAR the payer must keep free while a chunk is in flight: the wallet prepays its attached gas
 *  at the pessimistic gas price and gets the unused part back a few blocks later. */
export const NEAR_CHUNK_GAS_HOLD = 300_000_000_000_000_000_000_000n; // 0.3 NEAR

export interface NearBundleLeg {
  account: string;
  /** Raw token units this wallet receives. */
  amount: bigint;
  /** Already registered with the token (no storage_deposit needed). */
  registered: boolean;
}

/** floor(total x part / sum(parts)) for each part: one buy shared by what each put in. */
export function proRata(total: bigint, parts: readonly bigint[]): bigint[] {
  const sum = parts.reduce((a, b) => a + b, 0n);
  if (sum <= 0n || total <= 0n) return parts.map(() => 0n);
  return parts.map((p) => (total * p) / sum);
}

export interface LaunchBundleQuote {
  /** create_token's dev_buy: the creator's own opening buy plus every wallet's NEAR. */
  devBuy: bigint;
  /** Tokens the opening buy returns (the exact minimum to pass as dev_min_tokens_out). */
  tokens: bigint;
  /** Each wallet's exact share, same order as the amounts. */
  perWallet: bigint[];
  /** What stays with the creator: their own share plus the rounding dust. */
  creatorKeeps: bigint;
}

/** The launch bundle's quote: the market's own curve math on the fresh curve (no premium: the
 *  creator), split pro rata. Deterministic: the opening buy runs first in the creation receipt. */
export function launchBundleQuote(virtualNear: bigint, feeBps: number, ownBuy: bigint, amounts: readonly bigint[], appBps = 0, allocBps = 0): LaunchBundleQuote {
  const devBuy = amounts.reduce((a, b) => a + b, ownBuy);
  const tokens = devBuyTokens(virtualNear, feeBps, devBuy, appBps, allocBps);
  const shares = proRata(tokens, [ownBuy, ...amounts]);
  const perWallet = shares.slice(1);
  return { devBuy, tokens, perWallet, creatorKeeps: tokens - perWallet.reduce((a, b) => a + b, 0n) };
}

/** A bulk-buy chunk's minimum and each wallet's exact amount from a live quote. */
export function bulkChunkAmounts(quotedTokens: bigint, slippageBps: number, parts: readonly bigint[]): { minOut: bigint; amounts: bigint[] } {
  const minOut = quotedTokens > 0n ? withSlippage(quotedTokens, slippageBps) : 0n;
  return { minOut, amounts: proRata(minOut, parts) };
}

/** Why `account` cannot receive a bundle leg, or null. */
export function recipientProblem(account: string, ctx: { payer?: string | null; token?: string | null; refExchange?: string | null }): string | null {
  if (!isAccountId(account)) return `"${account.slice(0, 64)}" is not a NEAR account id.`;
  if (ctx.payer && account === ctx.payer) return "The paying account cannot be one of its own bundle wallets.";
  if (ctx.token && account === ctx.token) return "The token's own account cannot hold its tokens.";
  if (ctx.refExchange && account === ctx.refExchange) return "Ref Finance cannot receive this token before graduation.";
  return null;
}

/** All problems of a wallet list (first 5), or null. Duplicates are refused too. */
export function recipientsProblem(accounts: readonly string[], ctx: Parameters<typeof recipientProblem>[1]): string | null {
  const seen = new Set<string>();
  const errs: string[] = [];
  accounts.forEach((a, i) => {
    const p = recipientProblem(a, ctx) ?? (seen.has(a) ? "listed twice." : null);
    seen.add(a);
    if (p && errs.length < 5) errs.push(`Wallet ${i + 1}: ${p}`);
  });
  return errs.length ? errs.join(" ") : null;
}

const storageCall = (account: string): NearCall => ({
  methodName: "storage_deposit", args: { account_id: account, registration_only: true }, gas: GAS_BUNDLE_STORAGE, deposit: HOLDER_STORAGE_DEPOSIT,
});
const transferCall = (account: string, amount: bigint): NearCall => ({
  methodName: "ft_transfer", args: { receiver_id: account, amount: amount.toString() }, gas: GAS_BUNDLE_TRANSFER, deposit: ONE_YOCTO,
});

function legCalls(legs: readonly NearBundleLeg[]): NearCall[] {
  const out: NearCall[] = [];
  for (const l of legs) {
    if (l.amount <= 0n) throw new Error(`${l.account}: nothing to send (its share rounds to 0 tokens).`);
    if (!l.registered) out.push(storageCall(l.account));
    out.push(transferCall(l.account, l.amount));
  }
  return out;
}

/** Throws unless `tx` fits the measured limits (actions, attached gas). */
export function assertWithinLimits(tx: NearTx): void {
  const gas = tx.actions.reduce((a, c) => a + c.gas, 0n);
  if (tx.actions.length > NEAR_MAX_ACTIONS_PER_TX) throw new Error(`${tx.actions.length} actions: at most ${NEAR_MAX_ACTIONS_PER_TX} per transaction.`);
  if (gas > NEAR_BUNDLE_TX_GAS) throw new Error(`${gas / TGAS} TGas attached: at most ${NEAR_BUNDLE_TX_GAS / TGAS}.`);
}

/** Delivery chunk (launch bundle): transfers from the creator's opening buy. */
export function deliveryTx(token: string, legs: readonly NearBundleLeg[]): NearTx {
  const tx = { receiverId: token, actions: legCalls(legs) };
  assertWithinLimits(tx);
  return tx;
}

/** Bulk-buy chunk: one buy of `deposit` NEAR with `minOut`, then the legs (their amounts must sum
 *  to at most `minOut`, so the chunk fails as a whole if the buy returns less). `appFeeBps` > 0:
 *  the app fee rides in the buy (markets since 2026-10-17). */
export function bulkBuyTx(token: string, deposit: bigint, minOut: bigint, legs: readonly NearBundleLeg[], appFeeBps = 0): NearTx {
  const sent = legs.reduce((a, l) => a + l.amount, 0n);
  if (minOut <= 0n || sent > minOut) throw new Error("internal: the transfers exceed the buy's minimum");
  const tx = {
    receiverId: token,
    actions: [{ methodName: "buy", args: { min_tokens_out: minOut.toString(), ...(appFeeBps > 0 ? { app_fee_bps: appFeeBps } : {}) }, gas: GAS_BUNDLE_BUY, deposit }, ...legCalls(legs)],
  };
  assertWithinLimits(tx);
  return tx;
}

/** NEAR a chunk costs beyond its buy: one 0.0025 NEAR registration per new wallet. */
export const legsStorage = (legs: readonly NearBundleLeg[]) => BigInt(legs.filter((l) => !l.registered).length) * HOLDER_STORAGE_DEPOSIT;

/** NEP-141 transfers in a transaction's logs: receiver -> amount (summed). */
export function transfersFromLogs(logs: readonly string[], from: string): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const e of parseEventLogs(logs)) {
    if (e.standard !== "nep141" || e.event !== "ft_transfer" || !Array.isArray(e.data)) continue;
    for (const d of e.data as { old_owner_id?: string; new_owner_id?: string; amount?: string; memo?: string }[]) {
      if (d.old_owner_id !== from || !d.new_owner_id || !d.amount) continue;
      out.set(d.new_owner_id, (out.get(d.new_owner_id) ?? 0n) + BigInt(d.amount));
    }
  }
  return out;
}

/** Tokens a buy in these logs gave `buyer` (the market -> buyer transfer with memo "buy"). */
export function boughtFromLogs(logs: readonly string[], token: string, buyer: string): bigint {
  let n = 0n;
  for (const e of parseEventLogs(logs)) {
    if (e.standard !== "nep141" || e.event !== "ft_transfer" || !Array.isArray(e.data)) continue;
    for (const d of e.data as { old_owner_id?: string; new_owner_id?: string; amount?: string; memo?: string }[]) {
      if (d.old_owner_id === token && d.new_owner_id === buyer && d.memo === "buy" && d.amount) n += BigInt(d.amount);
    }
  }
  return n;
}

// ── execution (RPC reads + the wallet's send) ─────────────────────────────────────────────────

type Target = Pick<NearConfig, "rpcUrls">;
export type NearSend = (tx: NearTx) => Promise<NearOutcomeLike>;

/** Registration of each account, read 8 at a time. */
export async function readRegistered(c: Target, token: string, accounts: readonly string[]): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let i = 0; i < accounts.length; i += 8) {
    const part = await Promise.all(accounts.slice(i, i + 8).map((a) => readStorageBalance(c, token, a)));
    out.push(...part.map((s) => s !== null));
  }
  return out;
}

/** What every wallet of the chunk received, from the transaction's own transfer events; throws
 *  when any wallet got anything but its exact amount. */
function receivedExactly(out: NearOutcomeLike, token: string, from: string, accounts: readonly string[], amounts: readonly bigint[]): bigint[] {
  const got = transfersFromLogs(outcomeLogs(out, token), from);
  const received = accounts.map((a) => got.get(a) ?? 0n);
  const bad = received.findIndex((r, i) => r !== amounts[i]);
  if (bad >= 0) throw new Error(`Confirmed, but wallet ${accounts[bad]} shows ${received[bad]} of ${amounts[bad]} in the logs; check it on the explorer.`);
  return received;
}

/** One launch-delivery chunk: re-reads the creator's balance and the wallets' registrations, then
 *  sends [storage_deposit?, ft_transfer] per wallet. */
export async function execDeliveryChunk(
  c: Target, token: string, creator: string, accounts: readonly string[], amounts: readonly bigint[], send: NearSend,
  onSigning?: () => void,
): Promise<ChunkResult & { legs: NearBundleLeg[] }> {
  const need = amounts.reduce((a, b) => a + b, 0n);
  const [held, reg] = await Promise.all([readFtBalance(c, token, creator), readRegistered(c, token, accounts)]);
  if (held < need) throw new Error(`The creator holds ${held} base units; this chunk delivers ${need}. Nothing was sent.`);
  const legs = accounts.map((a, i) => ({ account: a, amount: amounts[i], registered: reg[i] }));
  const tx = deliveryTx(token, legs);
  onSigning?.();
  const out = await send(tx);
  return { tx: outcomeHash(out), received: receivedExactly(out, token, creator, accounts, amounts), legs };
}

/** One post-launch bulk-buy chunk, re-quoted against live state right before signing: the buy's
 *  minimum and each wallet's exact amount come from this quote. Refuses a chunk the launch rules
 *  would refuse (allowlist, per-block max buy for the chunk total) or that would sell the curve
 *  out (buy that last part on its own). */
export async function execBulkChunk(
  c: Target, token: string, payer: string, accounts: readonly string[], nearAmounts: readonly bigint[], slippageBps: number, send: NearSend,
  onSigning?: () => void, appFeeBps = 0,
): Promise<ChunkResult & { legs: NearBundleLeg[]; minOut: bigint; bought: bigint; deposit: bigint }> {
  const deposit = nearAmounts.reduce((a, b) => a + b, 0n);
  const [q, terms, reg] = await Promise.all([readQuoteBuy(c, token, deposit, payer, appFeeBps), readBuyTerms(c, token, payer), readRegistered(c, token, accounts)]);
  if (!terms.allowed) throw new Error("This market is allowlist-only for now, and the paying account is not on the list.");
  const quoted = BigInt(q.tokens_out);
  if (quoted === 0n) throw new Error("This chunk buys nothing (too small, or the curve is closed).");
  if (q.graduates) throw new Error("This chunk would sell out the curve. Buy the rest of the curve with a single buy instead.");
  const cap = terms.max_tokens_per_block === null ? null : BigInt(terms.max_tokens_per_block);
  const capProblem = maxBuyProblem([quoted], cap, false);
  if (capProblem) throw new Error(capProblem);
  const { minOut, amounts } = bulkChunkAmounts(quoted, slippageBps, nearAmounts);
  const legs = accounts.map((a, i) => ({ account: a, amount: amounts[i], registered: reg[i] }));
  const tx = bulkBuyTx(token, deposit, minOut, legs, appFeeBps);
  onSigning?.();
  const out = await send(tx);
  const received = receivedExactly(out, token, payer, accounts, amounts);
  return { tx: outcomeHash(out), received, legs, minOut, bought: boughtFromLogs(outcomeLogs(out, token), token, payer), deposit };
}

// ── burners ───────────────────────────────────────────────────────────────────────────────────

/** A NEAR implicit account id: the 64-hex ed25519 public key. It holds tokens (and gets a
 *  registration) without ever being created; it exists on chain once it receives NEAR. */
export function implicitAccountId(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error("an ed25519 public key is 32 bytes");
  return Array.from(publicKey, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ── projection (display; the chunks re-quote from the chain before signing) ─────────────────

export interface BulkProjection {
  /** Each wallet's tokens at today's state, after slippage (what its transfer would be). */
  perWallet: bigint[];
  /** The ONE buy of each chunk, before slippage (what the max-buy cap is checked against). */
  chunkTokens: bigint[];
  /** A chunk would sell out the curve. */
  graduates: boolean;
}

/** Bulk buy simulated chunk by chunk on the market's own math from current reserves: each chunk
 *  is one buy by the payer (registration taken from the first one if needed, premium applied),
 *  shared pro rata after slippage. */
export function projectBulk(
  reserves: CurveReserves, feeBps: number, premiumBps: number, payerRegistered: boolean, nearAmounts: readonly bigint[], slippageBps: number,
  perChunk = NEAR_BUNDLE_PER_CHUNK, appBps = 0,
): BulkProjection {
  let s = { ...reserves };
  let registered = payerRegistered;
  const perWallet: bigint[] = [];
  const chunkTokens: bigint[] = [];
  let graduates = false;
  for (let i = 0; i < nearAmounts.length; i += perChunk) {
    const parts = nearAmounts.slice(i, i + perChunk);
    const deposit = parts.reduce((a, x) => a + x, 0n);
    const q: ReturnType<typeof quoteBuyLocal> = graduates ? null : quoteBuyLocal(s, feeBps, deposit, registered, premiumBps, appBps);
    if (!q || q.graduates) {
      graduates = graduates || !!q?.graduates;
      chunkTokens.push(q?.tokensOut ?? 0n);
      perWallet.push(...parts.map(() => 0n));
      continue;
    }
    registered = true;
    chunkTokens.push(q.tokensOut);
    perWallet.push(...bulkChunkAmounts(q.tokensOut, slippageBps, parts).amounts);
    s = { vN: q.newVN, vT: q.newVT, realT: s.realT - q.tokensOut, realN: s.realN + q.nearIn };
  }
  return { perWallet, chunkTokens, graduates };
}
