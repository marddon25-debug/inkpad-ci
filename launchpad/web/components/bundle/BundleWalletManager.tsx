"use client";
// Step 1 of the bundle: WHICH wallets it uses (lib/bundleWalletSet.ts). Add fresh wallets, swap the selected ones out,
// go back to the platform defaults, bring any old wallet back (archived ones, or any derived #number), import your own
// keys, and see every archived wallet with what it still holds - sweep it or copy its key. Shared by the Arc dashboard
// and the multi-chain page; the parent owns the money paths and passes them in.
import { useState, type ReactNode } from "react";
import { idLabel, type WalletId } from "@/lib/bundleWalletSet";
import { CaretDown, Copy } from "@/components/icons";

export interface ArchivedRow { id: WalletId; address: string | null; quote: string | null; tokens: string | null; hasKey: boolean; /** what waits for it as a holder of a token that shares its tax, in words */ rewards?: string }

export function BundleWalletManager(p: {
  activeCount: number; max: number; selectedCount: number; busy: boolean;
  archived: ArchivedRow[]; missingKeys?: number;
  onAdd: (n: number) => void;
  onArchiveSelected: () => void;
  onRestore: (ids: WalletId[]) => void;
  onRestoreNumber: (n: number) => void;
  onDefaults: (n: number) => void;
  onRecover?: () => void;
  onRefreshArchived?: () => void;
  onSweepArchived?: (ids: WalletId[]) => void;
  onCopyKey?: (id: WalletId) => void;
  quoteSymbol: string; tokenSymbol: string;
  /** Import your own wallets by key (Arc). Omit to hide. */
  importer?: { onImport: (text: string) => void; remember: boolean; setRemember: (on: boolean) => void };
  /** a site's own part of this step (INK Launcher: the visitor's own wallets) */
  children?: ReactNode;
}) {
  const [addN, setAddN] = useState("5");
  const [num, setNum] = useState("");
  const [defN, setDefN] = useState("10");
  const [showArch, setShowArch] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const room = Math.max(0, p.max - p.activeCount);
  const n = (s: string) => Math.max(0, Math.floor(Number(s) || 0));
  const withFunds = p.archived.filter((a) => a.hasKey && ((a.quote && a.quote !== "0") || (a.tokens && a.tokens !== "0") || a.rewards));
  const input = "w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1 text-right font-mono text-[12px] text-fg outline-none focus:border-acc/50";
  const btn = "rounded-lg border border-white/10 px-2.5 py-1 text-[12px] text-fg hover:border-acc/40 disabled:opacity-40";

  return (
    <section id="bundle-step-wallets" className="glass space-y-2.5 p-4 text-[12px]">
      <div className="flex items-center gap-2">
        <span className="font-display text-sm font-bold">1 · Wallets</span>
        <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-mut">{p.activeCount}/{p.max}</span>
        {p.archived.length > 0 && <span className="font-mono text-[11px] text-mut">{p.archived.length} archived</span>}
        {p.onRecover && <button onClick={p.onRecover} disabled={p.busy} className="ml-auto text-[11px] text-acc hover:underline disabled:opacity-40">Recover</button>}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <input value={addN} onChange={(e) => setAddN(e.target.value)} inputMode="numeric" aria-label="Wallets to add" className={input} />
        <button onClick={() => p.onAdd(Math.min(room, n(addN)))} disabled={p.busy || !room || !n(addN)} className={btn}>Add new</button>
        <button onClick={p.onArchiveSelected} disabled={p.busy || !p.selectedCount} className={btn}>{p.selectedCount ? `Archive ${p.selectedCount} selected` : "Archive selected"}</button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-mut">Defaults #1 to</span>
        <input value={defN} onChange={(e) => setDefN(e.target.value)} inputMode="numeric" aria-label="Default wallets" className={input} />
        <button onClick={() => p.onDefaults(Math.min(p.max, n(defN)))} disabled={p.busy || !n(defN)} className={btn}>Use defaults</button>
        <span className="ml-auto text-mut">Wallet #</span>
        <input value={num} onChange={(e) => setNum(e.target.value)} inputMode="numeric" aria-label="Wallet number" placeholder="12" className={input} />
        <button onClick={() => { const k = n(num); if (k >= 1) p.onRestoreNumber(k); setNum(""); }} disabled={p.busy || !room || n(num) < 1} className={btn}>Add</button>
      </div>
      {!!p.missingKeys && <p className="text-[11px] text-warn">{p.missingKeys} imported wallet{p.missingKeys === 1 ? "" : "s"} need{p.missingKeys === 1 ? "s" : ""} its key again (Import)</p>}
      {p.children}

      {p.importer && (
        <div className="space-y-1.5">
          <button onClick={() => setImportOpen((o) => !o)} className="text-[11px] text-acc hover:underline">{importOpen ? "Close import" : "Import your own wallets"}</button>
          {importOpen && (
            <>
              <textarea value={importText} onChange={(e) => setImportText(e.target.value)} rows={3} spellCheck={false} autoComplete="off" placeholder="Private keys, one per line"
                className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-2 font-mono text-[11px] text-fg outline-none" />
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-[11px] text-mut" title="Off: keys stay in this tab only. On: kept in this browser encrypted with your wallet's signature.">
                  <input type="checkbox" checked={p.importer.remember} onChange={(e) => p.importer!.setRemember(e.target.checked)} /> Remember, encrypted
                </label>
                <button onClick={() => { p.importer!.onImport(importText); setImportText(""); }} disabled={!importText.trim()} className="btn btn-primary ml-auto !min-h-7 px-3 text-[12px] disabled:opacity-40">Add</button>
              </div>
            </>
          )}
        </div>
      )}

      {p.archived.length > 0 && (
        <div className="space-y-1.5 border-t border-white/[0.06] pt-2">
          <div className="flex items-center gap-2">
            <button onClick={() => { setShowArch((o) => !o); if (!showArch) p.onRefreshArchived?.(); }} aria-expanded={showArch} data-desk-archived className="text-[11px] text-fg hover:text-acc">Archived · {p.archived.length}<span className="ink-fold-dot" aria-hidden><CaretDown size={15} /></span></button>
            {showArch && withFunds.length > 0 && p.onSweepArchived && (
              <button onClick={() => p.onSweepArchived!(withFunds.map((a) => a.id))} disabled={p.busy} className="ml-auto text-[11px] text-acc hover:underline disabled:opacity-40">Sweep {withFunds.length} with funds</button>
            )}
            {showArch && <button onClick={() => p.onRestore(p.archived.slice(0, room).map((a) => a.id))} disabled={p.busy || !room} className={`${withFunds.length && p.onSweepArchived ? "" : "ml-auto "}text-[11px] text-acc hover:underline disabled:opacity-40`}>Restore all</button>}
          </div>
          {showArch && (
            <div data-desk-archive className="max-h-56 overflow-y-auto rounded-lg border border-white/[0.06]">
              {p.archived.map((a) => (
                <div key={a.id} style={{ contentVisibility: "auto", containIntrinsicSize: "auto 28px" }} className="flex items-center gap-2 border-t border-white/[0.04] px-2.5 py-1 font-mono text-[11px] first:border-t-0">
                  <span className="w-12 shrink-0 text-mut">{idLabel(a.id)}</span>
                  <span className="truncate text-fg">{a.address ? `${a.address.slice(0, 6)}…${a.address.slice(-4)}` : "-"}</span>
                  <span className="ml-auto shrink-0 text-mut">{a.quote ?? "-"} {p.quoteSymbol} · {a.tokens ?? "-"} ${p.tokenSymbol}{a.rewards ? ` · rewards ${a.rewards}` : ""}</span>
                  {p.onCopyKey && a.hasKey && <button onClick={() => p.onCopyKey!(a.id)} aria-label="Copy private key" title="Copy private key" className="text-mut hover:text-fg"><Copy size={11} /></button>}
                  <button onClick={() => p.onRestore([a.id])} disabled={p.busy || !room || !a.hasKey} className="text-acc hover:underline disabled:opacity-30">Restore</button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** The flow strip on top of the controls: Wallets → Fund → Trade, each with its live count; a step
 *  scrolls to its panel. */
export function BundleSteps({ steps }: { steps: { n: number; label: string; value: string; tone?: "up" | "down" | "warn"; target: string }[] }) {
  return (
    <nav aria-label="Bundle steps" className="glass grid gap-px overflow-hidden p-0 text-[11px]" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((s) => (
        <button key={s.n} onClick={() => document.getElementById(s.target)?.scrollIntoView({ behavior: "smooth", block: "start" })}
          className="min-w-0 px-2 py-2 text-left hover:bg-white/[0.04]">
          <div className="truncate text-mut">{s.n} · {s.label}</div>
          <div className={`truncate font-mono ${s.tone === "up" ? "text-up" : s.tone === "down" ? "text-down" : s.tone === "warn" ? "text-warn" : "text-fg"}`}>{s.value}</div>
        </button>
      ))}
    </nav>
  );
}
