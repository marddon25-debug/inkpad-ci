"use client";
// The Limit and Advanced order tickets, loaded when their tab is first opened rather than with every token page:
// the Advanced ticket brings the instant-order signer (viem accounts + secp256k1 + ox, ~40 KB gz together with the
// Limit ticket, measured 2026-11-11 on /token and /terminal), and most visits never leave the Market tab.
import dynamic from "next/dynamic";

const Ticket = () => <div className="skeleton h-40 rounded-xl" aria-hidden />;

export const LimitOrderTicket = dynamic(() => import("./LimitOrderTicket").then((m) => m.LimitOrderTicket), { ssr: false, loading: Ticket });
export const ConditionTicket = dynamic(() => import("./ConditionTicket").then((m) => m.ConditionTicket), { ssr: false, loading: Ticket });
// The TWAP ticket (slices over time): same reason, loaded only when its tab opens.
export const TwapTicket = dynamic(() => import("./TwapTicket").then((m) => m.TwapTicket), { ssr: false, loading: Ticket });
