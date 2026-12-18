import "server-only";
import { AVNU_API } from "./prices";
import { avnuFetch } from "./avnuGate";
import { dustPriced, revalueRoute, type PayLeg } from "../../starknet/payCross";

const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";

/** AVNU's own USD price for a token, from a 1 USDC buy (no dust: the token side has 18 decimals);
 *  0 when unavailable. Cached 60 s. */
const cache = new Map<string, { at: number; usd: number }>();
export async function avnuTokenUsd(token: string): Promise<number> {
  const k = BigInt(token).toString(16);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.usd;
  const q = new URLSearchParams({ sellTokenAddress: SN_USDC, buyTokenAddress: token, sellAmount: "0xf4240", size: "1" });
  const j = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(4_000) })
    .then((r) => (r.ok ? r.json() : [])).catch(() => []);
  const b = Array.isArray(j) ? (j[0] as { buyTokenPriceInUsd?: number } | undefined) : undefined;
  const usd = Number(b?.buyTokenPriceInUsd ?? 0);
  if (usd > 0) cache.set(k, { at: Date.now(), usd });
  return usd > 0 ? usd : 0;
}

type R = { outputUsd: number; inputUsd?: number; receive: string; receiveDecimals: number; feeUsd: number; legs: PayLeg[]; breakdown?: { label: string; usd: number; kind: string }[] };
/** A plan whose received token was priced from a dust quote (lib/starknet/payCross.ts dustPriced):
 *  every route re-valued at AVNU's own price when that differs by more than 2%. Never throws. */
export async function revaluePlan<P extends { routes: R[]; target: { address: string } }>(plan: P): Promise<P> {
  const r0 = plan.routes.find((r) => r.outputUsd > 0 && Number(r.receive) > 0);
  if (!r0) return plan;
  const implied = r0.outputUsd / (Number(r0.receive) / 10 ** r0.receiveDecimals);
  if (!dustPriced(implied)) return plan;
  const precise = await avnuTokenUsd(plan.target.address).catch(() => 0);
  if (!(precise > 0) || Math.abs(precise / implied - 1) <= 0.02) return plan;
  return { ...plan, routes: plan.routes.map((r) => revalueRoute(r, precise)) as P["routes"] };
}
