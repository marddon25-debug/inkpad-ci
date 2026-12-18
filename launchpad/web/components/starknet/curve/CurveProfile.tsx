"use client";
// A curve launch's logo, description and links (lib/server/starknet/curveProfile.ts). Everyone sees them; the creator
// (the wallet the pad records) gets "Edit": one signature, no gas, the same signed profile as STARKPad's direct launches.
import { useState } from "react";
import { useToast } from "@/components/Toast";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { postJson } from "@/lib/client/starknetTx";
import { signCommunity } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { walletError } from "@/lib/client/walletError";
import { cleanProfile, profileTypedData, type TokenProfile } from "@/lib/starknet/profile";
import { sameAddress } from "@/lib/starknet/encode";
import { toLogo } from "../LaunchForm";
import { logoSrc, proxyable } from "@/lib/logoSrc";
import { curveLogoSrc as storedCurveLogo } from "@/lib/starknet/lookalike";

/** A saved curve logo as an <img> src; a link off the logo proxy's hosts is not loaded (launch-flow audit #4). */
const curveLogoSrc = (image: string) => storedCurveLogo(image, logoSrc, proxyable);

type Saved = TokenProfile & { updatedAt: number };
const LINKS = [["website", "Website"], ["x", "X"], ["telegram", "Telegram"]] as const;
const asDataUrl = async (url: string): Promise<string> => {
  const b = await (await fetch(url)).blob();
  return await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(r.error); r.readAsDataURL(b); });
};

export function CurveProfile({ token, creator, symbol }: { token: string; creator: string; symbol: string }) {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const q = usePoll<{ profile: Saved | null }>(withBase(`/api/starknet/curve?profile=${token}`), { every: 120_000 });
  const [local, setLocal] = useState<Saved | null>(null);
  const p = local ?? q.data?.profile ?? null;
  const mine = !!address && !!creator && sameAddress(address, creator);
  const [edit, setEdit] = useState<TokenProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [logoErr, setLogoErr] = useState("");

  async function save() {
    if (!conn || !edit || busy) return;
    setBusy(true);
    try {
      // what the server stores and checks (links normalised, @handles expanded) is what gets signed
      const prof = cleanProfile(edit);
      const at = Date.now();
      const signature = await signCommunity(conn, "", { typed: profileTypedData(token, prof, at), nonce: "" });
      const r = await postJson<{ ok: boolean; updatedAt: number }>("/api/starknet/curve", { action: "profile", token, profile: prof, at, signature });
      setLocal({ ...prof, updatedAt: r.updatedAt });
      setEdit(null);
      toast({ kind: "ok", text: "Profile saved." });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }

  if (!p && !mine) return null;
  return (
    <div className="glass p-4" data-testid="curve-profile">
      {edit ? (
        <div className="space-y-2.5">
          <div className="flex items-center gap-3">
            <label className="grid h-14 w-14 shrink-0 cursor-pointer place-items-center overflow-hidden rounded-xl border border-dashed border-white/[0.16] text-[10.5px] text-mut hover:border-white/30" title="Upload a logo (square works best)">
              {edit.image ? <img src={edit.image} alt="Logo" className="h-full w-full object-cover" /> : <span>+ Logo</span>}
              <input type="file" accept="image/*" className="sr-only" aria-label="Upload a logo" onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                setLogoErr("");
                try { const url = await toLogo(f); setEdit((d) => ({ ...d, image: url })); } catch (er) { setLogoErr((er as Error).message); }
              }} />
            </label>
            <textarea className="input min-h-[56px] flex-1 resize-y text-sm" maxLength={280} placeholder="What's the token about? (280 characters)" aria-label="Description" value={edit.description ?? ""} onChange={(e) => setEdit((d) => ({ ...d, description: e.target.value }))} />
          </div>
          {logoErr && <p className="text-[11px] text-danger">{logoErr}</p>}
          {LINKS.map(([k, l]) => (
            <input key={k} className="input py-1.5 text-xs" placeholder={k === "website" ? "https://…" : k === "x" ? "@handle or https://x.com/…" : "@group or https://t.me/…"} aria-label={l} value={edit[k] ?? ""} onChange={(e) => setEdit((d) => ({ ...d, [k]: e.target.value }))} />
          ))}
          <div className="flex gap-2">
            <button type="button" className="btn-primary flex-1" disabled={busy} onClick={() => void save()}>{busy ? "Confirm in your wallet…" : "Sign and save (no gas)"}</button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-3">
          {p?.image && curveLogoSrc(p.image) && <img src={curveLogoSrc(p.image)} alt={`${symbol} logo`} className="h-12 w-12 shrink-0 rounded-xl object-cover" />}
          <div className="min-w-0 flex-1">
            {p?.description ? <p className="whitespace-pre-wrap break-words text-sm text-fg/90">{p.description}</p> : !p && <p className="text-sm text-mut">Add a logo, a description and links for {symbol}.</p>}
            {p && (LINKS.some(([k]) => p[k])) && (
              <div className="mt-1.5 flex flex-wrap gap-3 text-xs">
                {LINKS.map(([k, l]) => p[k] && <a key={k} href={p[k]} target="_blank" rel="noopener noreferrer nofollow" className="text-acc hover:underline">{l}</a>)}
              </div>
            )}
          </div>
          {mine && <button type="button" className="btn-ghost btn-sm shrink-0 text-xs" onClick={() => void (async () => {
            // a stored logo comes back as its URL: load it as the data it was saved from, so a save keeps it
            const image = p?.image ? (p.image.startsWith("data:") || p.image.startsWith("https://") ? p.image : await asDataUrl(p.image).catch(() => undefined)) : undefined;
            setEdit({ image, description: p?.description, website: p?.website, x: p?.x, telegram: p?.telegram });
          })()}>{p ? "Edit" : "Add profile"}</button>}
        </div>
      )}
    </div>
  );
}
