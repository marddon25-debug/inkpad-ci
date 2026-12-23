// What inkpad-second-bridge.test.mjs plays in: a browser without a screen, a wallet that answers as it is told, and a very
// small React that runs the bridge's real components. No network, no key. Loaded through inkpad-launchfix-hook.mjs.
// INK_WEB names another copy of the web folder to load, to see a test fail on the code from before.
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as WAGMI from "wagmi";

export const WEB = path.resolve(process.env.INK_WEB || path.join(import.meta.dirname, ".."));
Object.assign(process.env, { NEXT_PUBLIC_CHAINS: "ink-mainnet", NEXT_PUBLIC_BASE_PATH: "/launchpad", NEXT_PUBLIC_INKPAD_HOSTS: "inklauncher.fun", VERCEL: "1" });
register(new URL("./inkpad-launchfix-hook.mjs", import.meta.url), { data: { web: WEB, world: import.meta.url, plain: {
  "server-only": "export {}", "next/cache": "export const unstable_cache = (f) => f; export const revalidateTag = () => {}; export const revalidatePath = () => {}; export const unstable_noStore = () => {};",
  "next/link": 'export default "a"', "next/dynamic": "export default () => () => null",
}, stubs: ["react", "react/jsx-runtime", "wagmi", "@/lib/client/wallets/hub", "@/lib/client/wallets/useWallets", "@/components/ChainLogo", "@/components/TokenAvatar", "@/components/Toast", "@/lib/client/cctpBridge"] } });

// ---- the browser ------------------------------------------------------------------------------------------------------------------
const none = () => {}, box = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
export const tab = { hidden: false, ears: new Map() };
const ears = { addEventListener: (k, f) => { tab.ears.set(k, [...(tab.ears.get(k) ?? []), f]); }, removeEventListener: (k, f) => { tab.ears.set(k, (tab.ears.get(k) ?? []).filter((x) => x !== f)); }, dispatchEvent: (e) => { happens(e.type, e); return true; } };
export const happens = (k, e = {}) => { for (const f of [...(tab.ears.get(k) ?? [])]) f(e); };
Object.assign(globalThis, ears, {
  window: globalThis, localStorage: box(), sessionStorage: box(), matchMedia: () => ({ matches: false, addEventListener: none, removeEventListener: none }), location: { origin: "https://inklauncher.fun", hostname: "inklauncher.fun", href: "https://inklauncher.fun/ink/bridge", pathname: "/ink/bridge", search: "", hash: "" },
  history: { state: null, replaceState(_state, _title, to) { const u = new URL(to, location.origin); Object.assign(location, { pathname: u.pathname, search: u.search, hash: u.hash, href: u.href }); } },
  ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: (f) => setTimeout(f, 1), cancelAnimationFrame: clearTimeout, getComputedStyle: () => ({ fontSize: "20px" }),
  document: { get visibilityState() { return tab.hidden ? "hidden" : "visible"; }, get hidden() { return tab.hidden; }, ...ears, documentElement: { style: {} }, body: {}, activeElement: null },
});
/** The clocks of the page go `n` times as fast while `f` runs. */
export async function fast(n, f) {
  const was = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
  globalThis.setTimeout = (g, ms = 0, ...a) => was.setTimeout(g, ms / n, ...a); globalThis.setInterval = (g, ms = 0, ...a) => was.setInterval(g, Math.max(1, ms / n), ...a);
  try { return await f(was.setTimeout); } finally { Object.assign(globalThis, was); }
}

// ---- the parts that are stood in for ----------------------------------------------------------------------------------------------
export const wallet = { address: null, chainId: 8453, solana: null };
export const { createConfig, createConnector, createStorage, fallback, http } = WAGMI;
export const useAccount = () => ({ address: wallet.address ?? undefined, chainId: wallet.chainId });
export const openWalletSheet = none, useHub = () => ({ conns: { evm: wallet.address ? { address: wallet.address } : undefined, ...(wallet.solana ? { solana: { address: wallet.solana, name: "Phantom" } } : {}) } }), getHub = useHub, subscribeHub = () => none;
export const ChainLogo = () => null, RemoteImg = () => null, TokenAvatar = () => null;
export const loadTransfers = () => [], laneById = () => undefined, txUrl = () => undefined; // (Circle's own list: another part of the site)
/** the little notes that pop up */
export const notes = [], useToast = () => (t) => { notes.push(t.text); };

// ---- React, as much of it as these parts use --------------------------------------------------------------------------------------
let cur = null, dirty = false, effects = [], ids = 0;
export const Fragment = Symbol.for("fragment");
export const jsx = (type, props, key) => ({ $$: 1, type, props: props ?? {}, key: key ?? null }), jsxs = jsx;
export const createElement = (type, props, ...c) => jsx(type, { ...props, ...(c.length ? { children: c.length === 1 ? c[0] : c } : {}) }, props?.key);
const slot = (mk) => { const i = cur.i++; if (!(i in cur.h)) cur.h[i] = mk(); return cur.h[i]; }, same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
export function useState(first) {
  const s = slot(() => { const x = { v: typeof first === "function" ? first() : first }; x.set = (n) => { const v = typeof n === "function" ? n(x.v) : n; if (!Object.is(v, x.v)) { x.v = v; dirty = true; } }; return x; });
  return [s.v, s.set];
}
export const useRef = (v) => slot(() => ({ current: v }));
export function useMemo(f, d) { const x = slot(() => ({})); if (!("v" in x) || !same(x.d, d)) { x.v = f(); x.d = d; } return x.v; }
export const useCallback = (f, d) => useMemo(() => f, d);
const effect = (first) => (f, d) => { const x = slot(() => ({ effect: true })); if (!x.ran || !same(x.d, d)) { x.d = d; x.ran = true; effects.push([first, x, f]); } };
export const useEffect = effect(1), useLayoutEffect = effect(0);
export function useSyncExternalStore(sub, get) { const [, beat] = useState(0), v = get(), r = useRef(v); r.current = v; useEffect(() => sub(() => { if (!Object.is(get(), r.current)) beat((n) => n + 1); }), [sub]); return v; }
export const useId = () => useRef(`:${ids++}:`).current;
export const createContext = (v) => ({ v, Provider: ({ children }) => children }), useContext = (c) => c.v, memo = (x) => x, forwardRef = (x) => (p) => x(p, null), useTransition = () => [false, (f) => f()], useReducer = (r, a) => { const [s, set] = useState(a); return [s, (x) => set((p) => r(p, x))]; }, useDeferredValue = (v) => v, startTransition = (f) => f(), lazy = () => () => null, Suspense = ({ children }) => children;
export const isValidElement = (x) => !!x && x.$$ === 1, Children = { toArray: (c) => [c].flat(9).filter((x) => x !== null && x !== undefined && x !== false) };
export default { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, useId, createContext, useContext, memo, forwardRef };

/** Puts one component on the page and says what stands there. */
export function mount(C, props) {
  const live = new Map(); let tree = [], at = { type: C, props, $$: 1, key: null };
  const walk = (n, where, seen) => {
    if (n === null || n === undefined || typeof n === "boolean") return [];
    if (Array.isArray(n)) return n.flatMap((c, i) => walk(c, `${where}/${c?.key ?? i}`, seen));
    if (n.$$ !== 1) return [String(n)];
    if (typeof n.type === "symbol") return walk(n.props.children, `${where}/f`, seen);
    if (typeof n.type !== "function") return [{ type: n.type, props: n.props, kids: walk(n.props.children, `${where}/${n.type}`, seen) }];
    const id = `${where}<${n.type.name}>`; let me = live.get(id);
    if (!me || me.type !== n.type) live.set(id, (me = { h: [], type: n.type }));
    seen.add(id); me.i = 0;
    const before = cur; cur = me; let out; try { out = n.type(n.props); } finally { cur = before; }
    return walk(out, id, seen);
  };
  const flush = () => {
    for (let n = 0; n < 60; n++) {
      dirty = false; effects = []; const seen = new Set(); tree = walk(at, "", seen);
      for (const [id, me] of [...live]) if (!seen.has(id)) { for (const x of me.h) if (x?.effect) x.off?.(); live.delete(id); }
      const run = effects.sort((a, b) => a[0] - b[0]); effects = [];
      for (const [, x] of run) { const off = x.off; x.off = undefined; off?.(); }
      for (const [, x, f] of run) { const off = f(); x.off = typeof off === "function" ? off : undefined; }
      if (!dirty) return;
    }
    throw new Error("the page never comes to rest");
  };
  const all = (l = tree, out = []) => { for (const n of l) if (typeof n === "object") { out.push(n); all(n.kids, out); } return out; };
  const text = (n = tree) => (typeof n === "string" ? n : (Array.isArray(n) ? n : n.kids).map(text).join(!Array.isArray(n) && /^(div|p|li|tr|section|ul|ol|small|label)$/.test(n.type) ? " " : "")).replace(/\s+/g, " ");
  const sleep = globalThis.setTimeout, event = (value) => ({ preventDefault() {}, stopPropagation() {}, target: { value, checked: value }, currentTarget: { value } });
  const settle = async (ms = 10) => { const end = performance.now() + ms; do { await new Promise((r) => sleep(r, 2)); if (dirty) flush(); } while (performance.now() < end); };
  const find = (f) => all().find(f), button = (words) => find((n) => n.type === "button" && (typeof words === "string" ? text(n).trim() === words : words.test(text(n))));
  flush();
  return {
    text, all, find, button, settle,
    async click(n, ms) { if (!n) throw new Error(`nothing to press there; the page says: ${text()}`); if (n.props.disabled) throw new Error(`"${text(n).trim()}" cannot be pressed`); n.props.onClick(event()); if (dirty) flush(); await settle(ms); },
    async put(n, value, ms) { n.props.onChange(event(value)); if (dirty) flush(); await settle(ms); },
    async show(p) { at = { ...at, props: { ...at.props, ...p } }; flush(); await settle(); },
    /** waits until something is so, at most so many of the wall's milliseconds (on a busy machine: until it had its turns too) */
    async until(is, what, ms = 4_000) { for (let n = 0, end = performance.now() + ms; ; n++) { const v = is(); if (v) return v; if (performance.now() > end && n > ms / 12) throw new Error(`${what}; the page says: ${text()}`); await settle(4); } },
    close() { for (const me of live.values()) for (const x of me.h) if (x?.effect) x.off?.(); live.clear(); },
  };
}
