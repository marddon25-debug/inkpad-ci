// $STARKPAD migration v3 owner deploy console (/owner/migration-deploy). THREE switches, all off by default:
//   1. build:   NEXT_PUBLIC_MIGRATION_DEPLOY_CONSOLE=1 (else the page is a 404 in that build);
//   2. runtime: MIGRATION_DEPLOY_CONSOLE_OPEN=1 in the server env (flip on for the deploy window, off after; no rebuild);
//   3. wallets: the console loads only for a connected Starknet account on the list: the owner wallet and the seven
//      addresses it funded (they send their own approve + migrate), plus MIGRATION_DEPLOY_CONSOLE_WALLETS (comma
//      separated Starknet addresses, e.g. a throwaway deployer for the declares).
import { OWNER_LINKED } from "../../../cairo/scripts/migration-v3-lib.mjs";

export const MIGRATION_DEPLOY_CONSOLE = process.env.NEXT_PUBLIC_MIGRATION_DEPLOY_CONSOLE === "1";
export const MIGRATION_DEPLOY_PATH = "/owner/migration-deploy";

/** SERVER ONLY (read per request): the owner's runtime switch, off unless MIGRATION_DEPLOY_CONSOLE_OPEN=1. */
export const migrationDeployOpen = () => process.env.MIGRATION_DEPLOY_CONSOLE_OPEN === "1";
const pad = (a: string) => "0x" + BigInt(a).toString(16).padStart(64, "0");
/** SERVER ONLY: the Starknet accounts the console loads for (owner wallet + linked + the env's extras), canonical. */
export function migrationDeployWallets(extra = process.env.MIGRATION_DEPLOY_CONSOLE_WALLETS ?? ""): string[] {
  const out = new Set(OWNER_LINKED.map((x: { address: string }) => pad(x.address)));
  for (const s of extra.split(",").map((x) => x.trim())) if (/^0x[0-9a-fA-F]{1,64}$/.test(s) && BigInt(s) !== 0n && BigInt(s) < 2n ** 251n) out.add(pad(s));
  return [...out];
}
/** Pure: may this connected Starknet account load the console? (empty list = no one) */
export const consoleAllowed = (wallets: string[], address: string | null | undefined) => {
  if (!address) return false;
  try { const a = BigInt(address); return wallets.some((w) => BigInt(w) === a); } catch { return false; }
};
