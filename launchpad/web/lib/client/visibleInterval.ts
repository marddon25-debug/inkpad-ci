// setInterval for network reads: a tick is skipped while the tab is hidden, because a background
// tab polling every 15 s is load on our RPCs and APIs for a page nobody is looking at. The next
// tick after the tab is shown again reads as normal. Drop-in: it returns the interval id, so
// callers keep their existing clearInterval cleanup.
export function visibleInterval(fn: () => unknown, ms: number): ReturnType<typeof setInterval> {
  return setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    fn();
  }, ms);
}

// visibleInterval plus a catch-up: when the tab comes back after missing at least one tick while
// hidden, `fn` runs at once instead of up to `ms` later, so a returning viewer never sees data a
// whole period stale. Returns its own stop function (it also removes the visibility listener),
// so it is used as `useEffect(() => visiblePoll(load, 30_000), [load])`.
export function visiblePoll(fn: () => unknown, ms: number): () => void {
  let missed = false;
  const id = setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) { missed = true; return; }
    fn();
  }, ms);
  const onShow = () => {
    if (document.hidden || !missed) return;
    missed = false;
    fn();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onShow);
  return () => {
    clearInterval(id);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onShow);
  };
}
