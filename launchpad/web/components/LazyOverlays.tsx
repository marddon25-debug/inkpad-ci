"use client";
// Site-chrome overlays that render nothing until client data says so (an order trigger is ready, the AI chat key
// answered): their code loads after hydration in its own chunk instead of in every page's first-load bundle.
// The two order overlays work for a connected EVM wallet only (both start from wagmi's useAccount().address and do
// nothing without one), so their chunks (~78 KB gzip, 2026-12-08 speed audit) are not even downloaded until a wallet
// connects. wagmi runs with `ssr: true` (lib/wagmi.ts): the address is unset on the server and on the first client
// render, so this gate never changes the hydrated HTML.
import dynamic from "next/dynamic";
import { useAccount } from "wagmi";

const OrderAlertsLazy = dynamic(() => import("@/components/account/OrderAlerts").then((m) => m.OrderAlerts), { ssr: false });
// Instant mode's executor: renders nothing; trades the in-tab trading wallet's fired orders on any page while it is open.
const InstantRunnerLazy = dynamic(() => import("@/components/orders/Instant").then((m) => m.InstantRunner), { ssr: false });

/** Watched-order alerts for the connected EVM wallet (nothing, and no download, without one). */
export function OrderAlerts() {
  return useAccount().address ? <OrderAlertsLazy /> : null;
}
/** The trading wallet's runner: that wallet opens from the connected EVM wallet, so there is none before a connect. */
export function InstantRunner() {
  return useAccount().address ? <InstantRunnerLazy /> : null;
}
// Not gated: the chat shows its button to visitors with no wallet too (it fills a ticket; signing comes later).
export const AiTradeChat = dynamic(() => import("@/components/ai/AiTradeChat").then((m) => m.AiTradeChat), { ssr: false });
