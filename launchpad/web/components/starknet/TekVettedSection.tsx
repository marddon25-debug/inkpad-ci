"use client";
// "STARKPad TEK Vetted Projects" (owner 2026-12-08: one slot of the featured row, with a blurry background and that
// title on it): STARKPad's vetted tokens and vetted upcoming launches. Gated EXACTLY as TekSoonPanel: the public
// /api/starknet/tek answer is a teaser (counts and the bar, no project data); a wallet that signs (the orders
// capability, address-bound, short expiry) and holds at least the bar (0.25% of $STARKPAD by default) gets `full` from
// the server. Everyone else sees the title, the upcoming-listing banner, the whitelist callout and Buy $STARKPAD, never the
// items. Unknown values read "-".
// Live pass (owner 2026-12-10, on the locked slot: "this section needs to be attractive, not sleepy"): a dot-grid
// backdrop, a solid Buy $STARKPAD beside Sign to enter, and no "0 listed" (the count shows only once there is one).
// STARKPerps listed (owner 2026-12-10: "It needs to be listed here, with the STARKPerps website and Twitter. It needs a
// presentation video, and a highlight on the 0.25% of supply to get the whitelist"): locked and open, STARKPerps' entry
// (its lockup with the Vetted and SAFU seals, "Open beta", Watch, Website, X) and, locked,
// an accent callout with the bar from the live teaser. STARKPerps is the team's own product in open beta: beta wording
// only. Its entry is static brand copy, never gated data; the list (vetted / upcoming) is still only ever the signed
// answer. The presentation video is a same-origin file mounted only after Watch is pressed (preload none, muted; under
// reduced motion nothing starts by itself), in a modal dialog that keeps focus inside and gives it back to Watch.
// Film banner (owner 2026-12-10: the video "as a banner, needs to be a good design", not a small Watch button): the
// entry is a banner of the presentation under a strip with the beta tag and the seals. The whole 34 s film plays in
// it, silent and looping (owner 2026-12-10: the full presentation inline, not a cut), only while it is in view, and
// never under reduced motion or Save-Data (then the still only); a press opens it with controls in the same dialog.
// Whole frame (owner 2026-12-10): the film shows uncropped and uncovered on desktop too, so from lg up the slot is as
// tall as its content (no fixed height) and the two cards beside it stretch to the row.
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { walletError } from "@/lib/client/walletError";
import { TokenAvatar } from "@/components/TokenAvatar";
import { Skeleton } from "@/components/ui";
import { STARKPAD_TOKEN } from "@/lib/starknet/starkpadToken";
import type { TekFull, TekTeaser } from "@/lib/starknet/tek";
import { TEK_PAIR_CHIP, TEK_PAIR_NOTE, TEK_PAIR_SHORT, tekUnlocked, tekWhitelist } from "@/lib/starknet/marketGrid";
import { VetBadges } from "./VetBadges";
import { projectLinks, UNTRUSTED_REL } from "@/lib/starknet/tekApply";
import { TekApplyButton } from "./TekApply";
import { Close, Globe, Lock, ShieldCheck, ShieldLock, XLogo } from "@/components/icons";
import s from "./featured.module.css";

type Answer = { teaser: TekTeaser; access: "none" | "unsigned" | "below" | "holder" | "owner"; full?: TekFull; error?: string };
const BUY_HREF = `/terminal/${STARKPAD_TOKEN}?chain=starknet`;
const href = (token: string) => `/terminal/${token}?chain=starknet`;
const dash = (v: string | number | null | undefined) => (v === null || v === undefined || v === "" ? "-" : String(v));

export function TekVettedSection() {
  const { conn, address } = useStarknetWallet();
  const pub = usePoll<Answer>(withBase("/api/starknet/tek"), { every: 300_000 });
  const [mine, setMine] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // another wallet (or none): forget the last wallet's answer
  useEffect(() => { setMine(null); setErr(""); }, [address]);

  async function enter() {
    if (!conn || !address || busy) return;
    setBusy(true); setErr("");
    try {
      // loaded on the press (2026-12-08 load pass): the orders capability code is not in Discover's first load
      const [{ ensureSnAuth }, { snKey }] = await Promise.all([import("@/lib/client/starknetConditions"), import("@/lib/starknet/conditions")]);
      const header = await ensureSnAuth(conn, address);
      const r = await fetch(withBase(`/api/starknet/tek?address=${address}`), { cache: "no-store", headers: { "x-sn-cond-auth": header } });
      const j = (await r.json().catch(() => null)) as Answer | null;
      if (r.status === 401) { try { sessionStorage.removeItem(`sn-cond-auth:${snKey(address)}`); } catch { /* */ } }
      if (!j?.teaser) throw new Error(`request failed (${r.status})`);
      setMine(j);
      if (j.error) setErr(j.error);
    } catch (e) {
      setErr(walletError(e));
    } finally {
      setBusy(false);
    }
  }

  const teaser = mine?.teaser ?? pub.data?.teaser ?? null;
  const full = tekUnlocked(mine) ? mine!.full! : null;
  const listed = teaser && typeof teaser.count === "number" && teaser.count > 0 ? teaser.count : null;
  // the bar, from the live teaser (25 bps when there is none): never typed into the copy
  const wl = tekWhitelist(teaser);
  return (
    <section aria-labelledby="mk-tek" data-tek-state={full ? "open" : "locked"}
      className="relative flex min-w-0 flex-col overflow-hidden rounded-2xl border border-white/[0.06] bg-white/[0.022] min-h-[320px] md:col-span-2 lg:col-span-1 lg:min-h-[392px] lg:[@media(pointer:coarse)]:min-h-[404px] p-5 sm:p-6 lg:p-5 xl:p-6" data-market-tek>
      {!full && <TekBackdrop />}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <header className="mb-1.5">
          <span className="mb-2 flex min-w-0 items-center gap-2">
            {/* (the icon steps aside on narrow desktops, 1024-1279 px, where the slot is narrowest) */}
            <span aria-hidden className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-[#EC796B]/30 to-[#7c6cf0]/25 text-[#F5A093] ring-1 ring-inset ring-white/10 lg:max-xl:hidden">{full ? <ShieldCheck size={15} /> : <Lock size={15} />}</span>
            {full ? null : <span className="inline-flex shrink-0 items-center rounded-full border border-white/[0.1] bg-white/[0.04] px-2 py-0.5 text-[11px] font-semibold text-fg/80" title="Whitelisted $STARKPAD holders see the list" data-tek-holders>Holders with {tekShort(wl.tokens)} $STARKPAD</span>}
            {/* the count only once there is one ("0 listed" read as a dead slot) */}
            {listed !== null && <span className="num inline-flex shrink-0 items-center rounded-full bg-[#EC796B]/[0.12] px-2 py-0.5 text-[11px] font-semibold text-[#F5A093]" title="Projects in STARKs Ecosystem, including upcoming ones" data-tek-count>{dash(listed)} listed</span>}
            {/* developers: ask the team to vet a project (a review queue; applying publishes nothing) */}
            <span className="ms-auto"><TekApplyButton /></span>
          </span>
          <h3 id="mk-tek" title="Projects reviewed by the STARKPad team, including upcoming ones" className="font-display text-[19px] font-semibold leading-tight text-fg md:text-[21px] lg:text-[17px] xl:text-[21px]">STARKs Ecosystem</h3>
        </header>
        <p className="mb-2.5 text-[11.5px] leading-4 text-mut" title={TEK_PAIR_NOTE} data-tek-pair>{TEK_PAIR_SHORT}</p>
        {/* open: the banner, then the signed list (from lg up in a window of its own that scrolls: the row's height
            stays the film's, never the list's) */}
        {full ? <><UpcomingBanner /><div className="-mx-1 px-1 lg:h-[168px] lg:overflow-y-auto" data-tek-list><TekCards full={full} /></div></> : (
          // tablets (a full row): STARKPerps beside the gate; elsewhere one column with the gate at the bottom. Scrolls
          // only if a wallet error line is added to a full slot; nothing is ever clipped.
          <div className="-m-1 flex min-h-0 flex-1 flex-col overflow-y-auto p-1 md:max-lg:grid md:max-lg:grid-cols-2 md:max-lg:gap-x-5 md:max-lg:[&>[data-tek-perps]]:mb-0">
            <UpcomingBanner />
            <div className="mt-auto flex flex-col gap-2.5" data-tek-locked>
              {!teaser && !pub.error ? <Skeleton className="h-[58px] w-full rounded-xl" /> : (
                <p className="min-h-[58px] rounded-xl border border-[#EC796B]/55 bg-[#EC796B]/[0.13] px-3 py-2 text-[12.5px] font-semibold leading-[19px] text-fg shadow-[inset_3px_0_0_#EC796B] lg:max-xl:text-[12px] lg:max-xl:leading-[18px]" data-tek-callout>
                  Hold <strong className="num text-[15px] font-extrabold text-[#FFB3A7]" data-tek-pct>{wl.pct}</strong> of the $STARKPAD supply (<span className="num" data-tek-bar>{wl.tokens}</span>) to get the TEK whitelist
                </p>
              )}
              <span className="flex flex-wrap items-center gap-2.5">
                <Link prefetch={false} href={BUY_HREF} className="inline-flex min-h-[36px] items-center rounded-lg bg-[#EC796B] px-3.5 py-1.5 text-[12.5px] font-bold text-[#1a0b08] shadow-[0_8px_22px_-12px_rgba(236,121,107,0.9)] transition hover:brightness-110 [@media(pointer:coarse)]:min-h-[44px]" data-tek-buy>Buy $STARKPAD</Link>
                {address && conn && <button type="button" disabled={busy} onClick={() => void enter()} className="inline-flex min-h-[36px] items-center rounded-lg border border-white/[0.14] px-3.5 py-1.5 text-[12.5px] font-semibold text-fg/90 transition-colors hover:bg-white/[0.06] disabled:opacity-50 [@media(pointer:coarse)]:min-h-[44px]">{busy ? "Checking…" : "Sign to enter"}</button>}
              </span>
              {err && <p role="alert" className="text-[11px] leading-4 text-danger">{err}</p>}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** "2,500,000" -> "2.5M" for the holders pill (owner 2026-12-10: "holders with 2.5m $STARKPAD"); exact figure stays in the callout. */
export function tekShort(tokens: string): string {
  const n = Number(tokens.replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return tokens;
  const f = (v: number, u: string) => `${Number(v.toFixed(2))}${u}`;
  return n >= 1e9 ? f(n / 1e9, "B") : n >= 1e6 ? f(n / 1e6, "M") : n >= 1e3 ? f(n / 1e3, "K") : String(n);
}

/** STARKPerps, the vetted project shown to everyone (static brand copy of the team's own product, never gated data). */
const PERPS = {
  site: "https://starkperps.xyz",
  // the handle in STARKPerps' own app config (starkperps-campaign/public/index.html)
  x: "https://x.com/STARKPerps",
  note: "Open beta",
  tag: "Open beta",
  // the beta presentation (starkperps-brand/motion/starkperps-presentation-beta-1080p-web.mp4, re-encoded to 720p H.264
  // with faststart; no audio track). Same origin, so the site CSP (default-src 'self') allows it.
  video: "/starkpad/starkperps-presentation-720p.mp4",
  poster: "/starkpad/starkperps-presentation-poster.webp",
  // the banner's film: the whole 34 s of the same beta presentation, the whole 16:9 frame at 854x480, silent, H.264
  // faststart, no audio track. Its still is the opening title card.
  preview: "/starkpad/starkperps-presentation-banner-full.mp4",
  previewPoster: "/starkpad/starkperps-presentation-banner-full-poster.webp",
  length: "0:34",
  seconds: 34,
} as const;
/** The team's own sites: opened in a new tab, no window.opener. */
const PERPS_REL = "noopener";
const SEALS = [
  { k: "vetted", label: "Vetted", title: "Vetted by the STARKPad team", Icon: ShieldCheck, cls: "-rotate-[5deg] border-[#EC796B]/70 bg-[#1a1030]/90 text-[#F5A093] shadow-[0_0_0_3px_rgba(236,121,107,0.10)]" },
  { k: "safu", label: "SAFU", title: "SAFU: a STARKPad team badge", Icon: ShieldLock, cls: "rotate-[4deg] border-[#3ee08f]/60 bg-[#0d1f24]/90 text-[#6FF0AE] shadow-[0_0_0_3px_rgba(62,224,143,0.09)]" },
] as const;

/** The two seals, stamped: a tag each, slightly tilted. Text, never an image, so they stay crisp. */
function Seals() {
  return (
    <span className="relative ms-auto flex shrink-0 items-center gap-1.5 pe-0.5" data-tek-seals>
      {SEALS.map(({ k, label, title, Icon, cls }) => (
        <span key={k} title={title} data-tek-seal={k}
          className={clsx("inline-flex items-center gap-1 rounded-md border-[1.5px] px-1.5 py-[3px] text-[9.5px] font-extrabold uppercase leading-none tracking-[0.12em]", cls)}>
          <Icon size={12} className="max-[359px]:hidden lg:max-xl:hidden" />{label}
        </span>
      ))}
    </span>
  );
}

const PILL = "inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-[12px] font-semibold transition-colors [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]";
/** A control in the bar under the film: a near-opaque plate, so its label keeps AA contrast on anything. */
const ON_FILM = "border border-white/[0.16] bg-[#07071c]/85 text-fg hover:border-[#EC796B]/60 hover:text-[#FFD9D2] max-[359px]:px-2";

/** May the banner's loop load and play here? Not for a viewer who asked for less motion or less data. */
function previewAllowed() {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  const c = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !(c?.saveData === true || c?.effectiveType === "2g" || c?.effectiveType === "slow-2g");
}

/** The film and its still fill the banner's 16:9 box exactly: the whole frame, nothing cut. */
const FILM = "pointer-events-none absolute inset-0 h-full w-full select-none object-cover";

/** The banner's film. Nothing of it exists until the banner is at least half in view on a device that allows it
 *  (previewAllowed); then a muted, looping, inline <video> of the whole presentation is mounted over the still and
 *  started from script. It is paused whenever the banner leaves the view, the tab is hidden or the dialog is open
 *  (`hold`), and it is removed again if the viewer turns reduced motion on. Returns the element, or null (the still
 *  only). */
function usePerpsPreview(host: RefObject<HTMLElement | null>, hold: boolean) {
  const [mounted, setMounted] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const seen = useRef(false);
  const held = useRef(hold);
  const sync = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (seen.current && !document.hidden && !held.current && previewAllowed()) { v.muted = true; void v.play().catch(() => { /* stays on its still */ }); }
    else v.pause();
  }, []);
  useEffect(() => {
    const el = host.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      const e = entries[entries.length - 1];
      seen.current = !!e && e.isIntersecting && e.intersectionRatio >= 0.5;
      if (seen.current && previewAllowed()) setMounted(true);
      sync();
    }, { threshold: [0, 0.5] });
    io.observe(el);
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotion = () => { if (!previewAllowed()) setMounted(false); else if (seen.current) setMounted(true); };
    document.addEventListener("visibilitychange", sync);
    mq?.addEventListener?.("change", onMotion);
    return () => { io.disconnect(); document.removeEventListener("visibilitychange", sync); mq?.removeEventListener?.("change", onMotion); };
  }, [host, sync]);
  useEffect(() => { held.current = hold; sync(); }, [hold, mounted, sync]);
  if (!mounted) return null;
  return (
    <video ref={video} muted loop playsInline preload="metadata" poster={withBase(PERPS.previewPoster)} width={854} height={480} aria-hidden tabIndex={-1}
      disablePictureInPicture disableRemotePlayback className={FILM} data-tek-preview>
      <source src={withBase(PERPS.preview)} type="video/mp4" />
    </video>
  );
}

/** STARKPerps' entry, locked and open: a film banner, the same at every width. A strip (the beta tag, the two seals),
 *  then the presentation whole (the full 16:9 frame, nothing cut, nothing laid on it): its still and, in view, the
 *  silent film, which carries STARKPerps' own lockup and headlines; then a bar with the play chip, Website and X.
 *  The whole banner is one button that opens the presentation with controls in a dialog; the two links are siblings
 *  of that button, never inside it. The slot grows with the film (owner 2026-12-10: taller on desktop too). */
function PerpsShowcase() {
  const [watching, setWatching] = useState(false);
  const watch = useRef<HTMLButtonElement>(null);
  const banner = useRef<HTMLDivElement>(null);
  const closeVideo = useCallback(() => setWatching(false), []);
  const preview = usePerpsPreview(banner, watching);
  return (
    <div ref={banner} data-tek-perps data-tek-banner
      className="group relative isolate mb-2.5 flex w-full shrink-0 flex-col overflow-hidden rounded-xl border border-white/[0.12] bg-[#05062a] shadow-[0_14px_34px_-22px_rgba(236,121,107,0.75)] transition-colors hover:border-[#EC796B]/55 focus-within:border-[#EC796B]/55">
      {/* the strip: ours, above the film, never on it (presses go through to the banner's button) */}
      <span className="pointer-events-none relative z-20 flex h-7 shrink-0 items-center gap-2 border-b border-white/[0.07] bg-[#0b0b2a] ps-2 pe-1.5 sm:ps-2.5" data-tek-showcase="open">
        <span className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase leading-none tracking-[0.1em] text-fg" title={PERPS.note} data-tek-perps-note>
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#3ee08f] shadow-[0_0_0_3px_rgba(62,224,143,0.18)]" />
          {PERPS.tag}
        </span>
        <Seals />
      </span>
      <span className="relative block aspect-video w-full shrink-0 overflow-hidden" data-tek-film>
        {/* the still: small, sized (no layout shift), there before any video byte */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={withBase(PERPS.previewPoster)} alt="" width={854} height={480} decoding="async" draggable={false} data-tek-poster
          className={FILM} />
        {preview}
      </span>
      {/* the bar the controls sit in, under the film */}
      <span aria-hidden className="block h-12 shrink-0 border-t border-white/[0.07] bg-[#0b0b2a] [@media(pointer:coarse)]:h-[56px]" data-tek-bar />
      {/* the whole banner opens the presentation */}
      <button ref={watch} type="button" onClick={() => setWatching(true)} aria-haspopup="dialog" aria-label={`Watch the STARKPerps presentation (${PERPS.seconds} seconds, no sound)`} data-tek-watch
        className="absolute inset-0 z-10 flex cursor-pointer items-end rounded-xl p-2 text-start focus-visible:outline-offset-[-3px] [@media(pointer:coarse)]:p-1.5">
        <span className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-[#EC796B]/60 bg-[#07071c]/85 py-[3px] pe-2.5 ps-[3px] text-[12px] font-bold text-[#FFD9D2] transition-colors group-hover:bg-[#2a1420]/90 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:ps-1.5" data-tek-play>
          <span aria-hidden className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full bg-[#EC796B] text-[#1a0b08] shadow-[0_0_0_4px_rgba(236,121,107,0.22)] transition-transform group-hover:scale-110 [@media(pointer:coarse)]:h-8 [@media(pointer:coarse)]:w-8">
            <svg width="10" height="11" viewBox="0 0 8 9"><path d="M1 .9v7.2a.5.5 0 0 0 .77.42l5.6-3.6a.5.5 0 0 0 0-.84L1.77.48A.5.5 0 0 0 1 .9z" fill="currentColor" /></svg>
          </span>
          <span className="max-[359px]:hidden lg:max-xl:hidden">Watch</span><span className="num font-semibold text-[#FFD9D2]/85">{PERPS.length}</span>
        </span>
      </button>
      <span className="pointer-events-none absolute bottom-0 end-0 z-20 flex items-center gap-1.5 p-2 [@media(pointer:coarse)]:p-1.5 [&>a]:pointer-events-auto" data-tek-perps-actions>
        <a href={PERPS.site} target="_blank" rel={PERPS_REL} aria-label="STARKPerps website (opens starkperps.xyz in a new tab)" data-tek-perps-link="website"
          className={clsx(PILL, ON_FILM)}><Globe size={13} className="max-sm:hidden lg:max-xl:hidden" />Website</a>
        <a href={PERPS.x} target="_blank" rel={PERPS_REL} aria-label="STARKPerps on X (opens x.com/STARKPerps in a new tab)" data-tek-perps-link="x"
          className={clsx(PILL, ON_FILM)}><XLogo size={12} />X</a>
      </span>
      {watching && <PerpsVideoDialog onClose={closeVideo} returnFocus={watch} />}
    </div>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])';

/** The presentation, in a modal dialog. The <video> exists only while this is open (so the page never loads it) and
 *  preloads nothing; the press on Watch starts it muted (it has no sound), except under prefers-reduced-motion, where
 *  the viewer presses play. Esc, the close button or a press on the backdrop closes it; Tab stays inside (the guards
 *  at both ends also catch the video's own controls, which take focus inside the element); focus goes back to Watch. */
function PerpsVideoDialog({ onClose, returnFocus }: { onClose: () => void; returnFocus: RefObject<HTMLElement | null> }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    closeBtn.current?.focus();
    const v = video.current;
    const still = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (v) { v.muted = true; if (!still) void v.play().catch(() => { /* the viewer presses play */ }); }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    // focus that lands outside (the address bar, then Tab) comes back to the dialog
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (box.current && t && !box.current.contains(t) && !t.hasAttribute("data-focus-guard")) closeBtn.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocusIn);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocusIn);
      document.body.style.overflow = prev;
      v?.pause();
      returnFocus.current?.focus();
    };
  }, [onClose, returnFocus]);
  const wrapTo = (end: "first" | "last") => () => {
    const f = box.current ? Array.from(box.current.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
    (end === "first" ? f[0] : f[f.length - 1])?.focus();
  };
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 p-3 sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} data-tek-video-dialog>
      <span tabIndex={0} onFocus={wrapTo("last")} data-focus-guard />
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={`${id}-d`}
        className="flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#0f0f2c] shadow-[0_30px_80px_-20px_rgba(0,0,0,0.8)]">
        <header className="flex items-center gap-3 border-b border-white/[0.07] py-1.5 pe-1.5 ps-4">
          <span className="min-w-0 flex-1">
            <h2 id={`${id}-t`} className="truncate font-display text-[16px] font-semibold leading-tight text-fg">STARKPerps presentation</h2>
            <p id={`${id}-d`} className="mt-0.5 text-[11.5px] leading-4 text-mut">{PERPS.note} · {PERPS.length}, no sound</p>
          </span>
          <button ref={closeBtn} type="button" onClick={onClose} aria-label="Close video" data-tek-video-close
            className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-mut transition-colors hover:bg-white/[0.06] hover:text-fg"><Close size={18} /></button>
        </header>
        <video ref={video} controls playsInline preload="none" muted poster={withBase(PERPS.poster)} width={1280} height={720} data-tek-video
          className="block aspect-video max-h-[calc(100dvh-160px)] w-full bg-black object-contain">
          <source src={withBase(PERPS.video)} type="video/mp4" />
          Your browser can&apos;t play this video.
        </video>
        <footer className="flex flex-wrap items-center gap-2 px-4 py-2.5">
          <a href={PERPS.site} target="_blank" rel={PERPS_REL} aria-label="STARKPerps website (opens starkperps.xyz in a new tab)" className={clsx(PILL, "border border-white/[0.12] text-fg/90 hover:border-[#EC796B]/50 hover:text-[#F5A093]")}><Globe size={13} />starkperps.xyz</a>
          <a href={PERPS.x} target="_blank" rel={PERPS_REL} aria-label="STARKPerps on X (opens x.com/STARKPerps in a new tab)" className={clsx(PILL, "border border-white/[0.12] text-fg/90 hover:border-[#EC796B]/50 hover:text-[#F5A093]")}><XLogo size={12} />@STARKPerps</a>
        </footer>
      </div>
      <span tabIndex={0} onFocus={wrapTo("first")} data-focus-guard />
    </div>,
    document.body,
  );
}

/** The locked slot's backdrop: a dot grid fading out from the top, and two soft brand glows. Decorative only (hidden
 *  from assistive tech): no gated project data is rendered here. */
function TekBackdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 select-none" data-tek-backdrop>
      <span className={clsx("absolute inset-0", s.dots)} />
      <span className="absolute -left-16 -top-20 h-56 w-56 rounded-full bg-[radial-gradient(closest-side,rgba(236,121,107,0.22),transparent)]" />
      <span className="absolute -bottom-24 -right-16 h-60 w-60 rounded-full bg-[radial-gradient(closest-side,rgba(124,108,240,0.2),transparent)]" />
    </div>
  );
}

/** A project's own links (only the ones recorded, only http(s)): plain text labels, opened in a new tab, never followed
 *  by crawlers. Everything about a project is rendered as text. */
function ProjectLinks({ p, name }: { p: Parameters<typeof projectLinks>[0]; name: string }) {
  const links = projectLinks(p);
  if (!links.length) return null;
  return (
    <span className="mt-2 flex flex-wrap gap-1.5" data-tek-links>
      {links.map((l) => (
        <a key={l.k} href={l.href} target="_blank" rel={UNTRUSTED_REL} aria-label={`${name}: ${l.label}`} data-tek-link={l.k}
          className="inline-flex min-h-[30px] items-center rounded-lg border border-white/[0.1] px-2.5 text-[11.5px] font-semibold text-fg/85 hover:border-[#EC796B]/50 hover:text-[#EC796B] [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-3.5">{l.label}</a>
      ))}
    </span>
  );
}

function StatusChip({ live }: { live: boolean }) {
  return live
    ? <span className="shrink-0 rounded bg-[#3ee08f]/15 px-1 text-[9px] font-bold uppercase text-[#3ee08f]" data-live>Live</span>
    : <span className="shrink-0 rounded bg-[#F2C94C]/15 px-1 text-[9px] font-bold uppercase text-[#F2C94C]" data-upcoming>Upcoming</span>;
}

function TekCards({ full }: { full: TekFull }) {
  // (the showcase band sits above this list, so an empty list says "more", not "none")
  if (!full.vetted.length && !full.soon.length) return <><p className="py-4 text-center text-[12px] text-mut">More vetted and upcoming launches will be listed here.</p></>;
  const card = "flex min-h-[132px] min-w-0 flex-col rounded-xl border border-white/[0.07] bg-white/[0.02] p-4";
  const head = "flex min-h-[32px] min-w-0 items-center gap-2 [@media(pointer:coarse)]:min-h-[44px]";
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-1" data-tek-full>
      {full.vetted.map((v) => (
        <div key={`v-${v.token}`} className={card} data-tek-card="live">
          <Link prefetch={false} href={href(v.token)} title={v.note || undefined} className={`${head} hover:text-[#EC796B]`}>
            <TokenAvatar src={v.logo ? (v.logo.startsWith("/") ? withBase(v.logo) : v.logo) : undefined} symbol={v.symbol} address={v.token} size={28} square />
            <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-bold">{v.name || "-"}</span><bdi dir="ltr" className="block truncate text-[11px] text-mut">${v.symbol}</bdi></span>
            <StatusChip live />
          </Link>
          <span className="mt-2 flex min-h-4 flex-wrap items-center gap-1.5"><PairChip /><VetBadges vetted r={{ token: v.token, symbol: v.symbol, name: v.name }} note={v.note} /></span>
          <p className="mt-2 truncate text-[12px] leading-5 text-mut" title={v.description || undefined} data-tek-desc>{dash(v.description)}</p>
          <ProjectLinks p={v} name={v.name || v.symbol} />
        </div>
      ))}
      {full.soon.map((s) => {
        const inner = (<>
          <TokenAvatar symbol={s.name} address={s.token || s.id} size={28} square />
          <span className="min-w-0 flex-1 truncate text-[13px] font-bold">{s.name}</span>
          <StatusChip live={!!s.token} />
          <span className="num shrink-0 text-[11px] text-mut" title="Expected date">{dash(s.expected)}</span>
        </>);
        return (
          <div key={`s-${s.id}`} className={card} data-tek-card={s.token ? "live" : "upcoming"}>
            {s.token ? <Link prefetch={false} href={href(s.token)} className={`${head} hover:text-[#EC796B]`}>{inner}</Link> : <span className={head}>{inner}</span>}
            <span className="mt-2 flex min-h-4 flex-wrap items-center gap-1.5"><PairChip /><VetBadges vetted={!!s.vetted} r={s.token ? { token: s.token, symbol: s.name, name: s.name } : undefined} /></span>
            <p className="mt-2 truncate text-[12px] leading-5 text-mut" title={s.description || undefined} data-tek-desc>{dash(s.description)}</p>
            <ProjectLinks p={s} name={s.name} />
          </div>
        );
      })}
    </div>
  );
}

/** "Paired with $STARKPAD" on each TEK card. */
function PairChip() {
  return <span className="shrink-0 whitespace-nowrap rounded-full border border-white/[0.12] px-1.5 py-px text-[9px] font-semibold text-fg/80" data-tek-pair-chip>{TEK_PAIR_CHIP}</span>;
}

/** The next listing, before it is announced (owner 2026-12-13: replace the STARKPerps banner "with an upcoming
 *  listing"; it takes the banner's place, locked and open, and the small teaser row is gone). Same frame as the old
 *  banner (a strip, a 16:9 field, a bar) so the row keeps its height. Static and data-free by construction: no props,
 *  reads nothing, so nothing of the gated list (or of any real project) can be in it. The art and the "name" are
 *  blurred placeholder shapes, not text, hidden from assistive tech; the blur is a still filter, so nothing moves and
 *  it is the same under reduced motion. The STARKPerps entry (PerpsShowcase) stays in this file, unused, to bring back. */
function UpcomingBanner() {
  return (
    <div data-tek-upcoming
      className="relative isolate mb-2.5 flex w-full shrink-0 flex-col overflow-hidden rounded-xl border border-white/[0.12] bg-[#05062a] shadow-[0_14px_34px_-22px_rgba(242,201,76,0.6)]">
      <span className="relative z-20 flex h-7 shrink-0 items-center gap-2 border-b border-white/[0.07] bg-[#0b0b2a] ps-2 pe-1.5 sm:ps-2.5" data-tek-upcoming-strip>
        <span className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase leading-none tracking-[0.1em] text-[#F2C94C]" data-tek-mystery-tag>
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#F2C94C] shadow-[0_0_0_3px_rgba(242,201,76,0.2)]" />
          Upcoming
        </span>
        <span className="ms-auto"><PairChip /></span>
      </span>
      <span className="relative block aspect-video w-full shrink-0 overflow-hidden" data-tek-upcoming-field>
        <span aria-hidden className="pointer-events-none absolute inset-0 select-none" data-tek-mystery-art>
          <span className="absolute -left-[10%] top-[8%] h-[70%] w-[55%] rounded-full bg-[#EC796B]/45 blur-[38px]" />
          <span className="absolute right-[-8%] top-[20%] h-[75%] w-[50%] rounded-full bg-[#7c6cf0]/45 blur-[42px]" />
          <span className="absolute bottom-[-20%] left-[30%] h-[55%] w-[40%] rounded-full bg-[#3ee08f]/25 blur-[40px]" />
          <span className="absolute inset-0 flex items-center justify-center gap-3 blur-[7px]">
            <span className="h-14 w-14 shrink-0 rounded-2xl bg-gradient-to-br from-[#EC796B] via-[#7c6cf0] to-[#3ee08f]" />
            <span className="space-y-2"><span className="block h-4 w-32 rounded bg-white/55" /><span className="block h-3 w-20 rounded bg-white/25" /></span>
          </span>
        </span>
        <span className="absolute inset-x-0 bottom-0 z-10 flex flex-col items-center bg-gradient-to-t from-[#05062a]/90 via-[#05062a]/55 to-transparent px-3 pb-3 pt-8 text-center">
          <span className="font-display text-[20px] font-semibold leading-tight text-fg sm:text-[22px]" data-tek-mystery-copy>Next listing</span>
          <span className="mt-0.5 text-[12px] font-semibold text-[#FFD9D2]/90">Revealed soon on STARKPad</span>
        </span>
      </span>
      <span className="flex h-12 shrink-0 items-center gap-2 border-t border-white/[0.07] bg-[#0b0b2a] px-2.5 text-[11.5px] leading-4 text-mut [@media(pointer:coarse)]:h-[56px]" data-tek-upcoming-bar>
        {/* owner 2026-12-14: invite anyone interested to launch, and name the ecosystem */}
        <span className="min-w-0 truncate" data-tek-upcoming-explore>Explore the $STARKPAD STARKs Ecosystem</span>
        <Link href="/starknet#launch" data-tek-upcoming-launch
          className="tap ms-auto inline-flex h-8 shrink-0 items-center rounded-lg bg-[#EC796B] px-3 text-[12px] font-semibold text-[#1a0d0b] hover:bg-[#F5A093] [@media(pointer:coarse)]:h-10">Launch yours</Link>
      </span>
    </div>
  );
}
