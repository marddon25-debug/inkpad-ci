// Keyboard rules of the custom dropdown (components/SpSelect.tsx), WAI-ARIA listbox style: arrows move (no wrap), Home /
// End jump, PageUp / PageDown move 5, a typed letter jumps to the next option starting with it (from after the current
// one, wrapping). Pure: scripts/sp-select.test.mjs.

/** The new active index for a navigation key, or null when the key is not a navigation key. */
export function navIndex(key: string, cur: number, n: number): number | null {
  if (n <= 0) return null;
  const c = cur < 0 ? -1 : Math.min(cur, n - 1);
  switch (key) {
    case "ArrowDown": return c < 0 ? 0 : Math.min(n - 1, c + 1);
    case "ArrowUp": return c < 0 ? n - 1 : Math.max(0, c - 1);
    case "Home": return 0;
    case "End": return n - 1;
    case "PageDown": return Math.min(n - 1, Math.max(0, c) + 5);
    case "PageUp": return Math.max(0, c - 5);
    default: return null;
  }
}

/** Typeahead: the next option (after `cur`, wrapping) whose label starts with `ch`; `cur` when none does. */
export function typeahead(labels: readonly string[], ch: string, cur: number): number {
  const k = ch.toLowerCase();
  if (k.length !== 1 || !labels.length) return cur;
  for (let i = 1; i <= labels.length; i++) {
    const j = (Math.max(cur, -1) + i + labels.length) % labels.length;
    if (labels[j].trim().toLowerCase().startsWith(k)) return j;
  }
  return cur;
}
