"use client";
// The /near pages' client entry points. The chain comes from ?chain= (default: the first live
// NEAR chain, else testnet). While a chain is not live the "being deployed" panel renders here
// directly (server-rendered, no wallet code); otherwise the page loads client-only, so the
// wallet SDKs never touch SSR or any other page.
import dynamic from "next/dynamic";
import { NEAR_LIVE, nearChain, nearLive, type NearConfig } from "@/lib/chains";
import { NearNotLive } from "./NearWallet";

const loading = (what: string) => function Loading() {
  return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">Loading {what}…</div>;
};
const NearFeed = dynamic(() => import("./NearFeed").then((m) => m.NearFeed), { ssr: false, loading: loading("NEAR launches") });
const NearLaunch = dynamic(() => import("./NearLaunch").then((m) => m.NearLaunch), { ssr: false, loading: loading("the launch form") });
const NearMarket = dynamic(() => import("./NearMarket").then((m) => m.NearMarket), { ssr: false, loading: loading("the NEAR market") });

/** The chain a /near page shows: ?chain= when it names a NEAR chain, else the first live one. */
export function resolveNearChain(key: string | undefined | null): NearConfig {
  return nearChain(key) ?? NEAR_LIVE[0] ?? nearChain("near-testnet")!;
}

export function NearFeedRoute({ chain }: { chain?: string }) {
  const cfg = resolveNearChain(chain);
  return nearLive(cfg) ? <NearFeed cfg={cfg} /> : <NearNotLive cfg={cfg} />;
}

export function NearCreateRoute({ chain }: { chain?: string }) {
  const cfg = resolveNearChain(chain);
  return nearLive(cfg) ? <NearLaunch cfg={cfg} /> : <NearNotLive cfg={cfg} />;
}

export function NearTokenRoute({ chain, token }: { chain?: string; token: string }) {
  const cfg = resolveNearChain(chain);
  return nearLive(cfg) ? <NearMarket cfg={cfg} token={token} /> : <NearNotLive cfg={cfg} />;
}
