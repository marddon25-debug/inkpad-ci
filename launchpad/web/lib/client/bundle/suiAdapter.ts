"use client";
// Sui BundleAdapter (lib/bundle/adapter.ts) on the UniPad Sui launchpad (lib/chains.ts "sui"), over the existing Sui
// clients (lib/move/suiLaunchpad.ts, lib/client/suiWalletBundle.ts). The token is the MARKET object id.
//   - every wallet signs its OWN PTB with its in-tab Ed25519 key: all legs are built and simulated first, then sent
//     together (16 at a time); a leg's trade and its fee transfers (platform + referrer) are in that SAME PTB
//   - buys: fee = feeBps of the amount, taken out of it (the trade pays amount - fee); sells: fee = feeBps of the
//     quoted proceeds at the worst landing order, split off the proceeds coin inside the PTB
//   - fee recipient: NEXT_PUBLIC_SUI_FEE_RECIPIENT, else the market's own on-chain treasury (where the Sui bundle desk
//     already sends its fee); neither = fee-bearing actions refused
//   - fund: ONE PTB from the connected wallet (bindSuiOwnerWallet): a coin per wallet + the 0.5% fee transfers
import { Transaction, coinWithBalance } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import type { BundleAdapter, BundleWallet, WalletBalances } from "@/lib/bundle/adapter";
import { SUI_WALLET_GAS, buyLegSplit, legTracker, moveFeeLegs, sellLegFee, suiNormalize, suiSpec, worstOrderMins, type FeeLeg } from "@/lib/bundle/specs/sui";
import { BUNDLE_FUND_FEE_BPS, feeAt } from "@/lib/bundleFund";
import { getChain } from "@/lib/chains";
import {
  SHARED_MUTABILITY, SUI_CALLS, buildBuyTx, executeSuiTx, explainSuiError, localQuoteBuy, localQuoteSell, prepareSuiTx,
  suiId, suiLaunchpadConfig, suiLaunchpadState, suiMarket, suiMarkets, suiTradeContext, tradePackage,
  type SuiCurveState, type SuiLaunchpadConfig, type SuiPreparedTx, type SuiTradeContext,
} from "@/lib/move/suiLaunchpad";
import { SUI_PARALLEL, deriveSuiBundleSecret, mapPool, prepareBurnerSweep, readBurnerBalances } from "@/lib/client/suiWalletBundle";

const lpOf = (): SuiLaunchpadConfig => {
  const lp = suiLaunchpadConfig(getChain("sui").move);
  if (!lp) throw new Error("The UniPad Sui launchpad is not configured.");
  return lp;
};
const ENV_RECIPIENT = (process.env.NEXT_PUBLIC_SUI_FEE_RECIPIENT ?? "").trim();
const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

/** Where the bundle fee goes on Sui: the configured fee wallet, else the market's on-chain treasury. */
export function suiFeeRecipient(ctx: Pick<SuiTradeContext, "market"> | null): string | null {
  for (const c of [ENV_RECIPIENT, ctx?.market.treasury ?? ""]) { const id = c ? suiId(c) : null; if (id && !/^0x0+$/.test(id)) return id; }
  return null;
}
const NO_RECIPIENT = "No Sui fee wallet is configured and this market has no treasury, so fee-bearing bundle actions are off on Sui.";

// ── the connected wallet (fund) ────────────────────────────────────────────────────────────────────────────────────
/** Signs and executes a PTB with the CONNECTED Sui wallet (dapp-kit signAndExecuteTransaction). The page binds it. */
export type SuiOwnerSend = (tx: Transaction) => Promise<{ digest: string }>;
let ownerSend: SuiOwnerSend | null = null;
export function bindSuiOwnerWallet(send: SuiOwnerSend | null): void { ownerSend = send; }

// ── market cache (token = market id; the coin type is needed for balances and sweeps) ─────────────────────────────
const markets = new Map<string, { coinType: string; symbol: string }>();
async function marketOf(lp: SuiLaunchpadConfig, token: string) {
  const id = suiNormalize(token);
  const hit = markets.get(id);
  if (hit) return { id, ...hit };
  const v = await suiMarket(lp, id);
  const m = { coinType: v.coinType, symbol: v.symbol };
  markets.set(id, m);
  return { id, ...m };
}

const kp = (w: BundleWallet) => Ed25519Keypair.fromSecretKey(hexToBytes(w.secret as Hex));
const ref = (ctx: SuiTradeContext) => ({ objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion });

/** Buys: the curve after a buy of `trade` MIST. Sells: after a sell of `amount` tokens (compute_sell). */
function afterBuy(s: SuiCurveState, feeBps: bigint, trade: bigint): SuiCurveState {
  const q = localQuoteBuy(s, feeBps, trade);
  return { ...s, vN: s.vN + q.suiIn, vT: s.vT - q.tokensOut, realN: s.realN + q.suiIn, realT: s.realT - q.tokensOut };
}
function afterSell(s: SuiCurveState, amount: bigint): SuiCurveState {
  const newT = s.vT + amount;
  const newN = (s.vN * s.vT + newT - 1n) / newT;
  return { ...s, vN: newN, vT: newT, realN: s.realN - (s.vN - newN) };
}
const safe = (f: () => bigint) => { try { return f(); } catch { return 0n; } };

/** Appends the fee transfers, split from `from` (the gas coin on buys / funding, the proceeds on sells). */
function addFees(tx: Transaction, from: Parameters<Transaction["splitCoins"]>[0], legs: FeeLeg[]) {
  if (!legs.length) return;
  const parts = tx.splitCoins(from, legs.map((l) => tx.pure.u64(l.amount)));
  legs.forEach((l, i) => tx.transferObjects([parts[i]], tx.pure.address(l.to)));
}

/** A sell whose proceeds pay the fee in the same PTB, the rest to the seller. */
function buildSellWithFee(lp: SuiLaunchpadConfig, ctx: SuiTradeContext, sender: string, amount: bigint, minOut: bigint, fees: FeeLeg[]): Transaction {
  const tx = new Transaction();
  tx.setSender(sender);
  const market = tx.sharedObjectRef({ ...ref(ctx), mutable: SHARED_MUTABILITY.market });
  const tokens = tx.add(coinWithBalance({ type: ctx.market.coinType, balance: amount }));
  const [proceeds] = SUI_CALLS.sell(tx, tradePackage(lp), ctx.market.coinType, market, tokens, minOut);
  addFees(tx, proceeds, fees);
  tx.transferObjects([proceeds], tx.pure.address(sender));
  return tx;
}

/** Prepare (simulate) every job, then send every prepared one together; each wallet ends named. */
async function prepareThenSend(lp: SuiLaunchpadConfig, jobs: { i: number; wallet: BundleWallet; prepare: () => Promise<SuiPreparedTx>; done: string }[], t: ReturnType<typeof legTracker>) {
  const prepared = await mapPool(jobs, SUI_PARALLEL, async (j) => j.prepare());
  const ready = jobs.map((j, k) => {
    const r = prepared[k];
    if (r.status === "rejected") { t.set(j.i, { phase: "failed", note: explainSuiError(r.reason) }); return null; }
    return { j, p: r.value };
  }).filter((x): x is NonNullable<typeof x> => !!x);
  await mapPool(ready, SUI_PARALLEL, async ({ j, p }) => {
    const key = kp(j.wallet);
    const signed = await key.signTransaction(p.bytes);
    const digest = await Transaction.from(p.bytes).getDigest();
    t.set(j.i, { phase: "sent", hash: digest });
    try {
      const d = await executeSuiTx(lp, signed.bytes, signed.signature, undefined, 15_000);
      t.set(j.i, { phase: "done", hash: d.digest, note: j.done });
    } catch (e) {
      t.set(j.i, { phase: "failed", hash: digest, note: explainSuiError(e) });
    }
  });
}

export const suiAdapter: BundleAdapter = {
  ...suiSpec,

  async deriveWallets(seed, token, from, to) {
    const raw = hexToBytes(seed);
    const s32 = raw.length === 32 ? raw : sha256(raw, "bytes");
    const market = suiNormalize(token);
    if (/::/.test(market)) throw new Error("Derive Sui bundle wallets from the market id (resolve the coin type first).");
    const out: BundleWallet[] = [];
    for (let i = from; i < to; i++) {
      const secret = deriveSuiBundleSecret(s32, market, i);
      out.push({ address: Ed25519Keypair.fromSecretKey(secret).toSuiAddress(), secret: bytesToHex(secret) });
      if ((i - from) % 12 === 11) await yieldToUi();
    }
    return out;
  },

  async resolveToken(input) {
    try {
      const lp = lpOf();
      const id = suiNormalize(input);
      if (/::/.test(id)) {
        const all = await suiMarkets(lp, undefined, { tradePages: 0 });
        const want = id.toLowerCase();
        const m = all.find((x) => suiNormalize(x.coinType).toLowerCase() === want);
        if (!m) return { error: "No UniPad Sui market trades that coin type." };
        markets.set(suiNormalize(m.market), { coinType: m.coinType, symbol: m.symbol });
        return { token: suiNormalize(m.market), symbol: m.symbol, decimals: lp.decimals, note: "coin type → its market" };
      }
      const m = await marketOf(lp, id);
      return { token: m.id, symbol: m.symbol, decimals: lp.decimals };
    } catch (e) {
      return { error: explainSuiError(e) };
    }
  },

  async readBalances(token, wallets): Promise<WalletBalances[]> {
    const lp = lpOf();
    let coinType: string;
    try { coinType = (await marketOf(lp, token)).coinType; } catch { return wallets.map((address) => ({ address, native: 0n, quote: 0n, tokens: 0n, ok: false })); }
    const out: WalletBalances[] = [];
    for (let i = 0; i < wallets.length; i += 25) {
      const chunk = wallets.slice(i, i + 25);
      const m = await readBurnerBalances(lp, chunk, coinType).catch(() => null);
      for (const a of chunk) {
        const b = m?.get(suiId(a)!);
        out.push(b ? { address: a, native: b.sui, quote: b.sui, tokens: b.tokens, ok: true } : { address: a, native: 0n, quote: 0n, tokens: 0n, ok: false });
      }
    }
    return out;
  },

  async trade(p) {
    const lp = lpOf();
    const t = legTracker(p.legs.map((l) => l.wallet.address), p.onLeg);
    const { id } = await marketOf(lp, p.token);
    const { coinType } = markets.get(id)!;
    const ctx = await suiTradeContext(lp, id, coinType);
    const recipient = suiFeeRecipient(ctx);
    if (p.feeBps > 0 && !recipient) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: NO_RECIPIENT })); return t.snapshot(); }
    const slip = p.slipBps ?? 300;
    const fb = ctx.market.feeBps;
    const exclude = p.legs.map((l) => l.wallet.address);
    const live = p.legs.map((l, i) => ({ ...l, i })).filter((l) => l.amount > 0n);
    p.legs.forEach((l, i) => { if (l.amount <= 0n) t.set(i, { phase: "skipped", note: "amount is 0" }); });
    const jobs: Parameters<typeof prepareThenSend>[1] = [];
    if (p.side === "buy") {
      const splits = live.map((l) => buyLegSplit(l.amount, p.feeBps));
      const q = worstOrderMins<SuiCurveState>(ctx.market, splits.map((s) => s.trade), slip, (s, a) => safe(() => localQuoteBuy(s, fb, a).tokensOut), (s, a) => { try { return afterBuy(s, fb, a); } catch { return s; } });
      live.forEach((l, k) => {
        const { fee, trade } = splits[k];
        const min = q.min[k];
        if (min <= 0n) { t.set(l.i, { phase: "failed", note: "too small to trade at this slippage, or the curve sells out first" }); return; }
        const fees = moveFeeLegs(fee, recipient ?? "0x0", p.referrer, exclude);
        jobs.push({ i: l.i, wallet: l.wallet, done: `bought, fee ${fee} MIST`, prepare: async () => {
          const tx = buildBuyTx(lp, { coinType, sender: l.wallet.address, market: ref(ctx), payment: trade, minTokensOut: min, maxSuiIn: trade, appFeeBps: 0 });
          addFees(tx, tx.gas, fees);
          return prepareSuiTx(lp, tx, { sender: l.wallet.address, spend: l.amount });
        } });
      });
    } else {
      const q = worstOrderMins<SuiCurveState>(ctx.market, live.map((l) => l.amount), slip, (s, a) => safe(() => localQuoteSell(s, fb, a).suiOut), afterSell);
      live.forEach((l, k) => {
        const min = q.min[k];
        if (min <= 0n) { t.set(l.i, { phase: "failed", note: "too small to sell at this slippage" }); return; }
        const fee = sellLegFee(q.worst[k], p.feeBps);
        const fees = moveFeeLegs(fee > min ? min : fee, recipient ?? "0x0", p.referrer, exclude);
        jobs.push({ i: l.i, wallet: l.wallet, done: `sold, fee ${fee} MIST`, prepare: () => prepareSuiTx(lp, buildSellWithFee(lp, ctx, l.wallet.address, l.amount, min, fees), { sender: l.wallet.address, spend: 0n }) });
      });
    }
    await prepareThenSend(lp, jobs, t);
    return t.snapshot();
  },

  async fund(p) {
    const lp = lpOf();
    const t = legTracker(p.legs.map((l) => l.wallet.address), p.onLeg);
    if (!ownerSend) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: "Connect a Sui wallet to fund (the page binds it)." })); return t.snapshot(); }
    const recipient = suiFeeRecipient(null) ?? (await suiLaunchpadState(lp).then((x) => suiId(x.treasury), () => null));
    if (!recipient) { p.legs.forEach((_, i) => t.set(i, { phase: "skipped", note: NO_RECIPIENT })); return t.snapshot(); }
    const credit = p.legs.map((l) => (l.amount > 0n ? l.amount + SUI_WALLET_GAS : 0n));
    const live = p.legs.map((l, i) => ({ l, i, c: credit[i] })).filter((x) => x.c > 0n);
    p.legs.forEach((l, i) => { if (credit[i] <= 0n) t.set(i, { phase: "skipped", note: "amount is 0" }); });
    if (!live.length) return t.snapshot();
    const fee = feeAt(live.reduce((a, x) => a + x.c, 0n), BUNDLE_FUND_FEE_BPS);
    const fees = moveFeeLegs(fee, recipient, p.referrer, [p.owner, ...p.legs.map((l) => l.wallet.address)]);
    const owner = suiId(p.owner);
    if (!owner) throw new Error("Connect a Sui wallet first.");
    const tx = new Transaction();
    tx.setSender(owner);
    const coins = tx.splitCoins(tx.gas, live.map((x) => tx.pure.u64(x.c)));
    live.forEach((x, k) => tx.transferObjects([coins[k]], tx.pure.address(suiId(x.l.wallet.address)!)));
    addFees(tx, tx.gas, fees);
    const spend = live.reduce((a, x) => a + x.c, 0n) + fee;
    try {
      const prepared = await prepareSuiTx(lp, tx, { sender: owner, spend });
      live.forEach((x) => t.set(x.i, { phase: "sent" }));
      const { digest } = await ownerSend(Transaction.from(prepared.bytes));
      live.forEach((x) => t.set(x.i, { phase: "done", hash: digest, note: `funded ${x.c} MIST (gas included) in one transaction from your wallet; fee ${fee} MIST` }));
    } catch (e) {
      live.forEach((x) => t.set(x.i, { phase: "failed", note: explainSuiError(e) }));
    }
    return t.snapshot();
  },

  async sweep(p) {
    const lp = lpOf();
    const t = legTracker(p.wallets.map((w) => w.address), p.onLeg);
    const { coinType } = await marketOf(lp, p.token);
    const to = suiId(p.to);
    if (!to) throw new Error("Sweep destination is not a Sui address.");
    await prepareThenSend(lp, p.wallets.map((w, i) => ({ i, wallet: w, done: "swept tokens and SUI", prepare: () => prepareBurnerSweep(lp, w.address, to, coinType, true) })), t);
    return t.snapshot();
  },
};

