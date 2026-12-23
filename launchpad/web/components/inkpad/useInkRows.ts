"use client";
// A list that opens from a button ("More", "Pay with"), for people who use the keyboard: opened from there, the focus goes
// to the chosen row; the arrows, Home and End move it; walking out of the list closes it; and once it is closed the focus
// is back on the button instead of at the top of the page. A mouse or a finger notices nothing of this.
import { useEffect, useRef, type RefObject } from "react";

const ROWS = '[role="option"], [role="menuitem"]';

export function useInkRows(box: RefObject<HTMLElement | null>, open: boolean, close: () => void): void {
  const shut = useRef(close);
  shut.current = close;
  useEffect(() => {
    const el = box.current, button = el?.querySelector<HTMLElement>("[aria-expanded]");
    if (!open || !el || !button) return;
    const rows = () => [...el.querySelectorAll<HTMLElement>(ROWS)];
    let within = false;
    const to = (row: HTMLElement | undefined) => {
      if (!row) return;
      row.focus({ preventScroll: true }); within = true;
      const list = row.closest<HTMLElement>('[role="listbox"], [role="menu"]'), a = row.getBoundingClientRect(), b = list?.getBoundingClientRect();
      if (list && b) list.scrollTop += a.bottom > b.bottom ? a.bottom - b.bottom + 6 : a.top < b.top ? a.top - b.top - 6 : 0;
    };
    const chosen = () => { const r = rows(); return r.find((x) => x.getAttribute("aria-selected") === "true" || x.getAttribute("aria-current") === "page") ?? r[0]; };
    if (document.activeElement === button && button.matches(":focus-visible")) to(chosen());
    const key = (e: KeyboardEvent) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
      const r = rows(), at = r.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      to(e.key === "Home" ? r[0] : e.key === "End" ? r[r.length - 1] : at < 0 ? chosen() : r[(at + (e.key === "ArrowDown" ? 1 : -1) + r.length) % r.length]);
    };
    const entered = (e: FocusEvent) => { within = (e.target as Element).matches(ROWS); };
    const left = (e: FocusEvent) => { if (e.relatedTarget && !el.contains(e.relatedTarget as Node)) { within = false; shut.current(); } };
    el.addEventListener("keydown", key); el.addEventListener("focusin", entered); el.addEventListener("focusout", left);
    return () => {
      el.removeEventListener("keydown", key); el.removeEventListener("focusin", entered); el.removeEventListener("focusout", left);
      // (the row that had the focus is gone with the list)
      if (within && button.isConnected && (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected)) button.focus({ preventScroll: true });
    };
  }, [open, box]);
}
