"use client";
// PRE-SIGNED TRIGGER ORDERS, the page's part (rules: lib/starknet/presigned.ts; off unless the flag is set).
// For each armed order the wallet signs, once, the exact trade it allows: the planner's calls for a FIXED amount with
// the minimum out replaced by the floor computed from the order's trigger, then one fee transfer of at most the cap,
// executable only by the fee service's forwarder, inside the order's own window. The message is built HERE from our
// own values (lib/starknet/paymaster.ts outsideTypedData), never taken from a service. A stop-loss under a ladder is
// signed once per state. Anything that can't be signed safely is skipped with a plain reason and keeps tap-to-send.
import type { Connected } from "@/lib/client/communityWallets";
import { signCommunity } from "@/lib/client/communityWallets";
import { postJson, rawToDecimal } from "@/lib/client/starknetTx";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { withBase } from "@/lib/basePath";
import { snKey } from "@/lib/starknet/conditions";
import { toRaw, type SnOrder } from "@/lib/starknet/orderOps";
import { outsideTypedData } from "@/lib/starknet/paymaster";
import { PRESIGN_FEE_ESTIMATE_STRK_RAW, PRESIGN_FEE_STRK_RAW, PRESIGN_MIN_LEFT_S, STRK_TOKEN, snFloorRaw, snPresignParameters, snPresignWindow, snPresignable, snRefloorCalls, snTriggerPriceUsd, snWorstFill, type SnPlanCall, type SnPresign } from "@/lib/starknet/presigned";

export interface PresignCtx {
  token: string; symbol: string; decimals: number; route: "curve" | "swap";
  now: { priceUsd: number; mcapUsd: number } | null; strkUsd: number;
  /** The token balance now (raw), and every order of the wallet (the ladder a stop-loss sits under). */
  heldRaw: bigint; all: readonly SnOrder[];
}
export interface PresignPlan { order: SnOrder; variants: { amountRaw: bigint; minOutRaw: bigint; afterTps?: number }[]; worst: string }
export type PresignSkip = { order: SnOrder; why: string };

const armedTps = (o: SnOrder, all: readonly SnOrder[]) => all.filter((x) => x.groupId === o.groupId && x.role === "tp" && x.status === "armed").sort((a, b) => Number(a.limitPrice) - Number(b.limitPrice));
/** Does the order still lack a usable signature? (none stored, expired, or a stop-loss with no message for a state
 *  its ladder can reach). */
export function snWantsPresign(o: SnOrder, all: readonly SnOrder[], nowSec: number): boolean {
  if (o.status !== "armed" || !snPresignable(o).ok) return false;
  const live = (o.presigned ?? []).filter((p) => p.before - nowSec >= PRESIGN_MIN_LEFT_S);
  if (!live.length) return true;
  if (o.role !== "sl" || !o.groupId) return false;
  const filled = all.filter((x) => x.groupId === o.groupId && x.role === "tp" && x.status === "done").length;
  for (let k = filled; k <= filled + armedTps(o, all).length; k++) if (!live.some((p) => p.afterTps === k)) return true;
  return false;
}

/** What would be signed for one order (no network, no wallet): the amounts, the floors and the sentence to show. */
export function planPresign(o: SnOrder, c: PresignCtx): PresignPlan | PresignSkip {
  const can = snPresignable(o);
  if (!can.ok) return { order: o, why: can.why };
  const triggerUsd = snTriggerPriceUsd(o, c.now);
  if (!(triggerUsd > 0) || !(c.strkUsd > 0)) return { order: o, why: "The price hasn't loaded yet. Try again in a moment." };
  const floor = (amountRaw: bigint) => snFloorRaw({ side: o.side, amountRaw, tokenDecimals: c.decimals, triggerUsd, strkUsd: c.strkUsd, slippageBps: o.slippageBps });
  const variants: PresignPlan["variants"] = [];
  if (o.side === "buy") {
    const amt = toRaw(o.amount, 18);
    variants.push({ amountRaw: amt, minOutRaw: floor(amt) });
  } else {
    const want = toRaw(o.amount, c.decimals);
    if (o.role === "sl" && o.groupId) {
      // one message per state the ladder can reach: after each further take-profit, the stop sells what is left
      const tps = armedTps(o, c.all), filled = c.all.filter((x) => x.groupId === o.groupId && x.role === "tp" && x.status === "done").length;
      let leftRaw = c.heldRaw;
      for (let k = 0; k <= tps.length; k++) {
        if (k > 0) { const t = toRaw(tps[k - 1].amount, c.decimals); leftRaw -= t < leftRaw ? t : leftRaw; }
        const amt = want < leftRaw ? want : leftRaw;
        if (amt > 0n) variants.push({ amountRaw: amt, minOutRaw: floor(amt), afterTps: filled + k });
      }
    } else {
      const amt = want < c.heldRaw ? want : c.heldRaw;
      if (amt > 0n) variants.push({ amountRaw: amt, minOutRaw: floor(amt) });
    }
    // the fee is taken from the sale: a sale whose floor does not clearly cover the fee limit is not signed ahead
    for (let i = variants.length - 1; i >= 0; i--) if (variants[i].minOutRaw < PRESIGN_FEE_STRK_RAW * 2n) variants.splice(i, 1);
    if (!variants.length) return { order: o, why: `Too small to run with the tab closed: the sale must bring at least ${rawToDecimal(PRESIGN_FEE_STRK_RAW * 2n, 18)} STRK at its floor (the network fee limit is ${rawToDecimal(PRESIGN_FEE_STRK_RAW, 18)} STRK).` };
  }
  if (!variants.length || variants.some((v) => v.minOutRaw <= 0n)) return { order: o, why: "Nothing to sign: the size or the floor is zero." };
  const v0 = variants[0];
  const worst = `${snWorstFill({ side: o.side, role: o.role, amountRaw: v0.amountRaw, minOutRaw: v0.minOutRaw, tokenDecimals: c.decimals, symbol: c.symbol, strkUsd: c.strkUsd })} Network fee: about ${rawToDecimal(PRESIGN_FEE_ESTIMATE_STRK_RAW, 18)} STRK now, at most ${rawToDecimal(PRESIGN_FEE_STRK_RAW, 18)} STRK, paid by your account in the same transaction.`;
  return { order: o, variants, worst };
}

const randomNonce = () => BigInt("0x" + Array.from(crypto.getRandomValues(new Uint8Array(31)), (b) => b.toString(16).padStart(2, "0")).join(""));
const clampSlip = (bps: number) => Math.min(2_000, Math.max(10, Math.round(bps)));

/** Signs and stores the planned orders. Resolves with how many were stored and what was skipped, with the reason. */
export async function presignSnOrders(conn: Connected, makerIn: string, plans: readonly PresignPlan[], c: PresignCtx): Promise<{ signed: number; skipped: PresignSkip[] }> {
  const maker = snKey(makerIn);
  const skipped: PresignSkip[] = [];
  let signed = 0;
  const header = await ensureSnAuth(conn, makerIn);
  for (const pl of plans) {
    const o = pl.order;
    try {
      const win = snPresignWindow(o.expiresAt, Date.now());
      if (!win) { skipped.push({ order: o, why: "It expires too soon to sign ahead." }); continue; }
      const out: SnPresign[] = [];
      for (const v of pl.variants) {
        const amount = rawToDecimal(v.amountRaw, o.side === "buy" ? 18 : c.decimals);
        const plan = c.route === "curve"
          ? await postJson<{ calls: SnPlanCall[] }>("/api/starknet/curve", { action: "trade", taker: makerIn, token: c.token, side: o.side, amount, slippageBps: clampSlip(o.slippageBps) })
          : await postJson<{ calls: SnPlanCall[] }>("/api/starknet/swap", o.side === "buy" ? { taker: makerIn, sell: STRK_TOKEN, buy: c.token, amount, slippageBps: clampSlip(o.slippageBps) } : { taker: makerIn, sell: c.token, buy: STRK_TOKEN, amount, slippageBps: clampSlip(o.slippageBps) });
        const calls = snRefloorCalls(plan.calls, { tokenOut: o.side === "sell" ? STRK_TOKEN : c.token, taker: maker, minOutRaw: v.minOutRaw });
        if (!calls) throw new Error("This token's route can't be signed ahead yet. It needs this tab open.");
        const typed = outsideTypedData({ calls, gasToken: STRK_TOKEN, feeRaw: PRESIGN_FEE_STRK_RAW, nonce: randomNonce(), after: win.after, before: win.before });
        const sig = await signCommunity(conn, "", { typed, nonce: "" });
        if (!Array.isArray(sig) || sig.length < 2) throw new Error("This wallet can't sign orders ahead. It needs this tab open.");
        out.push({ typedData: typed, signature: sig.map((x) => "0x" + BigInt(x).toString(16)), parameters: snPresignParameters(win), gasToken: STRK_TOKEN, feeRaw: String(PRESIGN_FEE_STRK_RAW), amountRaw: String(v.amountRaw), minOutRaw: String(v.minOutRaw), after: win.after, before: win.before, ...(v.afterTps !== undefined ? { afterTps: v.afterTps } : {}) });
      }
      const r = await fetch(withBase("/api/starknet/conditions"), { method: "POST", cache: "no-store", headers: { "content-type": "application/json", "x-sn-cond-auth": header }, body: JSON.stringify({ action: "presign", maker, id: o.id, presign: out }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error || `Could not store the signed order (${r.status}).`);
      signed++;
    } catch (e) {
      const m = String((e as Error)?.message ?? e);
      skipped.push({ order: o, why: /reject|denied|cancel|abort/i.test(m) ? "You declined to sign it. It needs this tab open." : m.slice(0, 200) });
    }
  }
  return { signed, skipped };
}
