"use client";
// Whether the page that asked a wallet for something is still there. Its code runs on after another page has taken its place, and
// nobody sees what it says or asks for by then: it stops before its next question, and the page that is opened next goes on.
import { useEffect, useRef } from "react";

/** `left`: the page is gone. `gone`: told at that moment, for who waits. */
export function useInkLeft() {
  const left = useRef(false), leave = useRef(() => {}), gone = useRef<Promise<void>>(new Promise(() => {}));
  useEffect(() => {
    left.current = false; gone.current = new Promise((r) => { leave.current = r; });
    return () => { left.current = true; leave.current(); };
  }, []);
  return { left, gone };
}
