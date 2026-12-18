import { isValidTransactionDigest, normalizeStructTag } from "@mysten/sui/utils";

// Genesis checkpoint digests: MystenLabs/sui, crates/sui-types/src/digests.rs.
export const SUI_NETWORKS = Object.freeze({
  mainnet: { chainId: "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S", rpc: "https://fullnode.mainnet.sui.io:443" },
  testnet: { chainId: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD", rpc: "https://fullnode.testnet.sui.io:443" },
});
export const LEGACY_TESTNET_PACKAGE = "0xd0698bce411b6de71387241613956f87ec20d82ab80d9f6de61e33843b56a4ae";
export const LEGACY_TESTNET_DEPLOYER = "0xc645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64";
const MAX_U64 = (1n << 64n) - 1n;
const HEX_ID = /^0x[0-9a-f]{64}$/i;
export function check(condition, message) { if (!condition) throw new Error(message); }
export function canonicalId(value, label) {
  check(typeof value === "string" && HEX_ID.test(value) && BigInt(value) !== 0n, `${label} must be a nonzero canonical Sui id`);
  return value.toLowerCase();
}
export function u64(value, label) {
  check(typeof value === "bigint" || (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value))
    || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0), `${label} must be an exact unsigned integer (use a decimal string for large values)`);
  const result = BigInt(value);
  check(result >= 0n && result <= MAX_U64, `${label} is outside u64`);
  return result;
}
export function expectedReserve(base, slope, sold) {
  return base * sold + slope * sold * (sold === 0n ? 0n : sold - 1n) / 2n;
}
export function validateServiceInfo(network, service, now = Date.now()) {
  check(Object.hasOwn(SUI_NETWORKS, network), "network must be mainnet or testnet");
  check(service?.chainId === SUI_NETWORKS[network].chainId && service?.chain === network, `RPC is not Sui ${network}: genesis identity mismatch`);
  const checkpoint = u64(service.checkpointHeight, "checkpoint height");
  const seconds = u64(service.timestamp?.seconds, "checkpoint timestamp");
  const age = BigInt(Math.floor(now / 1000)) - seconds;
  check(checkpoint > 0n && age >= -60n && age <= 300n, "RPC checkpoint is stale or its clock is invalid");
  return { checkpoint: checkpoint.toString(), checkpointAgeSeconds: age.toString() };
}
export function validateManifest(deployment, network) {
  check(Object.hasOwn(SUI_NETWORKS, network), "network must be mainnet or testnet");
  check(deployment?.chain === "sui" && deployment?.network === network, `deployment manifest must explicitly target Sui ${network}`);
  for (const label of ["deployer", "packageId", "curveObject"]) canonicalId(deployment[label], label);
  check(Array.isArray(deployment.modules) && deployment.modules.includes("bonding_curve")
    && deployment.modules.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)), "expected package modules are missing or invalid");
  check(typeof deployment.demoCoinType === "string" && /^0x[0-9a-f]{64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*$/i.test(deployment.demoCoinType), "coin type must be a canonical, non-generic Move coin type");
  const params = deployment.curveParams;
  for (const key of ["base_price", "slope", "scale", "fee_bps"]) u64(params?.[key], `manifest ${key}`);
  check(u64(params.base_price, "base price") > 0n, "manifest base price must be positive");
  check(/^10*$/.test(String(params.scale)) && u64(params.scale, "scale") <= 10n ** 19n, "manifest scale must be a supported power of ten");
  check(u64(params.fee_bps, "fee") <= 1000n, "manifest fee exceeds the 10% ceiling");
  if (deployment.platform) canonicalId(deployment.platform, "platform");
  if (network === "mainnet") {
    check(deployment.status === "deployed" && deployment.releaseVersion === 2, "mainnet requires an explicitly deployed v2 manifest; a local candidate is not a deployment");
    check(deployment.packageId.toLowerCase() !== LEGACY_TESTNET_PACKAGE && deployment.deployer.toLowerCase() !== LEGACY_TESTNET_DEPLOYER, "testnet deployment or throwaway deployer cannot be reused as mainnet authority");
    check(isValidTransactionDigest(deployment.packageDigest || ""), "mainnet requires the pinned on-chain package digest");
    check(u64(deployment.packageVersion, "package version") > 0n, "mainnet package version must be positive");
    canonicalId(deployment.platform, "mainnet platform");
    canonicalId(deployment.currencyObject, "mainnet registered currency");
  }
  if (deployment.releaseVersion === 2) canonicalId(deployment.currencyObject, "registered currency");
}
export function verifySnapshot(deployment, network, { service, pkg, curve, currency }, now = Date.now()) {
  validateManifest(deployment, network);
  const evidence = validateServiceInfo(network, service, now);
  const packageId = deployment.packageId.toLowerCase();
  check(pkg?.objectId?.toLowerCase() === packageId && pkg.objectType === "package" && pkg.package, "configured package is missing or is not a Move package");
  check(isValidTransactionDigest(pkg.digest || ""), "package digest is missing or invalid");
  if (deployment.packageDigest) check(pkg.digest === deployment.packageDigest, "package digest differs from pinned deployment");
  if (deployment.packageVersion) check(u64(pkg.version, "package version") === u64(deployment.packageVersion, "manifest package version"), "package version differs from pinned deployment");
  const modules = new Set(pkg.package.modules.map((item) => item.name));
  for (const name of deployment.modules) check(modules.has(name), `package module ${name} is missing`);
  check(curve?.objectId?.toLowerCase() === deployment.curveObject.toLowerCase(), "configured curve object is missing");
  check(curve.owner?.$kind === "Shared", "curve is not a live shared object");
  check(normalizeStructTag(curve.type) === normalizeStructTag(`${packageId}::bonding_curve::Curve<${deployment.demoCoinType}>`), "curve type or coin type differs from deployment");
  const fields = curve.json;
  for (const key of ["base_price", "slope", "scale", "fee_bps"]) check(u64(fields?.[key], `curve ${key}`) === u64(deployment.curveParams[key], `manifest ${key}`), `curve ${key} differs from deployment`);
  check(canonicalId(fields.creator, "curve creator") === deployment.deployer.toLowerCase(), "curve creator differs from deployer");
  if (deployment.platform) check(canonicalId(fields.platform, "curve platform") === deployment.platform.toLowerCase(), "curve fee recipient differs from deployment");
  const sold = u64(fields.sold, "sold");
  const scale = u64(fields.scale, "scale");
  const reserve = u64(fields.reserve, "reserve");
  check(u64(fields.treasury?.total_supply?.value, "treasury supply") === sold * scale, "treasury supply does not match sold tokens");
  check(reserve === expectedReserve(u64(fields.base_price, "base price"), u64(fields.slope, "slope"), sold), "curve reserve does not exactly back current supply");
  if (deployment.releaseVersion === 2) {
    check(canonicalId(fields.currency, "curve currency") === deployment.currencyObject.toLowerCase(), "curve registry currency differs from deployment");
    check(currency?.objectId?.toLowerCase() === deployment.currencyObject.toLowerCase() && currency.owner?.$kind === "Shared", "registered currency is missing or not shared");
    check(normalizeStructTag(currency.type) === normalizeStructTag(`0x2::coin_registry::Currency<${deployment.demoCoinType}>`), "registered currency type mismatch");
    const decimals = u64(currency.json?.decimals, "registered decimals");
    check(decimals <= 19n && scale === 10n ** decimals, "curve scale differs from registered decimals");
    check(canonicalId(currency.json?.treasury_cap_id, "registered treasury cap")
      === canonicalId(fields.treasury?.id, "curve treasury cap"), "registered currency treasury differs from curve treasury");
  }
  return { ...evidence, packageDigest: pkg.digest, packageVersion: String(pkg.version), curveVersion: curve.version,
    sold: sold.toString(), reserveMist: reserve.toString(), feeBps: String(fields.fee_bps),
    platformVerified: Boolean(deployment.platform), sourceAuditVerified: false, mainnetReleaseApproved: false };
}
