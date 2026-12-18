"use client";
// "Apply" on the TEK section (owner 2026-12-08): a project's team asks STARKPad to vet it. The form posts to
// /api/starknet/tek/apply, which stores it in the owner's review queue and publishes nothing: a project appears on TEK
// only after STARKPad's owner approves it. Rules and limits: lib/starknet/tekApply.ts (checked here before sending and
// again on the server). No wallet needed.
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { postJson } from "@/lib/client/starknetTx";
import { APPLY_LIMITS, cleanApplication, type TekApplication } from "@/lib/starknet/tekApply";

const EMPTY: TekApplication = { name: "", description: "", website: "", x: "", telegram: "", docs: "", contract: "", launch: "", contact: "", vetting: "" };
const INPUT = "w-full rounded-lg border border-white/[0.1] bg-black/20 px-3 py-2 text-[14px] text-fg placeholder:text-mut/60 focus:border-[#EC796B]/60 focus:outline-none min-h-[44px]";

export function TekApplyButton({ className = "" }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (<>
    <button ref={btn} type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" data-tek-apply
      className={`inline-flex min-h-[36px] items-center rounded-lg border border-white/[0.14] px-3.5 py-1.5 text-[12.5px] font-semibold text-fg/90 transition-colors hover:bg-white/[0.06] [@media(pointer:coarse)]:min-h-[44px] ${className}`}>
      Apply
    </button>
    {open && <TekApplyDialog onClose={() => { setOpen(false); btn.current?.focus(); }} />}
  </>);
}

function TekApplyDialog({ onClose }: { onClose: () => void }) {
  const id = useId();
  const [f, setF] = useState<TekApplication>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [sent, setSent] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setErr("");
    let application: TekApplication;
    try { application = cleanApplication(f); } catch (x) { setErr((x as Error).message); return; }
    setBusy(true);
    try {
      await postJson("/api/starknet/tek/apply", { application });
      setSent(true);
    } catch (x) {
      setErr((x as Error).message || "Couldn't send it. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const field = (k: keyof TekApplication, label: string, ph: string, o: { max: number; required?: boolean; area?: boolean; mode?: "url" | "text" } = { max: 200 }) => (
    <label className="flex flex-col gap-1 text-[12px] font-medium text-mut">
      <span>{label}{o.required ? <span className="text-[#EC796B]"> *</span> : null}</span>
      {o.area
        ? <textarea value={f[k]} maxLength={o.max} rows={3} placeholder={ph} required={o.required} onChange={(e) => setF((v) => ({ ...v, [k]: e.target.value }))} className={INPUT} />
        : <input ref={k === "name" ? first : undefined} value={f[k]} maxLength={o.max} placeholder={ph} required={o.required} inputMode={o.mode === "url" ? "url" : undefined} autoCapitalize={o.mode === "url" ? "none" : undefined} autoCorrect="off" spellCheck={k === "name" || k === "description"} onChange={(e) => setF((v) => ({ ...v, [k]: e.target.value }))} className={INPUT} />}
    </label>
  );

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 sm:items-center sm:p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} data-tek-apply-dialog>
      <div role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-white/[0.1] bg-[#15131f] sm:rounded-2xl">
        <header className="flex items-start justify-between gap-3 border-b border-white/[0.07] px-5 py-4">
          <span className="min-w-0">
            <h2 id={`${id}-t`} className="font-display text-[18px] font-semibold leading-tight text-fg">Apply for TEK vetting</h2>
            <p className="mt-1 text-[12px] leading-5 text-mut">Sent to the STARKPad team for review. Nothing is published until the team approves it.</p>
          </span>
          <button type="button" onClick={onClose} aria-label="Close" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-[20px] leading-none text-mut hover:bg-white/[0.06] hover:text-fg">&times;</button>
        </header>
        {sent ? (
          <div className="space-y-4 px-5 py-8 text-center" role="status">
            <p className="text-[15px] font-semibold text-fg">Application received.</p>
            <p className="text-[12.5px] leading-5 text-mut">The STARKPad team reviews every application by hand and will reach you on the contact you gave. Your project is not listed until it is approved.</p>
            <button type="button" onClick={onClose} className="inline-flex min-h-[44px] items-center rounded-lg bg-[#EC796B] px-5 text-[13px] font-bold text-[#1a0b08] hover:brightness-110">Done</button>
          </div>
        ) : (
          <form onSubmit={submit} className="flex min-h-0 flex-col" noValidate>
            <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-4">
              {field("name", "Project name", "Your project", { max: APPLY_LIMITS.name, required: true })}
              {field("description", "One-line description", "What it is, in one sentence", { max: APPLY_LIMITS.description })}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {field("website", "Website", "https://", { max: APPLY_LIMITS.url, mode: "url" })}
                {field("docs", "Docs", "https://", { max: APPLY_LIMITS.url, mode: "url" })}
                {field("x", "X", "@handle or link", { max: APPLY_LIMITS.url, mode: "url" })}
                {field("telegram", "Telegram", "@handle or link", { max: APPLY_LIMITS.url, mode: "url" })}
              </div>
              <p className="text-[11.5px] leading-4 text-mut">At least one link. Only http(s) links are accepted.</p>
              {field("contract", "Contract address (if deployed)", "0x...", { max: 66, mode: "url" })}
              {field("launch", "Planned launch details", "Date, pair, supply, anything decided so far", { max: APPLY_LIMITS.launch, area: true })}
              {field("contact", "Team contact", "Telegram or X handle, or an email", { max: APPLY_LIMITS.contact, required: true })}
              {field("vetting", "What you want vetted", "Contract, liquidity lock, team, tokenomics...", { max: APPLY_LIMITS.vetting, required: true, area: true })}
            </div>
            <footer className="flex flex-wrap items-center gap-3 border-t border-white/[0.07] px-5 py-4">
              {err && <p role="alert" className="w-full text-[12.5px] text-danger">{err}</p>}
              <button type="button" onClick={onClose} className="ms-auto inline-flex min-h-[44px] items-center rounded-lg px-4 text-[13px] font-semibold text-mut hover:text-fg">Cancel</button>
              <button type="submit" disabled={busy} className="inline-flex min-h-[44px] items-center rounded-lg bg-[#EC796B] px-5 text-[13px] font-bold text-[#1a0b08] hover:brightness-110 disabled:opacity-50">{busy ? "Sending…" : "Send application"}</button>
            </footer>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
