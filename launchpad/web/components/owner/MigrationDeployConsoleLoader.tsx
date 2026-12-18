"use client";
// Loads the migration deploy console only for a connected Starknet account the server lists (page.tsx). Anyone else
// gets a short note and nothing of the console is fetched. The console holds no key either way.
import dynamic from "next/dynamic";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { consoleAllowed } from "@/lib/starknet/migration/deployFlag";

const MigrationDeployConsole = dynamic(() => import("./MigrationDeployConsole").then((m) => m.MigrationDeployConsole), {
  ssr: false,
  loading: () => <p className="p-6 text-sm text-mut">Loading the migration deploy console…</p>,
});

export function MigrationDeployConsoleLoader({ wallets }: { wallets: string[] }) {
  const { address } = useStarknetWallet();
  if (consoleAllowed(wallets, address)) return <MigrationDeployConsole wallets={wallets} />;
  return (
    <div className="mx-auto max-w-md space-y-3 p-6 text-sm" data-testid="migration-deploy-owner-only">
      <p className="font-semibold">Owner only</p>
      <p className="text-mut">{address ? "This Starknet account is not on the list for this page." : "Connect the STARKPad owner's Starknet wallet."}</p>
      <StarknetConnect />
    </div>
  );
}
