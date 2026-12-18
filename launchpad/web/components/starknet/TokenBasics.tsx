"use client";
// The token's basics, the same in both launch modes (Simple = bonding curve, Pro = direct pool): image, name, ticker,
// description and optional links. The logo/description/links are the signed off-chain profile (lib/starknet/profile.ts):
// no contract stores them, so the launch forms sign them with the wallet (no gas) and save them after the launch lands.
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ImagePlus } from "@/components/icons";
import type { TokenProfile } from "@/lib/starknet/profile";
import { NAME_MAX, TICKER_MAX, nameError, tickerError } from "@/lib/starknet/launchRules";

export function TokenBasics({ name, symbol, onName, onSymbol, profile, onProfile, id }: {
  name: string; symbol: string; onName: (v: string) => void; onSymbol: (v: string) => void;
  profile: TokenProfile; onProfile: (fn: (p: TokenProfile) => TokenProfile) => void; id: string;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  const [drag, setDrag] = useState(false);
  const [links, setLinks] = useState(!!(profile.website || profile.x || profile.telegram));
  const nErr = nameError(name), tErr = tickerError(symbol);

  async function take(file: File | undefined | null) {
    if (!file) return;
    if (file.type && !file.type.startsWith("image/")) { setErr("That isn't an image. Try a PNG or JPG."); return; }
    setErr("");
    setNotes([]);
    setBusy(true);
    try {
      const r = await toLogoInfo(file);
      onProfile((p) => ({ ...p, image: r.url }));
      setNotes([...(r.cropped ? ["Cropped to a square from the centre."] : []), ...(r.animated ? ["Animated GIFs become still images."] : [])]);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  // Paste an image anywhere on the page while the form is open (text pastes carry no file and pass through).
  const takeRef = useRef(take);
  useEffect(() => { takeRef.current = take; });
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith("image/"));
      if (!f) return;
      e.preventDefault();
      void takeRef.current(f);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  return (
    <div className="space-y-3" data-token-basics>
      <div className="grid gap-3 sm:grid-cols-[112px_minmax(0,1fr)]">
        {/* The drop zone: click, drop or paste. (The file input is visually hidden, not display:none: a keyboard still reaches it.) */}
        <label
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); void take(e.dataTransfer.files?.[0]); }}
          className={clsx("relative flex h-24 w-full cursor-pointer items-center justify-center gap-3 overflow-hidden rounded-2xl border-2 border-dashed bg-white/[0.03] px-3 text-mut transition focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#EC796B] sm:h-28 sm:w-28 sm:flex-col sm:gap-1 sm:px-1",
            drag ? "border-[#EC796B] bg-[#EC796B]/10" : "border-white/[0.16] hover:border-white/30")}
          title="Add an image: click, drop or paste">
          {profile.image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={profile.image} alt="Token image" className="h-full w-auto max-w-full rounded-xl object-cover sm:w-full" />
          ) : busy ? (
            <span className="text-[12px]">Preparing the image…</span>
          ) : (
            <span aria-hidden className="flex items-center gap-3 sm:flex-col sm:gap-1 sm:text-center">
              <ImagePlus size={26} className="shrink-0 text-[#EC796B]" />
              <span className="text-[12px] leading-tight"><span className="font-semibold text-fg">Add an image</span><span className="block text-[11px]"><span className="sm:hidden">Tap, drop or paste</span><span className="hidden sm:inline">Drop or paste</span></span></span>
            </span>
          )}
          <input type="file" accept="image/*" className="sr-only" aria-label="Add a token image" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void take(f); }} />
        </label>
        <div className="min-w-0 space-y-2">
          <div className="grid grid-cols-[minmax(0,1fr)_112px] gap-2 sm:grid-cols-[minmax(0,1fr)_136px]">
            <label className="block min-w-0">
              <span className="sr-only">Token name</span>
              <input id={`${id}-name`} className={clsx("input w-full", nErr && "border-danger/60")} maxLength={NAME_MAX} value={name} onChange={(e) => onName(e.target.value.replace(/[^\x20-\x7e]|[<>]/g, ""))} placeholder="Token name" aria-label="Token name" aria-invalid={!!nErr} aria-describedby={`${id}-basics-msg`} />
            </label>
            <label className="block min-w-0">
              <span className="sr-only">Ticker</span>
              <input className={clsx("input w-full uppercase", tErr && "border-danger/60")} maxLength={TICKER_MAX} value={symbol} onChange={(e) => onSymbol(e.target.value.replace(/[^a-zA-Z0-9]/g, ""))} placeholder="TICKER" aria-label="Ticker" aria-invalid={!!tErr} aria-describedby={`${id}-basics-msg`} />
            </label>
          </div>
          <div className="flex justify-between gap-2 text-[11px]" id={`${id}-basics-msg`} aria-live="polite">
            <span className={nErr || tErr ? "text-danger" : "text-mut"}>{nErr || tErr || ""}</span>
            <span className="num shrink-0 text-mut">{name.length}/{NAME_MAX}</span>
          </div>
          <textarea className="input min-h-[60px] w-full resize-y text-sm" maxLength={280} aria-label="Description" placeholder="What's the token about? (optional)" value={profile.description ?? ""} onChange={(e) => onProfile((p) => ({ ...p, description: e.target.value }))} />
        </div>
      </div>
      {(err || notes.length > 0 || profile.image) && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
          {err && <span className="text-danger">{err}</span>}
          {notes.map((n) => <span key={n} className="text-mut">{n}</span>)}
          {profile.image && <label className="cursor-pointer text-[#EC796B] hover:underline">Change<input type="file" accept="image/*" className="sr-only" aria-label="Change the token image" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void take(f); }} /></label>}
          {profile.image && <button type="button" className="text-mut hover:text-danger" onClick={() => { onProfile((p) => ({ ...p, image: undefined })); setNotes([]); }}>Remove</button>}
        </div>
      )}
      {links ? (
        <div className="grid gap-2 sm:grid-cols-3">
          <input className="input py-1.5 text-xs" placeholder="Website" aria-label="Website" value={profile.website ?? ""} onChange={(e) => onProfile((p) => ({ ...p, website: e.target.value }))} />
          <input className="input py-1.5 text-xs" placeholder="X @handle" aria-label="X handle" value={profile.x ?? ""} onChange={(e) => onProfile((p) => ({ ...p, x: e.target.value }))} />
          <input className="input py-1.5 text-xs" placeholder="Telegram @group" aria-label="Telegram group" value={profile.telegram ?? ""} onChange={(e) => onProfile((p) => ({ ...p, telegram: e.target.value }))} />
        </div>
      ) : (
        <button type="button" className="text-[12px] font-medium text-[#EC796B] hover:underline" onClick={() => setLinks(true)} aria-expanded={false}>+ Add links (optional)</button>
      )}
      {(profile.image || profile.description || links) && <p className="text-[11px] text-mut">Image, description and links are signed with your wallet (no gas) and only you can change them.</p>}
    </div>
  );
}

/** A square logo data URL (cover crop) under 88 KB; see toLogoInfo. */
export async function toLogo(file: File): Promise<string> {
  return (await toLogoInfo(file)).url;
}

/**
 * A square logo data URL (cover crop) under 88 KB from any image the browser can open: WebP where
 * the browser can encode it, else JPEG (Safari can't encode WebP and silently returns a PNG, which
 * for a photo is far over the limit), at falling quality and size. Says whether it was cropped.
 */
export async function toLogoInfo(file: File): Promise<{ url: string; cropped: boolean; animated: boolean }> {
  if (file.size > 20_000_000) throw new Error("Pick an image under 20 MB.");
  const src = await decodeImage(file);
  const cropped = Math.abs(src.width - src.height) > Math.max(2, 0.01 * Math.max(src.width, src.height));
  const animated = /gif/i.test(file.type);
  for (const size of [256, 192, 128]) {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const g = c.getContext("2d");
    if (!g) throw new Error("Your browser couldn't process the image.");
    const side = Math.min(src.width, src.height);
    // JPEG has no transparency: paint the page colour under it.
    g.fillStyle = "#0c0c4f";
    g.fillRect(0, 0, size, size);
    g.drawImage(src.img, (src.width - side) / 2, (src.height - side) / 2, side, side, 0, 0, size, size);
    for (const [type, q] of [["image/webp", 0.86], ["image/webp", 0.7], ["image/jpeg", 0.88], ["image/jpeg", 0.75], ["image/jpeg", 0.6], ["image/jpeg", 0.45]] as const) {
      const url = c.toDataURL(type, q);
      if (url.startsWith(`data:${type};base64,`) && (url.length * 3) / 4 < 88_000) return { url, cropped, animated };
    }
  }
  throw new Error("That image is too detailed. Try a simpler one.");
}

/** Decodes with createImageBitmap, falling back to an <img> (SVG, HEIC on Safari, older browsers). */
async function decodeImage(file: File): Promise<{ img: CanvasImageSource; width: number; height: number }> {
  try {
    const bmp = await createImageBitmap(file);
    if (bmp.width && bmp.height) return { img: bmp, width: bmp.width, height: bmp.height };
  } catch {
    /* the <img> path below */
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error("This browser can't open that image. Try a PNG or JPG."));
      img.src = url;
    });
    const width = img.naturalWidth || 512, height = img.naturalHeight || 512;
    return { img, width, height };
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
