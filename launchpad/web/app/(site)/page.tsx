"use client";
// Discover (UniPad's home): one short hero, then every launch on every live network in one feed.
// No chain has to be picked first: each card opens on its own network, and networks are chosen
// in the feed's scrolling network rail (the only place this page lists them).
import Link from "next/link";
import { DiscoverFeed, useDiscover } from "@/components/DiscoverFeed";
import { LiveActivityFeed } from "@/components/LiveActivityFeed";
import { ArrowRight, Rocket } from "@/components/icons";
import { LIVE_NETWORKS } from "@/lib/networks";
import { useHostNetworks } from "@/components/NetworkPicker";
import { readTotalUsd } from "@/lib/usd";

function HeroStat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="min-w-0 border-l border-white/[0.08] pl-4 first:border-l-0 first:pl-0 sm:pl-6">
      <div className="stat-value truncate" title={title || undefined}>{value}</div>
      <div className="label mt-1.5 whitespace-nowrap">{label}</div>
    </div>
  );
}

export default function Discover() {
  const feed = useDiscover();
  const networks = useHostNetworks(LIVE_NETWORKS);
  const tokens = feed.data ? feed.data.tokens.filter((t) => networks.some((n) => n.key === t.chain)) : null;
  const mcap = readTotalUsd(tokens, (x) => x.mcapUsd, (x) => x.mcapBase, { pendingText: "-" });
  // The live tape is per-chain (one shared scan): scope it to Arc first, else this host's first
  // EVM network. Move/other families have no indexed trade tape yet, so the feed is hidden there.
  const feedNet = networks.find((n) => n.key === "arc-mainnet") ?? networks.find((n) => n.family === "evm");

  return (
    <div className="space-y-8 pb-4">
      <section className="hero-grid rise-in relative overflow-hidden rounded-[24px] border border-white/[0.075] px-5 py-6 sm:px-8 sm:py-8">
        <div className="hero-grid-lines" />
        <div className="relative grid gap-6 lg:grid-cols-[1.2fr_.8fr] lg:items-end">
          <div className="max-w-2xl">
            <h1 className="hero-title text-white">
              Launch anywhere.<br /><span className="text-gradient">Trade in one place.</span>
            </h1>
            <p className="hero-copy mt-4">Every live network in one feed. Each token opens on its own chain.</p>
            <div className="mt-6 flex flex-wrap gap-2.5">
              <Link href="/create" className="btn-primary btn-lg"><Rocket size={16} /> Launch a token <ArrowRight size={14} /></Link>
              <a href="#launches" className="btn-ghost btn-lg">Browse</a>
            </div>
          </div>
          <div className="relative grid grid-cols-3 gap-3 lg:border-l lg:border-white/[0.08] lg:pl-6">
            <HeroStat label="Networks" value={String(networks.length)} />
            <HeroStat label="Launches" value={tokens ? String(tokens.length) : "-"} />
            <HeroStat label="Mcap" value={mcap.text} title={mcap.title ? `Market cap · ${mcap.title}` : "Market cap"} />
          </div>
        </div>
      </section>

      {feedNet ? (
        <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0"><DiscoverFeed /></div>
          {/* phones: after the launches (it pushed them below the first screen); wide screens: the side column */}
          <aside className="xl:sticky xl:top-20">
            <LiveActivityFeed chain={feedNet.key} label={feedNet.label} />
          </aside>
        </div>
      ) : (
        <DiscoverFeed />
      )}
    </div>
  );
}
