import "server-only";
import os from "node:os";
import { kvClaim, KV_ENABLED } from "@/lib/server/kv";
import { feesWaiting, readEach, rewardsInfo } from "./rewards";
import { hexFelt } from "@/lib/starknet/encode";
import { selector } from "./rpc";

// STARKNET AUTO-DISTRIBUTE, Arc's keeper rule (2026-10-24) on Starknet: once an hour, every STARKPad v2 launch
// (and every graduated curve-pad-v2/v3 launch: collect_lp_fees) with $100+ of fees waiting is collected in ONE multicall. `collect` is permissionless and can only pay the
// launch's own receivers (platform fee, creator tax, holders' rewards), so the keeper account (a gas-only
// Starknet account: STARKNET_KEEPER_ADDRESS + STARKNET_KEEPER_KEY, Fly secrets; never the platform account)
// holds only the STRK it spends on gas. Off while either secret is unset.
// Then, as Arc's keeper pushes every holder's dividends: for each launch whose holders are owed $100+ in all,
// `claim_for(holder)` on the token (pays the HOLDER, never the caller) for every holder owed at least $0.01
// (below that the gas costs more than the payout; they stay claimable).
const POOL_MIN_USD = Number(process.env.DIVIDEND_AUTO_POOL_USD) || 100;
const EVERY_MIN = Math.max(2, Number(process.env.DIVIDEND_AUTO_EVERY_MIN) || 60);
const MIN_HOLDER_USD = Number(process.env.DIVIDEND_AUTO_MIN_USDC) || 0.01;
const PAYOUTS_PER_TX = 60;
/** At most this many claim_for payouts per pass (largest dues first); the rest go in the next pass. Holders can
 *  always claim() themselves (pull): the keeper is a convenience, never the only way to get paid. */
const MAX_PAYOUTS_PER_TICK = Math.max(PAYOUTS_PER_TX, Number(process.env.DIVIDEND_AUTO_MAX_PAYOUTS) || 1200);
/** ...and at most this much USD of payouts per pass (DIVIDEND_AUTO_MAX_PAYOUT_USD, default $25,000). */
const MAX_PAYOUT_USD_PER_TICK = Number(process.env.DIVIDEND_AUTO_MAX_PAYOUT_USD) > 0 ? Number(process.env.DIVIDEND_AUTO_MAX_PAYOUT_USD) : 25_000;
/** The keeper account's gas floor: below STARKNET_KEEPER_MIN_STRK (default 5 STRK) it sends nothing and says so. */
const KEEPER_MIN_GAS_RAW = BigInt(Math.round((Number(process.env.STARKNET_KEEPER_MIN_STRK) > 0 ? Number(process.env.STARKNET_KEEPER_MIN_STRK) : 5) * 1e6)) * 10n ** 12n;
let running = false;
export const starknetKeeperState = { lastRunAt: 0, lastTx: "", lastCount: 0, lastPaid: 0, lastError: "" };

type Call = { contractAddress: string; entrypoint: string; calldata: string[] };
/** claim_for calls for every holder of every launch whose unclaimed rewards are worth POOL_MIN_USD+. */
async function holderPayouts(): Promise<Call[]> {
  const { listLaunches } = await import("./launches");
  const { quoteUsd } = await import("./prices");
  const { scanHolders } = await import("./tokens");
  const { batch } = await import("./market");
  const out: { due: bigint; usd: number; call: Call }[] = [];
  for (const l of await listLaunches(500)) {
    const r = await rewardsInfo(l.token).catch(() => null);
    if (!r) continue;
    const px = await quoteUsd(r.quote.address, r.quote.decimals).catch(() => 0);
    if (!(px > 0)) continue;
    // quick skip: less than $100 was ever deposited and unclaimed
    const owed = BigInt(r.totals.deposited) - BigInt(r.totals.claimed);
    if ((Number(owed) / 10 ** r.quote.decimals) * px < POOL_MIN_USD) continue;
    // EVERY holder (scanHolders defaults to the top 100 for pages: the keeper used to pay only those)
    const scan = await scanHolders(l.token, l.block, 200_000, Infinity).catch(() => null);
    if (!scan) continue;
    const sel = selector("claimable");
    // Per chunk, keeping the reads that answered (snap12 audit L1): with every holder (thousands of reads) one
    // unanswered read used to throw the whole launch's batch away, so nobody of that launch was paid that pass.
    const res = await readHolderClaims<string[] | null>(scan.holders.map((h) => ({ method: "starknet_call", params: { request: { contract_address: hexFelt(BigInt(l.token)), entry_point_selector: sel, calldata: [hexFelt(BigInt(h.address))] }, block_id: "latest" } })), batch);
    const min = BigInt(Math.ceil((MIN_HOLDER_USD / px) * 10 ** r.quote.decimals));
    // the real gate: what holders can claim NOW (the unstreamed part of the 24 h stream is not payable yet)
    let payable = 0n;
    const mine: { due: bigint; call: Call }[] = [];
    scan.holders.forEach((h, i) => {
      const f = res[i];
      if (!f || f.length < 2) return;
      const due = BigInt(f[0]) + (BigInt(f[1]) << 128n);
      payable += due;
      if (due >= min) mine.push({ due, call: { contractAddress: l.token, entrypoint: "claim_for", calldata: [hexFelt(BigInt(h.address))] } });
    });
    if ((Number(payable) / 10 ** r.quote.decimals) * px >= POOL_MIN_USD) out.push(...mine.map((m) => ({ ...m, usd: (Number(m.due) / 10 ** r.quote.decimals) * px })));
  }
  // largest payouts (in USD, across launches) first, capped per pass: a token with thousands of holders is paged
  // over passes instead of stopping at its top 100
  return pickPayouts(out, MAX_PAYOUTS_PER_TICK, MAX_PAYOUT_USD_PER_TICK);
}

/** The payouts one pass sends: largest USD first, at most `maxCount` and at most `maxUsd` in all (launch-flow audit
 *  #6: a per-run cap on count AND value; the rest wait for the next pass, or the holder's own claim). Pure (tests). */
export function pickPayouts<C>(list: readonly { usd: number; call: C }[], maxCount: number, maxUsd: number): C[] {
  const out: C[] = [];
  let sum = 0;
  for (const x of [...list].sort((a, b) => b.usd - a.usd)) {
    if (out.length >= maxCount) break;
    if (!(x.usd >= 0) || sum + x.usd > maxUsd) continue; // a smaller one may still fit
    sum += x.usd;
    out.push(x.call);
  }
  return out;
}

/** The keeper's gas (STRK, raw) or null when unreadable; `gasLow` says whether a send must wait (launch-flow audit #6). */
async function keeperGas(address: string): Promise<bigint | null> {
  const { snCall } = await import("./rpc");
  const { STRK } = await import("@/lib/starknet/constants");
  return snCall(STRK.address, "balance_of", [address]).then((r) => BigInt(r[0]) + (BigInt(r[1] ?? "0x0") << 128n), () => null);
}
/** Below the floor (or unreadable: fail closed) no transaction is sent. Pure (tests). */
export const gasLow = (balance: bigint | null, floor: bigint = KEEPER_MIN_GAS_RAW) => balance === null || balance < floor;

/** Holder claimable reads in chunks of CLAIM_READ_CHUNK, each through readEach (a failed batch re-reads only its own
 *  chunk one by one): an unanswered read leaves only that holder out (undefined), never the whole launch. */
const CLAIM_READ_CHUNK = 200;
export async function readHolderClaims<T>(calls: { method: string; params: unknown }[], batchFn: (c: { method: string; params: unknown }[]) => Promise<T[]>, one?: (method: string, params: unknown) => Promise<T>): Promise<(T | undefined)[]> {
  const single = one ?? (async (m: string, p: unknown) => (await import("./rpc")).snRpc<T>(m, p));
  const out: (T | undefined)[] = [];
  for (let i = 0; i < calls.length; i += CLAIM_READ_CHUNK) out.push(...(await readEach<T>(calls.slice(i, i + CLAIM_READ_CHUNK), batchFn, single)));
  return out;
}

/** STARKPad v7 (buyback locker): buyback() where the quote kept for it is worth POOL_MIN_USD+ (the same $100 rule as
 *  collects; snap12 audit L2) and the 15-minute interval has passed. Collects are NOT sent here: v7 launches are in
 *  feesWaiting() like every fee-locker launch, so they are collected with the rows above, at $100+ only. Off until
 *  lib/starknet/v7.json names a deployed locker. */
async function v7Calls(): Promise<Call[]> {
  const { V7, isV7Locker, keeperBuybackDue } = await import("@/lib/starknet/v7");
  if (!V7) return [];
  const { listLaunches } = await import("./launches");
  const { quoteUsd } = await import("./prices");
  const now = Math.floor(Date.now() / 1000);
  const out: Call[] = [];
  for (const l of await listLaunches(500)) {
    if (!isV7Locker(l.locker)) continue;
    const r = await rewardsInfo(l.token).catch(() => null);
    if (!r?.buyback) continue;
    const px = await quoteUsd(r.quote.address, r.quote.decimals).catch(() => 0);
    if (!keeperBuybackDue(r.buyback, px, r.quote.decimals, now, POOL_MIN_USD)) continue;
    const bb = r.buyback.call.find((c) => c.entry_point === "buyback");
    if (bb) out.push({ contractAddress: bb.contract_address, entrypoint: bb.entry_point, calldata: bb.calldata });
  }
  return out;
}

type Acct = { estimateInvokeFee: (c: Call[]) => Promise<unknown>; execute: (c: Call[], d: { tip: bigint }) => Promise<{ transaction_hash: string }> };
/** Sends `calls` in one transaction; when its dry run is refused, halves and retries each half, skipping only
 *  the calls that fail alone (one bad launch never blocks the others). Returns the hashes and what was skipped. */
async function sendSplitting(acct: Acct, calls: Call[], wait: (h: string) => Promise<unknown>): Promise<{ hashes: string[]; sent: number; skipped: number }> {
  if (!calls.length) return { hashes: [], sent: 0, skipped: 0 };
  try {
    await acct.estimateInvokeFee(calls);
  } catch {
    if (calls.length === 1) return { hashes: [], sent: 0, skipped: 1 };
    const mid = calls.length >> 1;
    const a = await sendSplitting(acct, calls.slice(0, mid), wait), b = await sendSplitting(acct, calls.slice(mid), wait);
    return { hashes: [...a.hashes, ...b.hashes], sent: a.sent + b.sent, skipped: a.skipped + b.skipped };
  }
  const r = await acct.execute(calls, { tip: 0n });
  await wait(r.transaction_hash);
  return { hashes: [r.transaction_hash], sent: calls.length, skipped: 0 };
}

export function starknetKeeperEnabled(): boolean {
  return process.env.STARKNET_KEEPER !== "off" && !!process.env.STARKNET_KEEPER_KEY && !!process.env.STARKNET_KEEPER_ADDRESS;
}

export async function starknetKeeperTick(): Promise<{ collected: number; paid?: number; tx?: string; skipped?: string }> {
  if (!starknetKeeperEnabled()) return { collected: 0, skipped: "off" };
  if (running) return { collected: 0, skipped: "already running" };
  if (KV_ENABLED) {
    const slot = Math.floor(Date.now() / (EVERY_MIN * 60_000));
    const ok = await kvClaim(`starknet-keeper:run:${slot}`, process.env.FLY_MACHINE_ID || os.hostname(), EVERY_MIN * 60 * 3).catch(() => false);
    if (!ok) return { collected: 0, skipped: "another server holds this interval" };
  }
  running = true;
  starknetKeeperState.lastRunAt = Date.now();
  try {
    // the lockers' launches, plus graduated curve-pad-v2/v3 launches' LP fees (collect_lp_fees, same rule)
    const curveRows = await import("./curve").then((m) => m.curveFeesWaiting()).catch(() => []);
    const rows = [...(await feesWaiting()), ...curveRows].filter((r) => r.pendingUsd >= POOL_MIN_USD).sort((a, b) => b.pendingUsd - a.pendingUsd).slice(0, 40);
    const { Account, RpcProvider, constants } = await import("starknet");
    const { starknetNodes } = await import("./rpc");
    const provider = new RpcProvider({ nodeUrl: starknetNodes()[0], chainId: constants.StarknetChainId.SN_MAIN });
    const acct = new Account({ provider, address: process.env.STARKNET_KEEPER_ADDRESS!, signer: process.env.STARKNET_KEEPER_KEY! });
    const wait = (h: string) => provider.waitForTransaction(h, { retryInterval: 1_000 }).catch(() => null);
    const keeper = acct as unknown as Acct;
    let tx = "";
    // gas first (launch-flow audit #6): below the floor nothing is sent, and the low balance is logged and shown
    const lowGas = async () => {
      const bal = await keeperGas(process.env.STARKNET_KEEPER_ADDRESS!);
      if (!gasLow(bal)) return false;
      const m = `keeper gas low: ${bal === null ? "balance unreadable" : `${Number(bal) / 1e18} STRK`} (floor ${Number(KEEPER_MIN_GAS_RAW) / 1e18} STRK) - skipped`;
      console.warn(`[starknet-keeper] ${m}`);
      starknetKeeperState.lastError = m;
      return true;
    };
    if (await lowGas()) return { collected: 0, skipped: "gas low" };
    // collects first (they share the fees into the holders' stream), then the payouts read after them
    const c = await sendSplitting(keeper, rows.flatMap((x) => x.collect).map((k) => ({ contractAddress: k.contract_address, entrypoint: k.entry_point, calldata: k.calldata })), wait);
    tx = c.hashes.at(-1) ?? tx;
    // STARKPad v7: buyback-and-burn ($100+ kept, interval passed; permissionless). Its collects went with the rows above.
    const v7 = await v7Calls().catch(() => [] as Call[]);
    if (v7.length) {
      const b = await sendSplitting(keeper, v7, wait);
      tx = b.hashes.at(-1) ?? tx;
      c.skipped += b.skipped;
    }
    const pays = await holderPayouts().catch(() => [] as Call[]);
    let paid = 0, skipped = c.skipped;
    let gasStop = false;
    for (let i = 0; i < pays.length; i += PAYOUTS_PER_TX) {
      if (await lowGas()) { gasStop = true; break; }
      const r = await sendSplitting(keeper, pays.slice(i, i + PAYOUTS_PER_TX), wait);
      tx = r.hashes.at(-1) ?? tx;
      paid += r.sent;
      skipped += r.skipped;
    }
    if (skipped && !gasStop) starknetKeeperState.lastError = `${skipped} call(s) refused by their dry run, skipped`;
    Object.assign(starknetKeeperState, { lastTx: tx, lastCount: rows.length, lastPaid: paid, ...(skipped || gasStop ? {} : { lastError: "" }) });
    if (!rows.length && !paid) return { collected: 0, skipped: `nothing at $${POOL_MIN_USD}+` };
    return { collected: rows.length, paid, tx };
  } catch (e) {
    starknetKeeperState.lastError = String((e as Error)?.message ?? e).slice(0, 200);
    throw e;
  } finally {
    running = false;
  }
}
