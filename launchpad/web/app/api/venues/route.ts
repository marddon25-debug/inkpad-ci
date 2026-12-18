import { NextResponse } from "next/server";
import { UPCOMING_MAINNETS, isDeployed, quotesFor, v2QuotesFor, v2Readiness, v4Readiness, venueChainCatalog } from "@/lib/chains";

function envSuffix(key: string): string {
  return key.toUpperCase().replace(/-/g, "_");
}

/**
 * Public capability matrix for deploy tooling and the frontend.
 *
 * `live` always means OUR launcher is reachable. A canonical PoolManager/factory only
 * produces `deployable`; this endpoint never upgrades a third-party deployment into a
 * claim that 0xVault can launch through it.
 */
export async function GET() {
  const chains = venueChainCatalog().map((chain) => {
    const suffix = envSuffix(chain.key);
    const evm = chain.kind !== "move";

    return {
      key: chain.key,
      label: chain.label,
      chainId: chain.chainId,
      vm: chain.kind === "move" ? chain.move?.vm ?? "move" : "evm",
      network: chain.mainnet ? "mainnet" : "testnet",
      launchpad: isDeployed(chain) ? "live" : "not-deployed",
      v2: v2Readiness(chain),
      v4: v4Readiness(chain),
      // Public deployment inputs only. RPC values and private keys are intentionally absent:
      // this endpoint is safe to consume from CI or an operator terminal without leaking
      // credentials into logs. The names below tell the operator where to provide them.
      operator: {
        rpcEnv: `NEXT_PUBLIC_RPC_${suffix}`,
        v2LauncherEnv: `NEXT_PUBLIC_V2_${suffix}`,
        v2DividendRouterEnv: `NEXT_PUBLIC_V2_DIVIDEND_ROUTER_${suffix}`,
        v4LauncherEnv: `NEXT_PUBLIC_V4_${suffix}`,
        baseAsset: evm
          ? {
              address: chain.contracts.weth,
              symbol: chain.baseSymbol,
              decimals: chain.baseDecimals ?? 18,
            }
          : null,
        quotes: evm ? quotesFor(chain) : [],
        v2Quotes: evm ? v2QuotesFor(chain) : [],
      },
    };
  });

  return NextResponse.json({
    chains,
    upcomingMainnets: UPCOMING_MAINNETS.map((chain) => ({
      key: chain.key,
      label: chain.label,
      network: "mainnet",
      expectedChainId: chain.expectedChainId,
      launchDate: chain.launchDate,
      status: "deployment-pending",
      networkStatus: "rpc-observed",
      launchpad: "not-deployed",
      writeEnabled: false,
      venue: chain.venue,
      sourceUrl: chain.sourceUrl,
      technicalSourceUrl: chain.technicalSourceUrl,
      rpcEvidence: chain.rpcEvidence,
      pending: chain.blockers,
      compatibility: chain.compatibility,
      rejectTestnetValues: chain.forbiddenTestnet,
      operator: chain.operatorEnv,
      prerequisites: chain.prerequisites,
    })),
    semantics: {
      live: "0xVault launcher address configured; /owner still decides production compatibility",
      deployable: "third-party venue verified; 0xVault launcher still needs deployment",
      "audit-blocked": "deployment exists, but the 0xVault mainnet hook release is blocked by audit",
      "adapter-required": "the current contract architecture is incompatible with the network and must be redesigned and audited",
      unsupported: "required venue is not verified for this VM/network",
      scheduled: "0xVault deployment is not activated; public network or third-party venue availability does not enable our launcher, and testnet identifiers are rejected",
      "deployment-pending": "network infrastructure has been observed; our launcher is not deployed or released and all launch writes remain disabled",
    },
    at: new Date().toISOString(),
  });
}
