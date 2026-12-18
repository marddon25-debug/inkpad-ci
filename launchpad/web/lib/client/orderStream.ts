"use client";
// One /api/live/stream EventSource for a wallet's armed tokens on one chain (Sui, Starknet): the watcher's
// own price the moment it reads it (`p`), and, with the order capability, this wallet's order changes (`o`).
// `ok` is false until the server says `ready`, and goes false when the stream is refused (flag off, 401,
// 429, 503, an old server): the caller then keeps its polls, and the stream is retried after RETRY_MS.
// The same contract lib/client/conditions.ts uses for Arc.
import { useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import type { ConditionOrder } from "@/lib/live/conditionTypes";

const RETRY_MS = 30_000;

export function useOrderStream(
  chain: string,
  /** Canonical token keys, comma-joined and sorted ("" = no stream). */
  tokens: string,
  maker: string | undefined,
  auth: string | null,
  onPrice: (token: string, priceUsd: number, mcapUsd: number) => void,
  onOrder: (o: ConditionOrder) => void,
): { ok: boolean; withOrders: boolean } {
  const [ok, setOk] = useState(false);
  const [retry, setRetry] = useState(0);
  const priceRef = useRef(onPrice);
  priceRef.current = onPrice;
  const orderRef = useRef(onOrder);
  orderRef.current = onOrder;
  useEffect(() => {
    setOk(false);
    if (!tokens || typeof window === "undefined" || typeof EventSource === "undefined") return;
    const qs = new URLSearchParams({ chain, tokens: tokens.split(",").slice(0, 20).join(",") });
    if (maker && auth) { qs.set("maker", maker); qs.set("auth", auth); }
    const es = new EventSource(withBase(`/api/live/stream?${qs}`));
    let timer: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("ready", () => setOk(true));
    es.addEventListener("p", (e) => {
      try { const d = JSON.parse((e as MessageEvent).data); priceRef.current(String(d.t), Number(d.p), Number(d.m)); } catch { /* malformed */ }
    });
    es.addEventListener("o", (e) => {
      try { orderRef.current(JSON.parse((e as MessageEvent).data) as ConditionOrder); } catch { /* malformed */ }
    });
    es.onerror = () => {
      setOk(false);
      // CLOSED = refused: the caller polls; try again later. CONNECTING = the browser reconnects by itself.
      if (es.readyState === EventSource.CLOSED) timer = setTimeout(() => setRetry((n) => n + 1), RETRY_MS);
    };
    return () => { es.close(); clearTimeout(timer); };
  }, [chain, tokens, maker, auth, retry]);
  return { ok, withOrders: ok && !!maker && !!auth };
}

/** Merge one pushed order into an open / history pair (the shape the hooks keep). */
export function mergeOrder(open: ConditionOrder[], history: ConditionOrder[], o: ConditionOrder): { open: ConditionOrder[]; history: ConditionOrder[] } {
  const active = o.status === "armed" || o.status === "triggered";
  const restOpen = open.filter((x) => x.id !== o.id), restHist = history.filter((x) => x.id !== o.id);
  return active ? { open: [o, ...restOpen], history: restHist } : { open: restOpen, history: [o, ...restHist] };
}
