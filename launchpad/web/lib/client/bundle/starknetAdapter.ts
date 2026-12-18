"use client";
// STARKNET BundleAdapter (lib/bundle/adapter.ts). Bundle wallets are OpenZeppelin accounts whose keys are derived from
// the owner's bundle seed in this tab (never sent anywhere). Each wallet trades in ITS OWN transaction, all fired
// together, so explorers and indexers see each wallet as its own trader (no SNIP-9 batching here). The bundle fee
// rides in the same transaction as the trade: the account's own multicall swaps, then pays the platform and the
// owner's referrer in STRK. Plans come from the same planners as the trade panels (/api/starknet/curve for curve
// tokens, /api/starknet/swap for everything else), each with its dry run.
import { readOnCurve } from "@/lib/starknet/curveRead";
import { concatHex, keccak256, toHex, type Hex } from "viem";
import type { BundleAdapter, RunTiming, BundleWallet, LegResult, WalletBalances } from "@/lib/bundle/adapter";
import { snNormalize, starknetSpec } from "@/lib/bundle/specs/starknet";
import { referralSplit } from "@/lib/bundleDesk";
import { BUNDLE_FUND_FEE_BPS, feeAt } from "@/lib/bundleFund";
import { withBase } from "@/lib/basePath";
import { appFeeOf, poolShort, runSpread, templateSwapCalls, type RunPool } from "@/lib/starknet/bundleTemplate";
import { createTxWatch, rawToDecimal, waitStarknetTx, type TxWait } from "@/lib/client/starknetTx";
import { planBatch, refusedAtDoor, type PlanBatchLeg, type PlanBatchResult } from "@/lib/client/starknetPlanBatch";
import { executeStarknet } from "@/lib/client/communityWallets";
import { currentStarknetConnection } from "@/lib/client/starknetWallet";
import { kickTrades } from "@/lib/client/liveTrades";
import { STRK } from "@/lib/starknet/constants";
import { STARKPAD_LOCKERS, V2 } from "@/lib/starknet/v2";
import { accountFamily, chunkRows, chunkSizes, perTxFor } from "@/lib/starknet/bulkPlan";
import { dryRunText, isAccountAbi, pickTokenInput, poolEmptyText, TOKEN_TEXT } from "@/lib/starknet/deskInput";
import { fitBounds, gasShortNote, maxFeeOf, plainLegError, plainRevert, SN_GAS_RESERVE, strkText } from "@/lib/bundle/snGasFit";
import { aggregateCalldata, chunkAsks, decodeAggregate, SN_MULTICALL, type BalanceAsk } from "@/lib/starknet/bundleReads";
import { runCost, type CostLeg } from "@/lib/starknet/bundleBook";
import { aggregateViewsCalldata, decodeAggregateRows, AGG_MAX_VIEWS, type ViewAsk } from "@/lib/starknet/bundleReads";
import { batchWorstExpected, checkOwnTransfers, checkTradeLeg, claimWallets, decodeCurveQuote, floorOf, nextNonce, planStale, rateOutliers, releaseWallets, runImpactBps, scaledWorstExpected, sweepDestinationOk, withCurveMinimum, withSwapMinimum } from "@/lib/starknet/bundleGuard";
import { isSendUnknown, makeDoorFetch } from "@/lib/starknet/doorFetch";
import { estimateIsolating, isNonceError, sendLeg } from "@/lib/starknet/bundleSpeed";
import { feltKey, type ContractRole } from "@/lib/starknet/signPolicy";
import { EKUBO, SN_SWAP_FEE_BPS } from "@/lib/starknet/constants";
import { AVNU_EXCHANGE } from "@/lib/starknet/avnu";
import { CURVE, CURVE_V2, CURVE_V3, CURVE_V4 } from "@/lib/starknet/curvePad";
import { V8 } from "@/lib/starknet/launcherV8/config";
import { LAUNCHY_FACTORY } from "@/lib/starknet/launchyFactory";
import { QUBYT_LAUNCHERS } from "@/lib/starknet/qubytSource";
import { checkClaimCalls, claimCallsOf, claimSkip, collectClaimedLegs, communityItems, creatorItems, holderClaimCall, holderTokensClaimCall, u256Answer, valueOf, type ClaimAsset, type ClaimItem, type ClaimKind, type ClaimTargets, type WalletClaims } from "@/lib/starknet/deskClaims";

/** OpenZeppelin account class (the one the StarkPad deployer and keeper accounts run on mainnet). */
export const SN_BUNDLE_ACCOUNT_CLASS = "0x0540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688";
const TAG = toHex("unipad-bundle-sn-v1");
/** Wallets funded per multicall: as many as the funding account's class allows (lib/starknet/bulkPlan.ts, measured:
 *  Argent 149 transfers, OpenZeppelin 833 by calldata), less the fee transfers, so a 100-wallet desk funds in ONE signature. */
async function fundPerTx(from: string): Promise<number> {
  const { provider } = await sdk();
  const cls = await provider.getClassHashAt(from).then(String, () => null);
  return perTxFor(accountFamily(cls), 2);
}
const PLAN_CONCURRENCY = 12;
/** Sends at once: the site's RPC door relays RPC_PROXY_PER_IP.broadcast (8) per visitor at a time and queues 60
 *  (2026-12-12: 2 -> 8 there and 4 -> 8 here, with a paid node first in line). Pass 3 (2026-12-12): 16 here, so the next
 *  8 are already waiting at the door when a relay place frees (each round then costs the node's time only, not the
 *  browser's round trip too); the door still relays 8 at a time and its per-minute send limit is unchanged. */
const SEND_LANES = 16;
/** Receipt waits at once: all of them share ONE status poll per run (createTxWatch), so this only bounds memory. */
const RECEIPT_LANES = 200;

type Call = { contract_address: string; entry_point: string; calldata: string[] };
type SnLib = typeof import("starknet");
let lib: Promise<{ s: SnLib; provider: InstanceType<SnLib["RpcProvider"]> }> | null = null;
function sdk() {
  return (lib ??= import("starknet").then((s) => ({
    s,
    // pre-confirmed reads: a wallet's deploy or previous trade counts the moment it is accepted (ACCEPTED_ON_L2 is ~4 s later)
    // pass 2b: every call bounded by a timeout; reads retried with backoff + jitter on 429/5xx/timeouts; a send re-sent
    // only when the door refused it before relaying (lib/starknet/doorFetch.ts)
    provider: new s.RpcProvider({ nodeUrl: new URL(withBase("/api/starknet/rpc"), window.location.href).toString(), chainId: s.constants.StarknetChainId.SN_MAIN, blockIdentifier: s.BlockTag.PRE_CONFIRMED, baseFetch: makeDoorFetch() }),
  })));
}
const u256 = (v: bigint) => ["0x" + (v & ((1n << 128n) - 1n)).toString(16), "0x" + (v >> 128n).toString(16)];
const transfer = (token: string, to: string, amount: bigint): Call => ({ contract_address: token, entry_point: "transfer", calldata: [to, ...u256(amount)] });
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
/** The most a v3 transaction can be charged: Σ max_amount × max_price_per_unit over its resources (tip 0). */
const maxFee = (rb: Record<string, { max_amount: bigint | string; max_price_per_unit: bigint | string }>) =>
  Object.values(rb).reduce((a, r) => a + BigInt(r.max_amount) * BigInt(r.max_price_per_unit), 0n);
/** A Cairo short string (felt) as text. */
const shortString = (v: bigint) => { const h = v.toString(16); return h.length % 2 ? "" : new TextDecoder().decode(Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16))); };
/** symbol(): a short-string felt (Cairo 0 / older OZ) or a ByteArray [words, ...31-byte words, pending, pending_len]. */
const symbolText = (f: string[]): string => {
  if (f.length === 1) return shortString(BigInt(f[0]));
  const n = Number(BigInt(f[0]));
  const words = f.slice(1, 1 + n).map((x) => shortString(BigInt(x)));
  return words.join("") + (BigInt(f[2 + n] ?? 0) > 0n ? shortString(BigInt(f[1 + n])) : "");
};
// (a node's error can carry the whole request after "with params": never shown)
const errText = (e: unknown) => {
  const m = String((e as Error)?.message ?? e).replace(/\s+/g, " ");
  const at = m.search(/ with params /i);
  if (at < 0) return m.slice(0, 140);
  // the node's own words come after the request: "… with params {…} 41: Transaction execution error: …"
  const code = [...m.slice(at).matchAll(/ (\d{1,3}): /g)].pop();
  return (m.slice(0, at) + (code ? ` · ${m.slice(at + code.index! + 1)}` : "")).slice(0, 160);
};
/** STRK a bundle buy leaves in each wallet for its later sell's gas (lib/bundle/snGasFit.ts: 1.5 STRK since
 *  2026-12-06; at 0.5 every sell after a 100% buy was refused, its gas limit being 0.77-1.19 STRK). */
export { SN_GAS_RESERVE };
/** STRK the funding wallet keeps when it sends STRK (its own wallet signs and pays one transaction). */
const FUND_SOURCE_RESERVE = 5n * 10n ** 17n;
/** A refused dry run (estimate) in plain words; nothing was sent. */
function dryRunRefused(e: unknown): Error {
  return new Error(dryRunText(String((e as Error)?.message ?? e)));
}

/** Runs `f` over `xs` with at most `n` in flight, keeping order. */
async function pool<T, R>(xs: T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (next < xs.length) { const i = next++; out[i] = await f(xs[i], i); } }));
  return out;
}

/** At most `n` of the returned function's tasks run at once (the rest wait their turn, in order). */
function limiter(n: number): <R>(f: () => Promise<R>) => Promise<R> {
  let active = 0;
  const q: (() => void)[] = [];
  const next = () => { if (active < n && q.length) { active++; q.shift()!(); } };
  return <R,>(f: () => Promise<R>) => new Promise<R>((res, rej) => { q.push(() => { f().then(res, rej).finally(() => { active--; next(); }); }); next(); });
}

/** Wallet #i for `token`: keccak("unipad-bundle-sn-v1" ‖ seed ‖ token ‖ i) reduced onto the Stark curve. */
async function walletAt(seed: Hex, token: string, i: number): Promise<BundleWallet> {
  const { s } = await sdk();
  const n = s.ec.starkCurve.CURVE.n;
  const h = BigInt(keccak256(concatHex([TAG, seed, snNormalize(token) as Hex, toHex(i, { size: 8 })])));
  const secret = "0x" + ((h % (n - 1n)) + 1n).toString(16).padStart(64, "0");
  const pub = s.ec.starkCurve.getStarkKey(secret);
  return { address: snNormalize(s.hash.calculateContractAddressFromHash(pub, SN_BUNDLE_ACCOUNT_CLASS, [pub], 0)), secret };
}

/** Address-only chain reads for the desk's wallet import (class hash, public key / owner / guardian): no key goes in. */
export function snChainProbe(): import("@/lib/starknet/snImport").ChainProbe {
  return {
    classHashAt: async (a) => { const { provider } = await sdk(); return provider.getClassHashAt(a).then((h) => String(h), () => null); },
    call: async (a, entrypoint, calldata = []) => { const { provider } = await sdk(); return provider.callContract({ contractAddress: a, entrypoint, calldata }).then((r) => r.map(String), () => null); },
  };
}

async function account(w: BundleWallet, onHash?: (h: string) => void) {
  const { s, provider } = await sdk();
  // `onHash`: the transaction hash this wallet signs (starknet.js signs exactly the hash it then sends), so a send whose
  // answer was lost is checked by that hash instead of being sent again
  const signer = onHash ? new (class extends s.Signer { protected override async signRaw(h: string) { onHash(String(h)); return super.signRaw(h); } })(w.secret) : w.secret;
  // Cairo 1 declared up front: starknet.js would otherwise ask the node for the class (a read the relay does not allow)
  return new s.Account({ provider, address: w.address, signer, cairoVersion: "1" });
}

/** Deploys the wallet's account when it isn't on chain yet; returns the STRK that deploy actually cost (0n: none).
 *  One deploy per wallet at a time: the deploy started right after funding and a trade clicked meanwhile share it. */
const deploying = new Map<string, Promise<bigint>>();
const deployed = new Set<string>();
function ensureDeployed(w: BundleWallet): Promise<bigint> {
  if (deployed.has(w.address)) return Promise.resolve(0n);
  let p = deploying.get(w.address);
  if (!p) {
    p = deployNow(w).then((fee) => { deployed.add(w.address); return fee; }).finally(() => deploying.delete(w.address));
    deploying.set(w.address, p);
  }
  return p;
}
async function deployNow(w: BundleWallet): Promise<bigint> {
  const { s, provider } = await sdk();
  if (await provider.getClassHashAt(w.address).then(() => true, () => false)) return 0n;
  const pub = s.ec.starkCurve.getStarkKey(w.secret);
  const r = await (await account(w)).deployAccount({ classHash: SN_BUNDLE_ACCOUNT_CLASS, constructorCalldata: [pub], addressSalt: pub }, { tip: 0n });
  const rc = await waitStarknetTx(r.transaction_hash);
  if (rc.state !== "succeeded") throw new Error(`account deploy ${rc.state}${rc.reason ? `: ${rc.reason}` : ""}`);
  // the fee it really paid, from its own receipt: a balance read right after can still show the pre-deploy amount
  const receipt = (await provider.getTransactionReceipt(r.transaction_hash).catch(() => null)) as { actual_fee?: { amount?: string } } | null;
  return receipt?.actual_fee?.amount ? BigInt(receipt.actual_fee.amount) : 0n;
}

async function balanceOf(token: string, owner: string): Promise<bigint> {
  const { provider } = await sdk();
  const f = await provider.callContract({ contractAddress: token, entrypoint: "balance_of", calldata: [owner] });
  return BigInt(f[0]) + (BigInt(f[1] ?? 0) << 128n);
}

/** Many balances in one door call per 50 wallets (lib/starknet/bundleReads.ts): the mainnet multicall's aggregate. A chunk
 *  whose aggregate fails (a token that reverts, a busy node) is read the old way, one call per balance; a read that
 *  still fails is null (unknown), never 0. */
async function balancesMany(asks: readonly BalanceAsk[]): Promise<(bigint | null)[]> {
  if (!asks.length) return [];
  const { s, provider } = await sdk();
  const sel = s.hash.getSelectorFromName("balance_of");
  const parts = await Promise.all(chunkAsks(asks).map(async (part) => {
    try {
      const r = await provider.callContract({ contractAddress: SN_MULTICALL, entrypoint: "aggregate", calldata: aggregateCalldata(part, sel) });
      return decodeAggregate(r.map(String), part.length);
    } catch {
      return pool(part, PLAN_CONCURRENCY, (a) => balanceOf(a.token, a.owner).catch(() => null));
    }
  }));
  return parts.flat();
}

const decimalsMemo = new Map<string, Promise<number>>();
function decimalsOf(token: string): Promise<number> {
  const k = snNormalize(token);
  let p = decimalsMemo.get(k);
  if (!p) {
    p = sdk().then(({ provider }) => provider.callContract({ contractAddress: k, entrypoint: "decimals", calldata: [] })).then((f) => Number(BigInt(f[0])));
    p.catch(() => decimalsMemo.delete(k));
    decimalsMemo.set(k, p);
  }
  return p;
}

/** A live (not graduated) STARKPad curve launch trades on the pad; everything else through the swap planner. */
const curveMemo = new Map<string, Promise<boolean>>();
function onCurve(token: string): Promise<boolean> {
  const k = snNormalize(token);
  let p = curveMemo.get(k);
  if (!p) {
    // ?isCurve answers 200 for any token (the page read ?token= 404s for a non-curve one: a console error per token)
    // bounded and retried (lib/starknet/curveRead.ts): one slow or busy answer used to hang or end the whole run
    p = readOnCurve(withBase(`/api/starknet/curve?isCurve=${k}`));
    p.catch(() => curveMemo.delete(k));
    curveMemo.set(k, p);
  }
  return p;
}

/** The fee transfers (STRK unless `asset` names another token): 80% platform, 20% the referrer when there is a valid one. */
function feeCalls(fee: bigint, referrer: string | null, asset: string = STRK.address): Call[] {
  const { platform, referral } = referralSplit(fee, !!referrer);
  return [...(platform > 0n ? [transfer(asset, V2.platformRecipient, platform)] : []), ...(referral > 0n && referrer ? [transfer(asset, referrer, referral)] : [])];
}

/** The user's own bundle wallets (their keys are in this tab) and the funding's referrer: the STARKPad account's signing
 *  guard (lib/starknet/signPolicy.ts) then lets bundle funding through without its confirm sheet. Wallets only with a
 *  key held here; the referrer only under the fee rule (at most 2% of what the call list spends). No-op for other wallets. */
async function trustOwnWallets(wallets: readonly BundleWallet[], referrer: string | null): Promise<void> {
  if (!currentStarknetConnection()?.wallet.local) return;
  const own = wallets.filter((w) => !!w.secret).map((w) => w.address);
  const m = await import("@/lib/client/virtualStarknet").catch(() => null);
  if (!m) return;
  m.trustVirtualRecipients(own);
  if (referrer) m.trustVirtualRecipients([referrer], { feeOnly: true });
}

/** One fund multicall (what the owner signs): each wallet's STRK, then that chunk's 0.5% fee (80% platform, 20% a
 *  valid referrer). Exported so a read-only check can simulate exactly what Fund sends. */
export function fundChunkCalls(chunk: { to: string; amount: bigint }[], referrer: string | null, asset: string = STRK.address): Call[] {
  const fee = feeAt(chunk.reduce((a, l) => a + l.amount, 0n), BUNDLE_FUND_FEE_BPS);
  return [...chunk.map((l) => transfer(asset, l.to, l.amount)), ...feeCalls(fee, referrer, asset)];
}

/** Any token's balance (raw units). */
export const assetBalance = (asset: string, owner: string): Promise<bigint> => balanceOf(snNormalize(asset), owner);

/** Read each wallet's `asset` back until it holds at least `min` (a node may answer a block behind the receipt): true
 *  per wallet once it does, false after ~6 s. `min: null` (the pre-read failed) passes on any successful read. */
async function readBackAsset(asset: string, rows: { address: string; min: bigint | null }[]): Promise<boolean[]> {
  const ok = rows.map(() => false);
  for (let t = 0; t < 4 && ok.includes(false); t++) {
    if (t) await new Promise((r) => setTimeout(r, 1_500 * t));
    const open = rows.map((r, j) => ({ r, j })).filter(({ j }) => !ok[j]);
    const got = await balancesMany(open.map(({ r }) => ({ token: asset, owner: r.address })));
    open.forEach(({ r, j }, n) => { const b = got[n]; if (b !== null && b !== undefined && (r.min === null || b >= r.min)) ok[j] = true; });
  }
  return ok;
}

export type FundSource = { kind: "owner" } | { kind: "wallet"; wallet: BundleWallet };

/** The network fee a fund would pay right now (STRK, raw), simulated without a signature (nothing is sent); null when
 *  the node refuses (the reason is in `error`). */
export async function estimateFund(source: FundSource, asset: string, legs: { to: string; amount: bigint }[], referrer: string | null): Promise<{ fee: bigint | null; error?: string }> {
  try {
    const from = source.kind === "wallet" ? source.wallet.address : currentStarknetConnection()?.address;
    const sizes = chunkSizes(legs.length, from ? await fundPerTx(from) : perTxFor("unknown", 2));
    const calls = fundChunkCalls(legs.slice(0, sizes[0] ?? 0), referrer, snNormalize(asset)).map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
    if (source.kind === "wallet") {
      const est = await (await account(source.wallet)).estimateInvokeFee(calls, { tip: 0n });
      return { fee: BigInt(est.overall_fee) * BigInt(sizes.length) };
    }
    const owner = currentStarknetConnection()?.address;
    if (!owner) return { fee: null, error: "connect your wallet" };
    const { s, provider } = await sdk();
    const nonce = await provider.getNonceForAddress(owner);
    const zero = { max_amount: "0x0", max_price_per_unit: "0x0" };
    const r = await fetch(withBase("/api/starknet/rpc"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_estimateFee", params: { request: [{ type: "INVOKE", version: "0x3", sender_address: owner, calldata: s.transaction.getExecuteCalldata(calls, "1").map((x) => "0x" + BigInt(x).toString(16)), signature: [], nonce, resource_bounds: { l1_gas: zero, l2_gas: zero, l1_data_gas: zero }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" }], simulation_flags: ["SKIP_VALIDATE"], block_id: "latest" } }) }).then((x) => x.json()) as { result?: { overall_fee: string }[]; error?: { message?: string; data?: unknown } };
    if (!r.result?.[0]) return { fee: null, error: dryRunRefused(new Error(`${r.error?.message ?? "refused"} ${JSON.stringify(r.error?.data ?? "")}`)).message };
    return { fee: BigInt(r.result[0].overall_fee) * BigInt(sizes.length) };
  } catch (e) { return { fee: null, error: dryRunRefused(e).message }; }
}

/** Fund wallets with ANY token (STRK, ETH, USDC, the bundle token…) from the connected wallet or from one desk wallet:
 *  the fewest multicalls the source account allows (a failed one stops the rest), each with its 0.5% fee in the same token. A desk-wallet source deploys its
 *  account first if needed and keeps its 0.5 STRK gas reserve when sending STRK. A wallet turns "done" only after its
 *  balance reads back the amount. */
export async function fundAsset(p: { asset: string; source: FundSource; legs: { to: string; amount: bigint }[]; referrer: string | null; onLeg?: (s: LegResult[]) => void; own?: readonly BundleWallet[] }): Promise<LegResult[]> {
  const asset = snNormalize(p.asset);
  const states: LegResult[] = p.legs.map((l) => ({ address: l.to, phase: l.amount > 0n ? "queued" : "skipped", ...(l.amount > 0n ? {} : { note: "no amount" }) }));
  const emit = () => p.onLeg?.(states.map((x) => ({ ...x })));
  emit();
  const legs = p.legs.filter((l) => l.amount > 0n);
  const from = p.source.kind === "owner" ? currentStarknetConnection()?.address : p.source.wallet.address;
  if (!from) throw new Error("Connect the Starknet wallet that funds the bundle first.");
  const referrer = validReferrer(p.referrer, [...p.legs.map((l) => l.to), ...(p.source.kind === "wallet" ? [p.source.wallet.address] : [])]);
  if (p.source.kind === "owner" && p.own) await trustOwnWallets(p.own.filter((w) => legs.some((l) => same(l.to, w.address))), referrer);
  const need = legs.reduce((a, l) => a + l.amount, 0n);
  const have = await balanceOf(asset, from);
  const reserve = p.source.kind === "wallet" && same(asset, STRK.address) ? FUND_SOURCE_RESERVE : 0n;
  if (have < need + feeAt(need, BUNDLE_FUND_FEE_BPS) + reserve) {
    const msg = `not enough in the source: needs the amounts + 0.5% fee${reserve ? " + 0.5 STRK kept for gas" : ""}; nothing was sent`;
    legs.forEach((l) => { const i = p.legs.indexOf(l); states[i] = { ...states[i], phase: "failed", note: msg }; });
    emit();
    return states;
  }
  // the fewest multicalls; the first that fails stops the rest (nothing after it is signed)
  let stopped = "";
  for (const chunk of chunkRows(legs, await fundPerTx(from))) {
    const idx = chunk.map((l) => p.legs.indexOf(l));
    if (stopped) { idx.forEach((i) => (states[i] = { ...states[i], phase: "failed", note: `not sent: ${stopped}` })); emit(); continue; }
    try {
      const pre = await balancesMany(chunk.map((l) => ({ token: asset, owner: l.to })));
      const calls = fundChunkCalls(chunk, referrer, asset);
      let hash: string;
      if (p.source.kind === "owner") hash = await executeStarknet(currentStarknetConnection()!, calls);
      else {
        // a desk wallet signs this with its own key: the same guard as its trades (only transfers, only to the user's own
        // desk wallets, the 0.5% fee to STARKPad's wallets and the referrer, nothing above it)
        const g = checkOwnTransfers({ self: p.source.wallet.address, calls, own: (p.own ?? []).map((w) => w.address), feeRecipients: bundleFeeWallets(referrer), feeCapBps: Number(BUNDLE_FUND_FEE_BPS) });
        if (!g.ok) throw new Error(g.why);
        if (running.has(feltKey(p.source.wallet.address))) throw new Error("the source wallet is already running a trade or collect: nothing was sent");
        await ensureDeployed(p.source.wallet);
        const acct = await account(p.source.wallet);
        const sc = calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
        const est = await acct.estimateInvokeFee(sc, { tip: 0n }).catch((e) => { throw dryRunRefused(e); });
        hash = (await acct.execute(sc, { tip: 0n, resourceBounds: est.resourceBounds })).transaction_hash;
      }
      idx.forEach((i) => (states[i] = { ...states[i], phase: "sent", hash }));
      emit();
      const l = await landed(hash);
      if (!l.ok) { idx.forEach((i) => (states[i] = { ...states[i], phase: "failed", note: l.note })); stopped = "the transaction before it failed"; }
      else {
        const got = await readBackAsset(asset, chunk.map((x, j) => ({ address: x.to, min: pre[j] === null ? null : pre[j]! + x.amount })));
        chunk.forEach((x, j) => {
          states[idx[j]] = got[j]
            ? { ...states[idx[j]], phase: "done", block: l.block, moved: same(asset, STRK.address) ? { native: x.amount, tokens: {} } : { native: 0n, tokens: { [asset.toLowerCase()]: x.amount } } }
            : { ...states[idx[j]], phase: "sent", note: "landed; the balance hasn't shown it yet, check the tx" };
        });
        // as `fund` does: each funded desk wallet (its key is in this tab) deploys its account now, in the background,
        // from the STRK it just got, so the first buy does not deploy every account inside its planning (2026-12-11 fork
        // run: 100 fresh wallets, the desk's Fund then Buy, every buy refused as "prices over a minute old")
        if (same(asset, STRK.address)) {
          const mine = (p.own ?? []).filter((w) => !!w.secret).filter((w) => chunk.some((x) => same(w.address, x.to)));
          void pool(mine, 6, (w) => ensureDeployed(w).catch(() => 0n));
        }
      }
    } catch (e) {
      idx.forEach((i) => (states[i] = { ...states[i], phase: "failed", note: errText(e) }));
      stopped = "the transaction before it failed";
    }
    emit();
  }
  return states;
}

/** The referrer to pay, or null: a Starknet address that is neither the owner (connected wallet) nor a bundle wallet. */
function validReferrer(ref: string | null | undefined, wallets: string[]): string | null {
  if (!ref) return null;
  let r: string;
  try { r = snNormalize(ref); } catch { return null; }
  const owner = currentStarknetConnection()?.address;
  if (owner && same(owner, r)) return null;
  return wallets.some((w) => same(w, r)) ? null : r;
}

/** `fill`: also what reached `owner` of `token` in this transaction (the tx route reads it from the receipt on the
 *  server: no extra browser round trip). With it, the block read is skipped (the trade rows don't show it). */
/** How long a desk trade waits for one wallet's receipt before it says "unknown" (the wallet then sits out until its
 *  transaction is checked again; it is never marked failed or sent twice on a timeout). */
export const LEG_WAIT_MS = 90_000;
async function landed(hash: string, fill?: { token: string; owner: string }, timeoutMs?: number, watch?: TxWait): Promise<{ ok: boolean; note?: string; block?: number; received?: bigint; included?: boolean; unknown?: boolean }> {
  const rc = watch ? await watch(hash, timeoutMs, fill) : await waitStarknetTx(hash, timeoutMs, fill);
  if (rc.state === "timeout" && timeoutMs !== undefined) return { ok: false, unknown: true, note: `not confirmed after ${Math.round(timeoutMs / 1000)} s: status unknown, it may still land. This wallet sits out until it is checked again` };
  if (rc.state !== "succeeded") return { ok: false, included: rc.state === "reverted", note: rc.state === "reverted" ? plainRevert(rc.reason) : "not confirmed yet: check the explorer before retrying" };
  if (fill) return { ok: true, ...(rc.received && /^\d+$/.test(rc.received) ? { received: BigInt(rc.received) } : {}) };
  const { provider } = await sdk();
  const r = (await provider.getTransactionReceipt(hash).catch(() => null)) as { block_number?: number } | null;
  return { ok: true, block: typeof r?.block_number === "number" ? r.block_number : undefined };
}

/** A send from before a reload, checked again (NEVER sent again): landed (with its receipt's fill for a trade),
 *  failed, or still pending after `timeoutMs`. `quote`/`fee`: what the trade planned (LegResult.plan). */
export async function checkSent(p: { hash: string; side: "buy" | "sell" | "fund" | "sweep"; token: string; owner: string; quote?: bigint; fee?: bigint; tokens?: bigint; timeoutMs?: number; nonce?: bigint; at?: number }): Promise<{ state: "done" | "failed" | "pending"; note?: string; fill?: { quote: bigint; tokens: bigint } }> {
  const trade = p.side === "buy" || p.side === "sell";
  const rc = await waitStarknetTx(p.hash, p.timeoutMs ?? 15_000, trade ? { token: p.side === "buy" ? snNormalize(p.token) : STRK.address, owner: p.owner } : undefined);
  if (rc.state === "timeout") {
    // reconcile from chain: no receipt, the wallet's on-chain nonce still AT this send's nonce, and the send over
    // DROP_AFTER_MS old = it never reached the chain. The wallet's next transaction reuses that same nonce, so this one
    // can never also land (at most one transaction per nonce). Anything else stays "pending" (check again later).
    if (p.nonce === undefined || p.at === undefined || Date.now() - p.at < DROP_AFTER_MS) return { state: "pending" };
    const { provider } = await sdk();
    const n = await provider.getNonceForAddress(p.owner).then((x) => BigInt(x)).catch(() => null);
    if (n === null || n !== p.nonce) return { state: "pending" };
    nonces.set(feltKey(p.owner), p.nonce);
    return { state: "failed", note: "never landed (the network has no record of it): nothing was spent; this wallet's next trade reuses its place, so it cannot land later" };
  }
  if (rc.state === "reverted") return { state: "failed", note: plainRevert(rc.reason) };
  const got = rc.received && /^\d+$/.test(rc.received) ? BigInt(rc.received) : null;
  // a fill only when both sides of it are known (a buy's planned spend, a sell's planned size): never a guessed number
  if (!trade || got === null || (p.side === "buy" ? !p.quote : !p.tokens)) return { state: "done" };
  const fee = p.fee ?? 0n;
  return { state: "done", fill: p.side === "buy" ? { quote: p.quote!, tokens: got } : { quote: got > fee ? got - fee : 0n, tokens: p.tokens! } };
}

/** A send with no receipt and an unused nonce is "never landed" only after this long (a slow relay is not a drop). */
export const DROP_AFTER_MS = 180_000;

/** Read each wallet's STRK back until it holds at least `min` (a node may answer a block behind the receipt). */
const readBack = (rows: { address: string; min: bigint | null }[]) => readBackAsset(STRK.address, rows);

// ── pass 2 (2026-12-11): the signing guard's inputs, the nonce cache, one-run-per-wallet locks, bulk estimates ──

/** What bundle wallets may call (lib/starknet/bundleGuard.ts BUNDLE_ROLES): swap venues and curve pads, from the app's own
 *  constants and build-time env only, never from a server answer. */
function bundleContracts(): Record<string, ContractRole> {
  const m: Record<string, ContractRole> = {};
  const add = (a: unknown, r: ContractRole) => { const k = typeof a === "string" ? feltKey(a.trim()) : ""; if (k && k !== "0x0") m[k] = r; };
  add(EKUBO.router, "ekuboRouter");
  add(AVNU_EXCHANGE, "avnu");
  add(V2.avnuExchange, "avnu");
  add(process.env.NEXT_PUBLIC_STARKPAD_ROUTER, "router");
  for (const c of [CURVE, CURVE_V2, CURVE_V3, CURVE_V4]) add(c?.pad, "curvePad");
  return m;
}
/** STARKPad's fee wallets (the app swap fee and the bundle fee) + this run's referrer (fee rule only). */
const bundleFeeWallets = (referrer: string | null) => [process.env.NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT, V2.platformRecipient, CURVE.feeRecipient, referrer]
  .filter((a): a is string => typeof a === "string" && !!feltKey(a.trim()) && feltKey(a.trim()) !== "0x0").map((a) => a.trim());

/** Wallets with a trade or sweep running in this tab: a second run for the same wallet is refused (double click, a row
 *  click during a bulk run). */
const running = new Set<string>();
/** Each wallet's next nonce, known from its own last LANDED send in this tab (succeeded or reverted: both use the nonce).
 *  A wrong entry (the wallet was used elsewhere) only fails the estimate, which then reads the chain. */
const nonces = new Map<string, bigint>();

/** Starknet's "contract not found" (an account that isn't deployed yet). */
const notDeployed = (e: unknown) => /contract not found|\b20: /i.test(String((e as Error)?.message ?? e));
/** The wallet's nonce for its next transaction, and the STRK a deploy cost if this call had to deploy it. One door call
 *  (the nonce read doubles as the deploy check: no class-hash read per wallet), none when the nonce is cached. */
async function nonceFor(w: BundleWallet, fresh = false): Promise<{ nonce: bigint; deployFee: bigint }> {
  const k = feltKey(w.address);
  const c = nonces.get(k);
  if (!fresh && c !== undefined && deployed.has(w.address)) return { nonce: c, deployFee: 0n };
  const { provider } = await sdk();
  try {
    const n = BigInt(await provider.getNonceForAddress(w.address));
    if (n > 0n) deployed.add(w.address);
    if (n > 0n) return { nonce: n, deployFee: 0n };
  } catch (e) { if (!notDeployed(e)) throw e; }
  const deployFee = await ensureDeployed(w);
  return { nonce: BigInt(await provider.getNonceForAddress(w.address)), deployFee };
}

/** Pass 3 (2026-12-12): every wallet's nonce read ONCE at the start of a trade, before the deploy check (a wallet with a
 *  nonce above 0 is deployed: no class-hash read for it) and alongside nothing else it waits on, so step 3's nonceFor
 *  finds it cached. A fresh tab used to read every wallet's class hash first and every nonce again after planning (2N
 *  reads, two of them on the click-to-review path). An unreadable or undeployed wallet is left to nonceFor / the deploy. */
async function primeNonces(ws: readonly BundleWallet[]): Promise<void> {
  const need = ws.filter((w) => !(deployed.has(w.address) && nonces.has(feltKey(w.address))));
  if (!need.length) return;
  const { provider } = await sdk();
  await pool(need, PLAN_CONCURRENCY, async (w) => {
    const n = await provider.getNonceForAddress(w.address).then((x) => BigInt(x), () => null);
    if (n !== null && n > 0n) { deployed.add(w.address); nonces.set(feltKey(w.address), n); }
  });
}

type Est = Awaited<ReturnType<Awaited<ReturnType<typeof account>>["estimateInvokeFee"]>>;
type JsCall = { contractAddress: string; entrypoint: string; calldata: string[] };
/** Transactions per bulk estimate (one starknet_estimateFee with many senders' transactions). */
const EST_CHUNK = 25;
/** Every wallet's dry run in one door call per EST_CHUNK wallets: each wallet's own transaction, built exactly as
 *  starknet.js's estimateInvokeFee builds it (same version, nonce, tip, validation flag), sent together. The node runs
 *  them one after another, so a chunk where any one is refused (or where later buys would miss their minimum after the
 *  earlier ones) falls back to one estimate per wallet: the pass-1 behaviour, nothing lost. */
async function estimateMany(items: { w: BundleWallet; acct: Awaited<ReturnType<typeof account>>; js: JsCall[]; nonce: bigint }[]): Promise<(Est | Error)[]> {
  const { s, provider } = await sdk();
  const out = new Array<Est | Error>(items.length);
  const chunks = Array.from({ length: Math.ceil(items.length / EST_CHUNK) }, (_, k) => k * EST_CHUNK);
  type Item = (typeof items)[number];
  type Factory = { accountInvocationsFactory: (i: unknown[], d: unknown) => Promise<unknown[]> };
  const bulk = async (part: Item[]): Promise<Est[]> => {
    const invs = (await Promise.all(part.map((x) => (x.acct as unknown as Factory).accountInvocationsFactory(
      [{ type: s.TransactionType.INVOKE, payload: x.js }],
      { ...s.stark.v3Details({ tip: 0n }), versions: [s.ETransactionVersion3.F3], nonce: x.nonce, blockIdentifier: undefined, skipValidate: undefined },
    )))).flat();
    return (await provider.getEstimateFeeBulk(invs as Parameters<typeof provider.getEstimateFeeBulk>[0], { blockIdentifier: undefined, skipValidate: undefined })) as unknown as Est[];
  };
  // one wallet alone: its own refusal in plain words; a stale cached nonce (the wallet signed elsewhere) is read from the
  // chain once and estimated again. Pass 3: judged by the node's answer only (the message also echoes the request, whose
  // "nonce" key made every refusal look like a nonce problem and cost a wasted read)
  const single = (x: Item): Promise<Est | Error> => x.acct.estimateInvokeFee(x.js, { tip: 0n, nonce: x.nonce }).catch(async (e) => {
    if (!isNonceError(e)) return dryRunRefused(e);
    const fresh = await nonceFor(x.w, true).catch(() => null);
    if (!fresh) return dryRunRefused(e);
    x.nonce = fresh.nonce;
    return x.acct.estimateInvokeFee(x.js, { tip: 0n, nonce: x.nonce }).catch((e2) => dryRunRefused(e2));
  });
  // pass 3: a chunk where the node refuses one transaction (it names it: transaction_index) estimates that one alone and
  // the rest in bulk again, instead of one call per wallet for all 25 (9 round trips at 3 lanes)
  await pool(chunks, 3, async (at) => {
    const part = items.slice(at, at + EST_CHUNK);
    const got = await estimateIsolating(part, { bulk, single, rounds: 3, singleLanes: 6 });
    got.forEach((e, k) => { out[at + k] = e; });
  });
  return out;
}

/** The curve pad's own quote for each leg (the browser's chain read, not the server's number): one door call per 50
 *  legs through the multicall, per-leg reads if the aggregate fails; null when unreadable (that leg is then refused). */
/** A pool-token run on its pool (POST /api/starknet/swap/pool-quotes with `afterFee`): the pool, the app swap fee and
 *  each amount's on-chain quote (out, and how much of it the pool takes) after that fee. null when the pair has no Ekubo
 *  pool or the desk must not build the swaps itself (a launch window, an anti-snipe tax): the planner path then. */
async function runPool(sell: string, buy: string, amounts: bigint[]): Promise<{ pool: RunPool; q: Map<bigint, { out: bigint; used: bigint } | null> } | null> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(withBase("/api/starknet/swap/pool-quotes"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sell, buy, amounts: amounts.map(String), afterFee: true }), signal: AbortSignal.timeout(30_000) });
    if ((r.status === 429 || r.status === 503 || r.status === 502 || r.status === 504) && attempt < 3) { await new Promise((ok) => setTimeout(ok, 2_000)); continue; }
    if (!r.ok) return null;
    const j = (await r.json().catch(() => ({}))) as { pool?: boolean; template?: boolean; key?: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string }; fee?: { bps: number; to: string }; outs?: (string | null)[]; used?: (string | null)[] };
    if (j.pool !== true || j.template !== true || !j.key || !j.fee || !Array.isArray(j.outs) || !Array.isArray(j.used) || j.outs.length !== amounts.length || j.used.length !== amounts.length) return null;
    const raw = (v: string | null | undefined) => (typeof v === "string" && /^[0-9]+$/.test(v) ? BigInt(v) : null);
    const key = { token0: j.key.token0, token1: j.key.token1, fee: BigInt(j.key.fee), tickSpacing: Number(j.key.tickSpacing), extension: j.key.extension };
    return { pool: { key, fee: { bps: Number(j.fee.bps) || 0, to: String(j.fee.to ?? "") } }, q: new Map(amounts.map((a, i) => { const o = raw(j.outs![i]), u = raw(j.used![i]); return [a, o !== null && u !== null ? { out: o, used: u } : null] as const; })) };
  }
}

/** A pool-token run's quotes for `amounts` (raw, of `sell`), keyed by amount: all ON CHAIN against one Ekubo pool
 *  (POST /api/starknet/swap/pool-quotes), so their differences are exact; `fallback` (venue quotes) when the pair has no
 *  Ekubo pool. 429 / 503 retried a few times (quotes send nothing). */
async function runQuotes(sell: string, buy: string, amounts: bigint[], fallback: () => Promise<(bigint | null)[]>): Promise<Map<bigint, bigint | null>> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(withBase("/api/starknet/swap/pool-quotes"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sell, buy, amounts: amounts.map(String) }), signal: AbortSignal.timeout(60_000) });
    if ((r.status === 429 || r.status === 503) && attempt < 4) { await new Promise((ok) => setTimeout(ok, 3_000)); continue; }
    const j = (await r.json().catch(() => ({}))) as { pool?: boolean; outs?: (string | null)[] };
    if (!r.ok) throw new Error(`pool quotes failed (${r.status})`);
    const outs = j.pool === true && Array.isArray(j.outs) && j.outs.length === amounts.length ? j.outs.map((o) => (typeof o === "string" && /^[0-9]+$/.test(o) && BigInt(o) > 0n ? BigInt(o) : null)) : await fallback();
    return new Map(amounts.map((a, i) => [a, outs[i] ?? null] as const));
  }
}

async function curveQuotes(legs: { pad: string; side: "buy" | "sell"; token: string; amount: bigint; buyer: string }[], fallback = true): Promise<(bigint | null)[]> {
  if (!legs.length) return [];
  const { s, provider } = await sdk();
  const lo = (v: bigint) => v & ((1n << 128n) - 1n), hi = (v: bigint) => v >> 128n;
  const ask = (l: (typeof legs)[number]): ViewAsk => l.side === "buy"
    ? { to: l.pad, selector: s.hash.getSelectorFromName("quote_buy_exact_in"), calldata: [l.token, lo(l.amount), hi(l.amount), l.buyer] }
    : { to: l.pad, selector: s.hash.getSelectorFromName("quote_sell"), calldata: [l.token, lo(l.amount), hi(l.amount)] };
  const parts = await Promise.all(chunkAsks(legs, AGG_MAX_VIEWS).map(async (part) => {
    try {
      const r = await provider.callContract({ contractAddress: SN_MULTICALL, entrypoint: "aggregate", calldata: aggregateViewsCalldata(part.map(ask)) });
      return decodeAggregateRows(r.map(String), part.length).map((f, k) => decodeCurveQuote(part[k].side, f) || null);
    } catch {
      if (!fallback) return part.map(() => null);
      return pool(part, 3, async (l) => {
        const a = ask(l);
        const f = await provider.callContract({ contractAddress: a.to, entrypoint: l.side === "buy" ? "quote_buy_exact_in" : "quote_sell", calldata: a.calldata.map((x) => "0x" + BigInt(x).toString(16)) }).catch(() => null);
        return f ? decodeCurveQuote(l.side, f.map(String)) || null : null;
      });
    }
  }));
  return parts.flat();
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const starknetAdapter: BundleAdapter = {
  ...starknetSpec,

  async deriveWallets(seed, token, from, to) {
    const out: BundleWallet[] = [];
    for (let i = from; i < to; i++) {
      out.push(await walletAt(seed, token, i));
      if ((i - from) % 8 === 7) await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    }
    return out;
  },

  async resolveToken(input) {
    let t: string;
    // a pasted starkpad.fun / terminal / explorer link is read for the address in it (live log 2026-12-12)
    try { t = snNormalize(pickTokenInput(input)); } catch { return { error: TOKEN_TEXT.notAddress }; }
    // Only the chain saying so (no contract there, no decimals entrypoint) means "not a token": a timeout or a busy node
    // used to read as "not an ERC-20" for $STARKPAD itself (2026-12-06), and it is tried once more before answering.
    const notToken = (e: unknown) => /contract not found|entry ?point|not found in contract|class hash not found|uninitialized contract/i.test(String((e as { message?: unknown })?.message ?? e));
    const curveNote = async () => ((await onCurve(t).catch(() => false)) ? { note: "STARKPad curve launch: trades on its bonding curve" } : {});
    let chainSaysNo = false;
    for (let attempt = 0; attempt < 2 && !chainSaysNo; attempt++) {
      try {
        const { provider } = await sdk();
        const [sym, decimals] = await Promise.all([
          provider.callContract({ contractAddress: t, entrypoint: "symbol", calldata: [] }).then(symbolText).catch(() => ""),
          decimalsOf(t),
        ]);
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) { chainSaysNo = true; break; }
        return { token: t, symbol: sym.replace(/[^\x20-\x7e]/g, "") || "TOKEN", decimals, ...(await curveNote()) };
      } catch (e) {
        if (notToken(e)) chainSaysNo = true;
        else if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
      }
    }
    // the server's read (its own paid node) before answering: one node a few blocks behind answered "contract not
    // found" for launches seconds old (52 of 141 live desk errors), and a slow browser path for 11 more
    const srv = await fetch(withBase(`/api/starknet/token-check?address=${t}`), { cache: "no-store", signal: AbortSignal.timeout(12_000) })
      .then(async (r) => ({ status: r.status, j: (await r.json().catch(() => ({}))) as { token?: { symbol?: string; decimals?: number }; reason?: string } }))
      .catch(() => null);
    const sd = srv?.j.token?.decimals;
    if (srv?.status === 200 && typeof sd === "number" && Number.isInteger(sd) && sd >= 0 && sd <= 36) {
      decimalsMemo.set(t, Promise.resolve(sd));
      return { token: t, symbol: String(srv.j.token?.symbol ?? "").replace(/[^\x20-\x7e]/g, "") || "TOKEN", decimals: sd, ...(await curveNote()) };
    }
    if (srv?.j.reason === "not-deployed" || (chainSaysNo && srv?.status === 404)) return { error: TOKEN_TEXT.notFound };
    if (chainSaysNo || srv?.j.reason === "not-token") {
      // an account (it validates transactions or signatures) is a wallet pasted by mistake: say so
      const abi = await sdk().then(({ provider }) => provider.getClassAt(t)).then((c) => (c as unknown as { abi?: unknown }).abi).catch(() => null);
      if (abi && isAccountAbi(abi)) return { error: TOKEN_TEXT.wallet };
      if (abi === null && !srv) return { error: TOKEN_TEXT.notFound };
      return { error: TOKEN_TEXT.notToken };
    }
    return { error: TOKEN_TEXT.slow };
  },

  async readBalances(token, wallets): Promise<WalletBalances[]> {
    const t = snNormalize(token);
    // one aggregate per 50 wallets (STRK + token each), not 2 door calls per wallet
    const got = await balancesMany(wallets.flatMap((a) => [{ token: STRK.address, owner: a }, { token: t, owner: a }]));
    return wallets.map((a, i) => {
      const strk = got[2 * i], tokens = got[2 * i + 1];
      return strk === null || strk === undefined || tokens === null || tokens === undefined
        ? { address: a, native: 0n, quote: 0n, tokens: 0n, ok: false }
        : { address: a, native: strk, quote: strk, tokens, ok: true };
    });
  },

  async trade(p) {
    const t0 = Date.now();
    const token = snNormalize(p.token);
    const states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: "queued" }));
    const emit = () => p.onLeg?.(states.map((x) => ({ ...x })));
    const put = (i: number, s: Partial<LegResult>) => { states[i] = { ...states[i], ...s }; emit(); };
    emit();
    // 0 · one run per wallet: a wallet already trading or collecting in this tab (a double click, a row click during a
    //     bulk run), or listed twice, sits this run out: never two transactions for one intent
    const lock = claimWallets(running, p.legs.map((l) => l.wallet.address));
    const seen = new Set<string>();
    const live = p.legs.map((l) => { const k = feltKey(l.wallet.address); const ok = lock.claimed.includes(k) && !seen.has(k); seen.add(k); return ok; });
    live.forEach((ok, i) => { if (!ok) put(i, { phase: "skipped", note: "already running for this wallet: nothing was sent" }); });
    try {
      const referrer = validReferrer(p.referrer, p.legs.map((l) => l.wallet.address));
      const slip = p.slipBps ?? 300;
      // the STRK each buying wallet keeps for its later sell's gas: the user's keep-back, never below SN_GAS_RESERVE
      const keep = p.keepQuote !== undefined && p.keepQuote > SN_GAS_RESERVE ? p.keepQuote : SN_GAS_RESERVE;
      const [curve, dec] = await Promise.all([onCurve(token), decimalsOf(token)]);
      const contracts = bundleContracts(), feeWallets = bundleFeeWallets(referrer);
      // the sign policy's bundle context: the bundle fee, plus the app swap fee a swap plan carries (curve trades pay
      // the pad's fee inside the contract: no transfer, so no room for one)
      const feeCapBps = p.feeBps + (curve ? 0 : SN_SWAP_FEE_BPS);

      // 1 · each wallet's size (a buy never spends the wallet's gas: `keep` stays behind). Every wallet's STRK (and,
      //     selling, its token) in one aggregate read per 50 wallets; a sell never asks for more than the wallet holds on
      //     chain now, and "sell all" (`all`) sells exactly that.
      // 0b · accounts not deployed yet are deployed (or their running deploy awaited) BEFORE anything is read or quoted:
      //      deploying inside step 3 came after the quotes, so 100 fresh wallets took longer than CONFIRM_MAX_AGE_MS and
      //      the whole run was refused as stale (fork run 2026-12-11). The balances below are then post-deploy.
      await primeNonces(p.legs.filter((_, i) => live[i]).map((l) => l.wallet));
      await pool(p.legs.filter((l, i) => live[i] && !deployed.has(l.wallet.address)), PLAN_CONCURRENCY, (l) => ensureDeployed(l.wallet).catch(() => 0n));
      const pre = await balancesMany(p.legs.flatMap((l) => [{ token: STRK.address, owner: l.wallet.address }, { token, owner: l.wallet.address }]));
      const preStrk = (i: number) => pre[2 * i] ?? null, preTok = (i: number) => pre[2 * i + 1] ?? null;
      type Sized = { i: number; l: (typeof p.legs)[number]; fee: bigint; amount: string; size: bigint };
      const sized = (await pool(p.legs, PLAN_CONCURRENCY, async (l, i): Promise<Sized | null> => {
        if (!live[i]) return null;
        if (l.amount <= 0n && !(p.side === "sell" && l.all)) { put(i, { phase: "skipped", note: "nothing to trade" }); return null; }
        try {
          let size = l.amount;
          if (p.side === "sell") {
            const held = preTok(i) ?? (await balanceOf(token, l.wallet.address));
            if (held <= 0n) { put(i, { phase: "skipped", note: "holds none of this token" }); return null; }
            if (l.all || size > held) size = held;
          }
          if (p.side === "buy") {
            const strk = preStrk(i) ?? (await balanceOf(STRK.address, l.wallet.address));
            const room = strk > keep ? strk - keep : 0n;
            if (room <= 0n) { put(i, { phase: "skipped", note: `under ${strkText(keep)} STRK: kept for gas` }); return null; }
            if (size > room) size = room;
          }
          const fee = p.side === "buy" ? (size * BigInt(p.feeBps)) / 10_000n : 0n;
          return { i, l, fee, amount: rawToDecimal(p.side === "buy" ? size - fee : size, p.side === "buy" ? 18 : dec), size };
        } catch (e) {
          put(i, { phase: "failed", note: plainLegError(e) });
          return null;
        }
      })).filter((x): x is Sized => !!x);
      // what each wallet was asked to spend: STRK after the bundle fee on a buy, tokens on a sell
      const spendOf = (x: Sized) => (p.side === "buy" ? x.size - x.fee : x.size);

      // 2 · every wallet's own plan in a few batch requests (POST /api/starknet/swap/batch; one per wallet hit the
      //     60-a-minute limit at wallet 61). Each plan is still that wallet's own quote, minimum and server dry run.
      type Plan = { calls: Call[]; out?: string; minOut?: string; buy?: { minimum: string; expected?: string; grossExpected?: string }; sim?: { ok: boolean; revertReason?: string } };
      const plannedAt = Date.now();
      const [runSell, runBuy] = p.side === "buy" ? [STRK.address, token] : [token, STRK.address];
      const runAmt = sized.map(spendOf), runTotal = runAmt.reduce((a, b) => a + b, 0n);
      const expected: (bigint | null)[] = sized.map(() => null);
      const batchMin: boolean[] = sized.map(() => false);
      let impactBps: number | null = null; // the whole run's price impact, shown in the confirm
      let spread: ReturnType<typeof runSpread> | null = null; // one wallet landing first vs last, shown in the confirm
      let plans: PlanBatchResult<Plan>[] = [];
      let runQuotesP: Promise<Map<bigint, bigint | null> | null> = Promise.resolve(null);
      const planLeg = (x: Sized): PlanBatchLeg => curve
        ? { kind: "curve", taker: x.l.wallet.address, token, side: p.side, amount: x.amount, slippageBps: slip }
        : p.side === "buy"
          ? { kind: "swap", taker: x.l.wallet.address, sell: STRK.address, buy: token, amount: x.amount, slippageBps: slip }
          : { kind: "swap", taker: x.l.wallet.address, sell: token, buy: STRK.address, amount: x.amount, slippageBps: slip };

      // 2a · a pool token: ONE request quotes the run on chain against its pool (the run total and total-minus-each), and
      //      says whether the desk may build the swaps itself; then every wallet's calls are built here (no per-wallet
      //      venue plan or server dry run: lib/starknet/bundleTemplate.ts), each minimum from its worst landing position
      //      less the slippage. A pool that can't fill the whole run is refused before anything is signed (a sell past the
      //      pool's STRK side reverted and cost gas). No pool, or a token the planner must handle: 2 below, as before.
      const big = runAmt.reduce((a, b) => (b > a ? b : a), 0n);
      const tplAsk = [...new Set([runTotal, ...runAmt.map((a) => runTotal - a), big])].filter((a) => a > 0n);
      const tpl = !curve && sized.length ? await runPool(runSell, runBuy, tplAsk).catch(() => null) : null;
      const tplQuote = (q: NonNullable<typeof tpl>, a: bigint) => (a === 0n ? { out: 0n, used: 0n } : q.q.get(a) ?? null);
      const tplExpected = (q: NonNullable<typeof tpl>): (bigint | null)[] => {
        const qT = tplQuote(q, runTotal);
        return runAmt.map((a) => { const r = tplQuote(q, runTotal - a); return qT && r && qT.out > r.out ? qT.out - r.out : null; });
      };
      if (tpl) {
        const net = (a: bigint) => a - appFeeOf(a, tpl.pool.fee.bps);
        const qT = tplQuote(tpl, runTotal);
        if (!qT || poolShort(net(runTotal), qT.used)) {
          const can = qT ? (p.side === "sell" ? `≈ ${strkText(qT.out)} STRK` : `≈ ${strkText(qT.used)} STRK of it`) : "-";
          const why = p.side === "sell" && qT && (qT.out === 0n || qT.used === 0n)
            ? "The pool has no STRK left to sell into. Nothing was sent"
            : p.side === "sell"
            ? `the pool's STRK side can't pay this whole sale (it pays ${can} at most): sell less, or in parts. Nothing was sent`
            : `the pool can't take this whole buy (it takes ${can}): buy less, or in parts. Nothing was sent`;
          for (const x of sized) put(x.i, { phase: "failed", note: why });
          return states;
        }
        const w = tplExpected(tpl);
        plans = sized.map((x, k) => {
          if (w[k] === null) return { ok: false as const, error: "couldn't price this wallet's place in the run - try again" };
          expected[k] = w[k];
          return { ok: true as const, plan: { calls: templateSwapCalls({ pool: tpl.pool, sell: runSell, buy: runBuy, amountIn: runAmt[k], minOut: floorOf(w[k]!, slip), taker: x.l.wallet.address }) as Call[] } };
        });
        const qBig = tplQuote(tpl, big), qRest = tplQuote(tpl, runTotal - big);
        impactBps = runImpactBps(net(runTotal), qT.out, qBig ? [{ amountIn: net(big), out: qBig.out }] : []);
        if (qBig && qRest) spread = runSpread(big, qBig.out, qT.out - qRest.out);
      } else {
        // 2c's run quotes (pool tokens, 2+ wallets) start now, alongside the plans: the run total, total-minus-each and
        // each amount alone, all quote-only from the same venues, so they add no time before the confirm
        const runAsk = !curve && sized.length > 1 ? [...new Set([runTotal, ...runAmt.map((a) => runTotal - a), ...runAmt])].filter((a) => a > 0n) : [];
        runQuotesP = runAsk.length ? runQuotes(runSell, runBuy, runAsk, async () => {
          // no Ekubo pool for the pair: the venues' quote-only plans (their routes may differ per amount; scaled in 2c)
          const r = await planBatch<Plan>(runAsk.map((a): PlanBatchLeg => ({ kind: "swap", taker: sized[0].l.wallet.address, sell: runSell, buy: runBuy, amount: rawToDecimal(a, p.side === "buy" ? 18 : dec), slippageBps: slip, quoteOnly: true })));
          return r.map((x) => { try { const b = x?.ok ? x.plan.buy : undefined; const v = b ? BigInt(b.grossExpected ?? b.expected ?? "") : 0n; return v > 0n ? v : null; } catch { return null; } });
        }).catch(() => null) : Promise.resolve(null);
        plans = await planBatch<Plan>(sized.map(planLeg));

        // 3 (2026-12-12): a wallet whose plan failed is planned once more on its own; still failing, only it sits out
        const again = sized.map((_, k) => k).filter((k) => !plans[k]?.ok);
        if (again.length) {
          const retry = await planBatch<Plan>(again.map((k) => planLeg(sized[k]))).catch(() => []);
          again.forEach((k, j) => { if (retry[j]?.ok) plans[k] = retry[j]; });
        }
      }

      // 2b · the price each wallet's floor comes from, checked by the browser: a curve token's pad quotes every leg on
      //      chain (one aggregate per 50); any other token uses its plan's quote, and a plan far below the run's median
      //      is refused (one lowballed wallet among honest ones)
      if (curve) {
        const asks = sized.map((x, k) => ({ k, pad: plans[k]?.ok ? plans[k].plan.calls.find((c) => contracts[feltKey(c.contract_address)] === "curvePad")?.contract_address : undefined })).filter((q): q is { k: number; pad: string } => !!q.pad);
        const got = await curveQuotes(asks.map((q) => ({ pad: q.pad, side: p.side, token, amount: spendOf(sized[q.k]), buyer: sized[q.k].l.wallet.address })));
        // pass 2b: the batch's own impact. Each wallet's expectation is its WORST landing position (every other wallet
        // of this run first): Q(total) - Q(total - its amount), from the same pad, read in the same round trip's worth of
        // calls. When those reads fail (e.g. the total is above a per-transaction cap), the solo quote stays.
        const one = asks.length > 1 && asks.every((q) => same(q.pad, asks[0].pad));
        if (one) {
          const amt = asks.map((q) => spendOf(sized[q.k]));
          const total = amt.reduce((a, b) => a + b, 0n);
          const batch = await curveQuotes([{ pad: asks[0].pad, side: p.side, token, amount: total, buyer: sized[asks[0].k].l.wallet.address }, ...asks.map((q, j) => ({ pad: q.pad, side: p.side, token, amount: total - amt[j], buyer: sized[q.k].l.wallet.address }))], false);
          const worst = batchWorstExpected(batch[0], batch.slice(1), got);
          asks.forEach((q, j) => { expected[q.k] = worst[j] ?? got[j]; batchMin[q.k] = worst[j] !== null; });
          impactBps = runImpactBps(total, batch[0], amt.map((a, j) => ({ amountIn: a, out: got[j] ?? 0n })));
        } else asks.forEach((q, j) => { expected[q.k] = got[j]; });
      } else if (!tpl) {
        sized.forEach((_, k) => { const pl = plans[k]; const b = pl?.ok ? pl.plan.buy : undefined; try { expected[k] = b ? BigInt(b.grossExpected ?? b.expected ?? "") : null; } catch { expected[k] = null; } });
        const idx = sized.map((_, k) => k).filter((k) => expected[k] !== null && expected[k]! > 0n);
        for (const j of rateOutliers(idx.map((k) => ({ amountIn: spendOf(sized[k]), out: expected[k]! })))) expected[idx[j]] = -1n;
        // 2c · the same worst-position rule for pool tokens (2026-12-11 live: 3 same-block buys of a thin-pool token, 2
        //      reverted CLEAR_AT_LEAST_MINIMUM on their SOLO minimums). Each wallet expects its WORST landing position,
        //      every other wallet of this run first: its own plan's fill scaled by (Q(total) - Q(total - its amount)) /
        //      Q(its amount), all three venue quotes from the same source (a plan's fill is a dry run, a quote is the
        //      venue's: only their ratio is used). The total counts every wallet asked, so a wallet whose plan failed
        //      only makes the others' minimums lower, never higher. Quotes that fail keep the solo minimum.
        const q = await runQuotesP;
        if (q) {
          const qT = q.get(runTotal) ?? null;
          const worst = scaledWorstExpected(qT, runAmt.map((a) => (runTotal - a > 0n ? q.get(runTotal - a) ?? null : 0n)), runAmt.map((a) => q.get(a) ?? null), expected);
          sized.forEach((_, k) => { if (expected[k] !== null && expected[k]! > 0n && worst[k] !== null) { expected[k] = worst[k]; batchMin[k] = true; } });
          impactBps = runImpactBps(runTotal, qT, runAmt.map((a) => ({ amountIn: a, out: q.get(a) ?? 0n })));
        }
      }

      // 3 · per wallet: the signing guard (lib/starknet/bundleGuard.ts: the sign policy in its bundle context, the spend,
      //     the tokens, the minimum against the floor computed here), THEN its nonce (the read doubles as the deploy check)
      const checked = await pool(sized, PLAN_CONCURRENCY, async (x, k) => {
        try {
          const planned = plans[k];
          if (!planned?.ok) throw new Error(poolEmptyText(planned?.error ?? "couldn't plan this wallet's trade - try again"));
          const plan = planned.plan;
          if (plan.sim && !plan.sim.ok) throw new Error(plan.sim.revertReason ?? "dry run failed");
          const ex = expected[k];
          if (ex === -1n) throw new Error("refused: this wallet's quote is far below the rest of the run. Nothing was sent");
          if (ex === null || ex <= 0n) throw new Error(curve ? "couldn't check the price on chain. Nothing was sent" : "the plan came without a quote. Nothing was sent");
          // a curve wallet's minimum is set here, by the browser, to its worst-position quote less the slippage (the
          // server's solo minimum would make it revert behind the rest of its own batch); the guard then checks it all
          const calls = (batchMin[k] ? (curve ? withCurveMinimum(plan.calls, contracts, floorOf(ex, slip)) : withSwapMinimum(plan.calls, contracts, x.l.wallet.address, p.side === "buy" ? token : STRK.address, floorOf(ex, slip))) : null) ?? plan.calls;
          const g = checkTradeLeg({
            side: p.side, self: x.l.wallet.address, token, strk: STRK.address, curveQuote: CURVE.quote,
            calls, sellRaw: spendOf(x), expected: ex, slipBps: slip, buyFee: x.fee, feeBps: p.feeBps,
            feeCalls: (f) => feeCalls(f, referrer), contracts, feeRecipients: feeWallets, feeCapBps,
          });
          if (!g.ok) throw new Error(g.why);
          const { nonce, deployFee } = await nonceFor(x.l.wallet);
          const signed = { h: "" };
          const acct = await account(x.l.wallet, (h) => { signed.h = h; });
          const js = [...calls, ...feeCalls(g.fee, referrer)].map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
          return { i: x.i, k, w: x.l.wallet, acct, js, nonce, deployFee, feeNow: g.fee, size: x.size, minOut: g.minOut, signed };
        } catch (e) {
          put(x.i, { phase: "failed", note: plainLegError(e) });
          return null;
        }
      });

      // 3b · every checked wallet's dry run of ITS whole transaction (trade + fee) at its pinned nonce: one door call per
      //      25 wallets; the node refuses a transaction whose MOST possible fee is above the wallet's STRK, so the limits
      //      are fitted into what it holds (the STRK read in step 1 when nothing was deployed since), or it says so
      const okLegs = checked.filter((r): r is NonNullable<typeof r> => !!r);
      const items = okLegs.map((r) => ({ w: r.w, acct: r.acct, js: r.js, nonce: r.nonce }));
      const ests = await estimateMany(items);
      const ready = await pool(okLegs, PLAN_CONCURRENCY, async (r, j) => {
        try {
          const est = ests[j];
          if (!est || est instanceof Error) throw est ?? new Error("dry run failed");
          const strkNow = r.deployFee === 0n && preStrk(r.i) !== null ? preStrk(r.i)! : await balanceOf(STRK.address, r.w.address);
          const resourceBounds = fitBounds(est.resourceBounds as unknown as Parameters<typeof fitBounds>[0], strkNow) as unknown as typeof est.resourceBounds | null;
          if (!resourceBounds) throw new Error(gasShortNote(maxFeeOf(est.resourceBounds as unknown as Parameters<typeof maxFeeOf>[0]), strkNow));
          const cost: CostLeg = { side: p.side, amount: r.size, fee: r.feeNow, gasMax: maxFeeOf(resourceBounds as unknown as Parameters<typeof maxFeeOf>[0]), gasEst: BigInt(est.overall_fee), receiveMin: r.minOut };
          return { ...r, nonce: items[j].nonce, resourceBounds, cost };
        } catch (e) {
          put(r.i, { phase: "failed", note: plainLegError(e) });
          return null;
        }
      });

      // 3c · the run's money, shown before anything is sent: a "no", or an answer more than a minute after the quotes were
      //      taken (quotes and gas move), sends nothing at all
      let go = ready.filter((r): r is NonNullable<typeof r> => !!r);
      const reviewAt = Date.now();
      if (p.confirm && go.length) {
        const yes = await p.confirm({ ...runCost(go.map((r) => r.cost)), ...(impactBps !== null ? { impactBps } : {}), ...(spread ? { spread } : {}) }).catch(() => false);
        let stale = planStale(plannedAt);
        // 3d · a pool-token run reviewed for longer than the quote window is re-quoted (one request) and each wallet's
        //      minimum recomputed from the fresh worst position, instead of sitting everyone out; when any wallet's fresh
        //      worst position is below what the review showed by more than the slippage, the run is refused
        if (yes && stale && tpl) {
          const fresh = await runPool(runSell, runBuy, tplAsk).catch(() => null);
          const w2 = fresh ? tplExpected(fresh) : null;
          const moved = !w2 || go.some((r) => { const n = w2[r.k], o = expected[r.k]; return n === null || o === null || n * 10_000n < o * BigInt(10_000 - slip); });
          if (!moved && fresh && w2) {
            for (const r of go) {
              const ex = w2[r.k]!, x = sized[r.k];
              const calls = templateSwapCalls({ pool: fresh.pool, sell: runSell, buy: runBuy, amountIn: runAmt[r.k], minOut: floorOf(ex, slip), taker: x.l.wallet.address }) as Call[];
              const g = checkTradeLeg({ side: p.side, self: x.l.wallet.address, token, strk: STRK.address, curveQuote: CURVE.quote, calls, sellRaw: spendOf(x), expected: ex, slipBps: slip, buyFee: x.fee, feeBps: p.feeBps, feeCalls: (f) => feeCalls(f, referrer), contracts, feeRecipients: feeWallets, feeCapBps });
              if (!g.ok) { r.js = []; put(r.i, { phase: "failed", note: g.why }); continue; }
              r.js = [...calls, ...feeCalls(g.fee, referrer)].map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
              r.minOut = g.minOut; r.feeNow = g.fee;
            }
            go = go.filter((r) => r.js.length > 0);
            stale = false;
          } else if (fresh) {
            for (const r of go) put(r.i, { phase: "skipped", note: "the price moved against this run by more than your slippage since the review: press again. Nothing was sent" });
            return states;
          }
        }
        if (!yes || stale) {
          for (const r of go) put(r.i, { phase: "skipped", note: stale ? "the prices are over a minute old: press again for fresh ones. Nothing was sent" : "cancelled: nothing was sent" });
          return states;
        }
      }

      // 4 · send SEND_LANES at a time (or one by one, `staggerMs` apart), each wallet its own transaction, every one
      //     already planned, checked and estimated above (nothing but the signature and the send is left). A send the RPC
      //     door refused before relaying ("busy - try again") reached no node and is sent again (same nonce, so it can
      //     land at most once); any other send error may have reached a node and is never re-sent from here.
      //     A lane never waits for its wallet's receipt before sending the next wallet: each receipt is awaited in its own
      //     bounded lane (`receipts`), so 100 wallets are all submitted in ~25 send round trips, not 25 x (send + block).
      //     "done" still comes only from each wallet's own receipt.
      const stagger = p.staggerMs && p.staggerMs > 0 ? Math.min(p.staggerMs, 60_000) : 0;
      const receipts = limiter(RECEIPT_LANES), settling: Promise<void>[] = [], watch = createTxWatch();
      const sendAt = Date.now();
      let sentAt = sendAt;
      await pool(go, stagger ? 1 : SEND_LANES, async (r, k) => {
        if (stagger && k > 0) await wait(stagger);
        // pass 3 (lib/starknet/bundleSpeed.ts sendLeg): re-sent only when the door refused it before relaying; a lost
        // answer is checked by the hash it signed, never sent again; a nonce another transaction already used (the node
        // rejected this one, so it cannot land) is read from the chain once and the trade signed once more at it
        const out = await sendLeg({
          nonce: r.nonce,
          send: async (nonce) => { r.signed.h = ""; return (await r.acct.execute(r.js, { tip: 0n, nonce, resourceBounds: r.resourceBounds })).transaction_hash; },
          signedHash: () => r.signed.h, refusedAtDoor, isUnknown: isSendUnknown, wait,
          chainNonce: async () => { const { provider } = await sdk(); return BigInt(await provider.getNonceForAddress(r.w.address)); },
        });
        if (!out.ok) {
          if (out.nonceStale) nonces.delete(feltKey(r.w.address)); // the next run reads the chain, not this tab's guess
          put(r.i, { phase: "failed", note: out.nonceStale ? "another transaction of this wallet used its place first: nothing was sent from this run. Press again" : plainLegError(out.error, true) });
          return;
        }
        const hash = out.hash, lost = out.lost;
        r.nonce = out.nonce;
        put(r.i, { phase: "sent", hash, plan: { quote: p.side === "buy" ? r.size : 0n, fee: r.feeNow, tokens: p.side === "sell" ? r.size : 0n, nonce: r.nonce }, ...(lost ? { note: "sent; the relay's answer was lost: checking it by its hash" } : {}) });
        settling.push(receipts(async () => {
        // what really reached the wallet (its receipt): tokens on a buy, STRK on a sell (the fee then leaves from it)
        const owner = p.legs[r.i].wallet.address;
        const l = await landed(hash, { token: p.side === "buy" ? token : STRK.address, owner }, LEG_WAIT_MS, watch);
        if (l.unknown) { nonces.delete(feltKey(owner)); put(r.i, { phase: "sent", note: l.note }); return; }
        if (l.ok || l.included) nextNonce(nonces, owner, r.nonce);
        const fill = l.ok && l.received !== undefined
          ? (p.side === "buy" ? { quote: r.size, tokens: l.received } : { quote: l.received > r.feeNow ? l.received - r.feeNow : 0n, tokens: r.size })
          : undefined;
        put(r.i, l.ok ? { phase: "done", block: l.block, ...(fill ? { fill } : {}) } : { phase: "failed", note: l.note });
        }).catch((e) => put(r.i, { phase: "sent", note: `status unknown: ${plainLegError(e)}` })));
      });
      sentAt = Date.now();
      await Promise.all(settling);
      if (go.length) p.onTiming?.({ plannedMs: reviewAt - t0, sentMs: sentAt - sendAt, confirmedMs: Date.now() - sendAt });
      kickTrades();
      return states;
    } finally {
      releaseWallets(running, lock.claimed);
    }
  },

  async fund(p) {
    const conn = currentStarknetConnection();
    if (!conn || !same(conn.address, p.owner)) throw new Error("Connect the Starknet wallet that funds the bundle first.");
    const legs = p.legs.filter((l) => l.amount > 0n);
    const states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: l.amount > 0n ? "queued" : "skipped", ...(l.amount > 0n ? {} : { note: "no amount" }) }));
    const emit = () => p.onLeg?.(states.map((x) => ({ ...x })));
    emit();
    const referrer = validReferrer(p.referrer, p.legs.map((l) => l.wallet.address));
    await trustOwnWallets(legs.map((l) => l.wallet), referrer);
    // the fewest owner multicalls (usually one): each wallet's STRK + that chunk's 0.5% fee; a failure stops the rest
    let stopped = "";
    for (const chunk of chunkRows(legs, await fundPerTx(conn.address))) {
      const idx = chunk.map((l) => p.legs.indexOf(l));
      if (stopped) { idx.forEach((i) => (states[i] = { ...states[i], phase: "failed", note: `not sent: ${stopped}` })); emit(); continue; }
      try {
        // each wallet's balance before, so "funded" means the STRK is really there afterwards (read back), not only a receipt
        const pre = await balancesMany(chunk.map((l) => ({ token: STRK.address, owner: l.wallet.address })));
        const hash = await executeStarknet(conn, fundChunkCalls(chunk.map((l) => ({ to: l.wallet.address, amount: l.amount })), referrer));
        idx.forEach((i) => (states[i] = { ...states[i], phase: "sent", hash }));
        emit();
        const l = await landed(hash);
        if (!l.ok) { idx.forEach((i) => (states[i] = { ...states[i], phase: "failed", note: l.note })); stopped = "the transaction before it failed"; }
        else {
          const got = await readBack(chunk.map((x, j) => ({ address: x.wallet.address, min: pre[j] === null ? null : pre[j]! + x.amount })));
          chunk.forEach((x, j) => {
            states[idx[j]] = got[j]
              ? { ...states[idx[j]], phase: "done", block: l.block, moved: { native: x.amount, tokens: {} } }
              : { ...states[idx[j]], phase: "sent", note: "landed; the balance hasn't shown it yet, check the tx" };
          });
        }
        // each funded wallet deploys its account now, in the background (paid from its own STRK, as its first trade
        // would): the first buy then goes straight to the trade instead of waiting a deploy per wallet
        if (l.ok) void pool(chunk, 6, (x) => ensureDeployed(x.wallet).catch(() => 0n));
      } catch (e) {
        idx.forEach((i) => (states[i] = { ...states[i], phase: "failed", note: errText(e) }));
        stopped = "the transaction before it failed";
      }
      emit();
    }
    return states;
  },

  async sweep(p) {
    const token = snNormalize(p.token), to = snNormalize(p.to);
    const states: LegResult[] = p.wallets.map((w) => ({ address: w.address, phase: "queued" }));
    const emit = () => p.onLeg?.(states.map((x) => ({ ...x })));
    const put = (i: number, s: Partial<LegResult>) => { states[i] = { ...states[i], ...s }; emit(); };
    emit();
    // what to collect (owner 2026-12-18): both, STRK only, or the token only (its STRK then stays to pay gas)
    const wantStrk = p.what !== "tokens", wantTok = p.what !== "native";
    // Collect goes to the user's own connected Starknet wallet and nowhere else (never an address a page or a server named)
    if (!sweepDestinationOk(to, currentStarknetConnection()?.address)) {
      p.wallets.forEach((_, i) => put(i, { phase: "failed", note: "collect goes only to your connected Starknet wallet: nothing was sent" }));
      return states;
    }
    const lock = claimWallets(running, p.wallets.map((w) => w.address));
    const seen = new Set<string>();
    const live = p.wallets.map((w) => { const k = feltKey(w.address); const ok = lock.claimed.includes(k) && !seen.has(k); seen.add(k); return ok; });
    live.forEach((ok, i) => { if (!ok) put(i, { phase: "skipped", note: "already running for this wallet: nothing was sent" }); });
    try {
      // every wallet's STRK and token in one aggregate read per 50 wallets
      const pre = await balancesMany(p.wallets.flatMap((w) => [{ token: STRK.address, owner: w.address }, { token, owner: w.address }]));
      // A · per wallet: what it holds, its nonce (deploying it if needed), and a probe of its transaction to estimate
      const probes = await pool(p.wallets, PLAN_CONCURRENCY, async (w, i) => {
        if (!live[i]) return null;
        try {
          const strk = pre[2 * i] ?? (await balanceOf(STRK.address, w.address)), tokens = pre[2 * i + 1] ?? (await balanceOf(token, w.address));
          if (strk === 0n && tokens === 0n) { put(i, { phase: "skipped", note: "empty" }); return null; }
          if (!wantStrk && (tokens === 0n || same(token, STRK.address))) { put(i, { phase: "skipped", note: "no tokens to collect" }); return null; }
          if (!wantStrk && strk === 0n) { put(i, { phase: "failed", note: "no STRK for gas: fund this wallet first" }); return null; }
          const { nonce, deployFee } = await nonceFor(w);
          const signed = { h: "" };
          const acct = await account(w, (h) => { signed.h = h; });
          // never more than what is really left: the node may still answer the pre-deploy balance (measured on mainnet:
          // a sweep right after a deploy reverted sending 0.3 STRK out of 0.22)
          const read = deployFee > 0n ? await balanceOf(STRK.address, w.address) : strk; // nothing deployed: the pre-read is current
          const strkLeft = deployFee > 0n && read > strk - deployFee ? strk - deployFee : read;
          const tokenCall = wantTok && tokens > 0n && !same(token, STRK.address) ? [transfer(token, to, tokens)] : [];
          // the STRK leg leaves this transaction's MOST possible fee behind (its resource bounds): the fee is charged after
          // execution, and mainnet sweeps measured up to ~1.8x their estimate
          const js = [...tokenCall, ...(wantStrk ? [transfer(STRK.address, to, strkLeft / 2n)] : [])].map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
          return { i, w, acct, nonce, strkLeft, tokens, tokenCall, js, signed };
        } catch (e) {
          put(i, { phase: "failed", note: plainLegError(e) });
          return null;
        }
      });
      const okP = probes.filter((x): x is NonNullable<typeof x> => !!x);
      // B · every probe's dry run, one door call per 25 wallets
      const items = okP.map((x) => ({ w: x.w, acct: x.acct, js: x.js, nonce: x.nonce }));
      const ests = await estimateMany(items);
      // C · the real transfers, checked (only transfers, only to the connected wallet), then sent
      const receipts = limiter(RECEIPT_LANES), settling: Promise<void>[] = [], watch = createTxWatch();
      await pool(okP, SEND_LANES, async (x, j) => {
        try {
          const est = ests[j];
          if (!est || est instanceof Error) throw est ?? new Error("dry run failed");
          const keep = maxFee(est.resourceBounds as unknown as Record<string, { max_amount: bigint | string; max_price_per_unit: bigint | string }>);
          const sendStrk = wantStrk && x.strkLeft > keep;
          if (!wantStrk && x.strkLeft < keep) throw new Error("not enough STRK for gas: fund this wallet first");
          const calls = [...x.tokenCall, ...(sendStrk ? [transfer(STRK.address, to, x.strkLeft - keep)] : [])];
          if (!calls.length) return put(x.i, { phase: "skipped", note: "only gas dust left" });
          const g = checkOwnTransfers({ self: x.w.address, calls, own: [to] });
          if (!g.ok) throw new Error(g.why);
          const nonce = items[j].nonce;
          x.signed.h = "";
          // a lost answer is followed by the hash it signed, never sent again (as for trades)
          const sentHash = await x.acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), { tip: 0n, nonce, resourceBounds: est.resourceBounds })
            .then((r) => r.transaction_hash, (e) => { if (isSendUnknown(e) && x.signed.h) return "0x" + BigInt(x.signed.h).toString(16); throw e; });
          put(x.i, { phase: "sent", hash: sentHash, plan: { quote: 0n, fee: 0n, tokens: 0n, nonce } });
          // its receipt in its own lane: the send lane moves on to the next wallet (as for trades)
          settling.push(receipts(async () => {
            const l = await landed(sentHash, undefined, LEG_WAIT_MS, watch);
            if (l.unknown) { nonces.delete(feltKey(x.w.address)); put(x.i, { phase: "sent", note: l.note }); return; }
            if (l.ok || l.included) nextNonce(nonces, x.w.address, nonce);
            // what this landed sweep moved (the collect totals add only these, never a balance read or a sent-only leg)
            const moved = { native: sendStrk ? x.strkLeft - keep : 0n, tokens: x.tokenCall.length ? { [token.toLowerCase()]: x.tokens } : {} };
            put(x.i, l.ok ? { phase: "done", block: l.block, moved } : { phase: "failed", note: l.note });
          }).catch((e) => put(x.i, { phase: "sent", note: `status unknown: ${plainLegError(e)}` })));
        } catch (e) {
          put(x.i, { phase: "failed", note: plainLegError(e) });
        }
      });
      await Promise.all(settling);
      return states;
    } finally {
      releaseWallets(running, lock.claimed);
    }
  },
};

// ── staged "Sell all" (u30, 2026-12-12): a thin pool sells far better in parts a few blocks apart than in one go ──

/** What selling these wallets' whole balances pays NOW, before anything is sent: STRK after the pool's and the desk's
 *  fees, and whether the pool's STRK side can pay it at all (on-chain quotes of the one pool; null = no template pool,
 *  a curve token or a launch still protected: the run's own review then shows the number). */
export async function sellPreview(p: { token: string; wallets: string[]; feeBps: number }): Promise<{ tokens: bigint; expected: bigint; canPay: boolean; empty: boolean } | null> {
  const token = snNormalize(p.token);
  const got = await balancesMany(p.wallets.map((a) => ({ token, owner: a })));
  const tokens = got.reduce<bigint>((a, b) => a + (b ?? 0n), 0n);
  if (tokens <= 0n) return { tokens: 0n, expected: 0n, canPay: true, empty: false };
  const q = await runPool(token, STRK.address, [tokens]).catch(() => null);
  const r = q?.q.get(tokens);
  if (!q || !r) return null;
  const net = tokens - appFeeOf(tokens, q.pool.fee.bps);
  const out = r.out - (r.out * BigInt(p.feeBps)) / 10_000n;
  return { tokens, expected: out, canPay: !poolShort(net, r.used), empty: r.out === 0n || r.used === 0n };
}

export type StagedProgress = { part: number; parts: number; sold: number; failed: number; received: bigint; waiting: boolean };

/** Sells every wallet's whole balance in `parts` rounds, `gapMs` apart (a few blocks): round r sells 1/(parts - r) of
 *  what each wallet holds then, the last round all of it. Each round is a normal desk run: fresh on-chain quotes, each
 *  wallet's worst-position minimum, the pool-can-pay refusal, the signing guard. A round in which nothing landed stops
 *  the rest (its reasons are on the legs). The caller shows `sellPreview` and gets the user's yes first. */
export async function stagedSell(p: {
  token: string; wallets: BundleWallet[]; parts: number; feeBps: number; referrer?: string | null; slipBps?: number; gapMs?: number;
  onLeg?: (s: LegResult[]) => void; onProgress?: (s: StagedProgress) => void; onTiming?: (t: RunTiming) => void;
}): Promise<{ legs: LegResult[]; received: bigint; partsDone: number; stopped: string | null }> {
  const token = snNormalize(p.token);
  const parts = Math.max(1, Math.min(10, Math.floor(p.parts) || 1));
  const gap = Math.max(0, Math.min(60_000, p.gapMs ?? 6_000));
  const last = new Map<string, LegResult>();
  let received = 0n, partsDone = 0, stopped: string | null = null;
  const tell = (part: number, waiting: boolean) => {
    const ls = [...last.values()];
    p.onProgress?.({ part, parts, sold: ls.filter((l) => l.phase === "done").length, failed: ls.filter((l) => l.phase === "failed").length, received, waiting });
  };
  for (let r = 0; r < parts; r++) {
    const held = await balancesMany(p.wallets.map((w) => ({ token, owner: w.address })));
    const final = r === parts - 1;
    const legs = p.wallets.flatMap((w, i) => {
      const h = held[i];
      if (h === null || h === undefined || h <= 0n) return [];
      const amount = final ? h : h / BigInt(parts - r);
      return amount > 0n ? [{ wallet: w, amount, ...(final ? { all: true } : {}) }] : [];
    });
    if (!legs.length) break;
    tell(r + 1, false);
    const res = await starknetAdapter.trade({ token, side: "sell", legs, feeBps: p.feeBps, referrer: p.referrer ?? null, slipBps: p.slipBps, onLeg: p.onLeg, ...(r === 0 && p.onTiming ? { onTiming: p.onTiming } : {}) });
    for (const l of res) last.set(l.address.toLowerCase(), l);
    received += res.reduce((a, l) => a + (l.phase === "done" && l.fill ? l.fill.quote : 0n), 0n);
    partsDone = r + 1;
    if (!res.some((l) => l.phase === "done")) { stopped = res.find((l) => l.phase === "failed" || l.phase === "skipped")?.note ?? "nothing landed in this part"; tell(r + 1, false); break; }
    if (!final) { tell(r + 1, true); await wait(gap); }
  }
  tell(partsDone, false);
  return { legs: [...last.values()], received, partsDone, stopped };
}


// ── "Fees & rewards" (2026-12-12, owner: "for bundle wallets, we need to claim fees for them as well") ──
// What each desk wallet can claim (lib/starknet/deskClaims.ts has the catalog, the guard and the totals), and the claims
// themselves: each wallet its own transaction signed with its own key in this tab, SEND_LANES at a time like Sell and
// Collect; "done" only from each claim's own success receipt. Optional: the claimed STRK (exactly what each receipt
// shows arrived) sent on to the connected wallet.

/** The contracts a desk claim may call (the app's own constants only). */
function claimTargets(token: string, self: string): ClaimTargets {
  return {
    token, self,
    curvePads: [CURVE, CURVE_V2, CURVE_V3, CURVE_V4].filter((c): c is NonNullable<typeof c> => !!c?.pad).map((c) => c.pad),
    lockers: [...STARKPAD_LOCKERS, ...(V8 ? [V8.locker] : [])],
    launchy: LAUNCHY_FACTORY,
    qubyt: QUBYT_LAUNCHERS,
  };
}

/** GET a site route as JSON; 429/503 retried a few times (reads send nothing). null when it doesn't answer. */
async function getJson<T>(path: string): Promise<T | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(withBase(path), { cache: "no-store", signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (r && (r.status === 429 || r.status === 503) && attempt < 3) { await wait(1_500 * (attempt + 1)); continue; }
    if (!r || !r.ok) return null;
    return (await r.json().catch(() => null)) as T | null;
  }
  return null;
}

/** One u256 view per wallet on `to` (one door call per 50 wallets through the multicall; per wallet when the aggregate
 *  fails). null = that wallet's read did not answer (unknown, never 0). */
async function viewPerWallet(to: string, entry: string, wallets: readonly string[]): Promise<(bigint | null)[]> {
  if (!wallets.length) return [];
  const { s, provider } = await sdk();
  const sel = s.hash.getSelectorFromName(entry);
  const parts = await Promise.all(chunkAsks(wallets, AGG_MAX_VIEWS).map(async (part) => {
    try {
      const r = await provider.callContract({ contractAddress: SN_MULTICALL, entrypoint: "aggregate", calldata: aggregateViewsCalldata(part.map((w) => ({ to, selector: sel, calldata: [w] }))) });
      return decodeAggregateRows(r.map(String), part.length).map((f) => u256Answer(f));
    } catch {
      return pool(part, 4, (w) => provider.callContract({ contractAddress: to, entrypoint: entry, calldata: [w] }).then((f) => u256Answer(f.map(String)), () => null));
    }
  }));
  return parts.flat();
}

export type ClaimCheck = { wallets: WalletClaims[]; strkUsd: number | null; readMs: number; sources: { holder: boolean; holderTokens: boolean; community: boolean; creator: boolean } };

/** "Check": every desk wallet's claimables for this token, by type, valued in STRK and USD where a price is known. */
export async function readClaims(p: { token: string; wallets: readonly string[]; curve: boolean }): Promise<ClaimCheck> {
  const t0 = Date.now();
  const token = snNormalize(p.token);
  const ws = p.wallets.map((w) => snNormalize(w));
  const out: WalletClaims[] = ws.map((address) => ({ address, items: [], unread: [] }));
  const { provider } = await sdk();
  const STRK_ASSET: ClaimAsset = { address: STRK.address, symbol: "STRK", decimals: 18 };
  // which reward streams this token has: a STARKPad v2/v7 launch (the rewards route), a v8 token (its class), a curve launch
  const [rw, cls, tokMeta] = await Promise.all([
    getJson<{ rewards?: { quote?: ClaimAsset } | null }>(`/api/starknet/rewards?token=${token}`),
    V8 ? provider.getClassHashAt(token).then(String, () => null) : Promise.resolve(null),
    Promise.all([decimalsOf(token).catch(() => 18), provider.callContract({ contractAddress: token, entrypoint: "symbol", calldata: [] }).then((f) => symbolText(f.map(String)), () => "")]),
  ]);
  const isV8 = !!(V8 && cls && same(cls, V8.tokenClass));
  const quote: ClaimAsset | null = rw?.rewards?.quote ? { address: snNormalize(rw.rewards.quote.address), symbol: rw.rewards.quote.symbol, decimals: rw.rewards.quote.decimals } : isV8 ? STRK_ASSET : null;
  const tokenAsset: ClaimAsset = { address: token, symbol: tokMeta[1] || "token", decimals: tokMeta[0] };
  // prices (USD per whole unit) for every asset a claim can pay, one request
  const px = await getJson<{ prices?: { t: string; p: number }[] }>(`/api/starknet/prices/stream?once=1&tokens=${[...new Set([STRK.address, token, ...(quote ? [quote.address] : [])].map((a) => "0x" + BigInt(a).toString(16)))].join(",")}`);
  const priceOf = (a: string): number | null => { const v = px?.prices?.find((x) => same(x.t, a))?.p; return typeof v === "number" && v > 0 ? v : null; };
  const strkUsd = priceOf(STRK.address);
  const add = (i: number, it: ClaimItem) => { if (it.raw > 0n) out[i].items.push(it); };
  const unread = (i: number, k: ClaimKind) => { if (!out[i].unread.includes(k)) out[i].unread.push(k); };

  // holder rewards (claim) and, on v8, the token stream (claim_tokens): one multicall read per 50 wallets each
  const holderJob = quote ? (async () => {
    const [due, dueT] = await Promise.all([viewPerWallet(token, "claimable", ws), isV8 ? viewPerWallet(token, "claimable_tokens", ws) : Promise.resolve([] as (bigint | null)[])]);
    due.forEach((d, i) => {
      if (d === null) return unread(i, "holder");
      const v = valueOf(d, quote, priceOf(quote.address), strkUsd, STRK.address);
      add(i, { kind: "holder", asset: quote, raw: d, usd: v.usd, strk: v.strk, calls: [holderClaimCall(token)] });
    });
    dueT.forEach((d, i) => {
      if (d === null) return unread(i, "holderTokens");
      const v = valueOf(d, tokenAsset, priceOf(token), strkUsd, STRK.address);
      add(i, { kind: "holderTokens", asset: tokenAsset, raw: d, usd: v.usd, strk: v.strk, calls: [holderTokensClaimCall(token)] });
    });
  })() : Promise.resolve();

  // community snapshots (curve launches): the epochs first (one read); each wallet's claims only when an epoch exists
  let community = false;
  const communityJob = p.curve ? (async () => {
    const info = await getJson<{ epochs?: { root: string }[]; pad?: string }>(`/api/starknet/curve?community=${token}`);
    if (!info?.epochs?.some((e) => { try { return BigInt(e.root) !== 0n; } catch { return false; } })) return;
    community = true;
    const cq: ClaimAsset = same(CURVE.quote, STRK.address) ? STRK_ASSET : { address: snNormalize(CURVE.quote), symbol: "quote", decimals: 18 };
    await pool(ws, 4, async (w, i) => {
      const j = await getJson<Parameters<typeof communityItems>[0]>(`/api/starknet/curve?community=${token}&holder=${w}`);
      if (!j) return unread(i, "community");
      for (const it of communityItems(j, w, cq, strkUsd, STRK.address)) add(i, it);
    });
  })() : Promise.resolve();

  // creator fees: who the launch's creator is (one read as the first wallet); a desk wallet that IS the creator (or the
  // first one, already read) gets its own dry-run amounts and claim call
  let creator = false;
  type CF = Parameters<typeof creatorItems>[0] & { creator?: string };
  const creatorJob = ws.length ? (async () => {
    const first = await getJson<{ fees?: CF | null }>(`/api/starknet/creator-fees?token=${token}&account=${ws[0]}`);
    const f0 = first?.fees;
    if (!f0) return;
    creator = true;
    for (const it of creatorItems(f0, strkUsd, STRK.address)) add(0, it);
    const others = ws.map((w, i) => ({ w, i })).filter(({ w, i }) => i > 0 && !!f0.creator && same(w, f0.creator));
    for (const { w, i } of others) {
      const r = await getJson<{ fees?: CF | null }>(`/api/starknet/creator-fees?token=${token}&account=${w}&fresh=1`);
      if (!r) { unread(i, "creator"); continue; }
      for (const it of creatorItems(r.fees, strkUsd, STRK.address)) add(i, it);
    }
  })() : Promise.resolve();

  await Promise.all([holderJob.catch(() => ws.forEach((_, i) => unread(i, "holder"))), communityJob.catch(() => ws.forEach((_, i) => unread(i, "community"))), creatorJob.catch(() => undefined)]);
  return { wallets: out, strkUsd, readMs: Date.now() - t0, sources: { holder: !!quote, holderTokens: isV8, community, creator } };
}

/**
 * "Claim all": reads every wallet's claimables fresh (readClaims), then each wallet with something claims it in its own
 * transaction, signed with its key here, after the claim guard (checkClaimCalls) passed. Gas: the dry run's limits are
 * fitted into the STRK the wallet holds, else it fails with the gas-short note the desk's top-up offers to fix. Zero
 * wallets are skipped and say so. With `collectTo` (the connected wallet only), each landed claim's received STRK, as
 * its receipt shows, is sent on to it in a second transaction per wallet (the wallet's own STRK stays for gas).
 */
export async function claimRewards(p: {
  token: string; wallets: BundleWallet[]; curve: boolean; collectTo?: string | null;
  onLeg?: (s: LegResult[]) => void; onCollectLeg?: (s: LegResult[]) => void; onTiming?: (t: RunTiming) => void; onCheck?: (c: ClaimCheck) => void;
}): Promise<{ claim: LegResult[]; collect: LegResult[] | null; check: ClaimCheck | null }> {
  const t0 = Date.now();
  const token = snNormalize(p.token);
  const states: LegResult[] = p.wallets.map((w) => ({ address: w.address, phase: "queued" }));
  const emit = () => p.onLeg?.(states.map((x) => ({ ...x })));
  const put = (i: number, s: Partial<LegResult>) => { states[i] = { ...states[i], ...s }; emit(); };
  emit();
  if (p.collectTo && !sweepDestinationOk(p.collectTo, currentStarknetConnection()?.address)) {
    p.wallets.forEach((_, i) => put(i, { phase: "failed", note: "claimed STRK goes only to your connected Starknet wallet: nothing was sent" }));
    return { claim: states, collect: null, check: null };
  }
  const lock = claimWallets(running, p.wallets.map((w) => w.address));
  const seen = new Set<string>();
  const live = p.wallets.map((w) => { const k = feltKey(w.address); const ok = lock.claimed.includes(k) && !seen.has(k); seen.add(k); return ok; });
  live.forEach((ok, i) => { if (!ok) put(i, { phase: "skipped", note: "already running for this wallet: nothing was sent" }); });
  let collect: LegResult[] | null = null;
  try {
    const check = await readClaims({ token, wallets: p.wallets.map((w) => w.address), curve: p.curve });
    p.onCheck?.(check);
    // A · per wallet: its claim calls, the guard, its nonce and account
    const pre = await balancesMany(p.wallets.map((w) => ({ token: STRK.address, owner: w.address })));
    const probes = await pool(p.wallets, PLAN_CONCURRENCY, async (w, i) => {
      if (!live[i]) return null;
      const wc = check.wallets[i];
      const skip = claimSkip(wc);
      if (skip) { put(i, { phase: "skipped", note: skip }); return null; }
      try {
        const calls = claimCallsOf(wc);
        const g = checkClaimCalls(calls, claimTargets(token, w.address));
        if (!g.ok) throw new Error(g.why);
        const { nonce, deployFee } = await nonceFor(w);
        const signed = { h: "" };
        const acct = await account(w, (h) => { signed.h = h; });
        const strkNow = deployFee === 0n && pre[i] !== null ? pre[i]! : await balanceOf(STRK.address, w.address);
        const js = calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
        return { i, w, acct, js, nonce, strkNow, signed };
      } catch (e) {
        put(i, { phase: "failed", note: plainLegError(e) });
        return null;
      }
    });
    const okP = probes.filter((x): x is NonNullable<typeof x> => !!x);
    // B · every claim's dry run, one door call per 25 wallets; limits fitted into what each wallet holds
    const items = okP.map((x) => ({ w: x.w, acct: x.acct, js: x.js, nonce: x.nonce }));
    const ests = await estimateMany(items);
    const plannedAt = Date.now();
    // C · send SEND_LANES at a time; each receipt in its own lane; "done" only from a success receipt
    const receipts = limiter(RECEIPT_LANES), settling: Promise<void>[] = [], watch = createTxWatch();
    // the least STRK each wallet holds once its claim landed (before + received - the claim's most possible fee): the
    // collect step reads balances back until the node shows at least that
    const floorAfter = new Map<string, bigint>();
    const sendAt = Date.now();
    await pool(okP, SEND_LANES, async (x, j) => {
      try {
        const est = ests[j];
        if (!est || est instanceof Error) throw est ?? new Error("dry run failed");
        const resourceBounds = fitBounds(est.resourceBounds as unknown as Parameters<typeof fitBounds>[0], x.strkNow) as unknown as typeof est.resourceBounds | null;
        if (!resourceBounds) throw new Error(gasShortNote(maxFeeOf(est.resourceBounds as unknown as Parameters<typeof maxFeeOf>[0]), x.strkNow).replace("this trade", "this claim"));
        const feeMax = maxFeeOf(resourceBounds as unknown as Parameters<typeof maxFeeOf>[0]);
        const nonce = items[j].nonce;
        let hash = "", lost = false;
        for (let attempt = 0; ; attempt++) {
          x.signed.h = "";
          try {
            hash = (await x.acct.execute(x.js, { tip: 0n, nonce, resourceBounds })).transaction_hash;
            break;
          } catch (e) {
            if (isSendUnknown(e) && x.signed.h) { hash = "0x" + BigInt(x.signed.h).toString(16); lost = true; break; }
            if (refusedAtDoor(e) && attempt < 4) { await wait(1_500 * (attempt + 1)); continue; }
            throw e;
          }
        }
        put(x.i, { phase: "sent", hash, plan: { quote: 0n, fee: 0n, tokens: 0n, nonce }, ...(lost ? { note: "sent; the relay's answer was lost: checking it by its hash" } : {}) });
        settling.push(receipts(async () => {
          // what reached the wallet in STRK in this transaction (its receipt), the amount "Collect" sends on
          const l = await landed(hash, { token: STRK.address, owner: x.w.address }, LEG_WAIT_MS, watch);
          if (l.unknown) { nonces.delete(feltKey(x.w.address)); put(x.i, { phase: "sent", note: l.note }); return; }
          if (l.ok || l.included) nextNonce(nonces, x.w.address, nonce);
          if (l.ok && l.received !== undefined) floorAfter.set(feltKey(x.w.address), x.strkNow + l.received > feeMax ? x.strkNow + l.received - feeMax : 0n);
          put(x.i, l.ok ? { phase: "done", ...(l.received !== undefined ? { moved: { native: l.received, tokens: {} } } : {}) } : { phase: "failed", note: l.note });
        }).catch((e) => put(x.i, { phase: "sent", note: `status unknown: ${plainLegError(e)}` })));
      } catch (e) {
        put(x.i, { phase: "failed", note: plainLegError(e, true) });
      }
    });
    const sentAt = Date.now();
    await Promise.all(settling);
    if (okP.length) p.onTiming?.({ plannedMs: plannedAt - t0, sentMs: sentAt - sendAt, confirmedMs: Date.now() - sendAt });

    // D · optional: each landed claim's received STRK on to the connected wallet (transfers only, only to it)
    if (p.collectTo) {
      const legs = collectClaimedLegs(states.map((s) => ({ address: s.address, phase: s.phase, received: s.moved?.native })));
      collect = await sendTransfersOwn({ to: snNormalize(p.collectTo), legs: legs.map((l) => ({ w: p.wallets.find((w) => same(w.address, l.address))!, amount: l.amount, min: floorAfter.get(feltKey(l.address)) ?? null })).filter((l) => !!l.w), onLeg: p.onCollectLeg });
    }
    return { claim: states, collect, check };
  } finally {
    releaseWallets(running, lock.claimed);
  }
}

/** Exactly `amount` STRK from each wallet to `to` (the connected wallet), each wallet its own transaction, its gas paid
 *  from the STRK it keeps. Checked (transfers only, only to `to`), dry-run, fitted, sent SEND_LANES at a time. */
async function sendTransfersOwn(p: { to: string; legs: { w: BundleWallet; amount: bigint; min: bigint | null }[]; onLeg?: (s: LegResult[]) => void }): Promise<LegResult[]> {
  const states: LegResult[] = p.legs.map((l) => ({ address: l.w.address, phase: "queued" }));
  const emit = () => p.onLeg?.(states.map((x) => ({ ...x })));
  const put = (i: number, s: Partial<LegResult>) => { states[i] = { ...states[i], ...s }; emit(); };
  emit();
  if (!p.legs.length) return states;
  // a node may answer a block behind the claim's receipt: read back until each wallet shows its post-claim floor
  await readBackAsset(STRK.address, p.legs.map((l) => ({ address: l.w.address, min: l.min })));
  const pre = await balancesMany(p.legs.map((l) => ({ token: STRK.address, owner: l.w.address })));
  const probes = await pool(p.legs, PLAN_CONCURRENCY, async (l, i) => {
    try {
      if (pre[i] === null) throw new Error("couldn't read this wallet's STRK: nothing was sent");
      if (pre[i]! < l.amount) throw new Error("the claimed STRK isn't in this wallet's balance yet: nothing was sent. Collect it later");
      const calls = [transfer(STRK.address, p.to, l.amount)];
      const g = checkOwnTransfers({ self: l.w.address, calls, own: [p.to] });
      if (!g.ok) throw new Error(g.why);
      const { nonce } = await nonceFor(l.w);
      const signed = { h: "" };
      const acct = await account(l.w, (h) => { signed.h = h; });
      return { i, l, acct, nonce, signed, js: calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })) };
    } catch (e) { put(i, { phase: "failed", note: plainLegError(e) }); return null; }
  });
  const okP = probes.filter((x): x is NonNullable<typeof x> => !!x);
  const items = okP.map((x) => ({ w: x.l.w, acct: x.acct, js: x.js, nonce: x.nonce }));
  const ests = await estimateMany(items);
  const receipts = limiter(RECEIPT_LANES), settling: Promise<void>[] = [], watch = createTxWatch();
  await pool(okP, SEND_LANES, async (x, j) => {
    try {
      const est = ests[j];
      if (!est || est instanceof Error) throw est ?? new Error("dry run failed");
      // the transfer leaves the claimed STRK's own gas out of the wallet's OTHER STRK: what it held before minus this amount
      const have = pre[x.i]! - x.l.amount;
      const resourceBounds = fitBounds(est.resourceBounds as unknown as Parameters<typeof fitBounds>[0], have > 0n ? have : 0n) as unknown as typeof est.resourceBounds | null;
      if (!resourceBounds) throw new Error(gasShortNote(maxFeeOf(est.resourceBounds as unknown as Parameters<typeof maxFeeOf>[0]), have > 0n ? have : 0n).replace("this trade", "this collect"));
      const nonce = items[j].nonce;
      x.signed.h = "";
      const hash = await x.acct.execute(x.js, { tip: 0n, nonce, resourceBounds })
        .then((r) => r.transaction_hash, (e) => { if (isSendUnknown(e) && x.signed.h) return "0x" + BigInt(x.signed.h).toString(16); throw e; });
      put(x.i, { phase: "sent", hash, plan: { quote: 0n, fee: 0n, tokens: 0n, nonce } });
      settling.push(receipts(async () => {
        const l = await landed(hash, undefined, LEG_WAIT_MS, watch);
        if (l.unknown) { nonces.delete(feltKey(x.l.w.address)); put(x.i, { phase: "sent", note: l.note }); return; }
        if (l.ok || l.included) nextNonce(nonces, x.l.w.address, nonce);
        put(x.i, l.ok ? { phase: "done", block: l.block, moved: { native: x.l.amount, tokens: {} } } : { phase: "failed", note: l.note });
      }).catch((e) => put(x.i, { phase: "sent", note: `status unknown: ${plainLegError(e)}` })));
    } catch (e) { put(x.i, { phase: "failed", note: plainLegError(e, true) }); }
  });
  await Promise.all(settling);
  return states;
}
