"use client";
// Loads the stock route B deploy console (and, inside it, the ~190 KB build artifacts) only on /owner/stocks-deploy, and
// only for a connected EVM wallet the server lists (STOCK_DEPLOY_CONSOLE_WALLETS, page.tsx). Anyone else gets a short
// note and nothing of the console is fetched. The console holds no key either way: this keeps the deploy plan private.
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { consoleAllowed } from "@/lib/stockDeploy/flag";

const StockDeployConsole = dynamic(() => import("./StockDeployConsole").then((m) => m.StockDeployConsole), {
  ssr: false,
  loading: () => <p className="p-6 text-sm text-mut">Loading the deploy console…</p>,
});

export function StockDeployConsoleLoader({ wallets }: { wallets: string[] }) {
  const { address, isConnected } = useAccount();
  const allowed = consoleAllowed(wallets, address);
  // Owner 2026-12-13: the relay-owner steps are signed from another account. Once the owner wallet opened the console in
  // this tab, switching the wallet to the relay-owner (or any) account keeps it open until reload. In memory only, so
  // nothing a visitor can set opens it; the console signs nothing itself, and each step still checks its own signer.
  const [seen, setSeen] = useState(false);
  useEffect(() => { if (allowed) setSeen(true); }, [allowed]);
  if (allowed || seen) return <StockDeployConsole />;
  return (
    <div className="mx-auto max-w-md space-y-3 p-6 text-sm" data-testid="stock-deploy-owner-only">
      <p className="font-semibold">Owner only</p>
      <p className="text-mut">
        {wallets.length === 0 ? "No wallet is allowed on this page yet." : isConnected ? "This wallet isn't the stock route owner." : "Connect the stock route owner wallet."}
      </p>
      {!isConnected && wallets.length > 0 && <ConnectWallet />}
    </div>
  );
}
