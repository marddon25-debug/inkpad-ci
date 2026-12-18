// Reads and transactions for the UniPad Stellar pad (contracts/stellar/pad_launch), shared by
// the browser components and the server routes. Views are simulations; a transaction is built,
// simulated and assembled here (footprint, auth, resource fee) and handed to the wallet as XDR;
// the signed XDR comes back to `submitSigned`, which sends it and polls until it lands.
import { Account, Contract, TransactionBuilder, rpc as sdkRpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { StellarConfig } from "../chains";
import {
  accountKey, decodeConfig, decodeContractEventXdr, decodeImmutables, decodeLedgerEntry, decodeMarketView, decodePadEvent,
  decodeTokenEvent, returnValueFromMeta, scAddr, scAddrVec, scBytes, scI128, scStr, scU32, scU64, spendableXlm, tokenBalanceKey,
  type LedgerValue, type PadEvent, type StlConfig, type StlImmutables, type StlMarketView, type TokenEvent,
} from "./codec";
import { explainStellarError, parseHostError } from "./errors";
import type { RawGetTransaction, RawLedgerEntry, RawSendTransaction, StellarRpc } from "./rpc";
import type { BuyQuote, PoolBuyQuote, PoolSellQuote, SellQuote } from "./curve";

/** Any valid account works as the source of a read-only simulation (it need not exist). */
const VIEW_SOURCE = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
/** Inclusion fee bid on top of the simulated resource fee (stroops). */
const INCLUSION_FEE = "10000";

export class StellarSimError extends Error {
  code: number | null;
  contract: string | null;
  raw: string;
  constructor(raw: string) {
    const h = parseHostError(raw);
    super(raw.split("\n")[0]);
    this.name = "StellarSimError";
    this.raw = raw;
    this.code = h?.kind === "Contract" ? h.code : null;
    this.contract = h?.contract ?? null;
  }
}

type Cfg = Pick<StellarConfig, "padId" | "passphrase" | "xlmSac" | "soroswapRouter" | "network">;

function buildCall(cfg: Cfg, source: Account, contractId: string, method: string, args: xdr.ScVal[], timeoutS = 120) {
  return new TransactionBuilder(source, { fee: INCLUSION_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(timeoutS)
    .build();
}

async function simulateRaw(rpc: StellarRpc, txXdr: string, authMode?: "enforce" | "record" | "record_allow_nonroot") {
  return rpc.call<sdkRpc.Api.RawSimulateTransactionResponse>("simulateTransaction", authMode ? { transaction: txXdr, authMode } : { transaction: txXdr });
}

/** Read-only call: the simulated return value (native JS). Throws StellarSimError on a refusal. */
export async function view<T = unknown>(rpc: StellarRpc, cfg: Cfg, contractId: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
  const tx = buildCall(cfg, new Account(VIEW_SOURCE, "0"), contractId, method, args);
  const raw = await simulateRaw(rpc, tx.toXDR());
  if (raw.error) throw new StellarSimError(raw.error);
  const sim = sdkRpc.parseRawSimulation(raw);
  if (!sdkRpc.Api.isSimulationSuccess(sim) || !sim.result) throw new StellarSimError("simulation returned no result");
  return scValToNative(sim.result.retval) as T;
}

// ── pad views ─────────────────────────────────────────────────────────────────────────────────
/** null when the pad does not know this token (UnknownMarket). */
export async function readMarket(rpc: StellarRpc, cfg: Cfg, token: string): Promise<StlMarketView | null> {
  try {
    return decodeMarketView(await view(rpc, cfg, cfg.padId, "market", [scAddr(token)]));
  } catch (e) {
    if (e instanceof StellarSimError && e.code === 12 && e.contract === cfg.padId) return null;
    throw e;
  }
}
export async function readMarketCount(rpc: StellarRpc, cfg: Cfg): Promise<number> {
  return Number(await view(rpc, cfg, cfg.padId, "market_count"));
}
/** Markets offset..offset+limit in launch order (limit <= 50). */
export async function readMarkets(rpc: StellarRpc, cfg: Cfg, offset: number, limit: number): Promise<StlMarketView[]> {
  const list = await view<unknown[]>(rpc, cfg, cfg.padId, "markets", [scU32(offset), scU32(Math.min(50, limit))]);
  return list.map(decodeMarketView);
}
/** The newest `n` markets, newest first. */
export async function readLatestMarkets(rpc: StellarRpc, cfg: Cfg, n = 50): Promise<{ count: number; markets: StlMarketView[] }> {
  const count = await readMarketCount(rpc, cfg);
  const out: StlMarketView[] = [];
  let end = count;
  while (end > 0 && out.length < n) {
    const take = Math.min(50, end, n - out.length);
    const page = await readMarkets(rpc, cfg, end - take, take);
    out.push(...page.reverse());
    end -= take;
  }
  return { count, markets: out };
}
export async function readConfig(rpc: StellarRpc, cfg: Cfg): Promise<StlConfig> {
  return decodeConfig(await view(rpc, cfg, cfg.padId, "config"));
}
export async function readImmutables(rpc: StellarRpc, cfg: Cfg): Promise<StlImmutables> {
  return decodeImmutables(await view(rpc, cfg, cfg.padId, "immutables"));
}

// The app fee argument: atomic-app-fee pads (config().atomicAppFee) take it as the LAST argument of
// every trading call and quote (u32 bps, <= 100); earlier pads take none. `null` = earlier pad.
const appArg = (appFeeBps: number | null | undefined): xdr.ScVal[] => (appFeeBps === null || appFeeBps === undefined ? [] : [scU32(appFeeBps)]);
const optBig = (v: unknown) => (v === undefined || v === null ? undefined : BigInt(v as bigint));

const toBuy = (n: Record<string, unknown>): BuyQuote => ({ tokensOut: BigInt(n.tokens_out as bigint), xlmSpent: BigInt(n.xlm_spent as bigint), fee: BigInt(n.fee as bigint), graduates: n.graduates === true, appFee: optBig(n.app_fee) });
export async function quoteBuyOnChain(rpc: StellarRpc, cfg: Cfg, token: string, xlmIn: bigint, appFeeBps: number | null = null): Promise<BuyQuote> {
  return toBuy(await view(rpc, cfg, cfg.padId, "quote_buy", [scAddr(token), scI128(xlmIn), ...appArg(appFeeBps)]));
}
export async function quoteSellOnChain(rpc: StellarRpc, cfg: Cfg, token: string, tokens: bigint, appFeeBps: number | null = null): Promise<SellQuote> {
  const n = await view<Record<string, unknown>>(rpc, cfg, cfg.padId, "quote_sell", [scAddr(token), scI128(tokens), ...appArg(appFeeBps)]);
  return { xlmOut: BigInt(n.xlm_out as bigint), fee: BigInt(n.fee as bigint), appFee: optBig(n.app_fee) };
}
export async function xlmToGraduateOnChain(rpc: StellarRpc, cfg: Cfg, token: string, appFeeBps: number | null = null): Promise<bigint> {
  return BigInt(await view<bigint>(rpc, cfg, cfg.padId, "xlm_to_graduate", [scAddr(token), ...appArg(appFeeBps)]));
}
export async function tokenTotalSupply(rpc: StellarRpc, cfg: Cfg, token: string): Promise<bigint> {
  return BigInt(await view<bigint>(rpc, cfg, token, "total_supply"));
}
/** On-chain-fee pads only: the pad's quote for `sell_pool` (100% sells, levy out of the amount). */
export async function quoteSellPoolOnChain(rpc: StellarRpc, cfg: Cfg, token: string, tokens: bigint, appFeeBps: number | null = null): Promise<PoolSellQuote> {
  const n = await view<Record<string, unknown>>(rpc, cfg, cfg.padId, "quote_sell_pool", [scAddr(token), scI128(tokens), ...appArg(appFeeBps)]);
  return { sold: BigInt(n.sold as bigint), levy: BigInt(n.levy as bigint), xlmOut: BigInt(n.xlm_out as bigint), appFee: optBig(n.app_fee) };
}
/** Atomic-app-fee pads only: the pad's quote for `buy_pool` (a graduated buy through the pad). */
export async function quoteBuyPoolOnChain(rpc: StellarRpc, cfg: Cfg, token: string, xlmIn: bigint, appFeeBps: number): Promise<PoolBuyQuote> {
  const n = await view<Record<string, unknown>>(rpc, cfg, cfg.padId, "quote_buy_pool", [scAddr(token), scI128(xlmIn), scU32(appFeeBps)]);
  return { appFee: BigInt(n.app_fee as bigint), toPool: BigInt(n.to_pool as bigint), tokensOut: BigInt(n.tokens_out as bigint), levy: BigInt(n.levy as bigint), received: BigInt(n.received as bigint) };
}
/** `create`'s fee bounds for the terms the creator was shown: (max total fee, min creator term).
 *  On-chain-fee pads take the creator FEE in bps; earlier pads the creator SHARE of the fee. */
export const createFeeTerms = (c: StlConfig) => ({ maxFeeBps: c.feeBps, minCreatorShareBps: c.onchainFee ? c.creatorFeeBps : c.creatorShareBps });

// ── Soroswap (after graduation) ───────────────────────────────────────────────────────────────
export interface PairState { xlmReserve: bigint; tokenReserve: bigint; lpSupply: bigint; padLp: bigint }
/** Reserves in (XLM, token) order whatever the pair's token_0, plus the pad's LP (the lock proof). */
export async function readPair(rpc: StellarRpc, cfg: Cfg, pair: string): Promise<PairState> {
  const [reserves, t0, lpSupply, padLp] = await Promise.all([
    view<[bigint, bigint]>(rpc, cfg, pair, "get_reserves"),
    view<string>(rpc, cfg, pair, "token_0"),
    view<bigint>(rpc, cfg, pair, "total_supply"),
    view<bigint>(rpc, cfg, pair, "balance", [scAddr(cfg.padId)]),
  ]);
  const [r0, r1] = [BigInt(reserves[0]), BigInt(reserves[1])];
  const xlmFirst = t0 === cfg.xlmSac;
  return { xlmReserve: xlmFirst ? r0 : r1, tokenReserve: xlmFirst ? r1 : r0, lpSupply: BigInt(lpSupply), padLp: BigInt(padLp) };
}
/** The router's own quote along `path` (amounts per hop; the last is what arrives). */
export async function routerAmountsOut(rpc: StellarRpc, cfg: Cfg, amountIn: bigint, path: string[]): Promise<bigint[]> {
  const out = await view<bigint[]>(rpc, cfg, cfg.soroswapRouter, "router_get_amounts_out", [scI128(amountIn), scAddrVec(path)]).catch(async (e) => {
    // Older routers name it get_amounts_out.
    if (e instanceof StellarSimError && /non-existent|MissingValue|not found|function/i.test(e.raw)) {
      return view<bigint[]>(rpc, cfg, cfg.soroswapRouter, "get_amounts_out", [scI128(amountIn), scAddrVec(path)]);
    }
    throw e;
  });
  return out.map((x) => BigInt(x));
}

// ── ledger entries (balances, accounts) ───────────────────────────────────────────────────────
async function ledgerEntries(rpc: StellarRpc, keys: string[]): Promise<{ entries: RawLedgerEntry[]; latestLedger: number }> {
  const all: RawLedgerEntry[] = [];
  let latest = 0;
  for (let i = 0; i < keys.length; i += 200) {
    const r = await rpc.call<{ entries?: RawLedgerEntry[] | null; latestLedger: number }>("getLedgerEntries", { keys: keys.slice(i, i + 200) });
    all.push(...(r.entries ?? []));
    latest = Math.max(latest, r.latestLedger);
  }
  return { entries: all, latestLedger: latest };
}

export type AccountState = Extract<LedgerValue, { type: "account" }> & { spendable: bigint };
/** null = the account does not exist (the RPC answered). Throws when the RPC did not answer. */
export async function readAccount(rpc: StellarRpc, account: string): Promise<AccountState | null> {
  const { entries } = await ledgerEntries(rpc, [accountKey(account)]);
  for (const e of entries) {
    const v = decodeLedgerEntry(e.xdr);
    if (v.type === "account") return { ...v, spendable: spendableXlm(v) };
  }
  return null;
}

/** Launch-token balances straight from the ledger (an absent entry is a read zero). */
export async function readTokenBalances(rpc: StellarRpc, token: string, holders: string[]): Promise<Map<string, bigint>> {
  const uniq = [...new Set(holders)];
  const { entries } = await ledgerEntries(rpc, uniq.map((h) => tokenBalanceKey(token, h)));
  const out = new Map<string, bigint>(uniq.map((h) => [h, 0n]));
  for (const e of entries) {
    const v = decodeLedgerEntry(e.xdr);
    if (v.type !== "contractData" || v.contract !== token || !Array.isArray(v.key) || v.key[0] !== "Balance") continue;
    out.set(String(v.key[1]), BigInt(v.value as bigint));
  }
  return out;
}

// ── transactions ──────────────────────────────────────────────────────────────────────────────
export interface PreparedStellarTx {
  xdr: string;
  hash: string;
  /** Fee the source pays at most (inclusion + simulated resource fee), stroops. */
  fee: bigint;
  /** The simulated return value (native) - e.g. the new token address of a create. */
  simulated: unknown;
  source: string;
  network: string;
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** Build, simulate (auth ENFORCED, so a missing signature fails here, not on chain) and assemble. */
export async function prepareInvoke(rpc: StellarRpc, cfg: Cfg, source: string, contractId: string, method: string, args: xdr.ScVal[]): Promise<PreparedStellarTx> {
  const acct = await readAccount(rpc, source);
  if (!acct) throw new Error("This account does not exist on the network yet. Fund it with XLM first.");
  const tx = buildCall(cfg, new Account(source, acct.seq.toString()), contractId, method, args);
  // Record first (it discovers the auth entries), then the assembled tx carries them.
  const raw = await simulateRaw(rpc, tx.toXDR());
  if (raw.error) throw new StellarSimError(raw.error);
  const sim = sdkRpc.parseRawSimulation(raw);
  if (!sdkRpc.Api.isSimulationSuccess(sim)) throw new StellarSimError("simulation failed");
  if (sdkRpc.Api.isSimulationRestore(sim)) throw new Error("Some of this market's data is archived on the network and must be restored first. Try again in a minute (anyone calling bump restores it).");
  const assembled = sdkRpc.assembleTransaction(tx, raw).build();
  return {
    xdr: assembled.toXDR(),
    hash: hex(assembled.hash()),
    fee: BigInt(assembled.fee),
    simulated: sim.result ? scValToNative(sim.result.retval) : undefined,
    source,
    network: cfg.passphrase,
  };
}

export interface ExecutedStellarTx {
  hash: string;
  ledger: number;
  returnValue: unknown;
  padEvents: PadEvent[];
  tokenEvents: { contract: string; ev: TokenEvent }[];
  feeCharged: bigint | null;
}

/** Send a signed transaction and poll until it lands (a resend of the same bytes is the same hash). */
export async function submitSigned(rpc: StellarRpc, cfg: Cfg, signedXdr: string, expectHash: string, opts: { onSent?: (hash: string) => void; timeoutMs?: number } = {}): Promise<ExecutedStellarTx> {
  let sent: RawSendTransaction | null = null;
  for (let i = 0; i < 4; i++) {
    sent = await rpc.call<RawSendTransaction>("sendTransaction", { transaction: signedXdr });
    if (sent.status !== "TRY_AGAIN_LATER") break;
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  if (!sent || sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new Error(`The network refused the transaction${sent?.errorResultXdr ? ` (${txResultName(sent.errorResultXdr)})` : ""}.`);
  }
  if (sent.hash && sent.hash !== expectHash) throw new Error("The network reports a different transaction than the one signed. Stopped.");
  opts.onSent?.(expectHash);
  const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
  while (Date.now() < deadline) {
    const r = await rpc.call<RawGetTransaction>("getTransaction", { hash: expectHash }).catch(() => null);
    if (r?.status === "SUCCESS") return executedFrom(cfg, expectHash, r);
    if (r?.status === "FAILED") {
      const reason = r.resultXdr ? txResultName(r.resultXdr) : "failed";
      throw new Error(`Transaction ${expectHash.slice(0, 10)}… failed on chain (${reason}).`);
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`Sent (${expectHash.slice(0, 10)}…) but not confirmed yet. Check the explorer before trying again.`);
}

export function executedFrom(cfg: Cfg, hash: string, r: RawGetTransaction): ExecutedStellarTx {
  const padEvents: PadEvent[] = [];
  const tokenEvents: { contract: string; ev: TokenEvent }[] = [];
  for (const group of r.events?.contractEventsXdr ?? []) {
    for (const b64 of group) {
      const e = decodeContractEventXdr(b64);
      if (e.contract === cfg.padId) {
        const p = decodePadEvent(e.topics, e.data);
        if (p) padEvents.push(p);
      } else if (e.contract && e.contract !== cfg.xlmSac) {
        const t = decodeTokenEvent(e.topics, e.data);
        if (t) tokenEvents.push({ contract: e.contract, ev: t });
      }
    }
  }
  let feeCharged: bigint | null = null;
  try {
    if (r.resultXdr) feeCharged = feeChargedOf(r.resultXdr);
  } catch { /* display only */ }
  return { hash, ledger: r.ledger ?? 0, returnValue: r.resultMetaXdr ? returnValueFromMeta(r.resultMetaXdr) : undefined, padEvents, tokenEvents, feeCharged };
}

// TransactionResult decodes to a plain object in sdk 17 (classic accessors handled too).
function feeChargedOf(b64: string): bigint {
  const res = xdr.TransactionResult.fromXDR(b64, "base64") as unknown as { feeCharged: unknown };
  const f = typeof res.feeCharged === "function" ? (res.feeCharged as () => unknown)() : res.feeCharged;
  return BigInt(String(f));
}
function txResultName(b64: string): string {
  try {
    const res = xdr.TransactionResult.fromXDR(b64, "base64") as unknown as Record<string, unknown>;
    const r = (typeof res.result === "function" ? (res.result as () => unknown)() : res.result) as Record<string, unknown>;
    const sw = typeof r?.switch === "function" ? (r.switch as () => { name: string })().name : (r?.type as string | undefined) ?? Object.keys(r ?? {})[0];
    return String(sw ?? "unknown");
  } catch {
    return "unknown";
  }
}

// ── argument lists (one place, matching pad/src/lib.rs) ───────────────────────────────────────
export interface CreateArgs {
  creator: string; name: string; symbol: string; icon: string; description: string; website: string;
  /** Stroops, whole XLM, >= the floor (pass the shown default explicitly rather than 0). */
  virtualXlm: bigint; devBuy: bigint; minDevTokens: bigint;
  /** The terms the creator was shown (config()): the pad refuses a create if they moved past these. */
  maxCreateFee: bigint; maxFeeBps: bigint | number; minCreatorShareBps: bigint | number; maxGraduationFee: bigint;
  salt: Uint8Array;
  /** Atomic-app-fee pads: the app fee on the opening buy (and, in create_bundle, every leg). */
  appFeeBps?: number | null;
}
export function createArgs(a: CreateArgs): xdr.ScVal[] {
  if (a.salt.length !== 32) throw new Error("salt must be 32 bytes");
  return [scAddr(a.creator), scStr(a.name), scStr(a.symbol), scStr(a.icon), scStr(a.description), scStr(a.website), scI128(a.virtualXlm), scI128(a.devBuy), scI128(a.minDevTokens), scI128(a.maxCreateFee), scU32(a.maxFeeBps), scU32(a.minCreatorShareBps), scI128(a.maxGraduationFee), scBytes(a.salt), ...appArg(a.appFeeBps)];
}
/** `buy` / `buy_pool(buyer, token, xlm_in, min_tokens_out[, app_fee_bps])`. */
export const buyArgs = (buyer: string, token: string, xlmIn: bigint, minTokensOut: bigint, appFeeBps: number | null = null) => [scAddr(buyer), scAddr(token), scI128(xlmIn), scI128(minTokensOut), ...appArg(appFeeBps)];
/** Bundle legs: recipient i gets the tokens of a buy offering xlmIn[i], at least minTokensOut[i]. */
export interface BundleLegs { recipients: string[]; xlmIn: bigint[]; minTokensOut: bigint[] }
function legArgs(l: BundleLegs): xdr.ScVal[] {
  if (l.recipients.length !== l.xlmIn.length || l.recipients.length !== l.minTokensOut.length) throw new Error("bundle lists differ in length");
  return [scAddrVec(l.recipients), xdr.ScVal.scvVec(l.xlmIn.map(scI128)), xdr.ScVal.scvVec(l.minTokensOut.map(scI128))];
}
/** `create_bundle`: create's arguments, then the launch legs (paid by the creator), then (atomic-app-fee
 *  pads) the app fee. */
export const createBundleArgs = (a: CreateArgs, legs: BundleLegs) => [...createArgs({ ...a, appFeeBps: null }), ...legArgs(legs), ...appArg(a.appFeeBps)];
/** `bundle_buy(buyer, token, recipients, xlm_in, min_tokens_out[, app_fee_bps])`. */
export const bundleBuyArgs = (buyer: string, token: string, legs: BundleLegs, appFeeBps: number | null = null) => [scAddr(buyer), scAddr(token), ...legArgs(legs), ...appArg(appFeeBps)];
/** `sell` / `sell_pool(seller, token, tokens, min_xlm_out[, app_fee_bps])`. */
export const sellArgs = (seller: string, token: string, tokens: bigint, minXlmOut: bigint, appFeeBps: number | null = null) => [scAddr(seller), scAddr(token), scI128(tokens), scI128(minXlmOut), ...appArg(appFeeBps)];
export const claimArgs = (token: string) => [scAddr(token)];
export const swapArgs = (amountIn: bigint, minOut: bigint, path: string[], to: string, deadline: bigint) => [scI128(amountIn), scI128(minOut), scAddrVec(path), scAddr(to), scU64(deadline)];

/** 32 random bytes for `create` (with the creator, it fixes the token address). */
export function randomSalt(): Uint8Array {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return b;
}

export const explain = (e: unknown, cfg: Cfg, action?: "create" | "trade" | "swap" | "view" | "claim") =>
  explainStellarError(e instanceof StellarSimError ? e.raw : e, { padId: cfg.padId, xlmSac: cfg.xlmSac, router: cfg.soroswapRouter, action });
