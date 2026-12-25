"use client";
// Where a list of wallets is put in: for the airdrop of a launch and on the Multisender. Typed, pasted or from a file. A piece that
// arrives at once is read by lib/inkpad/walletList.ts, so the lines of a spreadsheet or of a holder list stand here as "0xwallet amount".
// What was left out of it is said, and a line that is wrong comes with one press that puts all lines with the same fault right.
// Tested in scripts/inkpad-bulk.test.mjs.
import { useMemo, useRef, useState } from "react";
import { INK_AIRDROP_MAX } from "@/lib/inkpad/airdrop";
import { INK_TEXT_FILES, inkFileText } from "@/lib/inkpad/textFile";
import { inkListCures, inkListPoint, inkListRead, type InkCure } from "@/lib/inkpad/walletList";

/** A whole address at once: nobody types that. */
const PIECE = 42;

export function InkWalletList(p: {
  label: string; hint: string; value: string; onChange: (text: string) => void; readOnly?: boolean;
  /** its place in the page's tests */ field: Record<`data-${string}`, string>;
  /** how many wallets are on it. null: a line cannot be read */ count: number | null;
  /** what is wrong with it, and further ways to put that right */ problem: string; cures?: readonly InkCure[];
  /** a wallet that is not to be on it; wallets that cannot be paid */ own?: string; no?: ReadonlySet<string>;
}) {
  const [said, setSaid] = useState(""), pasted = useRef(false), now = useRef(p.value);
  now.current = p.value;
  // a file that came to a list which stood here already: the two together, as they are on the list now, and the file alone
  const [file, setFile] = useState<{ both: string; alone: string; said: string } | null>(null);
  const point = useMemo(() => (p.problem ? "" : inkListPoint(p.value)), [p.problem, p.value]);
  const cures = useMemo(() => (p.problem ? [...(p.cures ?? []), ...inkListCures(p.value, { own: p.own, no: p.no, most: INK_AIRDROP_MAX })].slice(0, 3) : []), [p.problem, p.cures, p.value, p.own, p.no]);
  const put = (next: string) => {
    const piece = pasted.current || next.length - p.value.length >= PIECE, r = piece ? inkListRead(next, p.value) : { text: next, said: "" };
    pasted.current = false; setSaid(r.said); p.onChange(r.text);
  };
  const take = async (f: File | undefined) => {
    if (!f || p.readOnly) return;
    try {
      const text = await inkFileText(f), alone = inkListRead(text), stood = now.current;
      if (!alone.text) return setSaid("There is no wallet in this file.");
      // (what stands here already stays as it is)
      const both = stood.trim() ? inkListRead(`${stood}\n${text}`, stood) : alone;
      setSaid(both.said); setFile(both === alone ? null : { both: both.text, alone: alone.text, said: alone.said }); p.onChange(both.text);
    } catch (e) { setSaid((e as Error).message); }
  };
  return (
    <div className="space-y-2" data-ink-list>
      <label className="block"><span className="block text-[12.5px] font-medium text-fg/90">{p.label}</span>
        <textarea className="input mt-1 !min-h-[150px] w-full font-mono text-[12.5px] leading-relaxed" spellCheck={false} autoComplete="off" autoCapitalize="none" autoCorrect="off" placeholder={"0xWallet 1000\n0xWallet 250.5"} {...p.field}
          value={p.value} readOnly={p.readOnly} onPaste={(e) => { pasted.current = e.clipboardData.getData("text/plain").trim().length >= PIECE; }}
          onDrop={(e) => { const f = e.dataTransfer.files[0]; if (f) { e.preventDefault(); void take(f); } }} onChange={(e) => put(e.target.value)} />
        <span className="mt-1 block text-[11.5px] leading-relaxed text-mut">{p.hint}</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <label className="ink-pick inline-flex cursor-pointer items-center px-4 focus-within:ring-2 focus-within:ring-acc aria-disabled:opacity-50" aria-disabled={p.readOnly || undefined}>Upload a file
          <input type="file" accept={INK_TEXT_FILES} className="sr-only" disabled={p.readOnly} data-ink-list-file onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void take(f); }} />
        </label>
        {p.value && !p.readOnly ? <button type="button" className="ink-pick px-4" onClick={() => { setSaid(""); p.onChange(""); }} data-ink-list-clear>Clear</button> : null}
        {file && p.value === file.both && !p.readOnly ? <button type="button" className="ink-pick px-4" onClick={() => { setSaid(file.said); setFile(null); p.onChange(file.alone); }} data-ink-list-only>Use only the file</button> : null}
        {p.value.trim() ? <span className="num ml-auto text-[12.5px] font-semibold text-fg" data-ink-list-count>{p.count === null ? "-" : `${p.count.toLocaleString("en-US")} ${p.count === 1 ? "wallet" : "wallets"}`}</span> : null}
      </div>
      {said ? <p className="text-[12.5px] text-mut" role="status" data-ink-list-said>{said}</p> : null}
      {point ? <p className="text-[12.5px] text-mut" role="status" data-ink-list-point>{point}</p> : null}
      {p.problem ? <p className="text-[12.5px] text-warn" role="alert" data-ink-airdrop-problem>{p.problem}</p> : null}
      {cures.length && !p.readOnly ? <div className="flex flex-wrap gap-2">{cures.map((c) => <button key={c.label} type="button" className="ink-pick px-4" onClick={() => { setSaid(""); p.onChange(c.text); }} data-ink-list-cure>{c.label}</button>)}</div> : null}
    </div>
  );
}
