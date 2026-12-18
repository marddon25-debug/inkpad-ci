"use client";

import Link from "next/link";
import { Avatar } from "./ui";
import { ChainLogo } from "./ChainLogo";
import { Bolt, Check, ExternalLink, Lock, Refresh, ShieldCheck } from "./icons";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtCompact, fmtPrice, shortAddr, timeAgo, fmtAmount } from "@/lib/format";

type V4Launch = {
  address: string;
  name: string;
  symbol: string;
  description: string;
  creator: string;
  quoteSymbol: string;
  poolId: string;
  priceBase: number;
  priceUsd: number;
  mcapUsd: number;
  taxBps: number;
  currentTaxBps: number;
  platformFeeBps: number;
  devHoldsBps: number;
  createdAt: number;
  lpMode: "lock" | "burn";
  unlockTime: number;
};

type V4Chain = {
  key: string;
  label: string;
  chainId: number;
  network: "mainnet" | "testnet";
  explorer: string;
  state: "live" | "deployable" | "audit-blocked" | "unsupported";
  reason: string;
  launcher: string;
  poolManager: string;
  positionManager: string;
  stateView: string;
  quoter: string;
  registrySource: string;
  registryReviewedAt: string;
  hook: string;
  locker: string;
  healthy: boolean;
  error: string;
  launchCount: number;
  served: number;
  launches: V4Launch[];
};

type NativeDeployment = {
  key: string;
  label: string;
  color: string;
  vm: "sui";
  network: string;
  state: "live" | "read-failed";
  healthy: boolean;
  packageId: string;
  launchpadObject: string;
  explorer: string;
  launches: number;
  graduated: number;
  reserveBase: number;
  reason: string;
};

type Payload = {
  chains: V4Chain[];
  nativeDeployments: NativeDeployment[];
  upcomingMainnets: {
    key: string;
    label: string;
    color: string;
    launchDate: string;
    chainId: number;
    status: string;
    readiness: { state: "audit-blocked" | "adapter-required"; reason: string };
    registrySource: string;
    registryReviewedAt: string;
    poolManager: string;
    positionManager: string;
    stateView: string;
    quoter: string;
  }[];
  summary: { live: number; healthy: number; launches: number; served: number; nativeLive: number; mainnetReleased: boolean };
  at: string;
};

const addressUrl = (chain: V4Chain, address: string) => chain.explorer && address ? `${chain.explorer}/address/${address}` : "";

function Addr({ chain, value }: { chain: V4Chain; value: string }) {
  const href = addressUrl(chain, value);
  if (!value) return <span className="font-mono text-white/30">-</span>;
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-[11px] text-white/65 transition hover:text-acc">
      {shortAddr(value)} <ExternalLink size={10} />
    </a>
  ) : <span className="font-mono text-[11px] text-white/65">{shortAddr(value)}</span>;
}

function Status({ chain }: { chain: V4Chain }) {
  if (chain.state === "audit-blocked") return <span className="chip border-warn/30 bg-warn/10 text-warn"><Lock size={11} /> audit gate</span>;
  if (chain.healthy) return <span className="chip border-up/30 bg-up/10 text-up"><Check size={11} /> verified</span>;
  if (chain.state === "live") return <span className="chip border-danger/30 bg-danger/10 text-danger">read failed</span>;
  return <span className="chip border-white/10 bg-white/[0.03] text-mut">{chain.state}</span>;
}

function ChainCard({ chain }: { chain: V4Chain }) {
  return (
    <article className="glass relative overflow-hidden p-4">
      <div className="pointer-events-none absolute -right-12 -top-12 h-28 w-28 rounded-full bg-acc/10 blur-3xl" />
      <div className="relative">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 font-display text-[15px] font-semibold tracking-[-0.02em] text-white"><ChainLogo bare chainKey={chain.key} label={chain.label} size={16} /> {chain.label}</div>
            <div className="mt-0.5 text-[11px] text-mut">chain {chain.chainId}</div>
          </div>
          <Status chain={chain} />
        </div>

        <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3">
          <div><div className="label">Launcher</div><div className="mt-1"><Addr chain={chain} value={chain.launcher} /></div></div>
          <div><div className="label">PoolManager</div><div className="mt-1"><Addr chain={chain} value={chain.poolManager} /></div></div>
          <div><div className="label">StateView</div><div className="mt-1"><Addr chain={chain} value={chain.stateView} /></div></div>
          <div><div className="label">Hook</div><div className="mt-1"><Addr chain={chain} value={chain.hook} /></div></div>
        </div>

        <div className="mt-4 flex items-center justify-between border-t border-white/[0.07] pt-3 text-xs">
          <span className="text-mut">launches</span>
          <span className="font-mono font-semibold text-white">{chain.served}/{chain.launchCount}</span>
        </div>
        {chain.error && <p className="mt-2 text-[11px] leading-snug text-danger">{chain.error}</p>}
      </div>
    </article>
  );
}

function LaunchRow({ chain, launch }: { chain: V4Chain; launch: V4Launch }) {
  const price = launch.priceUsd > 0 ? `$${fmtPrice(launch.priceUsd)}` : `${fmtPrice(launch.priceBase)} ${launch.quoteSymbol}`;
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-white/[0.07] px-4 py-3 first:border-t-0">
      <Avatar address={launch.address} symbol={launch.symbol} size={38} />
      <div className="min-w-0 flex-1">
        <div className="truncate font-display text-sm font-semibold text-white">{launch.name} <span className="font-mono text-[11px] text-mut">${launch.symbol}</span></div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="chip border-acc/30 bg-acc/10 text-acc"><Bolt size={10} /> V4 hook</span>
          <span className="chip border-white/10 bg-white/[0.03] text-mut">{launch.lpMode === "burn" ? "LP burned" : "LP locked"}</span>
          {launch.currentTaxBps > 0 && <span className="chip border-warn/30 bg-warn/10 text-warn">{(launch.currentTaxBps / 100).toFixed(2)}% tax</span>}
        </div>
      </div>
      <div className="text-right">
        <div className="font-mono text-sm font-semibold text-white">{price}</div>
        <div className="mt-0.5 text-[11px] text-mut">{launch.mcapUsd > 0 ? `$${fmtCompact(launch.mcapUsd)} cap` : timeAgo(launch.createdAt)}</div>
      </div>
      <a href={addressUrl(chain, launch.address)} target="_blank" rel="noreferrer" className="btn-ghost btn-sm" aria-label={`Open ${launch.symbol} on explorer`}>
        <ExternalLink size={13} />
      </a>
    </div>
  );
}

function MainnetRow({ chain }: { chain: V4Chain }) {
  const pinned = [chain.poolManager, chain.positionManager, chain.stateView, chain.quoter].filter(Boolean).length;
  return (
    <div className="grid gap-3 border-t border-white/[0.07] px-4 py-3 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <ChainLogo bare chainKey={chain.key} label={chain.label} size={14} />
          <span className="font-display text-sm font-semibold text-white">{chain.label}</span>
          <span className="font-mono text-[10px] text-mut">{chain.chainId}</span>
        </div>
        <div className="mt-1 text-[11px] text-mut">Canonical stack {pinned}/4 · reviewed {chain.registryReviewedAt || "pending"}</div>
      </div>
      {chain.registrySource ? (
        <a href={chain.registrySource} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-acc transition hover:text-white">
          Uniswap registry <ExternalLink size={11} />
        </a>
      ) : <span className="text-xs text-mut">No registry</span>}
      <Status chain={chain} />
    </div>
  );
}

function UpcomingMainnetRow({ chain }: { chain: Payload["upcomingMainnets"][number] }) {
  const pinned = [chain.poolManager, chain.positionManager, chain.stateView, chain.quoter].filter(Boolean).length;
  return (
    <div className="grid gap-3 border-t border-white/[0.07] px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center">
      <div className="flex min-w-0 items-center gap-3">
        <ChainLogo chainKey={chain.key} color={chain.color} size={18} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-display text-sm font-semibold text-white">{chain.label}</span>
            <span className="font-mono text-[10px] text-mut">{chain.chainId}</span>
          </div>
          <div className="mt-1 text-[11px] text-mut">Canonical stack {pinned}/4 · public RPC pending · launches {chain.launchDate}</div>
        </div>
      </div>
      <a href={chain.registrySource} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-acc transition hover:text-white">
        Uniswap registry <ExternalLink size={11} />
      </a>
      <span className="chip border-warn/30 bg-warn/10 text-warn" title={chain.readiness.reason}><Lock size={11} /> adapter gate</span>
    </div>
  );
}

function NativeDeploymentRow({ deployment }: { deployment: NativeDeployment }) {
  const objectUrl = (address: string) => `${deployment.explorer}/object/${address}`;
  return (
    <div className="grid gap-4 border-t border-white/[0.07] p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="flex min-w-0 items-start gap-3">
        <ChainLogo chainKey={deployment.key} color={deployment.color} size={20} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-display text-sm font-semibold text-white">{deployment.label}</span>
            <span className="chip border-white/10 bg-white/[0.03] text-mut">{deployment.network}</span>
            {deployment.healthy ? (
              <span className="chip border-up/30 bg-up/10 text-up"><Check size={11} /> live</span>
            ) : (
              <span className="chip border-danger/30 bg-danger/10 text-danger">read failed</span>
            )}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-mut">
            <span><span className="text-white/60">markets</span> {fmtCompact(deployment.launches)}</span>
            <span><span className="text-white/60">graduated</span> {fmtCompact(deployment.graduated)}</span>
            <span><span className="text-white/60">reserves</span> {fmtAmount(deployment.reserveBase, "SUI")}</span>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        {deployment.packageId && <a href={objectUrl(deployment.packageId)} target="_blank" rel="noreferrer" className="btn-ghost btn-sm">Package <ExternalLink size={11} /></a>}
        {deployment.launchpadObject && <a href={objectUrl(deployment.launchpadObject)} target="_blank" rel="noreferrer" className="btn-ghost btn-sm">Launchpad <ExternalLink size={11} /></a>}
        <Link href={`/chain/${deployment.key}`} className="btn-ghost btn-sm">Open</Link>
      </div>
    </div>
  );
}

export function V4Monitor() {
  const q = usePoll<Payload>(withBase("/api/v4"), { every: 30000, persist: true });
  const data = q.data;
  const live = data?.chains.filter((chain) => chain.state === "live") ?? [];
  const mainnets = data?.chains.filter((chain) => chain.network === "mainnet") ?? [];
  const upcomingMainnets = data?.upcomingMainnets ?? [];
  const nativeDeployments = data?.nativeDeployments ?? [];
  const launches = live.flatMap((chain) => chain.launches.map((launch) => ({ chain, launch })));

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <header className="glass relative overflow-hidden p-5 md:p-7">
        <div className="pointer-events-none absolute -right-16 -top-16 h-52 w-52 rounded-full bg-acc/10 blur-3xl" />
        <div className="relative flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-xl">
            <span className="chip mb-3 border-acc/30 bg-acc/10 text-acc"><ShieldCheck size={11} /> read-only monitor</span>
            <h1 className="font-display text-3xl font-extrabold tracking-[-0.04em] text-white">V4, without the guesswork.</h1>
            <p className="mt-2 text-sm text-mut">Canonical core, launcher wiring, hook state and live pool prices.</p>
          </div>
          <div className="flex items-center gap-6">
            <div><div className="label">Live</div><div className="mt-1 font-mono text-xl font-bold text-white">{data?.summary.live ?? "-"}</div></div>
            <div><div className="label">Verified</div><div className="mt-1 font-mono text-xl font-bold text-up">{data?.summary.healthy ?? "-"}</div></div>
            <div><div className="label">Launches</div><div className="mt-1 font-mono text-xl font-bold text-white">{data?.summary.launches ?? "-"}</div></div>
            <div><div className="label">Native</div><div className="mt-1 font-mono text-xl font-bold text-up">{data?.summary.nativeLive ?? "-"}</div></div>
          </div>
        </div>
      </header>

      {q.error && !data && <div className="glass border-danger/40 p-4 text-sm text-danger">V4 monitor unavailable: {q.error}</div>}
      {q.error && data && <div className="glass flex items-center gap-2 border-warn/30 p-3 text-xs text-warn"><Refresh size={12} /> Showing the last verified snapshot.</div>}

      <section>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-white">Live deployments</h2>
          <Link href="/create" className="tap text-xs font-semibold text-acc transition hover:text-white">Open create →</Link>
        </div>
        {!data ? (
          <div className="grid gap-3 sm:grid-cols-2">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="glass skeleton h-52" />)}</div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">{live.map((chain) => <ChainCard key={chain.key} chain={chain} />)}</div>
        )}
      </section>

      {nativeDeployments.length > 0 && (
        <section className="glass overflow-hidden">
          <div className="p-4">
            <h2 className="font-display text-sm font-semibold text-white">Native Move deployment</h2>
            <p className="mt-0.5 text-[11px] text-mut">Sui runs its own Move package and bonding curve, separate from EVM V4.</p>
          </div>
          {nativeDeployments.map((deployment) => <NativeDeploymentRow key={deployment.key} deployment={deployment} />)}
        </section>
      )}

      <section className="glass overflow-hidden">
        <div className="flex items-center justify-between gap-3 p-4">
          <div>
            <h2 className="font-display text-sm font-semibold text-white">V4 launches</h2>
            <p className="mt-0.5 text-[11px] text-mut">StateView price · hook tax · LP outcome</p>
          </div>
          <span className="font-mono text-xs text-mut">{launches.length}</span>
        </div>
        {launches.length ? launches.map(({ chain, launch }) => <LaunchRow key={`${chain.key}:${launch.address}`} chain={chain} launch={launch} />) : (
          <div className="border-t border-white/[0.07] px-4 py-7 text-center text-sm text-mut">No V4 launches yet.</div>
        )}
      </section>

      {(mainnets.length > 0 || upcomingMainnets.length > 0) && (
        <section className="glass overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 p-4">
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-sm font-semibold text-white">Mainnet release candidates</h2>
              <p className="mt-0.5 text-[11px] text-mut">Canonical infrastructure is pinned. 0xVault stays closed at the contract audit gate.</p>
            </div>
            <span className="chip border-warn/30 bg-warn/10 text-warn"><Lock size={11} /> release blocked</span>
          </div>
          {mainnets.map((chain) => <MainnetRow key={chain.key} chain={chain} />)}
          {upcomingMainnets.map((chain) => <UpcomingMainnetRow key={chain.key} chain={chain} />)}
        </section>
      )}
    </div>
  );
}
