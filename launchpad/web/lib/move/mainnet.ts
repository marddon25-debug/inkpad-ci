/** THE SUI AND APTOS MAINNET LAUNCHPADS, FROM lib/generated/move-mainnet.json.
 *
 * The publish watcher writes that file once each package is live:
 *   sui:   {"network":"mainnet","packageId":"0x…","launchpadObject":"0x…","launchpadInitialSharedVersion":"<u64>",
 *           "adminCap":"0x…","upgradeCap":"0x…"|null,"publishDigest":"…","deployedAt":"ISO"}
 *   aptos: {"network":"mainnet","moduleAddress":"0x…","registryAddress":"0x…","publishTx":"0x…",
 *           "deployedAt":"ISO","abi":"v3"}
 * Until then each entry is null, and a null, partial or malformed entry builds NO config: the chain
 * does not exist anywhere in the app (no switcher entry, no create, no trade). Nothing is guessed.
 *
 * Pure (no Next imports, type-only import of chains) so node tests can call it with fixtures.
 * Addresses are accepted in short or long form and stored long (0x + 64 lowercase hex): a mainnet
 * deployer may start with a zero nibble, and every comparison downstream normalises anyway.
 */
import type { MoveConfig } from "../chains";

/** 0x + 64 lowercase hex, or null for anything that is not a non-zero Move address. */
export function moveId(v: unknown): string | null {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v.trim())) return null;
  const id = `0x${v.trim().slice(2).toLowerCase().padStart(64, "0")}`;
  return /^0x0+$/.test(id) ? null : id;
}

const u64Text = (v: unknown): string | null =>
  typeof v === "string" && /^\d{1,20}$/.test(v) && BigInt(v) > 0n && BigInt(v) < 2n ** 64n ? String(BigInt(v)) : null;

/** The Sui mainnet MoveConfig, or null unless every id it needs is present and well-formed. */
export function suiMainnetConfig(raw: unknown): MoveConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.network !== "mainnet") return null;
  const packageId = moveId(r.packageId);
  const launchpadObject = moveId(r.launchpadObject);
  const isv = r.launchpadInitialSharedVersion === undefined ? undefined : u64Text(r.launchpadInitialSharedVersion);
  if (!packageId || !launchpadObject || isv === null || packageId === launchpadObject) return null;
  return {
    vm: "sui",
    network: "mainnet",
    // dapp-kit speaks JSON-RPC and needs the index methods (suix_getCoins): publicnode serves them,
    // with CORS * (measured 2026-10-12). Every read and build goes through GraphQL.
    rpcUrl: "https://sui-rpc.publicnode.com",
    graphqlUrl: "https://graphql.mainnet.sui.io/graphql",
    explorer: "https://suiscan.xyz/mainnet",
    packageId,
    // A fresh mainnet publish of the current source: every function (create_custom,
    // buy_with_clock, quote_buy_with_clock) lives in the one package version.
    latestPackageId: packageId,
    launchpadObject,
    ...(isv ? { launchpadInitialSharedVersion: isv } : {}),
    module: "launchpad",
    decimals: 6,
    nativeDecimals: 9,
  };
}

/** The Aptos mainnet MoveConfig (v3 ABI only), or null unless complete and well-formed. */
export function aptosMainnetConfig(raw: unknown): MoveConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.network !== "mainnet" || r.abi !== "v3") return null;
  const moduleAddress = moveId(r.moduleAddress);
  const registryAddress = moveId(r.registryAddress);
  if (!moduleAddress || !registryAddress || moduleAddress === registryAddress) return null;
  return {
    vm: "aptos",
    network: "mainnet",
    // Browsers read Aptos Labs directly: each visitor spends their own per-IP budget.
    rpcUrl: "https://api.mainnet.aptoslabs.com/v1",
    // The server reads elsewhere first (Aptos Labs meters by public IP and Vercel egress IPs are
    // shared): Sentio is an archive node (by_version history works), publicnode a second opinion.
    readRpcUrls: ["https://rpc.sentio.xyz/aptos/v1", "https://aptos-rest.publicnode.com/v1", "https://api.mainnet.aptoslabs.com/v1"],
    indexerUrl: "https://api.mainnet.aptoslabs.com/v1/graphql",
    explorer: "https://explorer.aptoslabs.com",
    explorerSuffix: "?network=mainnet",
    moduleAddress,
    registryAddress,
    aptosAbi: "v3",
    module: "launchpad",
    decimals: 6,
    nativeDecimals: 8,
  };
}

/** Both mainnet configs from the generated JSON (each null until deployed). */
export function moveMainnetConfigs(json: unknown): { sui: MoveConfig | null; aptos: MoveConfig | null } {
  const j = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  return { sui: suiMainnetConfig(j.sui), aptos: aptosMainnetConfig(j.aptos) };
}
