"use client";
// Share a position's P&L as a picture: STARKPad's logo, the token, the P&L, and the sharer's referral link. Above the
// card: what the link earns (20% of the fees their referrals pay). Drawn on a canvas in the page from figures the row
// already holds: no request, nothing read from chain. lib/starknet/pnlCard.ts holds the text and link rules.
import { useEffect, useMemo, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import { snFelt } from "@/lib/starknet/comments";
import { PNL_CARD_H, PNL_CARD_W, PNL_REFERRAL_LINE, pnlCardModel, pnlLinkLabel, pnlShareLink, pnlShareText, type PnlCardIn, type PnlCardModel } from "@/lib/starknet/pnlCard";

const TONE = { up: "#4ADE80", down: "#F87171", flat: "#E5E7EB" } as const;

function draw(cv: HTMLCanvasElement, m: PnlCardModel, linkLabel: string, logo: HTMLImageElement | null) {
  const c = cv.getContext("2d");
  if (!c) return;
  const W = PNL_CARD_W, H = PNL_CARD_H, F = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  const g = c.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, "#0B0B12"); g.addColorStop(1, "#151528");
  c.fillStyle = g; c.fillRect(0, 0, W, H);
  const glow = c.createRadialGradient(W * 0.82, H * 0.2, 0, W * 0.82, H * 0.2, 520);
  glow.addColorStop(0, m.tone === "down" ? "rgba(248,113,113,0.20)" : "rgba(74,222,128,0.20)"); glow.addColorStop(1, "rgba(0,0,0,0)");
  c.fillStyle = glow; c.fillRect(0, 0, W, H);
  c.strokeStyle = "rgba(255,255,255,0.10)"; c.lineWidth = 2; c.strokeRect(1, 1, W - 2, H - 2);
  // brand
  if (logo) c.drawImage(logo, 64, 56, 72, 72);
  c.textBaseline = "alphabetic"; c.fillStyle = "#FFFFFF"; c.font = `700 40px ${F}`; c.fillText("STARKPad", logo ? 156 : 64, 106);
  c.textAlign = "right"; c.fillStyle = "rgba(255,255,255,0.55)"; c.font = `500 26px ${F}`; c.fillText("starkpad.fun", W - 64, 104); c.textAlign = "left";
  // token + figure
  c.fillStyle = "#FFFFFF"; c.font = `700 64px ${F}`; c.fillText(m.title, 64, 236);
  c.fillStyle = "rgba(255,255,255,0.55)"; c.font = `500 28px ${F}`; c.fillText(m.label, 64, 284);
  c.fillStyle = TONE[m.tone];
  let size = 168; c.font = `800 ${size}px ${F}`;
  while (c.measureText(m.pct === "-" ? m.usd : m.pct).width > W - 128 && size > 72) { size -= 8; c.font = `800 ${size}px ${F}`; }
  c.fillText(m.pct === "-" ? m.usd : m.pct, 60, 440);
  if (m.pct !== "-") { c.font = `600 48px ${F}`; c.fillText(m.usd, 64, 506); }
  // stats
  const colW = (W - 128) / m.stats.length;
  m.stats.forEach((s, i) => {
    const x = 64 + i * colW;
    c.fillStyle = "rgba(255,255,255,0.50)"; c.font = `500 22px ${F}`; c.fillText(s.k.toUpperCase(), x, 566);
    c.fillStyle = "#FFFFFF"; c.font = `600 32px ${F}`; c.fillText(s.v, x, 606);
  });
  // link
  c.fillStyle = "rgba(255,255,255,0.08)"; c.fillRect(0, H - 44, W, 44);
  c.fillStyle = "rgba(255,255,255,0.80)"; c.font = `500 22px ${F}`; c.fillText(linkLabel, 64, H - 15);
}

export function PnlShareSheet({ token, address, data, onClose }: { token: string; address: string; data: PnlCardIn; onClose: () => void }) {
  const toast = useToast();
  const cv = useRef<HTMLCanvasElement>(null);
  const [logo, setLogo] = useState<HTMLImageElement | null>(null);
  const model = useMemo(() => pnlCardModel(data), [data]);
  const link = useMemo(() => pnlShareLink(typeof window === "undefined" ? "" : window.location.origin, withBase(""), token, snFelt(address) || ""), [token, address]);
  const text = pnlShareText(model);

  useEffect(() => {
    const img = new Image();
    img.onload = () => setLogo(img);
    img.src = withBase("/starkpad-512.png"); // same origin: the canvas stays exportable
  }, []);
  useEffect(() => { if (cv.current) draw(cv.current, model, pnlLinkLabel(link), logo); }, [model, link, logo]);
  useEffect(() => {
    const off = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", off);
    return () => document.removeEventListener("keydown", off);
  }, [onClose]);

  const blob = () => new Promise<Blob | null>((r) => (cv.current ? cv.current.toBlob(r, "image/png") : r(null)));
  const fileName = `starkpad-pnl-${model.title.replace(/[^a-z0-9]/gi, "").toLowerCase() || "token"}.png`;
  const copy = async () => {
    try { await navigator.clipboard.writeText(link); toast({ kind: "ok", text: "Link copied." }); }
    catch { toast({ kind: "info", text: link }); }
  };
  const save = async () => {
    const b = await blob();
    if (!b) return toast({ kind: "err", text: "The picture could not be made. Copy the link instead." });
    const u = URL.createObjectURL(b), a = document.createElement("a");
    a.href = u; a.download = fileName; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 5_000);
  };
  const share = async () => {
    const b = await blob();
    const file = b ? new File([b], fileName, { type: "image/png" }) : null;
    try {
      if (file && navigator.canShare?.({ files: [file] })) return void (await navigator.share({ files: [file], text: `${text}\n${link}` }));
      if (navigator.share) return void (await navigator.share({ text, url: link }));
    } catch (e) { if ((e as Error)?.name === "AbortError") return; }
    // no share sheet here (most desktops): the picture is saved and the link copied
    await save(); await copy();
  };
  const xUrl = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`;

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" onClick={onClose} data-pnl-share>
      <div role="dialog" aria-modal="true" aria-label="Share your PnL" className="w-full max-w-lg rounded-t-2xl border border-white/10 bg-[#0E0E16] p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-fg">Share your PnL</h2>
          <button type="button" onClick={onClose} className="min-h-11 px-3 text-xs text-mut hover:text-fg">Close</button>
        </div>
        <p className="mb-3 rounded-lg border border-[#4ADE80]/25 bg-[#4ADE80]/[0.07] px-3 py-2 text-[12.5px] leading-snug text-fg" data-pnl-share-earn>{PNL_REFERRAL_LINE}</p>
        <canvas ref={cv} width={PNL_CARD_W} height={PNL_CARD_H} className="block h-auto w-full rounded-xl border border-white/10" aria-label={`${text}. ${pnlLinkLabel(link)}`} />
        <p className="mt-2 truncate font-mono text-[11px] text-mut" title={link}>{link}</p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" onClick={share} className="btn-primary min-h-12 justify-center text-[13px]" data-pnl-share-go>Share</button>
          <a href={xUrl} target="_blank" rel="noreferrer noopener" className="btn min-h-12 justify-center text-[13px]">Post on X</a>
          <button type="button" onClick={save} className="btn min-h-11 justify-center text-[12.5px]">Save picture</button>
          <button type="button" onClick={copy} className="btn min-h-11 justify-center text-[12.5px]">Copy link</button>
        </div>
        <p className="mt-2 text-[11px] leading-snug text-mut">Post on X carries the text and your link; add the saved picture to the post. From landed trades only.</p>
      </div>
    </div>
  );
}
