"use client";
// The Bundler's part for the visitor's own wallets: their private keys, pasted or from a file. What becomes of them is in
// lib/inkpad/ownWallets.ts. The field shows dots, and whatever reads along in a text field (a spelling check, a writing helper, a
// password store) is told to keep away from it.
import { useEffect, useMemo, useState } from "react";
import { inkAsking } from "@/lib/inkpad/bundleText";
import { inkKeysIn, inkNoKeys, type OwnText } from "@/lib/inkpad/ownWallets";
import { INK_TEXT_FILES, inkFileText } from "@/lib/inkpad/textFile";

const ALONE = { autoComplete: "off", autoCorrect: "off", autoCapitalize: "none", spellCheck: false, "data-gramm": "false", "data-gramm_editor": "false", "data-enable-grammarly": "false", "data-lpignore": "true", "data-1p-ignore": "", "data-bwignore": "true", "data-form-type": "other" } as const;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const wallets = (n: number) => (n === 1 ? "wallet" : "wallets");

export function InkOwnWallets(p: {
  owner?: string; busy: boolean; /** the wallet is being asked for its signature */ asked: { n: number; of: number } | null;
  /** how many this browser keeps for the connected address; how many of those are not on this token's list; how many on it have no key here */
  kept: number; away: number; lost: number;
  /** how many of them are picked in the list, and what goes with the keys of those to forget, in words */
  picked?: number; holds?: () => string;
  said: { ok: boolean; text: string } | null;
  /** true: done with the text */
  onImport: (t: OwnText) => Promise<boolean>; onUse: () => void; onForget?: () => void; onLost: () => void;
}) {
  const [open, setOpen] = useState(false), [text, setText] = useState(""), [no, setNo] = useState(""), [sure, setSure] = useState(false);
  // (keys pasted for one address are not another one's)
  useEffect(() => { setText(""); setNo(""); setSure(false); }, [p.owner]);
  useEffect(() => { if (!sure) return; const t = setTimeout(() => setSure(false), 10_000); return () => clearTimeout(t); }, [sure]);
  const found = useMemo(() => inkKeysIn(text), [text]), n = found.keys.length;
  const put = (v: string) => {
    const t = inkKeysIn(v), phrase = t.instead === "phrase"; // (a recovery phrase does not even stay in the field)
    setText(phrase ? "" : v); setNo(inkNoKeys(t, v));
  };
  const take = async (f: File | undefined) => { if (f) try { put(await inkFileText(f)); } catch (e) { setText(""); setNo((e as Error).message); } };
  return (
    <div data-ink-own className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} data-ink-own-open className="ink-pick px-4">{open ? "Close" : "Import your own wallets"}</button>
        {p.away > 0 && <button type="button" onClick={p.onUse} disabled={p.busy} data-ink-own-use={p.away} className="ink-pick px-4">Use your {p.away} imported {wallets(p.away)}</button>}
      </div>
      {p.said && <p role={p.said.ok ? "status" : "alert"} data-ink-own-said className={p.said.ok ? "text-fg" : "text-down"}>{p.said.text}</p>}
      {p.lost > 0 && (
        <div role="status" data-ink-own-lost={p.lost} className="flex flex-wrap items-center gap-2 text-warn">
          <span>{p.lost} imported {wallets(p.lost)} on this list {p.lost === 1 ? "has" : "have"} no key in this browser. Import {p.lost === 1 ? "it" : "them"} once more.</span>
          <button type="button" onClick={p.onLost} disabled={p.busy} className="ink-pick px-4 text-fg">Put {p.lost === 1 ? "it" : "them"} away</button>
        </div>
      )}
      {open && (p.owner ? (
        <div className="space-y-2.5 rounded-lg border border-white/[0.06] p-3" data-ink-own-box>
          <textarea {...ALONE} rows={4} value={text} onChange={(e) => put(e.target.value)} aria-label="Private keys, one per line" placeholder="Private keys, one per line" data-ink-own-keys
            className="ink-secret block w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-[12px] text-fg outline-none focus:border-acc/50" />
          {no && <p role="alert" data-ink-own-no className="text-warn">{no}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <label className="ink-pick inline-flex cursor-pointer items-center px-4 focus-within:ring-2 focus-within:ring-acc">Upload a file
              <input type="file" accept={INK_TEXT_FILES} data-ink-own-file className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void take(f); }} />
            </label>
            <button type="button" disabled={p.busy || !n} data-ink-own-go={n} className="btn btn-primary ml-auto !min-h-10 px-5 text-[13px] disabled:opacity-40"
              onClick={() => void p.onImport(found).then((done) => { if (done) { setText(""); setNo(""); setOpen(false); } })}>{p.asked ? inkAsking(p.asked) : n ? `Import ${n} ${wallets(n)}` : "Import"}</button>
          </div>
          <p className="text-mut">Tied to {short(p.owner)}, encrypted in this browser only. Keep your own copy of the keys.</p>
          {p.kept > 0 && p.onForget && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-white/[0.06] pt-2.5">
              <button type="button" disabled={p.busy} aria-pressed={sure} data-ink-own-forget className="ink-pick px-4"
                onClick={() => { if (sure) p.onForget!(); setSure(!sure); }}>{sure ? "Yes, forget" : p.picked ? `Forget the ${p.picked} picked` : p.kept === 1 ? "Forget the imported one" : `Forget all ${p.kept} imported`}</button>
              {sure && <span role="status" data-ink-own-sure className="min-w-0 flex-1 basis-40 text-warn">{(p.picked || p.kept) === 1 ? "Its key leaves" : "Their keys leave"} this browser.{p.holds?.()}</span>}
            </div>
          )}
        </div>
      ) : <p role="status" className="text-mut">Connect your wallet first.</p>)}
    </div>
  );
}
