// /owner/migration-deploy: the $STARKPAD migration v3 owner sequence (docs/STARKPAD_MIGRATION_GO.md section 4), one
// signature at a time from the owner's own browser wallet (components/owner/MigrationDeployConsole.tsx,
// lib/starknet/migration/deployConsole.ts). Nothing here holds a key or signs by itself: every transaction is shown in
// full, simulated, and signed in the wallet by the owner's click. Switches: lib/starknet/migration/deployFlag.ts.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MigrationDeployConsoleLoader } from "@/components/owner/MigrationDeployConsoleLoader";
import { MIGRATION_DEPLOY_CONSOLE, migrationDeployOpen, migrationDeployWallets } from "@/lib/starknet/migration/deployFlag";

export const dynamic = "force-dynamic"; // the runtime switch is read per request, never baked into a static page

export const metadata: Metadata = {
  title: { absolute: "Migration deploy · STARKPad owner" },
  robots: { index: false, follow: false },
};

export default function MigrationDeployPage() {
  if (!MIGRATION_DEPLOY_CONSOLE) notFound();
  if (!migrationDeployOpen()) notFound();
  return <MigrationDeployConsoleLoader wallets={migrationDeployWallets()} />;
}
