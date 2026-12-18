import type { SuiGrpcClient } from "@mysten/sui/grpc";

// This compatibility path is ONLY for the existing legacy testnet deployment.
// A new config, package or mainnet release must not silently inherit write access.
export const SUI_LEGACY_TRADE = Object.freeze({
  network: "testnet",
  genesis: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD",
  packageId: "0xd0698bce411b6de71387241613956f87ec20d82ab80d9f6de61e33843b56a4ae",
  packageDigest: "CaDv5gWGUivz7YaCwrATeX4fKyLh2RHD9BXfYiF5NG6M",
  curveObject: "0x01f4784b2968653a37e0cb1ddc362d9ea1501ba8d9cab65692f6faa52bfc2a50",
  creator: "0xc645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64",
});
export const SUI_MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;
const COIN_TYPE = `${SUI_LEGACY_TRADE.packageId}::meme::MEME`;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "Sui returned incomplete object data. Try again.");
  return value as Record<string, unknown>;
}
export function exactSuiU64(value: unknown, label = "Amount"): bigint {
  check(typeof value === "bigint" || (typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value))
    || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0), `${label} must be an exact whole number.`);
  const result = BigInt(value as string | number | bigint);
  check(result >= 0n && result <= SUI_MAX_U64, `${label} exceeds the Sui u64 limit.`);
  return result;
}
export function parseSuiTradeAmount(value: string): bigint {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value), "Enter a whole-token amount using digits only (no leading zeros).");
  const amount = exactSuiU64(value);
  check(amount > 0n, "Enter an amount greater than zero.");
  return amount;
}
type TradeConfig = {
  mainnet?: boolean;
  move?: { vm: string; network: string; packageId?: string; module: string; coinType: string; curveObject?: string;
    decimals: number; nativeDecimals: number; curve: { base_price: number; slope: number; scale: number; fee_bps: number } };
};
export function assertSuiTradeConfig(cfg: TradeConfig): void {
  const m = cfg.move;
  check(!cfg.mainnet && m?.vm === "sui" && m.network === SUI_LEGACY_TRADE.network,
    "Sui mainnet trading is not released. Only the verified legacy testnet market is supported.");
  check(m.packageId === SUI_LEGACY_TRADE.packageId && m.curveObject === SUI_LEGACY_TRADE.curveObject
    && m.module === "bonding_curve" && m.coinType === COIN_TYPE && m.decimals === 6 && m.nativeDecimals === 9,
  "This Sui deployment has not been verified for trading.");
  check(m.curve.base_price === 100000 && m.curve.slope === 1000 && m.curve.scale === 1000000 && m.curve.fee_bps === 100,
    "Sui curve settings differ from the verified testnet deployment.");
}
export type SuiTradeState = { base: bigint; slope: bigint; scale: bigint; feeBps: bigint; sold: bigint; reserve: bigint; initialSharedVersion: string };
export function verifySuiTradeObjects(packageResponse: unknown, curveResponse: unknown): SuiTradeState {
  const pkg = record(packageResponse);
  check(pkg.objectId === SUI_LEGACY_TRADE.packageId && pkg.digest === SUI_LEGACY_TRADE.packageDigest
    && exactSuiU64(pkg.version, "Package version") === 1n && pkg.objectType === "package",
  "Sui package identity differs from the verified deployment.");
  const modules = record(pkg.package).modules;
  check(Array.isArray(modules) && ["bonding_curve", "meme"].every((name) => modules.some((entry) => record(entry).name === name)), "Sui package modules are missing.");
  const curve = record(curveResponse);
  check(curve.objectId === SUI_LEGACY_TRADE.curveObject
    && curve.type === `${SUI_LEGACY_TRADE.packageId}::bonding_curve::Curve<${COIN_TYPE}>`,
  "Sui curve or token type differs from the verified deployment.");
  const owner = record(curve.owner);
  check(owner.$kind === "Shared", "Sui curve is not a live shared object.");
  const shared = record(owner.Shared);
  const initialSharedVersion = exactSuiU64(shared.initialSharedVersion, "Shared version");
  check(initialSharedVersion > 0n, "Sui curve is not a live shared object.");
  const f = record(curve.json);
  const state = { base: exactSuiU64(f.base_price, "Base price"), slope: exactSuiU64(f.slope, "Slope"),
    scale: exactSuiU64(f.scale, "Token scale"), feeBps: exactSuiU64(f.fee_bps, "Fee"),
    sold: exactSuiU64(f.sold, "Supply"), reserve: exactSuiU64(f.reserve, "Reserve"), initialSharedVersion: initialSharedVersion.toString() };
  check(state.base === 100000n && state.slope === 1000n && state.scale === 1000000n && state.feeBps === 100n
    && f.creator === SUI_LEGACY_TRADE.creator && f.platform === SUI_LEGACY_TRADE.creator,
  "Live Sui curve parameters or recipients differ from the verified testnet market.");
  const treasury = record(f.treasury);
  const supply = exactSuiU64(record(treasury.total_supply).value, "Treasury supply");
  check(supply === state.sold * state.scale && state.reserve === suiCurveCost(state.base, state.slope, 0n, state.sold),
    "Sui curve supply or reserves are inconsistent. Trading is blocked.");
  return state;
}
export function suiCurveCost(base: bigint, slope: bigint, from: bigint, amount: bigint): bigint {
  if (amount === 0n) return 0n;
  const triangular = amount * from + amount * (amount - 1n) / 2n;
  check(triangular <= MAX_U128, "Amount exceeds the curve arithmetic limit.");
  return exactSuiU64(base * amount + slope * triangular, "Curve cost");
}
export function quoteSuiTrade(side: "buy" | "sell", amount: bigint, state: SuiTradeState) {
  check(amount > 0n && amount <= SUI_MAX_U64, "Enter a valid whole-token amount.");
  const tokenUnits = exactSuiU64(amount * state.scale, "Token base units");
  check(tokenUnits > 0n, "Token output must be positive.");
  if (side === "buy") {
    const soldAfter = exactSuiU64(state.sold + amount, "Resulting supply");
    exactSuiU64(soldAfter * state.scale, "Resulting treasury supply");
    const cost = suiCurveCost(state.base, state.slope, state.sold, amount);
    exactSuiU64(state.reserve + cost, "Resulting reserve");
    const payment = exactSuiU64(cost + cost * state.feeBps / 10000n, "SUI payment");
    check(payment > 0n, "The refreshed buy payment must be positive.");
    return { tokenUnits, payment, minOut: tokenUnits };
  }
  check(amount <= state.sold, "Sell amount exceeds the live curve supply. Reduce the amount.");
  const payout = suiCurveCost(state.base, state.slope, state.sold - amount, amount);
  check(payout > 0n && payout <= state.reserve, "The live curve cannot cover this sell.");
  // Round UP: minimum proceeds are never less than 97% of the fresh payout.
  const minOut = (payout * 9700n + 9999n) / 10000n;
  return { tokenUnits, payment: payout, minOut };
}
export function formatSuiMist(value: bigint): string {
  const fraction = (value % 1000000000n).toString().padStart(9, "0").replace(/0+$/, "");
  return `${value / 1000000000n}${fraction ? `.${fraction}` : ""}`;
}
export type SuiWalletIdentity = { address: string; chains: readonly string[] };
export function assertSuiTradeAccount(expected: SuiWalletIdentity, current: SuiWalletIdentity | null | undefined, walletAccounts: readonly SuiWalletIdentity[]) {
  check(current?.address === expected.address && current.chains.includes("sui:testnet")
    && walletAccounts.some((entry) => entry.address === expected.address && entry.chains.includes("sui:testnet")),
  "Sui wallet account or network changed. Review the amount and try again.");
}
export async function readVerifiedSuiTradeState(client: SuiGrpcClient, cfg: TradeConfig, now = Date.now): Promise<SuiTradeState> {
  assertSuiTradeConfig(cfg);
  const signal = AbortSignal.timeout(15000);
  // Fresh endpoint identity, never configured network metadata or a cached server quote.
  const { response: service } = await client.ledgerService.getServiceInfo({}, { abort: signal });
  check(service.chainId === SUI_LEGACY_TRADE.genesis && service.chain === "testnet", "Sui RPC is on a different network. Trading is blocked.");
  check(exactSuiU64(service.checkpointHeight, "Checkpoint") > 0n, "Sui checkpoint is unavailable.");
  const age = BigInt(now()) - exactSuiU64(service.timestamp?.seconds, "Checkpoint time") * 1000n;
  check(age >= -60000n && age <= 300000n, "Sui RPC is stale. Retry when a fresh checkpoint is available.");
  const [pkg, curve] = await Promise.all([
    client.ledgerService.getObject({ objectId: SUI_LEGACY_TRADE.packageId, readMask: { paths: ["object_id", "object_type", "version", "digest", "package"] } }, { abort: signal }),
    client.getObject({ objectId: SUI_LEGACY_TRADE.curveObject, include: { json: true }, signal }),
  ]);
  return verifySuiTradeObjects(pkg.response.object, curve.object);
}
