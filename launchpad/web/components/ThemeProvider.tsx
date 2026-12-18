"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";

export type ThemeId = "classic" | "midnight" | "carbon";

/** UniPad is the product's theme, not one option among three: it is what the brand pack
 *  specifies, what the server renders on <html> for the first paint, and what every fallback
 *  in this file resolves to. Midnight and Carbon are alternates a visitor may choose. */
export const DEFAULT_THEME: ThemeId = "classic";

export const THEMES: { id: ThemeId; label: string; hint: string; swatches: [string, string] }[] = [
  { id: DEFAULT_THEME, label: "UniPad", hint: "Navy + network color", swatches: ["#052950", "#acc6e9"] },
  { id: "midnight", label: "Midnight", hint: "Violet + blue", swatches: ["#8b5cf6", "#38bdf8"] },
  { id: "carbon", label: "Carbon", hint: "Neutral mono", swatches: ["#e2e8f0", "#64748b"] },
];

// Versioned on purpose. The rebrand made UniPad the product's own look, so a preference saved
// against the OLD look is not a preference about this one - it was picked from a different set
// of colours under a different name. Bumping the key starts everybody on UniPad once; anyone
// who still wants Midnight or Carbon picks it again and that choice sticks under the new key.
const KEY = "0xvault.theme.v2";
const LEGACY_KEY = "0xvault.theme";

interface ThemeContextValue {
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
}

const ThemeContext = createContext<ThemeContextValue>({ theme: DEFAULT_THEME, setTheme: () => {} });

export function useTheme() {
  return useContext(ThemeContext);
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<ThemeId>(DEFAULT_THEME);

  useEffect(() => {
    // Storage can throw outright (private mode, blocked site data). UniPad is already the
    // state, so there is nothing to do but leave it there.
    let saved: string | null = null;
    try { saved = localStorage.getItem(KEY); } catch { return; }
    if (saved === null) { try { localStorage.removeItem(LEGACY_KEY); } catch { /* nothing to clean up */ } return; }
    if (THEMES.some((x) => x.id === saved)) setThemeState(saved as ThemeId);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = "dark";
  }, [theme]);

  const setTheme = (next: ThemeId) => {
    setThemeState(next);
    try { localStorage.setItem(KEY, next); } catch { /* preference stays in-memory */ }
  };

  const value = useMemo(() => ({ theme, setTheme }), [theme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
