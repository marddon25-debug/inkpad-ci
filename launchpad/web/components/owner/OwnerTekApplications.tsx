"use client";
// Owner: the TEK applications queue (lib/server/starknet/tekApply.ts). Developers apply from the TEK section; each
// application waits here and is shown to nobody else. To approve one, "Use in Soon form" copies it into the form
// above, where the owner reviews it and signs "Add to Soon" (the only step that publishes); "Dismiss" removes it from
// the queue. Read and cleared with the owner wallet's own signature. Everything an applicant typed is shown as plain
// text; links are listed as text and open only as http(s), with rel noopener noreferrer nofollow.
import { useState } from "react";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { projectLinks, UNTRUSTED_REL, type StoredApplication } from "@/lib/starknet/tekApply";

export function OwnerTekApplications({ onUse }: { /** copy an application into the Soon form */ onUse: (a: StoredApplication) => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [list, setList] = useState<StoredApplication[] | null>(null);
  const [busy, setBusy] = useState("");

  async function call(method: "GET" | "DELETE", id = "") {
    if (!conn || !address) throw new Error("Connect the platform Starknet account.");
    const header = await ensureSnAuth(conn, address);
    const r = await fetch(withBase(`/api/starknet/tek/apply?address=${address}${id ? `&id=${id}` : ""}`), { method, cache: "no-store", headers: { "x-sn-cond-auth": header } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error || `request failed (${r.status})`);
    return j as { applications?: StoredApplication[]; removed?: boolean };
  }
  async function load() {
    if (busy) return;
    setBusy("load");
    try { setList((await call("GET")).applications ?? []); } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }
  async function dismiss(a: StoredApplication) {
    if (busy) return;
    setBusy(a.id);
    try {
      await call("DELETE", a.id);
      setList((l) => (l ?? []).filter((x) => x.id !== a.id));
      toast({ kind: "ok", text: `${a.name}: application dismissed` });
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(""); }
  }

  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3" data-owner-tek-applications>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[13px] font-semibold">TEK applications{list ? <span className="num font-normal text-mut"> ({list.length})</span> : null}</h4>
        <button type="button" disabled={!!busy} onClick={() => void load()} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40">{busy === "load" ? "…" : list ? "Reload" : "Load applications"}</button>
      </div>
      <p className="mb-2 text-[11px] text-mut">Sent from the Apply form on the TEK section. Nothing here is public. To approve: Use in Soon form, check every field and link, then Add to Soon (signed). Applicant text is unverified.</p>
      {list && (!list.length ? <p className="text-[11px] text-mut">No applications waiting.</p> : (
        <ul className="divide-y divide-white/[0.05] text-[12px]">
          {list.map((a) => (
            <li key={a.id} className="space-y-1 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span><span className="font-semibold">{a.name}</span> <span className="num text-mut">· {new Date(a.at).toISOString().slice(0, 16).replace("T", " ")} UTC</span></span>
                <span className="flex gap-1.5">
                  <button type="button" disabled={!!busy} onClick={() => onUse(a)} className="rounded-lg border border-white/15 px-2 py-1 text-[11px] font-semibold text-fg disabled:opacity-40" data-apply-use>Use in Soon form</button>
                  <button type="button" disabled={!!busy} onClick={() => void dismiss(a)} className="rounded-lg px-2 py-1 text-[11px] text-mut hover:text-fg disabled:opacity-40" data-apply-dismiss>{busy === a.id ? "…" : "Dismiss"}</button>
                </span>
              </div>
              {a.description && <p className="break-words text-mut">{a.description}</p>}
              <p className="break-words"><span className="text-mut">Contact:</span> {a.contact}</p>
              <p className="break-all"><span className="text-mut">Contract:</span> <span className="num">{a.contract || "-"}</span></p>
              <p className="break-words"><span className="text-mut">Launch plan:</span> {a.launch || "-"}</p>
              <p className="break-words"><span className="text-mut">Wants vetted:</span> {a.vetting}</p>
              <p className="flex flex-wrap gap-x-3 gap-y-1">
                {projectLinks(a).map((l) => (
                  <a key={l.k} href={l.href} target="_blank" rel={UNTRUSTED_REL} className="break-all text-acc hover:underline"><span className="text-mut">{l.label}:</span> {l.href}</a>
                ))}
              </p>
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}
