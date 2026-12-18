import { getAddress, isAddress, keccak256, stringToHex } from "viem";
import { prepareArcV3Draft, type ArcV3Draft, type ArcV3DraftInput } from "./arcV3Preparation";

/** A review artifact only. Importing this module cannot authorize or send a call. */
const CHAIN_ID = 5042;
const FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
const USDC = "0x3600000000000000000000000000000000000000";
const FINGERPRINT_DOMAIN = "0xvault/arc-v3-launch-intent/v1";

export type ArcV3IntentContext = {
  account: string;
  chainId: 5042;
  deployment: {
    launcher: string;
    router: string;
    locker: string;
    factory: string;
    usdc: string;
    feeTier: 10000;
    tickSpacing: 200;
    manifestDigest: string;
  };
};

/** Exact parameter shape accepted by the existing client, not ABI calldata. */
export type ArcV3IntentClientParameters = {
  name: string;
  symbol: string;
  metadataURI: string;
  taxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  lpMode: 0 | 1;
  lockDuration: number;
  startMarketCapUsdc: string;
  endMarketCapUsdc: string;
  initialBuyUsdc: string;
  slippageBps: number;
};

export type ArcV3IntentFieldMapping = {
  field: keyof ArcV3DraftInput | "slippageBps";
  clientField: keyof ArcV3IntentClientParameters;
  inputValue: string;
  clientValue: string | number;
  kind: "preserved" | "unit-conversion" | "canonical-text" | "effective-lock" | "ignored-lock" | "explicit-default";
  changed: boolean;
  explanation: string;
};

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type ArcV3LaunchIntent = DeepReadonly<{
  schemaVersion: 1;
  kind: "arc-v3-launch-intent";
  fingerprint: string;
  fingerprintDomain: string;
  fingerprintIsAuthorization: false;
  input: ArcV3DraftInput;
  prepared: ArcV3Draft;
  clientParameters: ArcV3IntentClientParameters;
  fieldMapping: ArcV3IntentFieldMapping[];
  normalizations: ArcV3IntentFieldMapping[];
  binding: {
    status: "unbound" | "declared-not-verified";
    account: string | null;
    chainId: 5042;
    deployment: ArcV3IntentContext["deployment"] | null;
    accountVerified: false;
    chainVerified: false;
    deploymentVerified: false;
  };
  bothOrderingsRangeCompatible: true;
  orderingVerified: false;
  tickSpacingVerified: false;
  quote: null;
  writeEnabled: false;
  requiredFreshChecks: string[];
  warnings: string[];
}>;

export class ArcV3LaunchIntentError extends Error {
  readonly field: string;
  readonly code: string;
  constructor(field: string, code: string, message: string) {
    super(message);
    this.name = "ArcV3LaunchIntentError";
    this.field = field;
    this.code = code;
  }
}

function fail(field: string, code: string, message: string): never {
  throw new ArcV3LaunchIntentError(field, code, message);
}
function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(field, "INVALID_SHAPE", `${field} must be a plain data object.`);
  return value as Record<string, unknown>;
}
function own(source: Record<string, unknown>, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(source, key);
  if (!property) return undefined;
  if (!("value" in property)) fail(key, "INVALID_FIELD", `${key} must not be an accessor.`);
  return property.value;
}
function text(source: Record<string, unknown>, key: string, optional = false): string {
  const value = own(source, key);
  if (optional && value === undefined) return "";
  if (typeof value !== "string") fail(key, "INVALID_FIELD", `${key} must be text.`);
  return value;
}
function cleanInput(value: unknown): ArcV3DraftInput {
  const source = record(value, "draft");
  const tokenIsCurrency0 = own(source, "tokenIsCurrency0");
  const lpMode = own(source, "lpMode");
  if (typeof tokenIsCurrency0 !== "boolean") fail("tokenIsCurrency0", "INVALID_FIELD", "Currency ordering must be an explicit boolean assumption.");
  if (lpMode !== "lock" && lpMode !== "burn") fail("lpMode", "INVALID_FIELD", "LP mode must be exactly lock or burn.");
  return {
    name: text(source, "name"), symbol: text(source, "symbol"), metadataURI: text(source, "metadataURI", true),
    startMarketCapUsdc: text(source, "startMarketCapUsdc"), endMarketCapUsdc: text(source, "endMarketCapUsdc"),
    initialBuyUsdc: text(source, "initialBuyUsdc"), creatorTaxPercent: text(source, "creatorTaxPercent"),
    launchTaxPercent: text(source, "launchTaxPercent"), launchTaxDurationSeconds: text(source, "launchTaxDurationSeconds"),
    lpMode, lockDurationSeconds: text(source, "lockDurationSeconds"), tokenIsCurrency0,
  };
}
function address(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value) || !isAddress(value, { strict: true }) || /^0x0{40}$/i.test(value)) fail(field, "INVALID_ADDRESS", `${field} must be a nonzero lowercase or valid-checksum address.`);
  return getAddress(value);
}
function binding(context: ArcV3IntentContext | null | undefined): ArcV3LaunchIntent["binding"] {
  const flags = { accountVerified: false, chainVerified: false, deploymentVerified: false } as const;
  if (context === undefined || context === null) return { status: "unbound", account: null, chainId: CHAIN_ID, deployment: null, ...flags };
  const source = record(context, "context");
  if (own(source, "chainId") !== CHAIN_ID) fail("chainId", "CHAIN_MISMATCH", "The review context must explicitly identify Arc chain 5042.");
  const declared = record(own(source, "deployment"), "deployment");
  const account = address(own(source, "account"), "account");
  const launcher = address(own(declared, "launcher"), "launcher");
  const router = address(own(declared, "router"), "router");
  const locker = address(own(declared, "locker"), "locker");
  const factory = address(own(declared, "factory"), "factory");
  const usdc = address(own(declared, "usdc"), "usdc");
  if (new Set([launcher, router, locker, factory, usdc].map(value => value.toLowerCase())).size !== 5) fail("deployment", "OVERLAPPING_ADDRESSES", "Declared V3 component addresses must be distinct.");
  if (factory.toLowerCase() !== FACTORY.toLowerCase() || usdc.toLowerCase() !== USDC.toLowerCase()) fail("deployment", "VENUE_MISMATCH", "The declared factory and quote must match Arc's canonical V3 factory and USDC interface.");
  if (own(declared, "feeTier") !== 10000 || own(declared, "tickSpacing") !== 200) fail("deployment", "VENUE_MISMATCH", "The current V3 client requires declared fee tier 10000 and spacing 200.");
  const manifestDigest = text(declared, "manifestDigest");
  if (!/^0x[0-9a-f]{64}$/i.test(manifestDigest) || /^0x0{64}$/i.test(manifestDigest)) fail("manifestDigest", "INVALID_DIGEST", "A nonzero 32-byte reviewed-manifest digest is required as a declaration, not a proof of approval.");
  return { status: "declared-not-verified", account, chainId: CHAIN_ID,
    deployment: { launcher, router, locker, factory, usdc, feeTier: 10000, tickSpacing: 200, manifestDigest: manifestDigest.toLowerCase() }, ...flags };
}
function usdcText(raw: string): string {
  const amount = BigInt(raw);
  const tail = (amount % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${amount / 1_000_000n}${tail ? `.${tail}` : ""}`;
}
function uint32Number(raw: string): number {
  const value = BigInt(raw);
  if (value < 0n || value > 4_294_967_295n) fail("duration", "INVALID_DURATION", "Client duration must fit uint32 seconds.");
  return Number(value); // Exact: proven uint32, not an amount conversion.
}
function freeze<T>(value: T): DeepReadonly<T> {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

export function prepareArcV3LaunchIntent(
  value: ArcV3DraftInput,
  context?: ArcV3IntentContext | null,
  options: { slippageBps?: number } = {},
): ArcV3LaunchIntent {
  const input = cleanInput(value);
  // A stored preview cannot substitute for current source validation.
  const prepared = prepareArcV3Draft(input);
  if (!/^[A-Za-z0-9]{1,16}$/.test(input.symbol)) fail("symbol", "CLIENT_INCOMPATIBLE_SYMBOL", "This draft is valid, but the existing launch client accepts only ASCII letters and digits for symbols. Edit the symbol yourself before reviewing a launch intent; it was not renamed.");
  try { prepareArcV3Draft({ ...input, tokenIsCurrency0: !input.tokenIsCurrency0 }); }
  catch { fail("endMarketCapUsdc", "CLIENT_INCOMPATIBLE_RANGE", "The existing client requires a valid range in both possible CREATE orderings. Widen the start/end range; the selected ordering is not verified."); }
  const optionData = record(options, "options");
  const suppliedSlippage = own(optionData, "slippageBps");
  const slippageBps = suppliedSlippage === undefined ? 200 : suppliedSlippage;
  if (typeof slippageBps !== "number" || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5000) fail("slippageBps", "INVALID_SLIPPAGE", "Client slippage must be an integer from 0 to 5000 basis points.");
  const declaredBinding = binding(context);
  const clientParameters: ArcV3IntentClientParameters = {
    name: input.name, symbol: input.symbol, metadataURI: prepared.params.metadataURI,
    taxBps: prepared.params.taxBps, launchTaxBps: prepared.params.launchTaxBps,
    launchTaxDuration: uint32Number(prepared.params.launchTaxDuration), lpMode: prepared.params.lpMode,
    lockDuration: uint32Number(prepared.effectiveLockDurationSeconds),
    startMarketCapUsdc: usdcText(prepared.params.startMarketCapUsdc), endMarketCapUsdc: usdcText(prepared.params.endMarketCapUsdc),
    initialBuyUsdc: usdcText(prepared.initialBuyUsdcRaw), slippageBps,
  };
  const fieldMapping: ArcV3IntentFieldMapping[] = [];
  const map = (field: ArcV3IntentFieldMapping["field"], clientField: keyof ArcV3IntentClientParameters, inputValue: string, kind: ArcV3IntentFieldMapping["kind"], explanation: string) => {
    const clientValue = clientParameters[clientField];
    fieldMapping.push({ field, clientField, inputValue, clientValue, kind, changed: inputValue !== String(clientValue), explanation });
  };
  map("name", "name", input.name, "preserved", "Exact identity preserved; no trimming or normalization.");
  map("symbol", "symbol", input.symbol, "preserved", "Exact symbol preserved; no uppercasing or replacement.");
  map("metadataURI", "metadataURI", input.metadataURI ?? "", prepared.params.metadataURI === input.metadataURI ? "preserved" : "canonical-text", "Validated HTTPS URI serialized canonically; no fetch or upload.");
  for (const field of ["startMarketCapUsdc", "endMarketCapUsdc", "initialBuyUsdc"] as const) map(field, field, input[field], input[field] === clientParameters[field] ? "preserved" : "canonical-text", "Exact six-decimal USDC amount; only insignificant trailing zeros are removed.");
  map("creatorTaxPercent", "taxBps", input.creatorTaxPercent, "unit-conversion", "Percentage converted exactly to integer basis points.");
  map("launchTaxPercent", "launchTaxBps", input.launchTaxPercent, "unit-conversion", "Total launch percentage converted exactly to integer basis points.");
  map("launchTaxDurationSeconds", "launchTaxDuration", input.launchTaxDurationSeconds, "unit-conversion", "Validated uint32 seconds converted losslessly to the client's number field.");
  map("lpMode", "lpMode", input.lpMode, "unit-conversion", "Contract enum: lock = 0; burn = 1.");
  map("lockDurationSeconds", "lockDuration", input.lockDurationSeconds, input.lpMode === "burn" ? "ignored-lock" : input.lockDurationSeconds !== prepared.effectiveLockDurationSeconds ? "effective-lock" : "unit-conversion",
    input.lpMode === "burn" ? "Burn ignores lock duration; client requires zero. The original draft is preserved." : "Client receives the contract-effective duration, at least 7776000 seconds; the original draft remains unchanged.");
  map("slippageBps", "slippageBps", suppliedSlippage === undefined ? "not specified" : String(slippageBps), suppliedSlippage === undefined ? "explicit-default" : "preserved", "Explicit client tolerance only; no token-output quote or minimum received is created.");
  const body = {
    schemaVersion: 1 as const, kind: "arc-v3-launch-intent" as const,
    fingerprintDomain: FINGERPRINT_DOMAIN, fingerprintIsAuthorization: false as const,
    input, prepared, clientParameters, fieldMapping, normalizations: fieldMapping.filter(entry => entry.changed),
    binding: declaredBinding, bothOrderingsRangeCompatible: true as const, orderingVerified: false as const, tickSpacingVerified: false as const,
    quote: null, writeEnabled: false as const,
    requiredFreshChecks: [
      "Connected account, connector and raw wallet/RPC chain 5042 must match this review immediately before any signature.",
      "Load an independently approved deployment manifest; verify its digest, runtime code, launcher/router/locker wiring, authority and fee policy.",
      "Verify actual token address/order, factory spacing and current account-bound full-fill quote with positive net minimum output and deadline.",
      "Verify exact allowance and shared native/USDC6 balance, including creation/platform fees and native gas reserve.",
      "Rebuild and compare this fingerprint after any draft, account, chain, deployment or tolerance change, then require final wallet review.",
    ],
    warnings: [
      "This immutable review artifact is not a transaction and cannot activate a deployment. Its fingerprint is a change detector, not approval or a signature.",
      declaredBinding.status === "unbound" ? "No account or own deployment is bound. Do not invent addresses to complete this review." : "Context is declared, not verified. User-supplied addresses or manifest hashes are not evidence of runtime identity or release approval.",
      "Name and symbol are preserved. Any effective lock duration or canonical amount/URI text change is listed explicitly; the saved draft remains separate.",
      ...prepared.warnings,
    ],
  };
  const fingerprint = keccak256(stringToHex(`${FINGERPRINT_DOMAIN}\n${JSON.stringify(body)}`));
  return freeze({ ...body, fingerprint });
}
