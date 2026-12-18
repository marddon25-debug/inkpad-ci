import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { readV4Catalog } from "@/lib/server/v4Read";
import { listMove } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { CHAINS, UPCOMING_MAINNETS, V4_MAINNET_RELEASED } from "@/lib/chains";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const upcomingMainnets = UPCOMING_MAINNETS.map(({ key, label, color, launchDate, expectedChainId, status, compatibility, prerequisites }) => ({
  key,
  label,
  color,
  launchDate,
  chainId: expectedChainId,
  status,
  readiness: compatibility.v4,
  registrySource: prerequisites.v4.sourceUrl,
  registryReviewedAt: prerequisites.v4.reviewedAt,
  poolManager: prerequisites.v4.poolManager,
  positionManager: prerequisites.v4.positionManager,
  stateView: prerequisites.v4.stateView,
  quoter: prerequisites.v4.quoter,
}));

async function readNativeDeployments() {
  const suiChains = CHAINS.filter((chain) => chain.kind === "move" && chain.move?.vm === "sui");
  return Promise.all(suiChains.map(async (chain) => {
    const move = chain.move!;
    const launches = await listMove(chain.key);
    // The multi-token launchpad: healthy when its package and shared Launchpad are configured
    // and the market feed answered. Zero markets is a healthy, empty launchpad.
    const configured = Boolean(move.packageId && move.launchpadObject);
    return {
      key: chain.key,
      label: chain.label,
      color: chain.color,
      vm: move.vm,
      network: move.network,
      state: configured ? "live" : "read-failed",
      healthy: configured,
      packageId: move.packageId ?? "",
      launchpadObject: move.launchpadObject ?? "",
      explorer: move.explorer,
      launches: launches.length,
      graduated: launches.filter((t) => t.graduated).length,
      reserveBase: launches.reduce((sum, t) => sum + (t.realBase || 0), 0),
      reason: configured
        ? "Published package and shared Launchpad are configured; the market feed reads every launch from chain."
        : "The Sui launchpad package or Launchpad object is not configured.",
    };
  }));
}

async function getUncached(req: Request) {
  if (!rateLimit(`v4:${callerIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const started = Date.now();
  try {
    const [chains, nativeDeployments] = await Promise.all([readV4Catalog(), readNativeDeployments()]);
    const live = chains.filter((chain) => chain.state === "live");
    return NextResponse.json(
      {
        chains,
        nativeDeployments,
        upcomingMainnets,
        summary: {
          live: live.length,
          healthy: live.filter((chain) => chain.healthy).length,
          launches: live.reduce((sum, chain) => sum + chain.launchCount, 0),
          served: live.reduce((sum, chain) => sum + chain.served, 0),
          nativeLive: nativeDeployments.filter((deployment) => deployment.healthy).length,
          mainnetReleased: V4_MAINNET_RELEASED,
        },
        at: new Date().toISOString(),
      },
      { headers: { ...cdnHeaders(30, 300), "server-timing": `v4;dur=${Date.now() - started};desc="V4 catalog"` } },
    );
  } catch (error) {
    return apiFail("v4-read", error, { chains: [], nativeDeployments: [], upcomingMainnets, summary: { live: 0, healthy: 0, launches: 0, served: 0, nativeLive: 0, mainnetReleased: V4_MAINNET_RELEASED } });
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 15000, 300000, (r) => getUncached(r));
}
