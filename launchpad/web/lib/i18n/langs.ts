/** The site's languages: English is the source text (the dictionary key); the rest load on demand. */
export interface Lang { code: string; name: string; english: string; dir: "ltr" | "rtl" }

export const LANGS: readonly Lang[] = [
  { code: "en", name: "English", english: "English", dir: "ltr" },
  { code: "zh", name: "简体中文", english: "Chinese (Simplified)", dir: "ltr" },
  { code: "es", name: "Español", english: "Spanish", dir: "ltr" },
  { code: "ar", name: "العربية", english: "Arabic", dir: "rtl" },
  { code: "fa", name: "فارسی", english: "Persian", dir: "rtl" },
  { code: "vi", name: "Tiếng Việt", english: "Vietnamese", dir: "ltr" },
  { code: "ru", name: "Русский", english: "Russian", dir: "ltr" },
  { code: "tr", name: "Türkçe", english: "Turkish", dir: "ltr" },
  { code: "ko", name: "한국어", english: "Korean", dir: "ltr" },
  { code: "ja", name: "日本語", english: "Japanese", dir: "ltr" },
  { code: "fr", name: "Français", english: "French", dir: "ltr" },
  { code: "pt", name: "Português", english: "Portuguese", dir: "ltr" },
  { code: "id", name: "Bahasa Indonesia", english: "Indonesian", dir: "ltr" },
  { code: "hi", name: "हिन्दी", english: "Hindi", dir: "ltr" },
];

export const langOf = (code: string | null | undefined): Lang => LANGS.find((l) => l.code === code) ?? LANGS[0];

/** The first browser language we have (zh-TW / zh-HK still read Simplified, the closest we ship). */
export function pickBrowserLang(prefs: readonly string[]): string {
  for (const p of prefs) {
    const base = String(p).toLowerCase().split("-")[0];
    if (LANGS.some((l) => l.code === base)) return base;
  }
  return "en";
}

/** `{name}` placeholders filled in (a missing value stays visible as `{name}`, never "undefined"). */
export function fill(s: string, vars?: Record<string, string | number>): string {
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s;
}
