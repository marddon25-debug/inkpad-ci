// /owner/stocks-deploy - STARKPad stock route B "Day 1" deploy, one signature at a time from the owner's own browser
// wallets (components/owner/StockDeployConsole.tsx, lib/stockDeploy). Nothing here holds a key: every transaction is
// signed in the owner's wallet after it is shown in full.
// THREE switches, all off by default (2026-12-12: "owner deploy page on starkpad.fun behind an owner-only switch, off by
// default"):
//   1. build:   NEXT_PUBLIC_STOCK_DEPLOY_CONSOLE=1 (else the page and the owner link are not in the build at all);
//   2. runtime: STOCK_DEPLOY_CONSOLE_OPEN=1 in the server env (the owner flips it on for the deploy window and off after,
//               no rebuild; without it the page is a 404 even in a build that has it);
//   3. wallets: STOCK_DEPLOY_CONSOLE_WALLETS = the route B owner's EVM address(es), comma separated. The console (and its
//               ~190 KB of build artifacts) loads only for a connected wallet on that list; an empty list loads it for
//               no one.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { metadata as starkpadMetadata } from "../../starknet/layout";
import { StockDeployConsoleLoader } from "@/components/owner/StockDeployConsoleLoader";
import { STOCK_DEPLOY_CONSOLE, stockDeployOpen, stockDeployWallets } from "@/lib/stockDeploy/flag";

export const dynamic = "force-dynamic"; // the runtime switch is read per request, never baked into a static page

// STARKPad's own name, mark and link preview (the root layout's are another brand's): owner 2026-12-13 "never show unipad anywhere"
export const metadata: Metadata = {
  ...starkpadMetadata,
  title: { absolute: "Stocks deploy · STARKPad owner" },
  alternates: undefined,
  robots: { index: false, follow: false },
};

export default function StocksDeployPage() {
  if (!STOCK_DEPLOY_CONSOLE) notFound();
  if (!stockDeployOpen()) notFound();
  return <StockDeployConsoleLoader wallets={stockDeployWallets()} />;
}
