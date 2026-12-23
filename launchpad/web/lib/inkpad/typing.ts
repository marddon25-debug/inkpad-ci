// Typing on a phone, for every INK page at once.
//
// 1. Numbers as people type them. A phone's number pad gives the comma of its region, and in some regions its own digits.
//    The fields here read 0-9 and a dot and dropped the rest, so "1,5" became 15. A number is put into plain form
//    before its field sees it.
// 2. The keyboard. While one is open, <html> carries data-typing (the bars at the foot of the screen step aside) and
//    --ink-kb, the height it covers (a sheet stands on top of it).
// 3. Its last key. "Done" puts the pad away; on a real keyboard Enter goes on to Buy or Sell, and the next Enter presses it.
// No imports. Mounted once, by components/inkpad/InkStage.tsx (InkTouch).

const EAST = /[\u0660-\u0669\u06F0-\u06F9]/g;
/** Whether a lone comma is this reader's decimal sign. */
export type Comma = "decimal" | "group";

/** A number field's text in plain form. `whole`: it arrived in one piece (pasted), so its last separator is the decimal
 *  one; typed, a comma after a dot is a slip and is left out. */
export function plainNumber(text: string, comma: Comma, whole = false): string {
  const small = whole ? /^\s*(\d*)[.,]?(\d*)[eE]([+-]?\d{1,2})\s*$/.exec(text) : null; // 2.5e-7, as a program writes it
  if (small && (small[1] || small[2])) {
    const digits = small[1] + small[2], at = small[1].length + Number(small[3]);
    const padded = at <= 0 ? "0".repeat(1 - at) + digits : digits.padEnd(at, "0"), cut = Math.max(1, at);
    return `${padded.slice(0, cut)}.${padded.slice(cut)}`.replace(/\.?0*$/, "").replace(/^0+(?=\d)/, "");
  }
  let s = text.replace(EAST, (c) => String(c.charCodeAt(0) & 15)).replace(/\u066B/g, ".").replace(/\u066C/g, "").replace(/\u060C/g, ",");
  const at = s.lastIndexOf(","), dot = s.lastIndexOf(".");
  if (at >= 0) {
    if (dot >= 0) s = whole && at > dot && s.indexOf(",") === at ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
    else if (s.indexOf(",") !== at) s = s.replace(/,/g, ""); // 1,250,000
    else s = s.replace(",", comma === "decimal" || /^\s*0*,/.test(s) ? "." : ""); // (0,5 can only be a half)
  }
  const first = s.indexOf(".");
  if (first >= 0) s = s.slice(0, first + 1) + s.slice(first + 1).replace(/\./g, "");
  return s.replace(/^\s*\./, "0.").replace(/^\s*0+(?=\d)/, "");
}

/** The decimal sign of the reader's own language. */
export function commaOf(language: string | undefined): Comma {
  try { return new Intl.NumberFormat(language).formatToParts(1.5).some((p) => p.type === "decimal" && p.value !== ".") ? "decimal" : "group"; } catch { return "group"; }
}

/** What Enter does in a number field, once the key is up again. */
export const enterDoes = (finger: boolean, amount: string, button: boolean): "close" | "button" | "nothing" => (finger ? "close" : button && Number(amount) > 0 ? "button" : "nothing");

const TEXT = 'input:not([type="checkbox"],[type="radio"],[type="range"],[type="file"],[type="button"],[type="submit"]),textarea,[contenteditable="true"]';

export function mountTyping(): () => void {
  const root = document.documentElement, write = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  const finger = window.matchMedia("(pointer: coarse)"), mine = commaOf(navigator.language);
  const number = (e: Event) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || el.inputMode !== "decimal" || el.type !== "text" || !write) return;
    const kind = (e as InputEvent).inputType, typed = kind === "insertText" || kind === "insertCompositionText" || /^delete/.test(kind ?? "");
    // a number pad has one decimal key, so whatever it typed is the decimal sign
    const v = el.value, sign: Comma = typed && finger.matches ? "decimal" : mine, clean = plainNumber(v, sign, !typed);
    if (clean === v) return;
    const caret = plainNumber(v.slice(0, el.selectionStart ?? v.length), sign, !typed).length;
    write.call(el, clean); // (past React's own record of the value: it then sees the change and reads the plain number)
    try { el.setSelectionRange(caret, caret); } catch { /* the caret stays at the end */ }
  };
  const view = window.visualViewport;
  const fit = () => {
    const over = view && root.hasAttribute("data-typing") ? Math.max(0, Math.round(window.innerHeight - view.height * view.scale - view.offsetTop)) : 0;
    root.style.setProperty("--ink-kb", `${over > 80 ? over : 0}px`); // (less is a browser's own bar sliding)
  };
  let bye = 0;
  const start = (e: Event) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && el.inputMode === "decimal" && !el.form && !el.enterKeyHint) el.enterKeyHint = "done";
    if (finger.matches && (el as Element | null)?.matches?.(TEXT)) { window.clearTimeout(bye); root.setAttribute("data-typing", ""); fit(); }
  };
  // On the way up of the key, and its way down is kept from the page: moved to on the way down, the button would take the
  // same press (or the repeats of a key held down) as its own and ask the wallet at once.
  let field: HTMLInputElement | null = null;
  const key = (e: KeyboardEvent) => {
    const el = e.target;
    if (e.key !== "Enter" || e.isComposing || !(el instanceof HTMLInputElement) || el.inputMode !== "decimal" || el.form) { field = null; return; }
    if (e.type === "keydown") {
      const go = el.id === "trade-amount" && !!el.closest(".trade-panel")?.querySelector("[data-ink-trade-go]:not(:disabled)");
      if (enterDoes(finger.matches, el.value, go) !== "nothing") { e.preventDefault(); field = el; }
    } else if (field === el) {
      field = null;
      if (finger.matches) el.blur(); else el.closest(".trade-panel")?.querySelector<HTMLElement>("[data-ink-trade-go]:not(:disabled)")?.focus();
    }
  };
  const clear = () => { window.clearTimeout(bye); root.removeAttribute("data-typing"); root.style.removeProperty("--ink-kb"); };
  // Not at once: Chrome on Android leaves the field on the way down of a tap and looks up what was tapped on the way up,
  // so a button that moved in between would be missed.
  const end = () => { window.clearTimeout(bye); bye = window.setTimeout(clear, 160); };
  document.addEventListener("input", number, true);
  document.addEventListener("keydown", key); document.addEventListener("keyup", key);
  document.addEventListener("focusin", start); document.addEventListener("focusout", end);
  view?.addEventListener("resize", fit); view?.addEventListener("scroll", fit);
  return () => {
    clear();
    document.removeEventListener("input", number, true);
    document.removeEventListener("keydown", key); document.removeEventListener("keyup", key);
    document.removeEventListener("focusin", start); document.removeEventListener("focusout", end);
    view?.removeEventListener("resize", fit); view?.removeEventListener("scroll", fit);
  };
}
