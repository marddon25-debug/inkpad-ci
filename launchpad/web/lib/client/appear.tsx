"use client";
import { useEffect, useRef } from "react";

/**
 * First-appearance-only entrance for list items.
 *
 * The grids used to wrap every card in a framer-motion component with an index-based
 * delay, so a background refresh could re-stagger a grid somebody was reading, and every
 * card paid for a motion runtime it never used again after 400ms. This is one CSS
 * animation (the `fadeUp` keyframe already in the Tailwind config), decided ONCE per item
 * on its first render and then frozen: a re-render, a re-sort, a re-mount after a chain
 * switch, or a navigation back to the page all render the item at rest.
 *
 * `prefers-reduced-motion` is already neutralised globally in globals.css.
 */

const seen = new Set<string>();
const MAX_SEEN = 600;

/** Forget the history (tests only - nothing in the app needs to re-animate an item). */
export function resetAppear() {
  seen.clear();
}

export function Appear({ id, index = 0, className, children }: { id: string; index?: number; className?: string; children: React.ReactNode }) {
  // useRef, not state: the decision must not change for the lifetime of the element, or
  // removing the class mid-animation would cut it off.
  const fresh = useRef(!seen.has(id));
  useEffect(() => {
    if (seen.size > MAX_SEEN) seen.clear();
    seen.add(id);
  }, [id]);
  if (!fresh.current) return <div className={className}>{children}</div>;
  return (
    <div className={className ? `${className} animate-fadeUp` : "animate-fadeUp"} style={{ animationDelay: `${Math.min(index * 35, 280)}ms` }}>
      {children}
    </div>
  );
}
