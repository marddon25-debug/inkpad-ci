import { getAddress, isAddress, type Address, type Hex } from "viem";

/** Public review record, not an audit, signature or compiler-attestation verifier.
 * Matching a declared source hash does not prove the deployed runtime came from it.
 * Before deliberately selecting a record in this source file, the release review must
 * establish the exact linked/immutable runtime correspondence, ownership and economics.
 * No imported draft, request, environment value or browser storage can select a policy. */
export interface ArcV3ExecutionPolicy {
  readonly schemaVersion: 1;
  readonly chainId: 5042;
  readonly reviewId: string;
  readonly sourceSetHash: Hex;
  readonly approvalRecordHash: Hex;
  readonly pins: Readonly<Record<"launcher" | "router" | "locker" | "library" | "factory" | "usdc", Readonly<{ address: Address; runtimeHash: Hex }>>>;
  readonly ownership: Readonly<{ launcherOwner: Address; lockerOwner: Address }>;
  readonly economics: Readonly<{ feeRecipient: Address; tradeFeeBps: number; tokenFeeBps: number; creatorLpFeeBps: number; creationFeeUsdcRaw: string }>;
}

const COMPONENTS = ["launcher", "router", "locker", "library", "factory", "usdc"] as const;
const FACTORY = "0xf0db7b58379503491d857db50ac9ece64c653918";
const USDC = "0x3600000000000000000000000000000000000000";
const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";
const U256 = (1n << 256n) - 1n;
function check(ok: unknown): asserts ok { if (!ok) throw new Error("Invalid Arc V3 execution policy; a reviewed local release record is required."); }
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  check(Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], "value")));
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
}
function address(value: unknown): Address {
  check(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && isAddress(value, { strict: true }));
  check(value.toLowerCase() !== ZERO && value.toLowerCase() !== DEAD);
  return getAddress(value);
}
function hash(value: unknown): Hex {
  check(typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value) && !/^0x0{64}$/.test(value));
  return value.toLowerCase() as Hex;
}
function bps(value: unknown, maximum: number): number {
  check(typeof value === "number" && Number.isInteger(value) && !Object.is(value, -0) && value >= 0 && value <= maximum);
  return value;
}

/** Strictly checks and freezes a detached record. Validation alone NEVER selects it. */
export function validateArcV3ExecutionPolicy(value: unknown): ArcV3ExecutionPolicy {
  const v = record(value, ["schemaVersion", "chainId", "reviewId", "sourceSetHash", "approvalRecordHash", "pins", "ownership", "economics"]);
  check(v.schemaVersion === 1 && v.chainId === 5042);
  check(typeof v.reviewId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(v.reviewId));
  const rawPins = record(v.pins, COMPONENTS);
  const pins = Object.fromEntries(COMPONENTS.map(key => {
    const pin = record(rawPins[key], ["address", "runtimeHash"]);
    return [key, Object.freeze({ address: address(pin.address), runtimeHash: hash(pin.runtimeHash) })];
  })) as unknown as ArcV3ExecutionPolicy["pins"];
  const addresses = COMPONENTS.map(key => pins[key].address.toLowerCase());
  check(new Set(addresses).size === COMPONENTS.length && pins.factory.address.toLowerCase() === FACTORY && pins.usdc.address.toLowerCase() === USDC);
  const o = record(v.ownership, ["launcherOwner", "lockerOwner"]);
  const ownership = Object.freeze({ launcherOwner: address(o.launcherOwner), lockerOwner: address(o.lockerOwner) });
  const e = record(v.economics, ["feeRecipient", "tradeFeeBps", "tokenFeeBps", "creatorLpFeeBps", "creationFeeUsdcRaw"]);
  const feeRecipient = address(e.feeRecipient);
  check([ownership.launcherOwner, ownership.lockerOwner, feeRecipient].every(target => !addresses.includes(target.toLowerCase())));
  check(typeof e.creationFeeUsdcRaw === "string" && /^(?:0|[1-9][0-9]{0,77})$/.test(e.creationFeeUsdcRaw) && BigInt(e.creationFeeUsdcRaw) <= U256);
  const economics = Object.freeze({ feeRecipient, tradeFeeBps: bps(e.tradeFeeBps, 100), tokenFeeBps: bps(e.tokenFeeBps, 200), creatorLpFeeBps: bps(e.creatorLpFeeBps, 10000), creationFeeUsdcRaw: e.creationFeeUsdcRaw });
  return Object.freeze({ schemaVersion: 1, chainId: 5042, reviewId: v.reviewId, sourceSetHash: hash(v.sourceSetHash), approvalRecordHash: hash(v.approvalRecordHash), pins: Object.freeze(pins), ownership, economics });
}

/** Deliberate source-reviewed selection only. There is currently NO approved deployment.
 * Do not replace this with an environment flag, API response, parameter or draft import. */
export function selectedArcV3ExecutionPolicy(): ArcV3ExecutionPolicy | null {
  return null;
}
