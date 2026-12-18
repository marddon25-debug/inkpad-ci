"use client";
// The S- stocks tab on THIS page: the gate is on (./flag.ts) AND the page is served by starkpad.fun itself (owner: "all
// should be within starkpad.fun", never through another site). Every other host keeps the Soon pill.
import { useSyncExternalStore } from "react";
import { STOCKS_B_ON, stocksBHost } from "./flag";

/** Now, in the browser (hash links and clicks run after mount). false on the server. */
export const stocksBHereNow = (): boolean => STOCKS_B_ON && typeof window !== "undefined" && stocksBHost(window.location.host);

const noSub = () => () => {};
/** For rendering: false on the server and during hydration (the tab row matches the server's HTML), then this host's
 *  answer once mounted. */
export const useStocksBHere = (): boolean => useSyncExternalStore(noSub, stocksBHereNow, () => false);
