// The same question to several nodes, one after another, each with a head start on the next. No imports.

/** The first good answer. A node that breaks, or says nothing for `headStartMs`, brings in the next one; `final` tells an
 *  error that is an answer (the chain's own no), which ends it. All broken: the first node's error. */
export function firstGood<T>(asks: readonly (() => Promise<T>)[], headStartMs: number, final: (e: unknown) => boolean = () => false): Promise<T> {
  return new Promise((yes, no) => {
    let next = 0, open = 0, over = false, first: { e: unknown } | null = null, timer: ReturnType<typeof setTimeout> | undefined;
    const end = (f: () => void) => { if (!over) { over = true; clearTimeout(timer); f(); } };
    const go = () => {
      clearTimeout(timer);
      if (over) return;
      if (next >= asks.length) { if (!open) end(() => no(first ? first.e : new Error("Nobody to ask."))); return; }
      const mine = next++;
      open++;
      if (next < asks.length) timer = setTimeout(go, headStartMs);
      asks[mine]().then((v) => end(() => yes(v)), (e) => {
        open--;
        if (final(e)) return end(() => no(e));
        if (!first || mine === 0) first = { e };
        go();
      });
    };
    go();
  });
}
