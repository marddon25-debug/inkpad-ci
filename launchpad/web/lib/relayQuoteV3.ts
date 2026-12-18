// Relay /quote/v3 (keyed) answers, turned into the /quote (v2) shape the rest of the code checks.
// 2026-12-17: Relay throttles keyless POST /quote and /quote/v2 (from 2026-12-11) and retires them on
// 2027-02-23; /quote/v3 needs an x-api-key (RELAY_API_KEY, server-only). v3 differences handled here:
//   - steps are flat: one call per step (`data` on the step, no `items[]`), and the requestId is top-level;
//   - step id "approve" (was "approval"), "authorize" (was "authorize1"/"authorize2");
//   - fees are { execution, swap, platform, app, sponsored } with `usd`; origin gas moved to top-level `originGas`.
// `details` (currencyIn / currencyOut / currencyGasTopup / timeEstimate) is unchanged.
// Pure (no fetch): the shape conversion is unit-tested on its own.

type Usd = { amountUsd?: string };
type V2Item = { data?: Record<string, unknown>; status?: string };
export interface V2Like {
  steps?: { id: string; kind: string; requestId?: string; items: V2Item[] }[];
  fees?: { gas?: Usd; relayer?: Usd; app?: Usd };
  details?: Record<string, unknown>;
  message?: string;
  [k: string]: unknown;
}

const ID_V2: Record<string, string> = { approve: "approval", authorize: "authorize1" };
const usdOf = (x: unknown): number | undefined => {
  const v = (x as { usd?: unknown } | null | undefined)?.usd;
  const n = v === null || v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const sumUsd = (...xs: (number | undefined)[]): string | undefined => {
  const have = xs.filter((x): x is number => x !== undefined);
  return have.length ? String(have.reduce((a, b) => a + b, 0)) : undefined;
};

/** A /quote/v3 body (or error body) in the v2 shape. Unknown input gives `{}` (no steps: the caller refuses it). */
export function relayV3ToV2(j: unknown): V2Like {
  if (!j || typeof j !== "object") return {};
  const o = j as Record<string, unknown>;
  const requestId = typeof o.requestId === "string" ? o.requestId : undefined;
  const steps = Array.isArray(o.steps)
    ? (o.steps as Record<string, unknown>[]).map((s) => {
        const id = String(s?.id ?? "");
        // A step that still carries v2 `items` is passed through as it is; otherwise its one call becomes one item.
        const items: V2Item[] = Array.isArray(s?.items)
          ? (s.items as V2Item[])
          : s?.data && typeof s.data === "object"
            ? [{ data: s.data as Record<string, unknown>, ...(typeof s.status === "string" ? { status: s.status } : {}) }]
            : [];
        return { id: ID_V2[id] ?? id, kind: String(s?.kind ?? ""), ...(requestId ? { requestId } : {}), items };
      })
    : undefined;
  const f = (o.fees ?? {}) as Record<string, unknown>;
  const gasUsd = (o.originGas as Usd | undefined)?.amountUsd;
  const relayerUsd = sumUsd(usdOf(f.execution), usdOf(f.platform));
  const appUsd = sumUsd(usdOf(f.app));
  const fees = {
    ...(gasUsd !== undefined && gasUsd !== null ? { gas: { amountUsd: String(gasUsd) } } : {}),
    ...(relayerUsd !== undefined ? { relayer: { amountUsd: relayerUsd } } : {}),
    ...(appUsd !== undefined ? { app: { amountUsd: appUsd } } : {}),
  };
  const out: V2Like = { ...(steps ? { steps } : {}), fees };
  if (o.details && typeof o.details === "object") out.details = o.details as Record<string, unknown>;
  if (typeof o.message === "string") out.message = o.message;
  if (requestId) out.requestId = requestId;
  return out;
}

/** Request fields Relay removed in v3 (sending one is a 400 INVALID_REQUEST_PARAMS). */
const V3_REMOVED = ["useExternalLiquidity", "useFallbacks", "protocolVersion", "useRebalancer", "userOperationGasOverhead"];
export function v3Body<T extends Record<string, unknown>>(body: T): T {
  const b = { ...body };
  for (const k of V3_REMOVED) delete (b as Record<string, unknown>)[k];
  return b;
}

/** Relay refusing the key itself (not the route): go keyless for a while rather than fail every quote. */
export const relayKeyRejected = (status: number, j: unknown) =>
  status === 401 || status === 403 || /unauthori[sz]ed|invalid api key|UNAUTHORIZED_QUOTE/i.test(`${(j as { errorCode?: string } | null)?.errorCode ?? ""} ${(j as { message?: string } | null)?.message ?? ""}`);
