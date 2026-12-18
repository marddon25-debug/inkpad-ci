// /starknet/migrate: swap the old $STARKPAD for the new one, 1 for 1, up to each wallet's snapshot balance
// (components/starknet/MigratePanel, API /api/starknet/migration). DARK unless NEXT_PUBLIC_STARKPAD_MIGRATE=1.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MigratePanel } from "@/components/starknet/MigratePanel";
import { STARKPAD_MIGRATE } from "@/lib/starknet/migration/flag";

export const metadata: Metadata = {
  title: { absolute: "Migrate $STARKPAD · STARKPad" },
  description: "Swap the old STARKPAD token for the new one, 1 for 1, up to your balance at the snapshot block. Check the new token's address here.",
};

export default function StarknetMigratePage() {
  if (!STARKPAD_MIGRATE) notFound();
  return <MigratePanel />;
}
