"use client";
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";

/**
 * A figure that ticks: when `value` moves, the text flashes green (up) or red (down) for
 * under a second, then settles. Purely visual - the text shown is whatever the caller
 * formatted. The global reduced-motion rule in globals.css flattens the flash.
 */
export function Tick({ value, children, className, title }: { value: number; children: React.ReactNode; className?: string; title?: string }) {
  const prev = useRef(value);
  const [flash, setFlash] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  useEffect(() => {
    const p = prev.current;
    prev.current = value;
    if (!Number.isFinite(p) || !Number.isFinite(value) || p === value || p === 0) return;
    setFlash((f) => ({ dir: value > p ? "up" : "down", n: (f?.n ?? 0) + 1 }));
  }, [value]);
  return (
    <span key={flash?.n ?? 0} title={title} className={clsx(className, flash && (flash.dir === "up" ? "tick-up" : "tick-down"))}>
      {children}
    </span>
  );
}
