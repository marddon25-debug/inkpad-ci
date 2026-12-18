"use client";
import { createContext, useCallback, useContext, useState } from "react";
import { AnimatePresence, m } from "framer-motion";
import { Check, Close, Info } from "./icons";
import { CoinLogo } from "./CoinLogo";

type Kind = "ok" | "err" | "info";
/** optional coin shown in place of the kind icon (a trade or bridge result): logo, address, chain badge */
export interface ToastCoin { src?: string; address?: string; symbol?: string; chain?: string }
interface Toast {
  id: number;
  kind: Kind;
  text: string;
  coin?: ToastCoin;
}

const ToastCtx = createContext<(t: { kind: Kind; text: string; coin?: ToastCoin }) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

// Solid surface + a tinted edge: a translucent tint over a busy chart was hard to read.
const STYLE: Record<Kind, string> = {
  ok: "border-up/35 text-up",
  err: "border-danger/45 text-danger",
  info: "border-white/15 text-fg",
};
const BAR: Record<Kind, string> = { ok: "bg-up", err: "bg-danger", info: "bg-white/40" };
const LIFE_MS = 4200;
const ICON: Record<Kind, React.ReactNode> = { ok: <Check size={13} />, err: <Close size={13} />, info: <Info size={13} /> };

function reportClientError(text: string) {
  try {
    const body = JSON.stringify({ path: location.pathname, text: text.slice(0, 600) });
    const url = `${location.pathname.startsWith("/launchpad") ? "/launchpad" : ""}/api/client-error`;
    if (!navigator.sendBeacon?.(url, new Blob([body], { type: "application/json" }))) void fetch(url, { method: "POST", body, keepalive: true, headers: { "content-type": "application/json" } });
  } catch { /* reporting is best effort */ }
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const push = useCallback((t: { kind: Kind; text: string; coin?: ToastCoin }) => {
    const id = Date.now() + Math.random();
    setToasts((s) => [...s, { ...t, id }]);
    setTimeout(() => setToasts((s) => s.filter((x) => x.id !== id)), LIFE_MS);
    // Every failure a user sees is also logged server-side (page + message only: no wallet data), so
    // intermittent bridge / swap / bundle errors can be traced from the server logs.
    if (t.kind === "err" && !/cancel|reject|denied/i.test(t.text)) reportClientError(t.text);
  }, []);

  return (
    <ToastCtx.Provider value={push}>
      {children}
      {/* Phones: bottom-centre, above a page's sticky trade bar, in thumb reach. Desktop: bottom-right. */}
      <div role="status" aria-live="polite" aria-atomic="false" className="pointer-events-none fixed inset-x-3 bottom-[calc(84px+env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-[380px] flex-col gap-2 sm:inset-x-auto sm:bottom-4 sm:right-4 sm:mx-0 sm:w-[360px]">
        <AnimatePresence>
          {toasts.map((t) => (
            <m.div
              key={t.id}
              role={t.kind === "err" ? "alert" : undefined}
              layout
              initial={{ opacity: 0, y: 16, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.97 }}
              transition={{ type: "spring", stiffness: 420, damping: 32 }}
              className={`pointer-events-auto relative flex items-start gap-3 overflow-hidden rounded-xl border px-3.5 py-3 text-sm font-medium shadow-[0_18px_40px_-20px_rgba(0,0,0,.9)] backdrop-blur-xl ${STYLE[t.kind]}`}
              style={{ background: "rgb(var(--surface-strong-rgb) / .97)" }}
            >
              {t.coin ? <span className="mt-px shrink-0"><CoinLogo {...t.coin} size={24} ring="rgb(var(--surface-strong-rgb))" /></span> : <span className="mt-px grid h-6 w-6 shrink-0 place-items-center rounded-full bg-white/[0.08] text-xs">{ICON[t.kind]}</span>}
              <span className="min-w-0 flex-1 leading-snug text-fg">{t.text}</span>
              <button
                type="button"
                onClick={() => setToasts((s) => s.filter((x) => x.id !== t.id))}
                aria-label="Dismiss"
                className="-mr-1 -mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/[0.06] hover:text-white"
              >
                <Close size={12} />
              </button>
              {/* time left, as a hairline that drains */}
              <m.span
                aria-hidden
                className={`absolute bottom-0 left-0 h-[2px] origin-left ${BAR[t.kind]}`}
                style={{ width: "100%", opacity: 0.55 }}
                initial={{ scaleX: 1 }}
                animate={{ scaleX: 0 }}
                transition={{ duration: LIFE_MS / 1000, ease: "linear" }}
              />
            </m.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastCtx.Provider>
  );
}
