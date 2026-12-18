"use client";
// Funding the Arc bundle wallets: from the SAME chain (0.5%) or from ANOTHER chain (1%), one signature either way.
// The fee math and the hub split are pure (lib/bundleFund.ts); the hub's payouts are the bundle engine's own signer
// (hubFanOut): one transfer per wallet by default, Multicall3 batches only in one-transaction mode. Cross chain rides the universal bridge (Relay, lib/client/relay.ts): its checked quote, the user's own
// deposit signature on the source chain (EVM or Solana), and Relay's fill status. Every wallet ends in a named state:
// the bridge leg is sent / delivered / failed / refunded, each payout delivered or failed with its tx and a retry.
import { erc20Abi, getAddress, type Address, type Hex } from "viem";
import { writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC } from "@/lib/chains";
import { RELAY_ORIGINS, type RelayOrigin } from "@/lib/relayBuy";
import { quoteTransfer, signOrigin, waitFill, type RelayQuote } from "@/lib/client/relay";
import { BUNDLE_FEE_WALLET, GAS_BUFFER_USDC } from "@/lib/arcWalletBundle";
import { crossChainNeed, inputFor, planSameChain, splitArrival, type SameChainPlan } from "@/lib/bundleFund";
import { referralSplit } from "@/lib/bundleDesk";
import { reportRelayBridge } from "@/lib/client/referral";
import { hubFanOut, usdcOf, fmtUsdc, type LegState } from "@/lib/client/arcWalletBundle";

export type FundWallet = { address: Address; secret: Hex; amount: bigint };
const ARC_DEST = RELAY_ORIGINS.find((o) => o.chainId === ARC_MAINNET_CHAIN_ID)!; // native USDC, 18 dp
const TO18 = 10n ** 12n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the hub's USDC rises above `before` (a node a block behind still shows the old balance). */
async function arrivedAt(hub: Address, before: bigint, timeoutMs = 60_000): Promise<bigint> {
  const t0 = Date.now();
  for (;;) {
    const now = await usdcOf(hub).catch(() => before);
    if (now > before || Date.now() - t0 > timeoutMs) return now > before ? now - before : 0n;
    await sleep(1_000);
  }
}

// ── SAME CHAIN (0.5%) ────────────────────────────────────────────────────────────────────────────────────────
export const sameChainPlan = (wallets: FundWallet[], feeBps?: number): SameChainPlan => planSameChain(wallets.map((w) => w.amount), GAS_BUFFER_USDC, feeBps);

/** ONE transfer from the connected wallet into the hub (wallet [0]); the hub then pays the fee and every other wallet. */
export async function fundSameChain(p: { owner: Address; wallets: FundWallet[]; onLeg?: (s: LegState[]) => void; feeBps?: number; batched?: boolean; referrer?: Address | null }): Promise<{ states: LegState[]; ok: number; plan: SameChainPlan }> {
  const plan = sameChainPlan(p.wallets, p.feeBps);
  const hub = p.wallets[0];
  const head: LegState = { address: hub.address, phase: "funding", note: `your wallet → hub ${fmtUsdc(plan.total)} USDC` };
  p.onLeg?.([head]);
  const before = await usdcOf(hub.address);
  const hash = await writeContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, account: p.owner, address: getAddress(ARC_MAINNET_USDC), abi: erc20Abi, functionName: "transfer", args: [hub.address, plan.total] } as unknown as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, hash, pollingInterval: 300 });
  if (rc.status !== "success") throw new Error("The funding transfer reverted - nothing reached the bundle.");
  await arrivedAt(hub.address, before, 20_000);
  const hubDone: LegState = { address: hub.address, phase: "done", note: `delivered ${fmtUsdc(plan.credit[0])} USDC (hub)`, hash };
  const res = await payOut(hub, p.wallets, plan.credit, plan.fee, (s) => p.onLeg?.([hubDone, ...s]), p.batched, p.referrer);
  return { states: [hubDone, ...res.states], ok: res.ok + 1, plan };
}

/** The hub's payouts: the platform fee (same chain only) and every other wallet's credit. */
function payOut(hub: FundWallet, wallets: FundWallet[], credit: bigint[], fee: bigint, onLeg: (s: LegState[]) => void, batched?: boolean, referrer?: Address | null) {
  // the 0.5% fee: 80% to the platform, 20% to the owner's referrer (if any), each its own payout from the hub
  const { platform, referral } = referralSplit(fee, !!referrer);
  const legs = [
    ...(platform > 0n ? [{ to: BUNDLE_FEE_WALLET, amount: platform, note: "platform fee" }] : []),
    ...(referrer && referral > 0n ? [{ to: referrer, amount: referral, note: "referral share" }] : []),
    ...wallets.slice(1).map((w, i) => ({ to: w.address, amount: credit[i + 1] })),
  ];
  return hubFanOut({ hub, legs, onLeg, batched });
}

/** Retry the payouts that failed (the funds never left the hub). */
export function retryPayouts(hub: FundWallet, legs: { to: Address; amount: bigint; note?: string }[], onLeg?: (s: LegState[]) => void) {
  return hubFanOut({ hub, legs, onLeg });
}

// ── ANOTHER CHAIN (1%) ───────────────────────────────────────────────────────────────────────────────────────
export interface CrossQuote { quote: RelayQuote; credit: bigint[]; hubGas: bigint; deliver6: bigint }

/** Quote the ONE bridge into the hub that covers every wallet's credit: a probe measures the rate, then the real
 *  EXACT_INPUT quote is sized from it (and bumped once if it still falls short). The 1% is inside the route. */
export async function quoteCrossFund(p: { origin: RelayOrigin; payer: string; wallets: FundWallet[]; minDeliver6?: bigint }): Promise<CrossQuote> {
  if (p.origin.chainId === ARC_MAINNET_CHAIN_ID) throw new Error("Pick a chain other than Arc (Arc → Arc is the same-chain Fund).");
  const { credit, hubGas, deliver } = crossChainNeed(p.wallets.map((w) => w.amount), GAS_BUFFER_USDC);
  const hub = p.wallets[0].address;
  const q = (amount: bigint, minDeliver?: bigint) => quoteTransfer({ origin: p.origin, dest: ARC_DEST, user: p.payer, recipient: hub, amount, purpose: "bundle-fund", ...(minDeliver ? { minDeliver } : {}) });
  // probe: 1 USDC for a USDC source, 1% of a whole coin otherwise
  const probeIn = p.origin.symbol === "USDC" || p.origin.symbol === "USDT" ? 10n ** BigInt(p.origin.decimals) : 10n ** BigInt(Math.max(0, p.origin.decimals - 2));
  const probe = await q(probeIn);
  let amount = inputFor(deliver * TO18, BigInt(probe.in.amount), BigInt(probe.out.amount));
  let quote = await q(amount, p.minDeliver6 ? p.minDeliver6 * TO18 : undefined);
  // a small probe pays the bridge's fixed costs on a tiny amount, so its rate is pessimistic: re-size once from the real
  // quote when it overshoots by more than 0.5% (the surplus would only sit in the hub), and bump when it falls short
  if (BigInt(quote.out.amount) * 1_000n > deliver * TO18 * 1_005n) {
    const trimmed = await q(inputFor(deliver * TO18, BigInt(quote.in.amount), BigInt(quote.out.amount), 30), p.minDeliver6 ? p.minDeliver6 * TO18 : undefined).catch(() => null);
    if (trimmed && BigInt(trimmed.out.amount) >= deliver * TO18) quote = trimmed;
  }
  for (let i = 0; i < 2 && BigInt(quote.out.amount) < deliver * TO18; i++) {
    amount = inputFor(deliver * TO18, BigInt(quote.in.amount), BigInt(quote.out.amount), 80);
    quote = await q(amount, p.minDeliver6 ? p.minDeliver6 * TO18 : undefined);
  }
  return { quote, credit, hubGas, deliver6: BigInt(quote.out.amount) / TO18 };
}

/** Sign the bridge deposit (the user's wallet on the source chain), follow Relay's fill, measure what reached the hub,
 *  split it pro rata and pay every other wallet. A refunded or failed bridge never reaches the payouts. */
export async function runCrossFund(p: { cq: CrossQuote; payer: string; wallets: FundWallet[]; onLeg?: (s: LegState[]) => void; onStage?: (s: string) => void; batched?: boolean }): Promise<{ states: LegState[]; ok: number; refunded: boolean; legs: { to: Address; amount: bigint }[] }> {
  const hub = p.wallets[0];
  let head: LegState = { address: hub.address, phase: "funding", note: `bridge from ${p.cq.quote.origin.chain}: confirm in your wallet` };
  const emitHead = () => p.onLeg?.([{ ...head }]);
  emitHead();
  const before = await usdcOf(hub.address);
  const src = await signOrigin(p.cq.quote, p.onStage, p.payer);
  head = { address: hub.address, phase: "funding", note: `sent on ${p.cq.quote.origin.chain} (${src.slice(0, 10)}…) · waiting for the bridge` };
  emitHead();
  const fill = await waitFill(p.cq.quote.requestId, (st) => { head = { ...head, note: `bridge ${st}` }; emitHead(); }, 10 * 60_000);
  if (fill.status === "refund") {
    head = { address: hub.address, phase: "failed", note: `refunded by the bridge to your ${p.cq.quote.origin.chain} wallet - nothing was charged on Arc` };
    emitHead();
    return { states: [head], ok: 0, refunded: true, legs: [] };
  }
  if (fill.status !== "success") {
    head = { address: hub.address, phase: "failed", note: `bridge ${fill.status === "failure" ? "failed" : "not confirmed yet"} (request ${p.cq.quote.requestId.slice(0, 10)}…) - check the Bridge history before retrying` };
    emitHead();
    return { states: [head], ok: 0, refunded: false, legs: [] };
  }
  // the 1% was taken inside the route (Relay appFees): its referral share is credited like any Relay bridge's
  if (/^0x[0-9a-fA-F]{40}$/.test(p.payer)) void reportRelayBridge({ trader: p.payer, requestId: p.cq.quote.requestId }).catch(() => {});
  const arrived = await arrivedAt(hub.address, before);
  const split = splitArrival(arrived, p.cq.credit, p.cq.hubGas);
  head = { address: hub.address, phase: "done", note: `delivered ${fmtUsdc(arrived)} USDC (hub keeps ${fmtUsdc(split[0])})`, hash: (fill.outTx as Hex | undefined) };
  const legs = p.wallets.slice(1).map((w, i) => ({ to: w.address, amount: split[i + 1] }));
  const res = await hubFanOut({ hub, legs, batched: p.batched, onLeg: (s) => p.onLeg?.([head, ...s]) });
  return { states: [head, ...res.states], ok: res.ok + 1, refunded: false, legs };
}
