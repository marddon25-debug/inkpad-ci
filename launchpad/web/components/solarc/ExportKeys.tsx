"use client";
// Export the generated wallets' keys. One click on "Export keys" saves ALL of them as a CSV right away (200 wallets →
// 200 rows: label, address, key), then this bar confirms it and offers a copy (wallet in-app browsers often block file
// downloads) or only the selected ones. Built in this tab only; nothing is sent anywhere.
import { useEffect, useRef, useState } from "react";

export interface ExportRow { label: string; address: string; secret: string; recovery?: string }

function csvOf(kind: "solana" | "evm", list: ExportRow[]) {
  return ["label,address," + (kind === "solana" ? "secretKey" : "privateKey"), ...list.map((r) => `${r.label},${r.address},${r.secret}`)].join("\n") + "\n";
}
function download(name: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name, rel: "noopener" });
  a.style.display = "none";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function ExportKeys({ kind, total, selected, rows, onClose }: {
  kind: "solana" | "evm"; total: number; selected: number;
  /** Builds the rows to export (all, or only the selected ones). */
  rows: (which: "all" | "selected") => Promise<ExportRow[]>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");
  const [error, setError] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const ran = useRef(false);
  const name = (n: number) => `unipad-${kind}-wallets-${n}.csv`;
  const save = async (which: "all" | "selected", copy = false) => {
    setBusy(true); setError(""); setDone("");
    try {
      const list = await rows(which);
      if (!list.length) throw new Error("No wallets to export yet.");
      const body = csvOf(kind, list);
      if (copy) { await navigator.clipboard.writeText(body); setDone(`Copied ${list.length} wallets as CSV. Paste into a file and keep it private.`); }
      else { download(name(list.length), body); setDone(`Saved ${list.length} wallets to ${name(list.length)} (check your Downloads).`); }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    box.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    void save("all");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div ref={box} className="space-y-2.5 rounded-xl border border-warn/30 bg-warn/[0.04] p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[14px] font-semibold text-fg">Export keys</div>
          <p className="text-[12px] text-mut">All {total} wallets as CSV: label, address, key. Anyone with this file controls the wallets. It is made in this tab and never sent anywhere.</p>
        </div>
        <button type="button" className="text-[12px] text-mut hover:text-fg" onClick={onClose} aria-label="Close export">✕</button>
      </div>
      {busy && <p className="text-[12px] text-mut">Preparing…</p>}
      {done && <p className="text-[12px] text-up">{done}</p>}
      {error && <p className="text-[12px] text-down">{error}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="btn-primary btn-sm" disabled={busy || !total} onClick={() => void save("all")}>Download all {total}</button>
        <button type="button" className="btn-ghost btn-sm" disabled={busy || !total} onClick={() => void save("all", true)}>Copy all</button>
        {selected > 0 && selected < total && <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void save("selected")}>Only the {selected} selected</button>}
      </div>
    </div>
  );
}
