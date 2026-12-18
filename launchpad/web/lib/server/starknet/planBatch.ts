// The batch plan route's pure parts (app/api/starknet/swap/batch/route.ts): input checks, the lane runner and the
// per-leg error text. Imports nothing, so scripts/sn-plan-batch.test.mjs loads it directly.

/** Most legs one batch request carries (a client splits a bigger bundle into several requests). */
export const PLAN_BATCH_MAX = 100;
/** Legs one batch plans at once. */
export const PLAN_BATCH_LANES = 6;

export type PlanBatchLeg =
  /** quoteOnly: the venue quote only (no nonce, balance or dry run): the bundle desk's run-total quotes for each
   *  wallet's worst-position minimum (lib/client/bundle/starknetAdapter.ts step 2b) */
  | { kind: "swap"; taker: string; sell: string; buy: string; amount: string; slippageBps?: number; quoteOnly?: true }
  | { kind: "curve"; taker: string; token: string; side: "buy" | "sell"; amount: string; slippageBps?: number; ownTx?: false };

const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const AMOUNT = /^[0-9]{1,30}(\.[0-9]{1,30})?$/;

function fail(msg: string): never { throw new Error(msg); }

/** The request body's legs, checked: 1..PLAN_BATCH_MAX legs, each a swap or a curve trade with well-formed fields.
 *  The planners re-check everything; this only refuses junk before any work starts. */
export function readPlanBatch(body: unknown): PlanBatchLeg[] {
  const legs = (body as { legs?: unknown } | null)?.legs;
  if (!Array.isArray(legs) || legs.length === 0) fail("legs: a non-empty list");
  if (legs.length > PLAN_BATCH_MAX) fail(`at most ${PLAN_BATCH_MAX} legs per request`);
  return legs.map((raw, i) => {
    const l = (raw ?? {}) as Record<string, unknown>;
    const where = `leg ${i + 1}`;
    const addr = (k: string) => { const v = l[k]; if (typeof v !== "string" || !ADDR.test(v)) fail(`${where}: ${k} must be a Starknet address`); return v; };
    const amount = typeof l.amount === "string" && AMOUNT.test(l.amount) ? l.amount : fail(`${where}: amount must be a decimal string`);
    const slip = l.slippageBps;
    if (slip !== undefined && !(Number.isInteger(slip) && (slip as number) >= 0 && (slip as number) <= 5_000)) fail(`${where}: slippageBps 0..5000`);
    const slippageBps = slip as number | undefined;
    if (l.kind === "curve") {
      if (l.side !== "buy" && l.side !== "sell") fail(`${where}: side must be buy or sell`);
      // ownTx false: the leg is carried by another account's transaction (a SNIP-9 group, a paymaster): on a curve pad v4
      // launch a premium-free taker is then quoted with the premium (planCurveTrade)
      return { kind: "curve", taker: addr("taker"), token: addr("token"), side: l.side, amount, slippageBps, ...(l.ownTx === false ? { ownTx: false as const } : {}) };
    }
    if (l.kind !== "swap") fail(`${where}: kind must be swap or curve`);
    return { kind: "swap", taker: addr("taker"), sell: addr("sell"), buy: addr("buy"), amount, slippageBps, ...(l.quoteOnly === true ? { quoteOnly: true as const } : {}) };
  });
}

/** Runs `work` over the legs PLAN_BATCH_LANES at a time; results come back in leg order. `work` never throws (the
 *  route catches per leg), but a throw here is still turned into that leg's failure, never the whole batch's. */
export async function planBatchLegs<L, R>(legs: readonly L[], work: (leg: L, i: number) => Promise<R>, lanes = PLAN_BATCH_LANES): Promise<(R | { ok: false; error: string })[]> {
  const out = new Array<R | { ok: false; error: string }>(legs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(lanes, legs.length)) }, async () => {
    while (next < legs.length) {
      const i = next++;
      try { out[i] = await work(legs[i], i); } catch (e) { out[i] = { ok: false, error: legError(e) }; }
    }
  }));
  return out;
}

/** A leg's error as the single routes would show it: a 4xx (or `expose`d) message as is; anything else generic,
 *  since a 5xx message can carry internals. */
export function legError(e: unknown): string {
  const x = e as { status?: unknown; expose?: unknown; message?: unknown } | null;
  const status = Number.isInteger(x?.status) ? (x!.status as number) : 500;
  return status < 500 || x?.expose === true ? String(x?.message ?? "plan failed").slice(0, 300) : "couldn't plan this wallet's trade - try again";
}
