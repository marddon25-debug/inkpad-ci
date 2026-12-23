"use client";
// How the bridge's parts listen: the transfers, the quotes, what the wallet holds, prices, a clock. The work itself is in
// lib/inkpad/bridge.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { getAddress } from "viem";
import { useHub } from "@/lib/client/wallets/useWallets";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { chainOf, INK_ID, type Addr } from "@/lib/inkpad/bridge/chains";
import { book, market, onPrices, pricesNow, purse, quotes, readGas, readPrices, runner } from "@/lib/inkpad/bridge/engine";
import { REST, type State } from "@/lib/inkpad/bridge/many";
import { EMPTY, type View } from "@/lib/inkpad/bridge/race";
import type { Seen } from "@/lib/inkpad/bridge/list";
import type { Sent } from "@/lib/inkpad/bridge/sent";
import type { Prices } from "@/lib/inkpad/bridge/show";
import { heldKey, lookAt, lookList, type Person } from "@/lib/inkpad/bridge/wallet";
import { inkIsSecret } from "@/lib/inkpad/secrets";

const NONE: readonly Sent[] = [], NO_PRICES: Prices = {};
export const useBook = (): readonly Sent[] => useSyncExternalStore(book.subscribe, book.all, () => NONE);
export const useView = (): View => useSyncExternalStore(quotes.subscribe, quotes.get, () => EMPTY);
export const useRunner = (): State => useSyncExternalStore(runner.subscribe, runner.get, () => REST);

/** The connected wallet, in its checked form. */
export function useOwner(): Addr | null {
  const a = useHub().conns.evm?.address;
  return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? getAddress(a) : null;
}

export interface Held { of(chainId: number, coin: string): bigint | null; knows(chainId: number): boolean }
/** What the wallet holds on these chains, read again now and then, and at once after something moved. null = not read. */
export function useHeld(owner: Addr | null, chains: readonly number[]): Held {
  useSyncExternalStore(purse.subscribe, purse.version, () => 0);
  const ids = chains.join();
  useEffect(() => {
    if (!owner || !ids) return;
    const look = () => void purse.look(owner, ids.split(",").map(Number));
    look();
    return visiblePoll(look, 5_000);
  }, [owner, ids]);
  // a transfer that left or landed changes what both sides hold
  const all = useBook(), seen = useRef(new Map<string, string>());
  useEffect(() => {
    let moved = false;
    for (const s of all) {
      const was = seen.current.get(s.id), now = `${s.at}${s.minedAt}`;
      if (was === now) continue;
      seen.current.set(s.id, now);
      if (was !== undefined) { purse.stale(s.from); purse.stale(s.to); moved = true; }
    }
    if (moved && owner && ids) void purse.look(owner, ids.split(",").map(Number));
  }, [all, owner, ids]);
  return { of: (chainId, coin) => purse.of(owner, chainId, heldKey(chainId, coin)), knows: (chainId) => purse.knows(owner, chainId) };
}

/** The price of gas on a chain, asked again while the page is in view. null = not known. */
export function useGas(chainId: number): bigint | null {
  const [, beat] = useState(0);
  useEffect(() => {
    let on = true;
    const read = () => void readGas(chainId).then(() => { if (on) beat((n) => n + 1); });
    read();
    const stop = visiblePoll(read, 5_000);
    return () => { on = false; stop(); };
  }, [chainId]);
  return market.gas.get(chainId)?.price ?? null;
}

/** Dollar prices of ETH, BTC and the coins gas is paid in on these chains. */
export function usePrices(chains: readonly number[], more: readonly string[] = []): Prices {
  const p = useSyncExternalStore(onPrices, pricesNow, () => NO_PRICES);
  const want = [...new Set(["ETH", ...more, ...chains.map((id) => chainOf(id)?.gas ?? "ETH")])].join();
  useEffect(() => { const read = () => void readPrices(want.split(",")); read(); return visiblePoll(read, 5_000); }, [want]);
  return p;
}

/** The time, every `ms` while it is wanted. 0 on the server and in the first picture: ages come a moment later. */
export function useClock(ms: number | null): number {
  const [t, set] = useState(0);
  useEffect(() => { if (ms === null) return; set(Date.now()); const i = setInterval(() => set(Date.now()), ms); return () => clearInterval(i); }, [ms]);
  return t;
}

/** Room for a second column beside the card (known after the first picture). */
export function useWide(): boolean {
  return useSyncExternalStore((f) => { const m = matchMedia("(min-width: 1024px)"); m.addEventListener("change", f); return () => m.removeEventListener("change", f); }, () => matchMedia("(min-width: 1024px)").matches, () => false);
}

/** A figure is never cut: it gets smaller until it fits beside the coin. */
export function useFit(el: RefObject<HTMLElement | null>, text: string): void {
  const fit = useCallback(() => {
    const e = el.current;
    if (!e) return;
    e.style.fontSize = "";
    const room = e.clientWidth, need = e.scrollWidth;
    if (need > room && room > 0) e.style.fontSize = `${Math.max(13, Math.floor((parseFloat(getComputedStyle(e).fontSize) * room) / need))}px`;
  }, [el]);
  // (after the paint would be too late: the figure would jump)
  useLayoutEffect(fit, [fit, text]);
  useEffect(() => {
    const e = el.current;
    if (!e) return;
    const o = new ResizeObserver(fit);
    o.observe(e);
    void document.fonts?.ready.then(fit);
    return () => o.disconnect();
  }, [el, fit]);
}

/** Where the one button is. On a phone it floats above the tab bar (or the number pad) while the card is longer than the
 *  screen: "up", and "over" when it covers the figure of what arrives. "" when it is in its own place. */
export function useDock(dock: RefObject<HTMLElement | null>, idle: boolean, figure?: RefObject<HTMLElement | null>): "" | "up" | "over" {
  const [up, set] = useState<"" | "up" | "over">("");
  useEffect(() => {
    const el = dock.current, phone = matchMedia("(max-width: 767px)");
    if (!el || idle) return set("");
    let f = 0;
    const look = () => {
      f = 0;
      // (at rest the line under it follows closely; further away, the button has left its place)
      const next = el.nextElementSibling?.getBoundingClientRect(), floats = phone.matches && !!next && next.top - el.getBoundingClientRect().bottom > 20;
      const fig = figure?.current?.getBoundingClientRect(), go = el.querySelector("button.ib-go")?.getBoundingClientRect();
      set(!floats ? "" : fig && go && fig.bottom > go.top - 30 ? "over" : "up");
    };
    const soon = () => { f ||= requestAnimationFrame(look); };
    look();
    const size = new ResizeObserver(soon), view = window.visualViewport;
    if (el.parentElement) size.observe(el.parentElement);
    window.addEventListener("scroll", soon, { passive: true }); window.addEventListener("resize", soon); view?.addEventListener("resize", soon);
    return () => { cancelAnimationFrame(f); size.disconnect(); window.removeEventListener("scroll", soon); window.removeEventListener("resize", soon); view?.removeEventListener("resize", soon); };
  }, [dock, idle, figure]);
  return up;
}

/** What did not read is asked again after these pauses, and then every minute. */
const RETRY_MS = [2_000, 5_000, 15_000], pauseOf = (n: number) => RETRY_MS[n] ?? 60_000;
export type Look = { state: "none" | "asking" | "unread" } | ({ state: "read" } & Person);
/** What the chain says about an address money may go to. */
export function useLook(chainId: number, who: Addr | null): Look {
  const key = who ? `${chainId}:${who}` : "", [got, set] = useState<{ key: string; look: Look }>({ key: "", look: { state: "none" } });
  useEffect(() => {
    if (!who) return;
    let on = true, t: ReturnType<typeof setTimeout>;
    const ask = (n: number) => void lookAt(chainId, who).then((p) => {
      if (!on) return;
      set({ key, look: p ? { state: "read", ...p } : { state: "unread" } });
      if (!p) t = setTimeout(() => ask(n + 1), pauseOf(n));
    });
    t = setTimeout(() => ask(0), 200);
    return () => { on = false; clearTimeout(t); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return !who ? { state: "none" } : got.key === key ? got.look : { state: "asking" };
}
/** The same for a list of wallets, each asked once. */
export function useLooks(chainId: number, list: readonly Addr[]): (who: Addr) => Seen["look"] {
  const [got, set] = useState<ReadonlyMap<string, Seen["look"]>>(new Map()), id = (a: Addr) => `${chainId}:${a.toLowerCase()}`, key = list.map(id).join();
  useEffect(() => {
    const due = list.filter((a) => got.get(id(a))?.state !== "read");
    if (!due.length) return;
    let on = true, t: ReturnType<typeof setTimeout>;
    const ask = async (who: readonly Addr[], n: number) => {
      const said = await lookList(chainId, who);
      if (!on) return;
      set((m) => { const x = new Map(m); for (const a of who) { const p = said.get(a.toLowerCase()); x.set(id(a), p ? { state: "read", ...p } : { state: "unread" }); } return x; });
      const left = who.filter((a) => !said.has(a.toLowerCase()));
      if (left.length) t = setTimeout(() => void ask(left, n + 1), pauseOf(n));
    };
    t = setTimeout(() => void ask(due, 0), 300);
    return () => { on = false; clearTimeout(t); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return (a) => got.get(id(a)) ?? { state: "asking" };
}

/** Small pieces kept for this tab: a wallet app on a phone can make the page start over. (never a wallet's key, which somebody may
 *  have put into a field for an address) */
export const keep = {
  get(name: string): string { try { const v = sessionStorage.getItem(`inklauncher:bridge:${name}`) ?? ""; if (!inkIsSecret(v)) return v; keep.set(name, ""); } catch { /* nothing is kept */ } return ""; },
  set(name: string, v: string): void { try { sessionStorage.setItem(`inklauncher:bridge:${name}`, inkIsSecret(v) ? "" : v); } catch { /* kept on the page only */ } },
};
export function useKept(name: string): [string, (v: string) => void] {
  const [v, set] = useState("");
  useEffect(() => { const was = keep.get(name); if (was) set(was); }, [name]);
  return [v, useCallback((x: string) => { set(x); keep.set(name, x); }, [name])];
}
export const FAR_FIRST: readonly number[] = [INK_ID, 8453, 1, 42161, 10, 130];
