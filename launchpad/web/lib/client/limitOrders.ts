"use client";
// Browser side of LIVE limit orders (/api/live/orders): place, list and cancel KyberSwap limit
// orders in the user's OWN wallet. The flow is non-custodial end to end:
//   switch network → (exact approval, only when the allowance is short) → sign the EIP-712 order
//   (eth_signTypedData_v4; no gas) → the server relays it to Kyber's book.
// Cancels: gasless (sign a cancel; no gas) or on chain (one cancelBatchOrders tx). Nothing here
// holds keys; every signature and transaction is the wallet's. Ported from the UniPad terminal
// (paperpump lib/live/limits-client.ts), using wagmi actions for the connected wallet.
import { useCallback, useEffect, useRef, useState } from "react";
import { getAccount, switchChain, getWalletClient, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import type { LiveLimitView, OrderSide } from "@/lib/live/orders";

export type StepStatus = "idle" | "pending" | "done" | "failed";
export interface StepState {
  index: number;
  label: string;
  status: StepStatus;
  txHash?: string;
  error?: string;
}
export interface ApproveStep {
  kind: "approve" | "evmTx";
  description: string;
  tx: { to: string; data: string; value: string; from: string };
  chainId?: number;
}
export interface EvmLimitBuild {
  id: string;
  chain: string;
  chainId: number;
  typedData: unknown;
  side: OrderSide;
  token: string;
  tokenIn: { symbol: string; decimals: number };
  tokenOut: { symbol: string; decimals: number };
  makingAmount: string;
  takingAmount: string;
  limitPrice: string;
  limitPriceUsd: number | null;
  quote: { key: string; address: string; symbol: string; usd: number | null };
  feeBps: number;
  feeAsset: string;
  expiresAt: number;
  steps: ApproveStep[];
  warnings: string[];
  blocking: string[];
}

export class LimitError extends Error {}
const errText = (e: unknown): string => {
  const m = String((e as any)?.shortMessage || (e as any)?.message || e || "");
  if (/user rejected|rejected the request|denied/i.test(m)) return "You declined the request in your wallet.";
  return m.slice(0, 200) || "Something went wrong.";
};
export const limitErrorText = errText;

async function post<T>(body: Record<string, unknown>): Promise<T> {
  const r = await fetch(withBase("/api/live/orders"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new LimitError(d?.error || `Request failed (${r.status}).`);
  return d as T;
}

async function ensureChain(chainId: number) {
  const a = getAccount(wagmiConfig);
  if (a.chainId !== chainId) await switchChain(wagmiConfig, { chainId });
}
/** Run the build's approval / on-chain steps (switch handled separately), reporting progress. */
async function runSteps(chainId: number, maker: string, steps: ApproveStep[], onStep: (s: StepState) => void): Promise<string | null> {
  let lastTx: string | null = null;
  for (let index = 0; index < steps.length; index++) {
    const s = steps[index];
    onStep({ index, label: s.description, status: "pending" });
    try {
      const hash = await sendTransaction(wagmiConfig, { account: maker as `0x${string}`, chainId, to: s.tx.to as `0x${string}`, data: s.tx.data as `0x${string}`, value: BigInt(s.tx.value || "0") });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
      lastTx = hash;
      onStep({ index, label: s.description, status: "done", txHash: hash });
    } catch (e) {
      onStep({ index, label: s.description, status: "failed", error: errText(e) });
      throw new LimitError(errText(e));
    }
  }
  return lastTx;
}

// ---- place ----
export interface PlaceInput {
  maker: string;
  chain: string;
  side: OrderSide;
  token: string;
  amount: string;
  limitPriceUsd: number;
  quoteAsset?: string;
  expiresAt?: number;
}
/** Step 1: the server builds and checks the order (nothing is signed yet). */
export function buildLimit(p: PlaceInput): Promise<EvmLimitBuild> {
  const expiresAt = p.expiresAt ? Math.floor(p.expiresAt / 1000) : undefined;
  return post<EvmLimitBuild>({
    action: "create",
    maker: p.maker,
    chain: p.chain,
    side: p.side,
    token: p.token,
    amount: p.amount,
    limitPriceUsd: p.limitPriceUsd,
    ...(p.quoteAsset ? { quoteAsset: p.quoteAsset } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  });
}
/** Step 2: the wallet switches network, approves (if short), signs the order, server relays it. */
export async function signLimit(maker: string, build: EvmLimitBuild, onStep: (s: StepState) => void): Promise<{ orderId: string; txHash: string | null }> {
  if (build.blocking?.length) throw new LimitError(build.blocking[0]);
  await ensureChain(build.chainId);
  const txHash = await runSteps(build.chainId, maker, build.steps, onStep);
  const wallet = await getWalletClient(wagmiConfig, { chainId: build.chainId, account: maker as `0x${string}` });
  let signature = "";
  try {
    signature = String(await wallet.request({ method: "eth_signTypedData_v4" as any, params: [maker as `0x${string}`, JSON.stringify(build.typedData)] as any }));
  } catch (e) {
    throw new LimitError(errText(e));
  }
  if (!/^0x[0-9a-fA-F]{130,}$/.test(signature)) throw new LimitError("Your wallet returned no signature.");
  const r = await post<{ orderId: number }>({ action: "submit", id: build.id, maker, signature });
  return { orderId: String(r.orderId), txHash };
}

// ---- cancel ----
export async function cancelLiveLimit(o: LiveLimitView, maker: string, mode: "gasless" | "onchain", onStep: (s: StepState) => void = () => {}): Promise<{ note: string }> {
  const orderIds = [Number(o.id)];
  if (mode === "onchain") {
    const r = await post<{ steps: ApproveStep[] }>({ action: "cancel-onchain", maker, chain: o.chain, orderIds });
    const chainId = r.steps[0]?.chainId ?? 0;
    if (chainId) await ensureChain(chainId);
    await runSteps(chainId, maker, r.steps, onStep);
    return { note: "Cancelled on chain." };
  }
  const { typedData } = await post<{ typedData: { domain?: { chainId?: string | number } } }>({ action: "cancel-sign", maker, chain: o.chain, orderIds });
  const cid = Number(typedData?.domain?.chainId);
  if (cid > 0) await ensureChain(cid);
  const wallet = await getWalletClient(wagmiConfig, { chainId: cid, account: maker as `0x${string}` });
  let signature = "";
  try {
    signature = String(await wallet.request({ method: "eth_signTypedData_v4" as any, params: [maker as `0x${string}`, JSON.stringify(typedData)] as any }));
  } catch (e) {
    throw new LimitError(errText(e));
  }
  const r = await post<{ orders: { id: number; cancelsAt: number }[] }>({ action: "cancel", maker, chain: o.chain, orderIds, signature });
  const at = r.orders?.[0]?.cancelsAt || 0;
  return {
    note:
      at > Date.now()
        ? `Cancelling: KyberSwap stops co-signing fills; final by ${new Date(at).toLocaleTimeString()} (a fill already signed may still land). Cancel on chain for an immediate stop.`
        : "Cancelled (gasless).",
  };
}

// ---- list ----
export async function listLiveLimits(maker: string, status: "active" | "history", signal?: AbortSignal): Promise<LiveLimitView[]> {
  const r = await fetch(withBase(`/api/live/orders?maker=${encodeURIComponent(maker)}&status=${status}`), { signal, cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new LimitError(d?.error || `Request failed (${r.status}).`);
  return (d.orders as LiveLimitView[]) || [];
}
export const refreshLiveLimits = () => {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("unipad:live-limits"));
};
/** Polls one wallet's live limit orders (open + history). Refetches on 'unipad:live-limits'. */
export function useLiveLimits(maker: string | undefined, interval = 20000) {
  const [data, setData] = useState<{ open: LiveLimitView[]; history: LiveLimitView[] } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(0);
  const retry = useCallback(() => setKey((k) => k + 1), []);
  useEffect(() => {
    setData(null);
    setError("");
    if (!maker) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const ctrl = new AbortController();
    async function run() {
      clearTimeout(timer);
      if (!active || (typeof document !== "undefined" && document.hidden)) return;
      setBusy(true);
      try {
        const [open, history] = await Promise.all([
          listLiveLimits(maker!, "active", ctrl.signal),
          listLiveLimits(maker!, "history", ctrl.signal).catch(() => [] as LiveLimitView[]),
        ]);
        if (active) {
          setData({ open, history });
          setError("");
        }
      } catch (e) {
        if (active && (e as Error).name !== "AbortError") setError((e as Error).message);
      } finally {
        if (active) {
          setBusy(false);
          timer = setTimeout(run, interval);
        }
      }
    }
    const vis = () => {
      if (typeof document === "undefined" || !document.hidden) void run();
    };
    void run();
    document.addEventListener("visibilitychange", vis);
    window.addEventListener("unipad:live-limits", vis);
    return () => {
      active = false;
      ctrl.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", vis);
      window.removeEventListener("unipad:live-limits", vis);
    };
  }, [maker, interval, key]);
  return { data, error, busy, retry };
}
