// Typing on a phone, for every INK page at once.
//
// 1. Numbers as people type them. A phone's number pad gives the comma of its region, and in some regions its own digits.
//    The fields here read 0-9 and a dot and dropped the rest, so "1,5" became 15. A number is put into plain form
//    before its field sees it.
// 2. The keyboard. While something is typed under a finger, <html> carries data-typing (the bars at the foot of the screen step
//    aside). While a keyboard leaves only a strip of the screen it carries data-ink-kb as well, with --ink-kb, the height that
//    is covered, and --ink-see, the height that is left: a sheet stands in that strip, scrolled to the amount.
// 3. Its last key. "Done" puts the pad away; on a real keyboard Enter goes on to Buy or Sell, and the next Enter presses it.
// 4. A page that is still loading. What is typed into it before its scripts are in stays, and the form knows of it.
// No imports. Mounted once, by components/inkpad/InkStage.tsx (InkTouch).

const EAST = /[\u0660-\u0669\u06F0-\u06F9]/g;
/** Whether a comma before three digits is this reader's decimal sign. */
export type Comma = "decimal" | "group";
/** Commas that group thousands, the last group perhaps still being typed: 1,250 / 1,250,0. Any other comma is a decimal sign. */
const THOUSANDS = /^\s*[1-9]\d{0,2}(,\d{3})+(,\d{0,2})?\s*$/;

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
  const at = s.lastIndexOf(","), dot = s.lastIndexOf("."), lone = s.indexOf(",") === at;
  if (at >= 0) {
    if (dot >= 0) s = whole && at > dot && lone ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
    else if (THOUSANDS.test(s) && (comma === "group" || (whole && !lone))) s = s.replace(/,/g, "");
    else s = s.replace(",", ".").replace(/,/g, ""); // (12,50 can only be twelve and a half)
  }
  const first = s.indexOf(".");
  if (first >= 0) s = s.slice(0, first + 1) + s.slice(first + 1).replace(/\./g, "");
  return s.replace(/^\s*\./, "0.").replace(/^\s*0+(?=\d)/, "");
}

/** A field after one more key: the text as the person typed it, and what the field shows for it. "1," is "1." at first, "1,5"
 *  stays a half more than one, and "1,250" turns into 1250 where commas group. */
export interface Typed { raw: string; clean: string }
export function typedOn(last: Typed | null, value: string, comma: Comma): Typed {
  const raw = last && value.length === last.clean.length + 1 && value.startsWith(last.clean) ? last.raw + value.slice(-1) : value;
  return { raw, clean: plainNumber(raw, comma) };
}

/** The decimal sign of the reader's own language. */
export function commaOf(language: string | undefined): Comma {
  try { return new Intl.NumberFormat(language).formatToParts(1.5).some((p) => p.type === "decimal" && p.value !== ".") ? "decimal" : "group"; } catch { return "group"; }
}

/** What Enter does in a number field, once the key is up again. */
export const enterDoes = (finger: boolean, amount: string, button: boolean): "close" | "button" | "nothing" => (finger ? "close" : button && Number(amount) > 0 ? "button" : "nothing");

const TEXT = 'input:not([type="checkbox"],[type="radio"],[type="range"],[type="file"],[type="button"],[type="submit"]),textarea,[contenteditable="true"]';

/** What was typed before the page's scripts were in. React takes a field over as it stands and knows nothing of the text in it,
 *  and its next drawing would put the empty field back. Called in a layout effect of the first mount, it remembers every such
 *  text; what it gives back is called right after React is done, before anything is painted, and tells the fields of them as
 *  if they were typed now. (Told at once, React would empty the field first, and the caret would jump.) */
export function typedEarly(all: ParentNode): () => void {
  const found = [...all.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(TEXT)].flatMap((el) => (el.readOnly || typeof el.defaultValue !== "string" || el.value === el.defaultValue ? [] : [{ el, text: el.value }]));
  return () => {
    for (const { el, text } of found) {
      // (a number in plain form, as mountTyping has it)
      const now = el.inputMode === "decimal" && el.type === "text" ? plainNumber(text, window.matchMedia("(pointer: coarse)").matches ? "decimal" : commaOf(navigator.language)) : text;
      if (el.value !== now) el.value = now;
      // (React hears of a text that is another one than it last saw)
      (el as { _valueTracker?: { setValue(v: string): void } })._valueTracker?.setValue(now ? "" : "-");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };
}

export function mountTyping(): () => void {
  const root = document.documentElement, write = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  const finger = window.matchMedia("(pointer: coarse)");
  let mine: Comma | null = null; // (worked out when it is first needed: it costs a slow phone a while, and typing with a finger never needs it)
  let last: Typed | null = null, into: HTMLInputElement | null = null;
  const number = (e: Event) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || el.inputMode !== "decimal" || el.type !== "text" || !write) return;
    const kind = (e as InputEvent).inputType, typed = kind === "insertText" || kind === "insertCompositionText" || /^delete/.test(kind ?? "");
    // a number pad has one decimal key, so whatever it typed is the decimal sign
    const v = el.value, sign: Comma = typed && finger.matches ? "decimal" : (mine ??= commaOf(navigator.language));
    last = typed ? typedOn(into === el ? last : null, v, sign) : null; into = el;
    const clean = last ? last.clean : plainNumber(v, sign, true);
    if (clean === v) return;
    const caret = plainNumber(v.slice(0, el.selectionStart ?? v.length), sign, !typed).length;
    write.call(el, clean); // (past React's own record of the value: it then sees the change and reads the plain number)
    try { el.setSelectionRange(caret, caret); } catch { /* the caret stays at the end */ }
  };
  const view = window.visualViewport;
  let seen = 0, sheet: HTMLElement | null = null;
  // (the sheet's head and what stands above the amount would fill the strip, and the button would lie on the field)
  const bring = () => {
    const box = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".amount-box"), on = box?.closest<HTMLElement>("[data-sheet]"), first = box?.previousElementSibling ?? box;
    if (!on || !first) return;
    on.scrollTop += first.getBoundingClientRect().top - on.getBoundingClientRect().top - 12;
    sheet = on;
  };
  const fit = () => {
    const typing = root.hasAttribute("data-typing"), see = Math.round(view ? view.height * view.scale : window.innerHeight);
    const over = view && typing ? Math.max(0, Math.round(window.innerHeight - see - view.offsetTop)) : 0, now = over > 80 ? over : 0; // (less is a browser's own bar sliding)
    const strip = typing && (now > 0 || see < 430) ? see : 0; // (in some wallets' browsers the page itself gets smaller instead)
    root.style.setProperty("--ink-kb", `${now}px`);
    if (strip) root.style.setProperty("--ink-see", `${strip}px`); else root.style.removeProperty("--ink-see");
    root.toggleAttribute("data-ink-kb", strip > 0);
    if (strip && strip !== seen) bring();
    seen = strip;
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
  const clear = () => {
    window.clearTimeout(bye); seen = 0;
    for (const a of ["data-typing", "data-ink-kb"]) root.removeAttribute(a);
    for (const v of ["--ink-kb", "--ink-see"]) root.style.removeProperty(v);
    if (sheet) sheet.scrollTop = 0; // (from its top again)
    sheet = null;
  };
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
