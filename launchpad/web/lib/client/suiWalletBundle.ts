"use client";
// Sui wallet bundle: the money path of the /bundle?chain=sui desk (pure half: lib/sui/walletBundle.ts).
//
//  - unlock: the connected wallet signs SUI_BUNDLE_DERIVE_MESSAGE once (cached per account in memory,
//    never stored); the signature is verified for that account, then hashed into the seed.
//  - fund+buy: ONE PTB the connected wallet signs: the bulk-buy legs (lib/move buildBulkBuyTx, tokens
//    to each burner) PLUS one SplitCoins(gas, [gas x N]) + a transfer per burner, so every burner can
//    sell later. "Fund only" is the SplitCoins + transfers alone.
//  - sells / sweeps: each burner signs its own tx with its in-tab Ed25519 key, all broadcast in
//    parallel (bounded), each reported on its own.
import { Transaction, coinWithBalance, type TransactionObjectArgument } from "@mysten/sui/transactions";
import { verifyPersonalMessageSignature } from "@mysten/sui/verify";
import type { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import {
  SUI_COIN_TYPE, buildBulkBuyTx, buildSellTx, executeSuiTx, listCoinObjects, prepareSuiTx, quoteBulkBuy,
  suiAddressBalance, suiBulkLegs, suiBundleAppFee, suiGraphql, suiId, suiTradeContext,
  type SuiBulkQuote, type SuiExecuted, type SuiLaunchpadConfig, type SuiPreparedTx, type SuiTradeContext,
} from "@/lib/move/suiLaunchpad";
import { SUI_BUNDLE_DERIVE_MESSAGE, SUI_BURNER_GAS, SUI_PARALLEL, mapPool, suiBundleSeed } from "@/lib/sui/walletBundle";

export * from "@/lib/sui/walletBundle";

// ─── unlock ──────────────────────────────────────────────────────────────────────────────────────

let seedCache: { owner: string; seed: Uint8Array } | null = null;

/** The seed for `owner`: signed once per session (memory only), verified for that account. */
export async function getSuiBundleSeed(owner: string, sign: (message: Uint8Array) => Promise<{ signature: string }>): Promise<Uint8Array> {
  const who = suiId(owner);
  if (!who) throw new Error("Connect a Sui wallet first.");
  if (seedCache?.owner === who) return seedCache.seed;
  const message = new TextEncoder().encode(SUI_BUNDLE_DERIVE_MESSAGE);
  const { signature } = await sign(message);
  const seed = suiBundleSeed(signature); // refuses zkLogin / passkey / multisig first
  try {
    await verifyPersonalMessageSignature(message, signature, { address: who });
  } catch {
    throw new Error("That signature is not from the connected account. Nothing was derived.");
  }
  seedCache = { owner: who, seed };
  return seed;
}
export const cachedSuiBundleSeed = (owner: string | null | undefined) => (owner && seedCache?.owner === suiId(owner) ? seedCache.seed : null);
export const clearSuiBundleSeed = () => { seedCache = null; };

// ─── balances (one GraphQL request per 25 wallets) ───────────────────────────────────────────────

export interface BurnerBalance { sui: bigint; tokens: bigint }

/** Spendable balances (coin objects + address balance) of every burner, batched by alias. */
export async function readBurnerBalances(lp: SuiLaunchpadConfig, addresses: string[], coinType: string): Promise<Map<string, BurnerBalance>> {
  const out = new Map<string, BurnerBalance>();
  const chunks: string[][] = [];
  for (let i = 0; i < addresses.length; i += 25) chunks.push(addresses.slice(i, i + 25));
  await Promise.all(chunks.map(async (chunk) => {
    const fields = chunk.map((a, i) => `a${i}:address(address:"${suiId(a)}"){s:balance(coinType:"${SUI_COIN_TYPE}"){coinBalance addressBalance} t:balance(coinType:$ct){coinBalance addressBalance}}`).join(" ");
    type B = { coinBalance: string | null; addressBalance?: string | null } | null;
    const spendable = (b: B) => BigInt(b?.coinBalance ?? "0") + BigInt(b?.addressBalance ?? "0");
    const data = await suiGraphql<Record<string, { s: B; t: B } | null>>(lp, `query($ct:String!){${fields}}`, { ct: coinType });
    chunk.forEach((a, i) => {
      const r = data[`a${i}`];
      out.set(suiId(a)!, { sui: spendable(r?.s ?? null), tokens: spendable(r?.t ?? null) });
    });
  }));
  return out;
}

// ─── fund + buy: ONE PTB from the connected wallet ───────────────────────────────────────────────

/** Appends SplitCoins(gas, amounts) + one TransferObjects per recipient. */
function addFunding(tx: Transaction, recipients: string[], amounts: bigint[]) {
  for (let s = 0; s < recipients.length; s += 500) {
    const part = recipients.slice(s, s + 500);
    const coins = tx.splitCoins(tx.gas, part.map((_, j) => tx.pure.u64(amounts[s + j])));
    part.forEach((to, j) => tx.transferObjects([coins[j]], tx.pure.address(to)));
  }
}

export function buildFundOnlyTx(sender: string, recipients: string[], amounts: bigint[]): Transaction {
  if (!recipients.length || recipients.length !== amounts.length) throw new Error("Nothing to fund.");
  if (amounts.some((a) => a <= 0n)) throw new Error("Every wallet needs an amount above 0.");
  const tx = new Transaction();
  tx.setSender(suiId(sender)!);
  addFunding(tx, recipients.map((r) => suiId(r)!), amounts);
  return tx;
}

export interface FundBuyPrepared {
  prepared: SuiPreparedTx;
  quote: SuiBulkQuote;
  ctx: SuiTradeContext;
  spend: bigint;
  commands: number;
  bytes: number;
  ms: number;
}

/** Re-quote the bulk buy at the live state, build legs + gas funding in one PTB, dry-run it. */
export async function prepareFundBuy(lp: SuiLaunchpadConfig, p: { market: string; coinType: string; sender: string; burners: string[]; payments: bigint[]; gasEach?: bigint; slippageBps: number; fetchImpl?: typeof fetch }): Promise<FundBuyPrepared> {
  const t0 = performance.now();
  const gasEach = p.gasEach ?? SUI_BURNER_GAS;
  const ctx = await suiTradeContext(lp, p.market, p.coinType, p.fetchImpl);
  const legsIn = p.burners.map((recipient, i) => ({ recipient, payment: p.payments[i] }));
  const quote = await quoteBulkBuy(lp, ctx, p.sender, legsIn, p.fetchImpl);
  if (quote.terms && !quote.terms.allowed) throw new Error("This market's allowlist does not admit your wallet yet.");
  const legs = suiBulkLegs(quote, p.slippageBps);
  const tx = buildBulkBuyTx(lp, {
    coinType: ctx.market.coinType, sender: p.sender,
    market: { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion },
    legs,
    burnRemainder: quote.graduates || ctx.market.burnPending > 0n ? ctx.currency : null,
    appFeeTo: quote.appFeeBps ? null : ctx.market.treasury,
    appFeeBps: quote.appFeeBps ?? 0,
  });
  if (gasEach > 0n) addFunding(tx, p.burners.map((b) => suiId(b)!), p.burners.map(() => gasEach));
  const spend = quote.totalPayment + (quote.appFeeBps ? 0n : suiBundleAppFee(legs)) + gasEach * BigInt(p.burners.length);
  const prepared = await prepareSuiTx(lp, tx, { sender: p.sender, spend, legs: legs.length, fetchImpl: p.fetchImpl });
  return { prepared, quote, ctx, spend, commands: tx.getData().commands.length, bytes: prepared.bytes.length, ms: Math.round(performance.now() - t0) };
}

export async function prepareFundOnly(lp: SuiLaunchpadConfig, sender: string, recipients: string[], amounts: bigint[], fetchImpl?: typeof fetch): Promise<{ prepared: SuiPreparedTx; spend: bigint }> {
  const tx = buildFundOnlyTx(sender, recipients, amounts);
  const spend = amounts.reduce((a, b) => a + b, 0n);
  return { prepared: await prepareSuiTx(lp, tx, { sender, spend, fetchImpl }), spend };
}

// ─── burner transactions: signed in the tab, broadcast in parallel ──────────────────────────────

async function signAndSend(lp: SuiLaunchpadConfig, kp: Ed25519Keypair, prepared: SuiPreparedTx, onExecuted?: (d: SuiExecuted) => void): Promise<SuiExecuted> {
  const signed = await kp.signTransaction(prepared.bytes);
  return executeSuiTx(lp, signed.bytes, signed.signature, undefined, 15_000, onExecuted);
}

/** A burner's sell of `amount`, built from its coins (or address balance) and dry-run (ready to sign). */
export async function prepareBurnerSell(lp: SuiLaunchpadConfig, ctx: SuiTradeContext, owner: string, amount: bigint, minSuiOut: bigint, appFeeBps = 0): Promise<SuiPreparedTx> {
  const tx = await buildSellTx(lp, {
    coinType: ctx.market.coinType, sender: owner, amount, minSuiOut, appFeeBps,
    market: { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion },
  });
  return prepareSuiTx(lp, tx, { sender: owner, spend: 0n });
}

/** A burner's sweep: its tokens (optional) and ALL its SUI (the gas coin itself, or an address balance
 *  less the gas reserve) to `to`. */
export async function prepareBurnerSweep(lp: SuiLaunchpadConfig, owner: string, to: string, coinType: string, withTokens: boolean): Promise<SuiPreparedTx> {
  const tx = new Transaction();
  tx.setSender(suiId(owner)!);
  const dest = tx.pure.address(suiId(to)!);
  if (withTokens) {
    const [coins, held] = await Promise.all([listCoinObjects(lp, owner, coinType), suiAddressBalance(lp, owner, coinType)]);
    const objs: TransactionObjectArgument[] = coins.slice(0, 200).map((c) => tx.objectRef(c));
    // Tokens held as an address balance leave as one coin drawn by the SDK at build time.
    if (held > 0n) objs.push(tx.add(coinWithBalance({ type: coinType, balance: held })));
    if (objs.length) tx.transferObjects(objs, dest);
  }
  const [suiCoins, suiHeld] = await Promise.all([listCoinObjects(lp, owner, SUI_COIN_TYPE, undefined, { enough: 1n }), suiAddressBalance(lp, owner, SUI_COIN_TYPE)]);
  if (suiCoins.length) tx.transferObjects([tx.gas], dest); // the whole gas coin (an address balance, if any, stays)
  // SUI only as an address balance: the gas coin cannot be moved, so send it all but the gas reserve.
  else if (suiHeld > SUI_SWEEP_GAS_RESERVE) tx.transferObjects([tx.add(coinWithBalance({ balance: suiHeld - SUI_SWEEP_GAS_RESERVE, useGasCoin: false }))], dest);
  return prepareSuiTx(lp, tx, { sender: owner, spend: 0n });
}

/** Left behind by a sweep of SUI held as an address balance (it pays that sweep's gas). */
const SUI_SWEEP_GAS_RESERVE = 5_000_000n;

export interface BurnerJob { address: string; keypair: Ed25519Keypair; prepare: () => Promise<SuiPreparedTx>; prepared?: SuiPreparedTx | null }
export type BurnerOutcome = { address: string; ok: true; digest: string } | { address: string; ok: false; error: unknown };

/** Every job prepared (unless already) and sent from its own key, at most SUI_PARALLEL at a time. */
export async function runBurnerJobs(lp: SuiLaunchpadConfig, jobs: BurnerJob[], hooks: { onState?: (address: string, state: "sending" | "done" | "failed", info?: string) => void; onExecuted?: (job: BurnerJob, d: SuiExecuted) => void } = {}): Promise<BurnerOutcome[]> {
  const res = await mapPool(jobs, SUI_PARALLEL, async (job) => {
    hooks.onState?.(job.address, "sending");
    const prepared = job.prepared ?? (await job.prepare());
    const d = await signAndSend(lp, job.keypair, prepared, (x) => hooks.onExecuted?.(job, x));
    hooks.onState?.(job.address, "done", d.digest);
    return d.digest;
  });
  return res.map((r, i) => {
    if (r.status === "fulfilled") return { address: jobs[i].address, ok: true as const, digest: r.value };
    hooks.onState?.(jobs[i].address, "failed", String((r.reason as Error)?.message ?? r.reason));
    return { address: jobs[i].address, ok: false as const, error: r.reason };
  });
}

/** Prepare many burner txs in parallel (the hover pre-simulation); failures come back as null. */
export async function prepareMany(jobs: BurnerJob[]): Promise<(SuiPreparedTx | null)[]> {
  const res = await mapPool(jobs, SUI_PARALLEL, (j) => j.prepare());
  return res.map((r) => (r.status === "fulfilled" ? r.value : null));
}
