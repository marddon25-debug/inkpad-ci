"use client";
// The language button in the header: the current language's short code, a searchable list in each language's own
// script (English name underneath), right-to-left ones marked. A dropdown on desktop, a bottom sheet on phones.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LANGS, langOf } from "@/lib/i18n/langs";
import { setLang, useT } from "@/lib/i18n/client";

function Globe({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
      <circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
    </svg>
  );
}

export function LanguagePicker({ className = "" }: { className?: string }) {
  const { lang, t } = useT();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const cur = langOf(lang);
  // Phones: the sheet is portaled to <body>. The header's backdrop blur makes it the containing block of any
  // position:fixed child, which pinned the "bottom sheet" to the header and pushed it off the top of the screen.
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639.98px)");
    const on = () => setPhone(mq.matches);
    on(); mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { const n = e.target as Node; if (box.current?.contains(n) || panel.current?.contains(n)) return; setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    // (phones: no autofocus, the keyboard would cover the list)
    if (window.matchMedia("(min-width: 640px)").matches) setTimeout(() => input.current?.focus(), 0);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [open]);

  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? LANGS.filter((l) => `${l.name} ${l.english} ${l.code}`.toLowerCase().includes(s)) : LANGS;
  }, [q]);

  const pick = (code: string) => { void setLang(code); setOpen(false); setQ(""); };

  return (
    <div ref={box} className={`relative ${className}`} data-lang-picker>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label={`${t("Language")}: ${cur.name}`}
        className="nav-control flex h-10 min-w-10 items-center justify-center gap-1.5 px-2.5 text-[12px] font-semibold uppercase text-mut transition hover:text-fg">
        <Globe /><span className="hidden sm:inline">{cur.code}</span>
      </button>
      {open && (() => { const sheet = (
        <>
          <div className="fixed inset-0 z-[90] bg-ink/70 sm:hidden" aria-hidden onClick={() => setOpen(false)} />
          <div ref={panel} role="dialog" aria-label={t("Language")}
            style={phone ? { paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom))" } : undefined}
            className="popover-panel fixed inset-x-2 bottom-2 z-[91] flex max-h-[80dvh] flex-col overflow-hidden p-2 sm:absolute sm:inset-x-auto sm:bottom-auto sm:end-0 sm:top-12 sm:z-50 sm:max-h-[min(30rem,calc(100dvh-5rem))] sm:w-72">
            <div className="flex items-center justify-between px-2 pb-2 pt-1">
              <span className="text-sm font-semibold text-fg">{t("Language")}</span>
              <button type="button" onClick={() => setOpen(false)} className="rounded-md px-2 py-1 text-mut hover:text-fg sm:hidden" aria-label="Close">✕</button>
            </div>
            <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search languages")} aria-label={t("Search languages")}
              className="mb-2 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-[13px] text-fg outline-none focus:border-acc/50" />
            <ul role="listbox" aria-label={t("Language")} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {list.map((l) => (
                <li key={l.code}>
                  <button type="button" role="option" aria-selected={l.code === cur.code} onClick={() => pick(l.code)} lang={l.code} dir={l.dir}
                    className={`flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 py-1.5 text-start transition ${l.code === cur.code ? "bg-acc/10 text-acc" : "text-fg hover:bg-white/[0.05]"}`}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] font-semibold">{l.name}</span>
                      {l.code !== "en" && <span className="block truncate text-[11px] text-mut" dir="ltr">{l.english}</span>}
                    </span>
                    {l.dir === "rtl" && <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] font-semibold text-mut" dir="ltr">RTL</span>}
                    {l.code === cur.code && <span aria-hidden>✓</span>}
                  </button>
                </li>
              ))}
              {!list.length && <li className="px-3 py-4 text-center text-[12px] text-mut">-</li>}
            </ul>
            <p className="border-t border-white/[0.06] px-2 pt-2 text-[10.5px] leading-snug text-mut">{t("Token names, numbers and addresses are never translated.")}</p>
          </div>
        </>
      ); return phone ? createPortal(sheet, document.body) : sheet; })()}
    </div>
  );
}
