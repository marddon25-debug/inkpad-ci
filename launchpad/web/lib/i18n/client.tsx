"use client";
/**
 * The page language: one tiny store shared by every component. English is the source text and the dictionary key,
 * so an untranslated string simply shows in English. The choice is kept per browser; a first visit follows the
 * browser's language when we have it. Arabic / Persian flip the page to right-to-left (charts stay left-to-right).
 * Token names, numbers and addresses are never passed through t().
 */
import { Fragment, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { fill, langOf, pickBrowserLang } from "./langs";

type Dict = Record<string, string>;
const KEY = "unipad.lang.v1";
const loaders: Record<string, () => Promise<{ default: Dict }>> = {
  zh: () => import("./dict/zh"), es: () => import("./dict/es"), ar: () => import("./dict/ar"), fa: () => import("./dict/fa"),
  vi: () => import("./dict/vi"), ru: () => import("./dict/ru"), tr: () => import("./dict/tr"), ko: () => import("./dict/ko"),
  ja: () => import("./dict/ja"), fr: () => import("./dict/fr"), pt: () => import("./dict/pt"), id: () => import("./dict/id"),
  hi: () => import("./dict/hi"),
};

let state: { code: string; dict: Dict } = { code: "en", dict: {} };
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const SERVER = { code: "en", dict: {} as Dict };

function applyDocument(code: string) {
  if (typeof document === "undefined") return;
  const l = langOf(code);
  document.documentElement.lang = l.code;
  document.documentElement.dir = l.dir;
}

export async function setLang(code: string, remember = true): Promise<void> {
  const l = langOf(code);
  const dict = l.code === "en" ? {} : (await loaders[l.code]?.().then((m) => m.default).catch(() => null)) ?? {};
  state = { code: l.code, dict };
  applyDocument(l.code);
  if (remember) { try { localStorage.setItem(KEY, l.code); } catch { /* private window */ } }
  emit();
}

let booted = false;
function boot() {
  if (booted || typeof window === "undefined") return;
  booted = true;
  let saved = "";
  try { saved = localStorage.getItem(KEY) ?? ""; } catch { /* private window */ }
  const code = saved || pickBrowserLang(navigator.languages?.length ? navigator.languages : [navigator.language]);
  if (code !== "en") void setLang(code, !!saved);
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** The current language code and `t(english, vars?)`. */
export function useT(): { lang: string; t: (en: string, vars?: Record<string, string | number>) => string } {
  const s = useSyncExternalStore(subscribe, () => state, () => SERVER);
  useEffect(boot, []);
  return { lang: s.code, t: (en, vars) => fill(s.dict[en] ?? en, vars) };
}

/** `<T>English text</T>`: the same in a server component's tree (renders English on the server, then translates). */
export function T({ children, vars }: { children: string; vars?: Record<string, string | number> }) {
  const { t } = useT();
  return <>{t(children, vars)}</>;
}

/** A sentence with styled parts: `{name}` placeholders replaced by nodes, in the translated word order. */
export function Tx({ children, parts }: { children: string; parts: Record<string, ReactNode> }) {
  const { t } = useT();
  const pieces = t(children).split(/(\{\w+\})/);
  return <>{pieces.map((p, i) => { const m = p.match(/^\{(\w+)\}$/); return <Fragment key={i}>{m && m[1] in parts ? parts[m[1]] : p}</Fragment>; })}</>;
}
