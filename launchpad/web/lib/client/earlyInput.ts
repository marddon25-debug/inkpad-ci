// Typing and taps BEFORE hydration, kept instead of lost (2026-11-11). The first screen of every page is server-rendered,
// so on a slow phone its inputs and buttons are on screen seconds before React hydrates them (/swap: input at 0.7 s,
// hydration at 4.7 s on a throttled Moto G4). Until then an amount typed there was wiped to "" when React hydrated
// (the controlled value wins), and a tap on the token picker or Connect did nothing.
//
// EARLY_INPUT_SCRIPT (inlined in app/layout.tsx's <head>, runs before any React code) only RECORDS, and only for
// elements React has not hydrated yet and that opt in:
//   - <input data-early="<id>">: the last value typed there;
//   - <button data-early-click="<id>">: that it was tapped.
// useEarlyReplay (mounted once in components/Providers.tsx, whose effects run after the whole tree's) then restores each
// value through the native setter + an "input" event, so the component's own onChange applies it with its own rules,
// and re-clicks each tapped element, so its own onClick runs. Opt in ONLY for harmless controls (amount fields, token
// pickers, Connect): never a Swap/Buy/Sell/Confirm button, so a replay can never place a trade.

/** Recorder: plain ES5, no dependencies, inlined as-is. It also marks <html data-wallet-saved> when this browser
 *  remembers a wallet (lib/client/wallets/core.ts STORE_KEY), so the server-rendered header shows the right control
 *  before hydration: a live "Connect" for a new visitor, the quiet placeholder for one who is about to reconnect
 *  (components/wallet/WalletButton.tsx, app/globals.css .wallet-pre-*). */
export const EARLY_INPUT_SCRIPT = `(function(){try{var r=localStorage.getItem("unipad:wallets:v1");if(r&&/"nets":\\{"/.test(r))document.documentElement.setAttribute("data-wallet-saved","1")}catch(e){}var q=window.__early={v:{},c:[]};function live(t){for(var k in t){if(k.indexOf("__reactProps")===0)return true}return false}
document.addEventListener("input",function(e){var t=e.target;if(!t||!t.getAttribute)return;var id=t.getAttribute("data-early");if(id&&!live(t))q.v[id]=t.value},true);
document.addEventListener("click",function(e){var t=e.target&&e.target.closest?e.target.closest("[data-early-click]"):null;if(!t||live(t))return;var id=t.getAttribute("data-early-click");if(id&&q.c.indexOf(id)<0)q.c.push(id)},true)})();`;

type EarlyQueue = { v: Record<string, string>; c: string[] };

const hydrated = (el: Element) => Object.keys(el).some((k) => k.startsWith("__reactProps"));

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** A restored value can be cleared by the page's own state settling right after hydration (the embedded bridges reset
 *  their amount when their From/To props arrive, one render later). For 1.5 s, an emptied field gets the value back once
 *  more, unless the user has typed, tapped or pressed a key since. The id carries the field's label (e.g. "bridge-amount-Amount of USDC"),
 *  so a field that now belongs to another token is a different id and is never filled with the old amount. */
function keep(id: string, v: string) {
  let touched = false;
  const mark = (e: Event) => { if (e.isTrusted) touched = true; };
  // any real input, tap or key ends it: a direction swap or a new pick may clear the amount on purpose
  const evs = ["input", "pointerdown", "keydown"] as const;
  for (const t of evs) document.addEventListener(t, mark, true);
  const check = (left: number) => {
    const el = document.querySelector<HTMLInputElement>(`[data-early="${CSS.escape(id)}"]`);
    if (!touched && el && hydrated(el) && el.value === "") setNativeValue(el, v);
    if (left > 0 && !touched) setTimeout(() => check(left - 1), 300);
    else for (const t of evs) document.removeEventListener(t, mark, true);
  };
  setTimeout(() => check(4), 300);
}

/** Apply what the recorder kept. Elements still unhydrated (a lazy part of the page) are retried a few times. */
export function replayEarly(attempt = 0): void {
  if (typeof window === "undefined") return;
  const q = (window as unknown as { __early?: EarlyQueue }).__early;
  if (!q) return;
  let pending = false;
  for (const id of Object.keys(q.v)) {
    const el = document.querySelector<HTMLInputElement>(`[data-early="${CSS.escape(id)}"]`);
    if (!el || !hydrated(el)) { pending = true; continue; }
    const v = q.v[id];
    delete q.v[id];
    if (v && el.value !== v) setNativeValue(el, v);
    if (v) keep(id, v);
  }
  const left: string[] = [];
  for (const id of q.c) {
    const el = document.querySelector<HTMLElement>(`[data-early-click="${CSS.escape(id)}"]`);
    if (!el || !hydrated(el)) { left.push(id); continue; }
    el.click();
  }
  q.c = left;
  if ((pending || left.length) && attempt < 8) setTimeout(() => replayEarly(attempt + 1), 250);
  else { q.v = {}; q.c = []; } // whatever never hydrated is dropped, never applied late
}
