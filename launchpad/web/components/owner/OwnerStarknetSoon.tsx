"use client";
// Owner: the "Soon" half of Discover's TEK & Soon panel (lib/server/starknet/tek.ts): upcoming vetted projects (name,
// description, links, expected date, the token once live). Each add / edit / remove is signed by the platform's
// Starknet account (V2.platformRecipient), the same SNIP-12 owner check as vetting; the server refuses any other signer.
// The list itself is holder-gated, so the panel reads it with the owner wallet's own signature.
import { useState } from "react";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, signCommunity } from "@/lib/client/communityWallets";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { postJson } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { SOON_NAME_MAX, cleanSoon, soonTypedData, type SoonEntry, type TekFull } from "@/lib/starknet/tek";
import { OwnerTekApplications } from "./OwnerTekApplications";

const EMPTY: SoonEntry = { id: "", name: "", description: "", website: "", x: "", telegram: "", expected: "", token: "" };
const slug = (name: string) => (name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 18) || "p") + "-" + Date.now().toString(36).slice(-5);

export function OwnerStarknetSoon() {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  const [list, setList] = useState<TekFull["soon"] | null>(null);
  const [form, setForm] = useState<SoonEntry>(EMPTY);
  const [busy, setBusy] = useState("");

  async function load() {
    if (!conn || !address) return;
    setBusy("load");
    try {
      const header = await ensureSnAuth(conn, address);
      const r = await fetch(withBase(`/api/starknet/tek?address=${address}`), { cache: "no-store", headers: { "x-sn-cond-auth": header } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.full) throw new Error(j?.error || `request failed (${r.status})`);
      setList(j.full.soon);
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }
  /** `edit`: save this entry as is (the list's Vetted toggle) instead of the form. */
  async function save(remove: SoonEntry | null, edit?: SoonEntry) {
    if (!conn || busy) return;
    setBusy(remove ? remove.id : edit ? `vet-${edit.id}` : "save");
    try {
      const entry = remove ? null : cleanSoon(edit ?? { ...form, id: form.id || slug(form.name) });
      const id = remove ? remove.id : entry!.id;
      await ensureStarknetMainnet(conn);
      const at = Date.now();
      const signature = await signCommunity(conn, "", { typed: soonTypedData(id, entry, at), nonce: "" });
      await postJson("/api/starknet/tek", remove ? { id, remove: true, at, signature } : { entry, at, signature });
      toast({ kind: "ok", text: remove ? `${remove.name} removed from Soon` : `${entry!.name} saved to Soon` });
      if (!remove && !edit) setForm(EMPTY);
      await load();
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }

  const field = (k: Exclude<keyof SoonEntry, "vetted">, label: string, ph = "", max = 200) => (
    <label className="flex flex-col gap-0.5 text-[10.5px] text-mut">{label}
      <input value={form[k] ?? ""} maxLength={max} placeholder={ph} onChange={(e) => setForm((f) => { const n = { ...f, [k]: e.target.value }; if (k === "docs" && !e.target.value.trim()) delete n.docs; return n; })} className="rounded-lg border border-white/[0.08] bg-transparent px-2 py-1 text-[12px] text-fg" />
    </label>
  );
  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">STARKs Ecosystem: upcoming projects</h3>
        {isOwner && <button type="button" disabled={!!busy} onClick={() => void load()} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40">{busy === "load" ? "…" : list ? "Reload" : "Load list"}</button>}
      </div>
      <p className="mb-2 text-[11px] text-mut">Shown with the vetted tokens in Discover&apos;s STARKs Ecosystem panel, to wallets holding 0.25% of $STARKPAD (STARKPAD_TEK_MIN_BPS). {isOwner ? "Each change is signed by the platform account." : "Connect the platform Starknet account to edit."}</p>
      {isOwner && (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            {field("name", "Name", "Project name", SOON_NAME_MAX)}
            {field("expected", "Expected date", "YYYY-MM or YYYY-MM-DD", 10)}
            {field("description", "Description", "What it is", 280)}
            {field("website", "Website", "https://")}
            {field("x", "X", "@handle or link")}
            {field("telegram", "Telegram", "handle or link")}
            {field("docs", "Docs (optional)", "https://")}
            {field("token", "Token address (once live)", "0x…", 66)}
          </div>
          {/* Vetted by STARKPad team: signed with the entry; carried over to the linked token address once live (never by name) */}
          <label className="mt-2 flex items-center gap-1.5 text-[11px] text-fg" data-soon-vetted-toggle>
            <input type="checkbox" checked={!!form.vetted} onChange={(e) => setForm((f) => { const { vetted: _v, ...rest } = f; return e.target.checked ? { ...rest, vetted: true } : rest; })} />
            Vetted by STARKPad team (shows Vetted + SAFU; carries over to the token address above once it is live)
          </label>
          <div className="mt-2 flex gap-2" data-soon-form-actions>
            <button type="button" disabled={!!busy || !form.name.trim()} onClick={() => void save(null)} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] font-semibold text-fg disabled:opacity-40">{busy === "save" ? "…" : form.id ? "Save changes" : "Add to Soon"}</button>
            {form.id && <button type="button" onClick={() => setForm(EMPTY)} className="rounded-lg px-2 py-1 text-[11px] text-mut hover:text-fg">Cancel edit</button>}
          </div>
        </>
      )}
      {list && (
        !list.length ? <p className="mt-2 text-[11px] text-mut">No Soon entries yet.</p> : (
          <ul className="mt-2 divide-y divide-white/[0.05] text-[12px]">
            {list.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span><span className="font-semibold">{s.name}</span> <span className="text-mut">· {s.expected || "-"}{s.token ? " · live" : ""}{s.vetted ? " · vetted" : ""}</span></span>
                <span className="flex gap-1.5">
                  <button type="button" disabled={!!busy} aria-pressed={!!s.vetted} onClick={() => { const { at: _a, vetted: _v, ...e } = s; void save(null, s.vetted ? e : { ...e, vetted: true }); }} className="rounded-lg px-2 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40" data-soon-vet>{busy === `vet-${s.id}` ? "…" : s.vetted ? "Unvet" : "Vet"}</button>
                  <button type="button" disabled={!!busy} onClick={() => setForm({ ...EMPTY, ...s })} className="rounded-lg px-2 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40">Edit</button>
                  <button type="button" disabled={!!busy} onClick={() => void save(s)} className="rounded-lg px-2 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40">{busy === s.id ? "…" : "Remove"}</button>
                </span>
              </li>
            ))}
          </ul>
        )
      )}
      {/* developers' applications: approving one = copying it into the form above and signing Add to Soon */}
      {isOwner && <OwnerTekApplications onUse={(a) => setForm({ ...EMPTY, name: a.name.slice(0, SOON_NAME_MAX), description: a.description, website: a.website, x: a.x, telegram: a.telegram, token: a.contract, ...(a.docs ? { docs: a.docs } : {}) })} />}
    </div>
  );
}
