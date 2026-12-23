"use client";
import { createContext, useCallback, useContext, useState } from "react";
import { Check, Close, Info } from "./icons";
import { CoinLogo } from "./CoinLogo";
import { inkHideSecrets } from "@/lib/inkpad/secrets";

type Kind = "ok" | "err" | "info";
/** optional coin shown in place of the kind icon (a trade or bridge result): logo, address, chain badge */
export interface ToastCoin { src?: string; address?: string; symbol?: string; chain?: string }
interface Toast {
  id: number;
  kind: Kind;
  text: string;
  coin?: ToastCoin;
  /** it is on its way out */
  out?: boolean;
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
const LIFE_MS = 4200, OUT_MS = 260; // (the ways in and out: .ink-toast in app/(inkpad)/ink/inkpad.css)
const ICON: Record<Kind, React.ReactNode> = { ok: <Check size={13} />, err: <Close size={13} />, info: <Info size={13} /> };

function reportClientError(text: string) {
  try {
    const body = JSON.stringify({ path: location.pathname, text: inkHideSecrets(text).slice(0, 600) }); // (an error can repeat what was typed: a key pasted into the wrong field stays here)
    const url = `${location.pathname.startsWith("/launchpad") ? "/launchpad" : ""}/api/client-error`;
    if (!navigator.sendBeacon?.(url, new Blob([body], { type: "application/json" }))) void fetch(url, { method: "POST", body, keepalive: true, headers: { "content-type": "application/json" } });
  } catch { /* reporting is best effort */ }
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const drop = useCallback((id: number) => {
    setToasts((s) => s.map((x) => (x.id === id ? { ...x, out: true } : x)));
    setTimeout(() => setToasts((s) => s.filter((x) => x.id !== id)), OUT_MS);
  }, []);
  const push = useCallback((t: { kind: Kind; text: string; coin?: ToastCoin }) => {
    const id = Date.now() + Math.random();
    setToasts((s) => [...s, { ...t, id }]);
    setTimeout(() => drop(id), LIFE_MS);
    // Every failure a user sees is also logged server-side (page + message only: no wallet data), so
    // intermittent bridge / swap / bundle errors can be traced from the server logs.
    if (t.kind === "err" && !/cancel|reject|denied/i.test(t.text)) reportClientError(t.text);
  }, [drop]);

  return (
    <ToastCtx.Provider value={push}>
      {children}
      {/* Phones: bottom-centre, above a page's sticky trade bar, in thumb reach. Desktop: bottom-right. */}
      <div role="status" aria-live="polite" aria-atomic="false" className="pointer-events-none fixed inset-x-3 bottom-[calc(84px+env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-[380px] flex-col gap-2 sm:inset-x-auto sm:bottom-4 sm:right-4 sm:mx-0 sm:w-[360px]">
          {toasts.map((t) => (
            <div
              key={t.id}
              role={t.kind === "err" ? "alert" : undefined}
              data-out={t.out ? "" : undefined}
              className={`ink-toast pointer-events-auto relative flex items-start gap-3 overflow-hidden rounded-xl border px-3.5 py-3 text-sm font-medium shadow-[0_18px_40px_-20px_rgba(0,0,0,.9)] backdrop-blur-xl ${STYLE[t.kind]}`}
              style={{ background: "rgb(var(--surface-strong-rgb) / .97)" }}
            >
              {t.coin ? <span className="mt-px shrink-0"><CoinLogo {...t.coin} size={24} ring="rgb(var(--surface-strong-rgb))" /></span> : <span className="mt-px grid h-6 w-6 shrink-0 place-items-center rounded-full bg-white/[0.08] text-xs">{ICON[t.kind]}</span>}
              <span className="min-w-0 flex-1 leading-snug text-fg">{t.text}</span>
              <button
                type="button"
                onClick={() => drop(t.id)}
                aria-label="Dismiss"
                className="-mr-1 -mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-mut transition hover:bg-white/[0.06] hover:text-white"
              >
                <Close size={12} />
              </button>
              {/* time left, as a hairline that drains */}
              <span
                aria-hidden
                className={`ink-toast-life absolute bottom-0 left-0 h-[2px] origin-left ${BAR[t.kind]}`}
                style={{ width: "100%", opacity: 0.55, animationDuration: `${LIFE_MS}ms` }}
              />
            </div>
          ))}
      </div>
    </ToastCtx.Provider>
  );
}
