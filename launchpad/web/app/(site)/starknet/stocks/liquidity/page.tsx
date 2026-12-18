import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { stocksBHost } from "@/components/starknet/stocks/flag";
import { gateOffAction, requestHost } from "@/components/starknet/stocks/gate";
import { STOCKS_LP_MODE } from "@/components/starknet/stockLiquidity/gate";
import { StockLiquidityGate } from "@/components/starknet/stockLiquidity/LiquidityPage";
import { requestRegion } from "@/lib/server/starknet/stockRouteBGuard";
import StarknetHome from "../../page";

// /starknet/stocks/liquidity: pair an S- stock with USDC in a public Starknet pool and earn its swap fee
// (launchpad/docs/STOCK_LIQUIDITY_DESIGN.md). Behind components/starknet/stockLiquidity/gate.ts: while off, this path
// answers exactly as it did before the route existed (STARKPad's home on starkpad.fun, a 404 elsewhere). In owner mode
// the same home is served to everyone and the page replaces it only for a wallet the server lets trade stocks.
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  if (STOCKS_LP_MODE !== "public" || !stocksBHost(requestHost(await headers()))) return {};
  return {
    title: { absolute: "Stock liquidity · STARKPad" },
    description: "Pair an S- stock token with USDC on Starknet and earn the pool's swap fee. Your position stays in your own wallet.",
    alternates: { canonical: "https://starkpad.fun/launchpad/starknet/stocks/liquidity" },
  };
}

export default async function StarkpadStockLiquidity() {
  const h = await headers(), host = requestHost(h);
  if (STOCKS_LP_MODE === "off" || !stocksBHost(host)) {
    if (gateOffAction(host) === "home") return <StarknetHome />;
    notFound();
  }
  const region = requestRegion(h);
  return (
    <StockLiquidityGate mode={STOCKS_LP_MODE} closed={region.ok ? null : region.reason ?? "Stock trading isn't open to you on STARKPad."}>
      <StarknetHome />
    </StockLiquidityGate>
  );
}
