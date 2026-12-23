"use client";
// The Bundler's part for the visitor's own wallets: their private keys, pasted or from a file. What becomes of them is in
// lib/inkpad/ownWallets.ts. No key ever stands in the field: a pasted one is taken out of the paste and a typed one out of the field
// as soon as it is whole. So whatever reads along in a page's fields finds none (a writing helper, a translation, an assistant that
// looks at the page, the browser's own store of half-filled forms). They wait in the page's memory until "Import" is pressed.
import { useEffect, useRef, useState } from "react";
import { inkAsking } from "@/lib/inkpad/bundleText";
import { inkKeysIn, inkKeysJoined, inkNoKeys, type OwnText } from "@/lib/inkpad/ownWallets";
import { INK_TEXT_FILES, inkFileText } from "@/lib/inkpad/textFile";

const ALONE = { autoComplete: "off", autoCorrect: "off", autoCapitalize: "none", spellCheck: false, "data-gramm": "false", "data-gramm_editor": "false", "data-enable-grammarly": "false", "data-lpignore": "true", "data-1p-ignore": "", "data-bwignore": "true", "data-form-type": "other" } as const;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const wallets = (n: number) => (n === 1 ? "wallet" : "wallets");
const NONE: OwnText = { keys: [], broken: [], instead: "" };
export interface OwnSaid { ok: boolean; text: string; from?: "" | "clip" | "file" }
/** Keys that were read and never imported are let go of after this long. */
const WAIT_MS = 10 * 60_000;

export function InkOwnWallets(p: {
  owner?: string; busy: boolean; /** the wallet is being asked for its signature */ asked: { n: number; of: number } | null;
  /** how many this browser keeps for the connected address; how many of those are not on this token's list; how many on it have no key here */
  kept: number; away: number; lost: number;
  /** how many of them are picked in the list, and what goes with the keys of those to forget, in words */
  picked?: number; holds?: () => string;
  /** what became of it. `from`: where the imported keys were brought from, and still are */
  said: OwnSaid | null;
  /** true: they are kept now */
  onImport: (t: OwnText, from: OwnSaid["from"]) => Promise<boolean>; onUse: () => void; onForget?: () => void; onLost: () => void;
}) {
  const [open, setOpen] = useState(false), [typed, setTyped] = useState(""), [held, setHeld] = useState(NONE), [no, setNo] = useState(""), [sure, setSure] = useState(false), n = held.keys.length;
  // (what still has the keys after the import, unless the clipboard was emptied, or would not be)
  const by = useRef({ clip: false, file: false }), [clip, setClip] = useState<"" | "gone" | "stays">(""), left = p.said?.ok && !n ? clip || p.said.from : "";
  useEffect(() => { setClip(""); }, [p.said]);
  const drop = () => { setTyped(""); setHeld(NONE); setNo(""); by.current = { clip: false, file: false }; };
  // (keys pasted for one address are not another one's)
  useEffect(() => { drop(); setSure(false); }, [p.owner]);
  // (nor does a page that is left keep them)
  useEffect(() => { window.addEventListener("pagehide", drop); return () => window.removeEventListener("pagehide", drop); }, []);
  useEffect(() => { if (!n) return; const t = setTimeout(drop, WAIT_MS); return () => clearTimeout(t); }, [held, n]);
  useEffect(() => { if (!sure) return; const t = setTimeout(() => setSure(false), 10_000); return () => clearTimeout(t); }, [sure]);
  const put = (v: string, from: "clip" | "file" | "") => {
    const t = inkKeysIn(v), some = t.keys.length > 0;
    if (some) { setHeld((h) => inkKeysJoined(h, t)); if (from) by.current[from] = true; }
    // (only what is typed by hand and no key yet stays in the field; a recovery phrase does not)
    setTyped(some || from || t.instead === "phrase" ? "" : v); setNo(inkNoKeys(t, v));
  };
  const take = async (f: File | undefined) => { if (f) try { put(await inkFileText(f), "file"); } catch (e) { setTyped(""); setNo((e as Error).message); } };
  const bring = async () => {
    if (await p.onImport(held, by.current.clip ? "clip" : by.current.file ? "file" : "")) { drop(); setOpen(false); }
  };
  return (
    <div data-ink-own className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => { if (open) drop(); setOpen(!open); }} aria-expanded={open} data-ink-own-open className="ink-pick px-4">{open ? "Close" : "Import your own wallets"}</button>
        {p.away > 0 && <button type="button" onClick={p.onUse} disabled={p.busy} data-ink-own-use={p.away} className="ink-pick px-4">Use your {p.away} imported {wallets(p.away)}</button>}
      </div>
      {p.said && <p role={p.said.ok ? "status" : "alert"} data-ink-own-said className={p.said.ok ? "text-fg" : "text-down"}>{p.said.text}</p>}
      {left && (
        <div role="status" data-ink-own-left={left} className="flex flex-wrap items-center gap-2 text-mut">
          {left === "clip" ? <button type="button" data-ink-own-clip className="ink-pick px-4 text-fg" onClick={() => void Promise.resolve().then(() => navigator.clipboard.writeText("")).then(() => setClip("gone"), () => setClip("stays"))}>Clear the clipboard</button> : null}
          <span>{left === "clip" ? "The keys you copied are still in it." : left === "file" ? "The file still has the keys in it. Keep it somewhere safe." : left === "gone" ? "Cleared. If your device keeps a clipboard history, they are still in that." : "Your browser did not allow it. Copy any other text instead."}</span>
        </div>
      )}
      {p.lost > 0 && (
        <div role="status" data-ink-own-lost={p.lost} className="flex flex-wrap items-center gap-2 text-warn">
          <span>{p.lost} imported {wallets(p.lost)} on this list {p.lost === 1 ? "has" : "have"} no key in this browser. Import {p.lost === 1 ? "it" : "them"} once more.</span>
          <button type="button" onClick={p.onLost} disabled={p.busy} className="ink-pick px-4 text-fg">Put {p.lost === 1 ? "it" : "them"} away</button>
        </div>
      )}
      {open && (p.owner ? (
        <div className="space-y-2.5 rounded-lg border border-white/[0.06] p-3" data-ink-own-box>
          <textarea {...ALONE} rows={n ? 2 : 4} value={typed} aria-label="Private keys, one per line" placeholder={n ? "Paste more, or press Import" : "Private keys, one per line"} data-ink-own-keys
            // (a whole piece at once is a phone's keyboard putting in what was copied)
            onChange={(e) => put(e.target.value, e.target.value.length > typed.length + 20 ? "clip" : "")}
            onPaste={(e) => { e.preventDefault(); put(e.clipboardData.getData("text/plain"), "clip"); }}
            onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void take(f); else put(e.dataTransfer.getData("text/plain"), ""); }}
            className="ink-secret block w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-[12px] text-fg outline-none focus:border-acc/50" />
          {n > 0 && (
            <div role="status" data-ink-own-held={n} className="flex flex-wrap items-center gap-2 text-fg">
              <span>{n} {n === 1 ? "key" : "keys"} read, not saved yet.</span>
              <button type="button" onClick={drop} disabled={p.busy} data-ink-own-drop className="ink-pick px-4">Clear</button>
            </div>
          )}
          {no && <p role="alert" data-ink-own-no className="text-warn">{no}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <label className="ink-pick inline-flex cursor-pointer items-center px-4 focus-within:ring-2 focus-within:ring-acc">Upload a file
              <input type="file" accept={INK_TEXT_FILES} data-ink-own-file className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void take(f); }} />
            </label>
            <button type="button" disabled={p.busy || !n} data-ink-own-go={n} className="btn btn-primary ml-auto !min-h-10 px-5 text-[13px] disabled:opacity-40"
              onClick={() => void bring()}>{p.asked ? inkAsking(p.asked) : n ? `Import ${n} ${wallets(n)}` : "Import"}</button>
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
