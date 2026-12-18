"use client";
// Client read of the owner-deployed Arc contract registry (ArcBundleBuyRouter, ArcBundleFunder).
// Only REAL addresses are cached: caching "" pinned a page loaded before a contract was registered
// (or one that hit a transient empty read) to the per-wallet path for the whole session. `fresh`
// re-reads the registry — the buy buttons use it at click time so a just-deployed contract is used.
import { withBase } from "@/lib/basePath";
import { setArcPairLauncherRuntime, setArcCleanLauncherRuntime } from "@/lib/chains";

const isAddr = (s: unknown): s is string => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
const cache = { bundleRouter: "", bundleFunder: "", bundleTrader: "", bundleSwap: "", uniRouter: "", unipoolHook: "", unibook: "", pairLauncher: "", pairBuyer: "", cleanLauncher: "" };
let readAt = 0;
let inflight: Promise<void> | null = null;

export async function getArcContracts(fresh = false): Promise<{ bundleRouter: string; bundleFunder: string; bundleTrader: string; bundleSwap: string; uniRouter: string; unipoolHook: string; unibook: string; pairLauncher: string; pairBuyer: string; cleanLauncher: string }> {
  // A trade click must not wait on this read: answer from a read made within the last minute (an unset contract
  // included - the registry is re-read in the background), and share one read between concurrent callers.
  if (!fresh && Date.now() - readAt < 60_000) return { ...cache };
  if (!fresh && readAt && !inflight) { void refresh(); return { ...cache }; }
  await (inflight ?? refresh());
  return { ...cache };
}
function refresh(): Promise<void> {
  inflight ??= (async () => {
  try {
    const r = await fetch(withBase(`/api/arc/contracts?_=${Date.now()}`), { cache: "no-store" });
    const d = await r.json();
    if (isAddr(d?.bundleRouter)) cache.bundleRouter = d.bundleRouter;
    if (isAddr(d?.bundleFunder)) cache.bundleFunder = d.bundleFunder;
    if (isAddr(d?.bundleTrader)) cache.bundleTrader = d.bundleTrader;
    if (isAddr(d?.bundleSwap)) cache.bundleSwap = d.bundleSwap;
    if (isAddr(d?.uniRouter)) cache.uniRouter = d.uniRouter;
    if (isAddr(d?.unipoolHook)) cache.unipoolHook = d.unipoolHook;
    if (isAddr(d?.unibook)) cache.unibook = d.unibook;
    if (isAddr(d?.pairBuyer)) cache.pairBuyer = d.pairBuyer;
    if (isAddr(d?.pairLauncher)) { cache.pairLauncher = d.pairLauncher; setArcPairLauncherRuntime(d.pairLauncher); }
    if (isAddr(d?.cleanLauncher)) { cache.cleanLauncher = d.cleanLauncher; setArcCleanLauncherRuntime(d.cleanLauncher); }
    readAt = Date.now();
  } catch { /* keep whatever we had */ }
  })().finally(() => { inflight = null; });
  return inflight;
}

export async function getBundleRouter(fresh = false): Promise<string> {
  return (await getArcContracts(fresh)).bundleRouter;
}
export async function getBundleFunder(fresh = false): Promise<string> {
  return (await getArcContracts(fresh)).bundleFunder;
}
export async function getBundleTrader(fresh = false): Promise<string> {
  return (await getArcContracts(fresh)).bundleTrader;
}
export async function getBundleSwap(fresh = false): Promise<string> {
  return (await getArcContracts(fresh)).bundleSwap;
}
/** UniRouter (the one-tap trade bar's router), registered by the owner from /owner. */
export async function getUniRouter(fresh = false): Promise<string> {
  return (await getArcContracts(fresh)).uniRouter;
}
/** PairBuyIntentFactory (one-signature pair buys), registered by the owner from /owner ("" until then). */
export async function getPairBuyer(fresh = false): Promise<string> {
  return (await getArcContracts(fresh)).pairBuyer;
}
/** UniPoolHook + UniBook, registered by the owner from /owner ("" until then). */
export async function getUniPool(fresh = false): Promise<{ hook: string; book: string }> {
  const c = await getArcContracts(fresh);
  return { hook: c.unipoolHook, book: c.unibook };
}
