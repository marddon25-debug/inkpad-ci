import { NextResponse } from "next/server";
import { readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { lifiFeeShare, lifiFeeIntegrator, bridgeFeeBps } from "@/lib/bridge/fee";
import { bridgeFeeWaived } from "@/lib/bridge/feeWaiver";
import { suiClient } from "@/lib/move/suiLaunchpad";
import { NATIVE_EVM } from "@/lib/relayBuy";
import {
  LIFI_SUI, SUI_GRAPHQL_MAINNET, checkEvmLifiTx, checkSuiSpend, checkSuiTxStatic, findAsset, isEvmAddr, isSuiAddr, isTxHash,
  lifiChainOf, lifiTokenOf, type BridgeAsset,
} from "@/lib/sui/bridge";

export const dynamic = "force-dynamic";
// See app/api/bridge/route.ts: without this every upstream fetch lands in Next's Data Cache.
export const fetchCache = "force-no-store";

// SUI <-> EVM multi-wallet bridge quotes (LI.FI; Relay has no Sui). POST only, batch:
//   { op: "quotes", from: assetKey, to: assetKey, pairs: [{ from, to, amount }] }  (<= 100 pairs)
//   { op: "status", items: [{ txHash, fromChain, toChain }] }                      (<= 100)
// Every pair's route is CHECKED here before it is returned (lib/sui/bridge.ts); a route that does
// not check is returned as an error, never as something to sign. Nothing is signed or held here.

const LIFI = "https://li.quest/v1";
const INTEGRATOR = "0xvault.fun";
const MAX = 100;
const CONCURRENCY = 8;

let lifiKeyRejectedUntil = 0;
async function lifi(path: string, init?: { body?: unknown; timeoutMs?: number }): Promise<any> {
  // A key LI.FI refuses (2026-10-28: "Unauthorized" on every call) falls back to keyless for 10 min
  // rather than failing every route; see app/api/bridge/route.ts.
  const key = Date.now() < lifiKeyRejectedUntil ? "" : process.env.LIFI_API_KEY?.trim();
  const r = await fetch(`${LIFI}${path}`, {
    method: init?.body ? "POST" : "GET",
    signal: AbortSignal.timeout(init?.timeoutMs ?? 20_000),
    headers: { accept: "application/json", ...(init?.body ? { "content-type": "application/json" } : {}), ...(key ? { "x-lifi-api-key": key } : {}) },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const j = await r.json().catch(() => null);
  if (key && (r.status === 401 || r.status === 403 || /unauthori[sz]ed|invalid api key/i.test(String(j?.message ?? "")))) {
    lifiKeyRejectedUntil = Date.now() + 10 * 60_000;
    console.warn("[sui-bridge] LI.FI rejected LIFI_API_KEY - going keyless for 10 min; replace the key");
    return lifi(path, init);
  }
  if (!r.ok) throw Object.assign(new Error(String((j && (j.message || j.error)) || `LI.FI ${r.status}`).slice(0, 200)), { status: r.status });
  return j;
}

/** Same rule as /api/bridge: try with the integrator fee; only a fee-configuration refusal falls back. */
const FEE_REFUSAL = /not configured for collecting fees|1011|\bfee\b/i;
async function withFeeFallback<T>(pair: { from: string; to: string }, run: (fee: { integrator: string; fee?: number }) => Promise<T>): Promise<{ v: T; feeApplied: boolean }> {
  const share = lifiFeeShare(bridgeFeeWaived(pair.from, pair.to)); // 0 for the owner's wallets on both ends
  const integ = lifiFeeIntegrator();
  if (share > 0 && integ) {
    try { return { v: await run({ integrator: integ, fee: share }), feeApplied: true }; }
    catch (e: any) { if (!FEE_REFUSAL.test(String(e?.message ?? ""))) throw e; }
  }
  return { v: await run({ integrator: INTEGRATOR }), feeApplied: false };
}

const sumUsd = (list: unknown) => {
  const v = (Array.isArray(list) ? list : []).map((c: any) => Number(c?.amountUSD)).filter(Number.isFinite);
  return v.length ? String(v.reduce((a, b) => a + b, 0)) : "";
};

type PairIn = { from: string; to: string; amount: string };
type Quoted = {
  tool: string; fromAmount: string; toAmount: string; toAmountMin: string; toDecimals: number; toSymbol: string;
  executionDuration: number; feeCostUSD: string; gasCostUSD: string; platformFeeBps: number; quotedAt: number;
  approvalAddress?: string;
  tx: { kind: "evm"; to: string; data: string; value: string; chainId: number } | { kind: "sui"; bytes: string };
};

async function quoteOne(src: BridgeAsset, dst: BridgeAsset, p: PairIn): Promise<Quoted> {
  const amount = BigInt(p.amount);
  if (src.side === "sui") {
    // Sui source: /v1/quote refuses an unfunded sender outright; routes -> stepTransaction gives
    // the real error ("insufficient balance") or the tx bytes for a funded one.
    const { v: route, feeApplied } = await withFeeFallback(p, async (fee) => {
      const r = await lifi("/advanced/routes", { body: {
        fromChainId: Number(LIFI_SUI), toChainId: Number(lifiChainOf(dst)), fromTokenAddress: lifiTokenOf(src), toTokenAddress: lifiTokenOf(dst),
        fromAmount: p.amount, fromAddress: p.from, toAddress: p.to, options: { integrator: fee.integrator, ...(fee.fee ? { fee: fee.fee } : {}), order: "CHEAPEST" },
      } });
      const first = r?.routes?.[0];
      if (!first) {
        const why = JSON.stringify(r?.unavailableRoutes ?? "").slice(0, 400);
        throw new Error(FEE_REFUSAL.test(why) && fee.fee ? "fee not configured (1011)" : "no route for this pair");
      }
      return first;
    });
    if (!Array.isArray(route.steps) || route.steps.length !== 1) throw new Error("multi-step Sui routes are not supported");
    const step = await lifi("/advanced/stepTransaction", { body: route.steps[0], timeoutMs: 25_000 });
    const bytes = String(step?.transactionRequest?.data ?? "");
    if (!bytes) throw new Error("LI.FI returned no Sui transaction");
    const st = checkSuiTxStatic(bytes, { from: p.from, evmRecipient: p.to });
    if (!st.ok) throw new Error(`refused: ${st.reason}`);
    // the spend: simulate on Sui mainnet and read the sender's balance changes
    const sim = await suiClient({ graphqlUrl: SUI_GRAPHQL_MAINNET, network: "mainnet" }).core.simulateTransaction({ transaction: Uint8Array.from(Buffer.from(bytes, "base64")), include: { balanceChanges: true } });
    if (sim.$kind !== "Transaction") throw new Error(`refused: the route fails on chain (${String((sim.FailedTransaction?.status as any)?.error?.message ?? "simulation failed").slice(0, 120)})`);
    const sp = checkSuiSpend(sim.Transaction.balanceChanges ?? [], { from: p.from, coinType: lifiTokenOf(src), amount, gasBudget: st.gasBudget! });
    if (!sp.ok) throw new Error(`refused: ${sp.reason}`);
    const e = step.estimate ?? {};
    return {
      tool: String(step.tool ?? route.steps[0].tool ?? ""), fromAmount: p.amount, toAmount: String(e.toAmount ?? route.toAmount ?? "0"), toAmountMin: String(e.toAmountMin ?? route.toAmountMin ?? "0"),
      toDecimals: Number(step.action?.toToken?.decimals ?? 0), toSymbol: String(step.action?.toToken?.symbol ?? dst.symbol),
      executionDuration: Number(e.executionDuration ?? 0), feeCostUSD: sumUsd(e.feeCosts), gasCostUSD: sumUsd(e.gasCosts),
      platformFeeBps: feeApplied ? bridgeFeeBps() : 0, quotedAt: Date.now(), tx: { kind: "sui", bytes },
    };
  }
  // EVM source -> Sui: one /v1/quote
  const { v: q, feeApplied } = await withFeeFallback(p, (fee) => lifi(`/quote?${new URLSearchParams({
    fromChain: lifiChainOf(src), toChain: LIFI_SUI, fromToken: lifiTokenOf(src), toToken: lifiTokenOf(dst), fromAmount: p.amount,
    fromAddress: p.from, toAddress: p.to, integrator: fee.integrator, ...(fee.fee ? { fee: String(fee.fee) } : {}),
  })}`));
  const t = q?.transactionRequest;
  if (!t?.to || !t?.data) throw new Error("no route for this pair");
  const tx = { to: String(t.to), data: String(t.data), value: BigInt(t.value ?? "0").toString(), chainId: Number(t.chainId ?? src.chainId), from: t.from ? String(t.from) : undefined };
  const e = q.estimate ?? {};
  const ck = checkEvmLifiTx({ tx, approvalAddress: e.approvalAddress, chainId: src.chainId, native: src.currency === NATIVE_EVM, amount, from: p.from, suiRecipient: p.to });
  if (!ck.ok) throw new Error(`refused: ${ck.reason}`);
  return {
    tool: String(q.tool ?? ""), fromAmount: p.amount, toAmount: String(e.toAmount ?? "0"), toAmountMin: String(e.toAmountMin ?? "0"),
    toDecimals: Number(q.action?.toToken?.decimals ?? 0), toSymbol: String(q.action?.toToken?.symbol ?? dst.symbol),
    executionDuration: Number(e.executionDuration ?? 0), feeCostUSD: sumUsd(e.feeCosts), gasCostUSD: sumUsd(e.gasCosts),
    platformFeeBps: feeApplied ? bridgeFeeBps() : 0, quotedAt: Date.now(), approvalAddress: String(e.approvalAddress ?? ""),
    tx: { kind: "evm", to: tx.to, data: tx.data, value: tx.value, chainId: tx.chainId },
  };
}

async function pool<T, R>(items: T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await f(items[i], i); } }));
  return out;
}

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

export async function POST(req: Request) {
  if (!rateLimit(`suibridge:${callerIp(req)}`, 60)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  let b: any;
  try { b = await readJsonCapped(req, 65_536); } catch { return bad("bad body"); }
  if (!b || typeof b !== "object") return bad("bad body");

  if (b.op === "quotes") {
    const src = typeof b.from === "string" ? findAsset(b.from) : undefined;
    const dst = typeof b.to === "string" ? findAsset(b.to) : undefined;
    if (!src || !dst) return bad("unsupported asset");
    if ((src.side === "sui") === (dst.side === "sui")) return bad("one side must be Sui and the other EVM");
    if (!Array.isArray(b.pairs) || !b.pairs.length || b.pairs.length > MAX) return bad(`1..${MAX} pairs`);
    const pairs: PairIn[] = [];
    for (const [i, x] of (b.pairs as any[]).entries()) {
      const from = String(x?.from ?? ""), to = String(x?.to ?? ""), amount = String(x?.amount ?? "");
      if (src.side === "sui" ? !isSuiAddr(from) : !isEvmAddr(from)) return bad(`pair ${i + 1}: bad sender`);
      if (dst.side === "sui" ? !isSuiAddr(to) : !isEvmAddr(to)) return bad(`pair ${i + 1}: bad recipient`);
      if (!/^\d{1,30}$/.test(amount) || /^0+$/.test(amount)) return bad(`pair ${i + 1}: bad amount`);
      pairs.push({ from, to, amount });
    }
    const results = await pool(pairs, CONCURRENCY, async (p) => {
      try { return { quote: await quoteOne(src, dst, p) }; }
      catch (e: any) { return { error: String(e?.message ?? "quote failed").slice(0, 200) }; }
    });
    return NextResponse.json({ results }, { headers: { "cache-control": "no-store" } });
  }

  if (b.op === "status") {
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > MAX) return bad(`1..${MAX} items`);
    const items: { txHash: string; fromChain: string; toChain: string }[] = [];
    const chainOk = (c: string) => c === LIFI_SUI || /^\d{1,7}$/.test(c);
    for (const x of b.items as any[]) {
      const txHash = String(x?.txHash ?? ""), fromChain = String(x?.fromChain ?? ""), toChain = String(x?.toChain ?? "");
      if (!isTxHash(txHash) || !chainOk(fromChain) || !chainOk(toChain)) return bad("bad status item");
      items.push({ txHash, fromChain, toChain });
    }
    const results = await pool(items, CONCURRENCY, async (it) => {
      try {
        const s = await lifi(`/status?${new URLSearchParams(it)}`, { timeoutMs: 12_000 });
        return { status: String(s?.status ?? "UNKNOWN"), substatus: String(s?.substatus ?? ""), outTx: s?.receiving?.txHash ? String(s.receiving.txHash) : undefined };
      } catch (e: any) {
        // LI.FI answers 404 until it has indexed the source tx
        return { status: e?.status === 404 ? "NOT_FOUND" : "UNKNOWN" };
      }
    });
    return NextResponse.json({ results }, { headers: { "cache-control": "no-store" } });
  }

  return bad("unknown op");
}
