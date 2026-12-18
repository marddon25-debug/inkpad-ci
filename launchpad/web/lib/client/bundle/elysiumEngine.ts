"use client";
// Elysium's engine for the bundle dashboard (lib/client/bundle/engine.ts): Arc's page, run on Elysium's adapter
// (./elysiumAdapter.ts: pad curve / v4 venue for UniPad launches, UniElysiumRouter for any other token). The quote is
// native HYPE (18 dp); every wallet sends its own transactions. Funding is the adapter's one-signature hub fan-out (0.5%),
// or bridged in from HyperEVM first (1%, as MultiChainBundle did). The one-transaction buy is the LaunchBundler path
// (./elysiumAtomic.ts), paid from your wallet. The adapter and the bridge load on first use, never on Arc's page.
import { createPublicClient, encodeFunctionData, formatUnits, getAddress, http, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { planResume } from "@/lib/bundle/resumeFund";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { ensureElysiumNetwork, ELYSIUM_CHAIN } from "@/lib/client/elysiumNetwork";
import { elysiumSpec, ELYSPAD_VIEW, ELYSIUM_BUNDLE_FEE_BPS } from "@/lib/bundle/specs/elysium";
import { BUNDLE_FUND_FEE_BPS, feeAt, type SameChainPlan } from "@/lib/bundleFund";
import { BUNDLE_FEE_WALLET } from "@/lib/arcWalletBundle";
import type { LegPhase as AdapterPhase, LegResult } from "@/lib/bundle/adapter";
import type { LegPhase, LegState } from "@/lib/client/arcWalletBundle";
import type { FundWallet } from "@/lib/client/bundleFund";
import type { BundleEngine, EnginePos } from "@/lib/client/bundle/engine";
import type { ElysiumDetail } from "@/lib/elysium/market";
import { elysiumSendRaw } from "@/lib/elysium/market";
import { ELYSIUM_RECEIPT_MS, NotLandedError, signAndSend, waitReceipt } from "@/lib/elysium/bundleClaims";

const RPC = `${ELYSPAD_VIEW}/rpc`;
const DEC = 18;
/** what each wallet keeps for its own gas on a buy (its legs cost ~0.0004 HYPE in all) */
const GAS = 10n ** 15n;
/** a sell (approve + swap + unwrap + fee) needs about this much HYPE */
const LEG_GAS = 4n * 10n ** 14n;
/** Arc's cross-chain funding fee is 1%: the adapter's fan-out takes 0.5% of it, this the other 0.5% */
const CROSS_EXTRA_BPS = 50n;

const pub = createPublicClient({ chain: { id: ELYSIUM_CHAIN, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }, transport: http(RPC, { retryCount: 2, timeout: 15_000 }) });
const ad = () => import("@/lib/client/bundle/elysiumAdapter").then((m) => m.elysiumAdapter);

const toState = (busy: LegPhase) => (r: LegResult): LegState => ({
  address: getAddress(r.address), phase: ({ queued: "idle", sent: busy, done: "done", failed: "failed", skipped: "skipped" } as Record<AdapterPhase, LegPhase>)[r.phase],
  ...(r.note ? { note: r.note } : {}), ...(r.hash ? { hash: r.hash as Hex } : {}), ...(r.block != null ? { block: r.block } : {}), ...(r.delta ? { delta: r.delta } : {}),
  // a landed leg's measured money (LegCost), for the results panel's run summary (components/bundle/BundleResults.tsx)
  ...(r.cost ? { cost: r.cost } : {}),
});
const landed = (s: LegState[]) => s.filter((x) => x.phase === "done").length;

function plan(wallets: FundWallet[], feeBps: number = BUNDLE_FUND_FEE_BPS): SameChainPlan {
  const credit = wallets.map((w) => (w.amount > 0n ? w.amount + GAS : 0n));
  const funded = credit.reduce((a, b) => a + b, 0n);
  const fee = feeAt(funded, feeBps); // 0 for Fund & buy (the buys pay the bundle fee), as on Arc
  // One Multicall3 transaction from your wallet pays every bundle wallet (lib/client/bundle/evmAdapter.ts fund): no hub
  // pays anything on, so there is no hub gas to fund (your wallet pays that one transaction's gas itself).
  const hubGas = 0n;
  return { credit, fee, hubGas, total: funded + fee + hubGas };
}

const fmt = (v: bigint) => Number(formatUnits(v, DEC)).toLocaleString(undefined, { maximumFractionDigits: 4 });
const parse = (s: string): bigint | null => { try { const t = s.trim(); return t && Number(t) >= 0 ? parseUnits(t, DEC) : null; } catch { return null; } };

async function fundSameChain(p: Parameters<BundleEngine["fundSameChain"]>[0]) {
  const pl = plan(p.wallets, p.feeBps);
  const a = await ad();
  const res = (await a.fund({
    owner: p.owner, referrer: p.referrer, feeBps: p.feeBps,
    legs: p.wallets.map((w, i) => ({ wallet: { address: w.address, secret: w.secret }, amount: pl.credit[i] })),
    onLeg: (s) => p.onLeg?.(s.map(toState("funding"))),
  })).map(toState("funding"));
  // nothing left your wallet: say so, as Arc's transfer revert does
  if (res[0]?.phase === "failed") throw new Error(`${res[0].note ?? "The funding transfer failed"} - nothing reached the bundle.`);
  return { states: res, ok: landed(res), plan: pl };
}

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const AGGREGATE3_VALUE = parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const DISPERSE_MAX = 300;

/** The hub (a bundle wallet holding the funds) pays `pays` in ONE Multicall3 transaction per 300, signed with its own
 *  key and sent through ElysPad's relay: no wallet popup, no 99 separate sends (the old fan-out ran into the relay's
 *  per-sender cap and a restart stranded 2.2 HYPE in a user's W1, 2026-11-05). All or nothing per transaction. */
async function disperseFromHub(hub: FundWallet, pays: { to: Address; amount: bigint }[], onLeg?: (s: LegState[]) => void) {
  const states: LegState[] = pays.map((l) => ({ address: getAddress(l.to), phase: l.amount > 0n ? "funding" : "skipped" }));
  const emit = () => onLeg?.(states.map((x) => ({ ...x })));
  emit();
  // lib/elysium/bundleClaims.ts signAndSend: a busy relay is retried with the same bytes (it failed every payout at
  // once, "the funds are still in the first wallet"), the hub's nonce is kept across paths, and a hub that can't pay
  // the disperse plus its gas is told so before anything is signed
  for (let s0 = 0; s0 < pays.length; s0 += DISPERSE_MAX) {
    const idx = pays.slice(s0, s0 + DISPERSE_MAX).map((_, k) => s0 + k).filter((i) => pays[i].amount > 0n);
    if (!idx.length) continue;
    let hash: Hex | undefined;
    try {
      const calls = idx.map((i) => ({ target: getAddress(pays[i].to), allowFailure: false, value: pays[i].amount, callData: "0x" as Hex }));
      const value = calls.reduce((t, c) => t + c.value, 0n);
      const data = encodeFunctionData({ abi: AGGREGATE3_VALUE, functionName: "aggregate3Value", args: [calls] });
      [hash] = (await signAndSend(pub, { secret: hub.secret, chainId: ELYSIUM_CHAIN, txs: [{ to: MULTICALL3, data, value }], send: (raw) => elysiumSendRaw(RPC, raw) })).hashes;
      const rc = await waitReceipt(pub, hash, { timeoutMs: ELYSIUM_RECEIPT_MS, pollMs: 1_500 });
      for (const i of idx) states[i] = rc.status === "success" ? { address: getAddress(pays[i].to), phase: "done", hash, block: Number(rc.blockNumber), note: "funded" } : { address: getAddress(pays[i].to), phase: "failed", note: "reverted - the funds are still in the first wallet" };
    } catch (e) {
      // sent but not seen included: it may still land, so never "still in the first wallet" (paying again would pay twice)
      const note = e instanceof NotLandedError ? `${e.message} Check the balances before paying again.` : `${String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 160)} - the funds are still in the first wallet`;
      for (const i of idx) states[i] = { address: getAddress(pays[i].to), phase: "failed", note, ...(hash ? { hash } : {}) };
    }
    emit();
  }
  return { states, ok: landed(states) };
}

/** Native HYPE from the hub to the payouts that failed (the funds never left it): one disperse transaction. */
async function retryPayouts(hub: FundWallet, legs: { to: Address; amount: bigint; note?: string }[], onLeg?: (s: LegState[]) => void) {
  return disperseFromHub(hub, legs.map((l) => ({ to: l.to, amount: l.amount })), onLeg);
}

/** RESUME a fund the hub received but never paid on (a lost fan-out, a reload): splits what the hub holds now - less
 *  the gas of the disperse itself - evenly between the hub and every still-empty wallet, and pays them in one go.
 *  Idempotent: wallets already holding at least `minEach` are skipped, and the amounts come from the hub's live balance. */
async function resumeFromHub(hub: FundWallet, wallets: { address: Address; balance: bigint }[], onLeg?: (s: LegState[]) => void) {
  const [bal, fees] = await Promise.all([pub.getBalance({ address: getAddress(hub.address) }), pub.estimateFeesPerGas()]);
  const plan = planResume({ hubBalance: bal, wallets, minEach: GAS, gasPerRecipient: 40_000n, gasBase: 80_000n, maxFeePerGas: fees.maxFeePerGas ?? 0n });
  if (!plan.pays.length) throw new Error(plan.reason ?? "Nothing to resume: every wallet is funded.");
  return { ...(await disperseFromHub(hub, plan.pays, onLeg)), each: plan.each, count: plan.pays.length };
}

const readPositions = async (token: Address, wallets: readonly Address[]): Promise<EnginePos[]> =>
  (await (await ad()).readBalances(token, [...wallets])).map((b) => ({ address: getAddress(b.address), usdc: b.quote, tokens: b.tokens, ok: b.ok }));

async function marketOf(token: Address): Promise<{ priceUsd: number; quoteUsd: number; mcapUsd: number } | null> {
  const d = await fetch(withBase(`/api/token/${token}/market?chain=elysium-mainnet`), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const m = d?.market;
  return m && Number(m.priceUsd) > 0 ? { priceUsd: Number(m.priceUsd), quoteUsd: Number(m.quoteUsd) || 0, mcapUsd: Number(m.mcapUsd) || 0 } : null;
}
/** Any other Elysium token: the all-launchpad indexer (lib/elysium/market.ts). */
const detailOf = (token: Address) => import("@/lib/elysium/market").then((m) => m.market<ElysiumDetail>(`token/${token.toLowerCase()}`)).catch(() => null);

export const ELYSIUM_ENGINE: BundleEngine = {
  chain: "elysium-mainnet",
  label: "Elysium",
  bundleFeeBps: ELYSIUM_BUNDLE_FEE_BPS,
  explorerName: "Elysium",
  explorerTx: elysiumSpec.explorerTx,
  explorerAddress: elysiumSpec.explorerAddress,
  chainId: ELYSIUM_CHAIN,
  quote: "HYPE",
  decimals: DEC,
  ownGasReserve: GAS,
  legGas: LEG_GAS,
  gasBuffer: GAS,
  gasTopUp: 10n ** 12n,
  budgetSlack: 2n * GAS,
  // about Arc's dollar defaults at HYPE ~$85 (the e2e run 2026-11-03 opened at 50 HYPE ≈ $4,300)
  defaults: { budget: "0.5", rangeMin: "0.01", rangeMax: "0.05", fundEach: "0.01", fundMin: "0.01", fundMax: "0.03", deskRange: ["0.01", "0.03"] },
  caps: { pair: false, routerOneTx: false, funder: false, oneTxTrade: false, approvals: false, relayFund: false, poolWalk: false, terminal: false },
  parse,
  fmt,
  toUnits: (v) => parse(v) ?? 0n,
  budgetText: (v) => Number(formatUnits(v, DEC)).toFixed(4),
  ensureChain: ensureElysiumNetwork,
  ownerBalance: (owner) => pub.getBalance({ address: owner }),
  openCost(buys) {
    const p = plan(buys.map((b) => ({ address: BUNDLE_FEE_WALLET, secret: "0x" as Hex, amount: b })));
    // the 3% bundle fee comes out of each buy; what you send is the funding with its 0.5%
    return { funding: p.total, fee: 0n, total: p.total };
  },
  readPositions,
  async readPositionsAll(token, wallets) {
    // re-read the ones a busy node didn't answer, as Arc's recovery does
    let r = await readPositions(token, wallets);
    for (let round = 0; round < 2 && r.some((x) => !x.ok); round++) {
      const miss = r.flatMap((x, i) => (x.ok ? [] : [i]));
      const again = await readPositions(token, miss.map((i) => wallets[i])).catch(() => null);
      if (!again) break;
      r = r.map((x, i) => { const k = miss.indexOf(i); return k >= 0 && again[k].ok ? again[k] : x; });
    }
    return r;
  },
  async runLegsBulk(p) {
    const a = await ad();
    const busy: LegPhase = p.side === "buy" ? "buying" : "selling";
    const res = (await a.trade({
      token: p.token, side: p.side, feeBps: p.feeBps, referrer: p.referrer, slipBps: p.slipBps != null ? Number(p.slipBps) : undefined,
      legs: p.legs.map((l) => ({ wallet: { address: l.address, secret: l.secret }, amount: l.amount })),
      onLeg: (s) => p.onLeg?.(s.map(toState(busy))),
    })).map(toState(busy));
    return { states: res, ok: landed(res) };
  },
  async buyFromWallet(token, w, spend, feeBps, slipBps, referrer) {
    if (spend <= 0n) return;
    const r = await ELYSIUM_ENGINE.runLegsBulk({ token, side: "buy", legs: [{ ...w, amount: spend }], feeBps, slipBps, referrer });
    if (!r.ok) throw new Error(r.states[0]?.note ?? "buy failed");
  },
  async sellFromWallet(token, w, amount, feeBps, slipBps, referrer) {
    if (amount <= 0n) return;
    const r = await ELYSIUM_ENGINE.runLegsBulk({ token, side: "sell", legs: [{ ...w, amount }], feeBps, slipBps, referrer });
    if (!r.ok) throw new Error(r.states[0]?.note ?? "sell failed");
  },
  async sweep(p) {
    const res = (await (await ad()).sweep({ token: p.token, to: p.to, wallets: p.wallets, onLeg: (s) => p.onLeg?.(s.map(toState("selling"))) })).map(toState("selling"));
    return { states: res, swept: landed(res) };
  },
  sameChainPlan: (wallets, feeBps) => plan(wallets, feeBps),
  fundSameChain,
  retryPayouts,
  resumeFromHub,
  async resolvePastedToken(addr) {
    const r = await (await ad()).resolveToken(addr);
    if ("error" in r) return r;
    const token = getAddress(r.token);
    return r.note ? { token, symbol: r.symbol, pool: { address: getAddress(addr), pair: `${r.symbol}/HYPE` } } : { token, symbol: r.symbol };
  },
  async priceUsd(token) {
    const m = await marketOf(token);
    if (m) return m.priceUsd;
    return Number((await detailOf(token))?.priceUsd) || 0;
  },
  async loadMeta(token) {
    const [m, d] = await Promise.all([marketOf(token), detailOf(token)]);
    const priceUsd = m?.priceUsd || Number(d?.priceUsd) || 0;
    const quoteUsd = m?.quoteUsd || Number(d?.hypeUsd) || (d && d.priceHype > 0 ? d.priceUsd / d.priceHype : 0);
    let symbol = d?.symbol ?? "", name = d?.name ?? "";
    if (!symbol) {
      const r = await (await ad()).resolveToken(token).catch(() => null);
      if (!r || "error" in r) return null;
      symbol = r.symbol; name = r.symbol;
    }
    const supply = m && m.mcapUsd > 0 && priceUsd > 0 ? m.mcapUsd / priceUsd : Number(d?.supply) || undefined;
    return { meta: { name, symbol, priceUsd, pool: d?.pool?.addr ?? d?.pool?.key ?? token, supply }, quoteUsd };
  },
  prewarm: () => {},
  warmWallets: () => {},
  warmSell: () => {},
  // hovering the trade button reads and quotes the whole bundle (lib/client/bundle/evmAdapter.ts prepare): the click
  // then only signs and sends
  preSim: (p) => { void ad().then((a) => a.prepare?.({ token: p.token, side: p.side, feeBps: p.feeBps, legs: p.legs.map((l) => ({ wallet: { address: l.address, secret: l.secret }, amount: l.amount })) })).catch(() => {}); },
  canOwnerOneTx: (token) => import("@/lib/client/bundle/elysiumAtomic").then((m) => m.canAtomicElysium(token)).catch(() => false),
  async ownerOneTxBuy(p) {
    const { atomicElysiumBuy } = await import("@/lib/client/bundle/elysiumAtomic");
    return (await atomicElysiumBuy({ token: p.token, owner: p.owner, legs: p.legs, feeBps: p.feeBps, onLeg: (s) => p.onLeg?.(s.map(toState("buying"))) })).map(toState("buying"));
  },
  cross: {
    from: "HyperEVM",
    note: "Platform fee 1% · bridged in through Elysium's inbox (minutes) · gas paid on HyperEVM",
    // bridge the whole need into your own Elysium address first (canonical deposit, minutes), then fan out as above
    async fund(p) {
      const br = await import("@/lib/client/elysiumBridge");
      const pl = plan(p.wallets);
      const sum = pl.credit.reduce((a, b) => a + b, 0n);
      const extra = (sum * CROSS_EXTRA_BPS) / 10_000n;
      const need = pl.total + extra + 2n * GAS; // + the fan-out's 0.5% and gas room
      p.onLeg?.(p.wallets.map((w) => ({ address: w.address, phase: "funding", note: "bridging from HyperEVM" })));
      const h = await br.elysiumDeposit("HYPE", need, p.owner);
      const t0 = Date.now();
      for (;;) {
        const a = await br.depositArrival(h).catch(() => null);
        if (a?.included) break;
        if (Date.now() - t0 > 30 * 60_000) throw new Error(`The deposit (${h}) has not reached Elysium after 30 minutes; it will arrive at your address. Fund from Elysium once it has.`);
        await new Promise((r) => setTimeout(r, 10_000));
      }
      if (extra > 0n) {
        await ensureElysiumNetwork();
        const fh = await sendTransaction(wagmiConfig, { chainId: ELYSIUM_CHAIN, account: p.owner, to: BUNDLE_FEE_WALLET, value: extra } as never);
        await waitForTransactionReceipt(wagmiConfig, { chainId: ELYSIUM_CHAIN, hash: fh, timeout: 300_000 });
      }
      const res = await fundSameChain({ owner: p.owner, wallets: p.wallets, referrer: p.referrer, onLeg: p.onLeg });
      return { states: res.states, ok: res.ok };
    },
  },
};
