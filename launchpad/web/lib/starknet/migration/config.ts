// $STARKPAD migration: the deployed addresses (config.json). Client-safe, no SDK.
// Empty `migration` or `newToken` = not deployed yet: the page shows "not live yet" and offers no button.
// `snapshotBlock` must equal the published snapshot's block (and the contract's), or the page stays off.
import RAW from "./config.json";
import { snAddress } from "../encode";

export interface MigrationConfig {
  /** StarkpadMigration, canonical 0x + 64 hex, or "" before deploy. */
  migration: string;
  /** The new $STARKPAD, canonical, or "" before deploy. */
  newToken: string;
  /** The old $STARKPAD (what holders hand in), canonical. */
  oldToken: string;
  /** The snapshot block the contract was deployed with (0 = not set). */
  snapshotBlock: number;
  /** All three addresses are set and valid. */
  deployed: boolean;
}

/** Reads a config object; anything malformed reads as "" / 0 (not deployed), never as a wrong address. */
export function parseMigrationConfig(raw: unknown): MigrationConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const migration = snAddress(o.migration);
  const newToken = snAddress(o.newToken);
  const oldToken = snAddress(o.oldToken);
  const b = Number(o.snapshotBlock);
  const snapshotBlock = Number.isSafeInteger(b) && b > 0 ? b : 0;
  // the three must be three different contracts
  const distinct = new Set([migration, newToken, oldToken]).size === 3;
  return { migration, newToken, oldToken, snapshotBlock, deployed: !!(migration && newToken && oldToken && distinct) };
}

export const MIGRATION_CONFIG: MigrationConfig = parseMigrationConfig(RAW);
