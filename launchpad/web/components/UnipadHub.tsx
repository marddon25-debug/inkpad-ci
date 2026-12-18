"use client";
// UniPad's home (unipad.club/launchpad): every network in one place. A short hero (with the "One
// place" wall of chain coins, each one a magnet for the pointer), then ONE feed of launches from
// every live network (the same Discover feed UniPad's home shows). Networks are chosen in that
// feed's scrolling network rail and nowhere else on the page; the full directory is /chains (More).
import Link from "next/link";
import { useRef } from "react";
import { ChainLogo } from "@/components/ChainLogo";
import { UnipadMark } from "@/components/UnipadSite";
import { DiscoverFeed } from "@/components/DiscoverFeed";
import { ArrowRight, Rocket } from "@/components/icons";
import { useAmbient, useMagnetic } from "@/components/MedalMotion";
import { LIVE_NETWORKS, SOON_NETWORKS } from "@/lib/networks";

/** UniPad's positioning line (the hero's tagline). */
export const UNIPAD_TAGLINE = "Focused on the blockchains with the biggest potential, and building to be one of the top launchpads on every one of them.";

export function UnipadHub() {
  return (
    <div className="space-y-8">
      <section className="glass hero-grid relative overflow-hidden p-5 sm:p-8">
        {/* UniPad's two accents as light: pink from the top right, a little mint low left. */}
        <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-acc/[0.16] blur-3xl" />
        <div className="pointer-events-none absolute -bottom-28 -left-20 h-56 w-56 rounded-full bg-acc2/[0.08] blur-3xl" />
        <div className={`relative grid gap-8 lg:items-center ${LIVE_NETWORKS.length + SOON_NETWORKS.length >= 3 ? "lg:grid-cols-[1.15fr_1fr]" : ""}`}>
          <div className="min-w-0">
            <span className="eyebrow-chip">
              <span className="h-1.5 w-1.5 rounded-full bg-up animate-pulseDot" />
              {LIVE_NETWORKS.length === 1 ? `Live on ${LIVE_NETWORKS[0].label}` : `${LIVE_NETWORKS.length} live`}{SOON_NETWORKS.length ? ` · ${SOON_NETWORKS.length} coming soon` : ""}
            </span>
            <h1 className="hero-title mt-4 text-[2.1rem] font-semibold leading-[1.05] sm:text-5xl">
              Launch on Arc.<br /><span className="text-gradient">Bridge anywhere.</span>
            </h1>
            <p className="hero-copy mt-3">Launch, trade and bridge from one place.</p>
            <div className="mt-6 flex flex-wrap gap-2.5">
              <Link href="/create" className="btn-primary btn-lg"><Rocket size={16} /> Launch a token</Link>
              <a href="#launches" className="btn-ghost btn-lg">Browse launches <ArrowRight size={14} /></a>
            </div>
          </div>
          {/* the chain picture says "every chain" only once there are a few to show */}
          {LIVE_NETWORKS.length + SOON_NETWORKS.length >= 3 && <div className="hidden sm:block"><ChainWall /></div>}
        </div>
      </section>

      <DiscoverFeed />
    </div>
  );
}

/** The hero's picture: UniPad's mark over every chain it serves, as a plane of medallions. Live
 *  coins float in a slow diagonal wave with a breathing glow and a passing glint; Coming soon
 *  coins are muted. Each coin is its own magnet (useMagnetic): the ones near the pointer tilt,
 *  rise and lean toward it, the far ones stay calm; on a phone the tapped coin reacts. */
function ChainWall() {
  const tiles = [...LIVE_NETWORKS, ...SOON_NETWORKS.filter((n) => n.mainnet)];
  const ref = useRef<HTMLDivElement>(null);
  useAmbient(ref);
  useMagnetic(ref);
  return (
    <div ref={ref} data-ambient className="chainwall relative min-w-0 rounded-[20px] p-4 sm:p-5" aria-hidden>
      <div className="mb-4 flex items-center gap-3">
        <span className="chainwall-mark"><UnipadMark size={44} /></span>
        <div className="min-w-0">
          <div className="font-display text-base font-semibold text-white">One place</div>
          <div className="text-[11px] text-mut">{tiles.length} chain{tiles.length === 1 ? "" : "s"} and counting</div>
        </div>
      </div>
      <div className="grid grid-cols-6 gap-2 sm:grid-cols-8 sm:gap-2.5">
        {tiles.map((t, i) => {
          const soon = t.status === "soon";
          // the wave runs along the diagonal: cells on one anti-diagonal move together
          const cols = 8;
          return (
            <span key={t.key} title={soon ? `${t.label}: Coming soon` : t.label} data-magnet
              className={soon ? "chainwall-cell" : "chainwall-cell chainwall-cell--live"}
              style={{ ["--i" as string]: (i % cols) + Math.floor(i / cols) }}>
              <span className="magnet-body">
                <ChainLogo chainKey={t.key} color={t.color} size={26} fluid shape="coin" live={!soon} muted={soon} tilt={false} label={t.label} />
              </span>
            </span>
          );
        })}
      </div>
    </div>
  );
}
