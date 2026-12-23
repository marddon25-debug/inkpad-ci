import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { CHAINS } from "@/lib/chains";
import { feeModel, feeLedger, type FeeModel, type FeeLedger } from "@/lib/server/feeModel";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { APP_FEE_DEFAULT_BPS, APP_FEE_MAX_BPS } from "@/lib/appFee";
import { applyPlatformSettings } from "@/lib/server/platformSettings";
import { INKPAD_SITE } from "@/lib/inkpad/site";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// What a launch costs and what it takes to earn that back.
//
//   GET /api/fee-model?chain=<key>            -> { models: [one] }        (cheap, live gas)
//   GET /api/fee-model?chain=all              -> { models: [every chain] }
//   GET /api/fee-model?chain=<key>&ledger=1   -> { models, ledgers }      (measured actuals)
//   GET /api/fee-model?app=1                  -> { appFeeBps, defaultBps, maxBps }
//
// `app=1` is the app fee's source of truth for the browser: APP_FEE_BPS, read on this request
// (default 30, cap 100, invalid -> default), cached 30 s at the edge. No chain is touched.
//
// The ledger is deliberately NOT available for `chain=all`: it scans an event log, pulls a
// receipt per launch and a trade history per token, and fanning that out over nine chains in
// one request would hold the connection open for a minute. The owner dashboard asks for one
// chain at a time, in parallel, so each row lands as soon as its chain answers.
//
// Everything served here is derived from public chain state - gas prices, contract fee
// settings, transaction receipts - so the read is public. The numbers say nothing about a
// user; they describe the platform's own cost of doing business.

const BUDGET_MS = 9000;

/** Resolve `p`, or `fallback` if it rejects or misses the budget. One unreachable chain must
 *  not stall the eight that answered. */
function withBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((r) => { timer = setTimeout(() => r(fallback), ms); }),
  ]).finally(() => clearTimeout(timer!));
}

const offline = (key: string): FeeModel => {
  const c = CHAINS.find((x) => x.key === key);
  return {
    chain: key,
    label: c?.label ?? key,
    chainId: c?.chainId ?? 0,
    nativeSymbol: c?.nativeSymbol ?? "ETH",
    mainnet: c?.mainnet === true,
    at: Date.now(),
    rpcLive: false,
    gasPriceGwei: 0,
    nativeUsd: 0,
    nativeUsdLive: false,
    creationFee: 0,
    creationFeeSymbol: c?.baseSymbol ?? "",
    creationFeeUsd: 0,
    poolFeeBps: -1,
    curveFeeBps: -1,
    costs: [],
    notes: [`${c?.label ?? key} did not answer in time.`],
  };
};

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    if (url.searchParams.get("app") === "1") {
      // The web-controlled fees' source of truth is the durable store (lib/server/platformSettings.ts),
      // editable at /dev/owner with no redeploy; it falls back to APP_FEE_BPS / the documented
      // defaults when the store has no value or does not answer (never 0). Applying it here also
      // writes the live server bindings. The browser fetches this once per session and writes both
      // the app fee and the Arc bundle fee into their live bindings (lib/client/appFeeLive.ts).
      const s = await applyPlatformSettings();
      return NextResponse.json(
        { appFeeBps: s.appSwapFeeBps, bundleFeeBps: s.bundleFeeBps, defaultBps: APP_FEE_DEFAULT_BPS, maxBps: APP_FEE_MAX_BPS },
        { headers: cdnHeaders(30, 60) },
      );
    }
    // (INK Launcher's pages ask for nothing else, and one of the answers below costs a stranger's request dozens of node calls)
    if (INKPAD_SITE) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const chain = (url.searchParams.get("chain") ?? "").trim();
    const wantLedger = url.searchParams.get("ledger") === "1";

    const keys = chain === "all" || chain === "" ? CHAINS.map((c) => c.key) : [chain];
    // A chain key we do not serve is the caller's mistake, not a reason to answer for the
    // default chain and label another network's economics as this one's.
    const unknown = keys.filter((k) => !CHAINS.some((c) => c.key === k));
    if (unknown.length) return NextResponse.json({ error: `unknown chain: ${unknown[0]}` }, { status: 400 });

    if (wantLedger) {
      if (keys.length > 1) return NextResponse.json({ error: "ledger is one chain at a time" }, { status: 400 });
      // The ledger is the expensive path (log scan + receipts + trade history per token).
      // Namespaced per route so it cannot eat another endpoint's budget.
      if (!rateLimit(`feeledger:${callerIp(req)}`, 30, 60_000)) {
        return NextResponse.json({ error: "slow down" }, { status: 429 });
      }
    }

    const models = await Promise.all(keys.map((k) => withBudget(feeModel(k), BUDGET_MS, offline(k))));
    if (!wantLedger) return NextResponse.json({ models, ledgers: [] as FeeLedger[], pending: [] as string[] }, { headers: cdnHeaders(60, 600) });

    // A first scan on a cold cache can outrun the budget. The computation keeps running and
    // fills the cache, so say PENDING rather than dropping the chain silently - "we have not
    // finished counting" and "there is nothing to count" are different answers and the
    // client retries only the first one.
    const ledgers = await Promise.all(
      keys.map((k) => withBudget<FeeLedger | null>(feeLedger(k).then((l) => l as FeeLedger | null), BUDGET_MS * 3, null)),
    );
    return NextResponse.json({
      models,
      ledgers: ledgers.filter((l): l is FeeLedger => l !== null),
      pending: keys.filter((_, i) => ledgers[i] === null),
    });
  } catch (e) {
    return apiFail("fee model", e);
  }
}
