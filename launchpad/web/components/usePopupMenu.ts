"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

/** Keyboard and dismissal behavior for button-triggered menus. */
export function usePopupMenu() {
  const [open, setOpen] = useState(false);
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lastOnOpen = useRef(false);

  const items = () => Array.from(rootRef.current?.querySelectorAll<HTMLElement>(
    '[role^="menuitem"]:not(:disabled):not([aria-disabled="true"])',
  ) ?? []);
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const choices = items();
    (lastOnOpen.current ? choices.at(-1) : choices.find((item) => item.getAttribute("aria-checked") === "true") ?? choices[0])?.focus();
    const outside = (event: Event) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    event.stopPropagation();
    lastOnOpen.current = event.key === "ArrowUp";
    if (open) (lastOnOpen.current ? items().at(-1) : items()[0])?.focus();
    else setOpen(true);
  };
  const onMenuKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const choices = items();
    if (!choices.length) return;
    const current = choices.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
    choices[next]?.focus();
  };

  return { open, id, rootRef, triggerRef, close, onTriggerKeyDown, onMenuKeyDown,
    toggle: () => { lastOnOpen.current = false; setOpen((value) => !value); } };
}
