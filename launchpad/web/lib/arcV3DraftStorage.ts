import { prepareArcV3Draft, type ArcV3DraftInput } from "./arcV3Preparation";

export const ARC_V3_DRAFT_STORAGE_KEY = "0xvault.arc-v3-draft.v1";
const MAX_BYTES = 40_000;
const textFields = ["name", "symbol", "startMarketCapUsdc", "endMarketCapUsdc", "initialBuyUsdc", "creatorTaxPercent", "launchTaxPercent", "launchTaxDurationSeconds", "lockDurationSeconds"] as const;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("Invalid V3 draft object.");
  return value as Record<string, unknown>;
}
function own(value: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!("value" in descriptor)) throw new Error("V3 draft fields cannot be accessors.");
  return descriptor.value;
}
function cleanInput(value: unknown): ArcV3DraftInput {
  const source = record(value);
  const fields = Object.fromEntries(textFields.map((key) => {
    const text = own(source, key);
    if (typeof text !== "string") throw new Error(`V3 draft ${key} must be text.`);
    return [key, text];
  })) as Pick<ArcV3DraftInput, typeof textFields[number]>;
  const lpMode = own(source, "lpMode"); const tokenIsCurrency0 = own(source, "tokenIsCurrency0");
  const savedMetadata = own(source, "metadataURI");
  const metadataURI = savedMetadata === undefined ? "" : savedMetadata;
  if ((lpMode !== "lock" && lpMode !== "burn") || typeof tokenIsCurrency0 !== "boolean" || typeof metadataURI !== "string") throw new Error("Invalid V3 LP, metadata or currency ordering.");
  return { ...fields, lpMode, tokenIsCurrency0, metadataURI };
}
function envelope(value: unknown) {
  const input = cleanInput(value);
  return {
    schemaVersion: 1 as const, kind: "arc-v3-draft" as const, chainId: 5042 as const,
    writeEnabled: false as const, orderingVerified: false as const, tickSpacingVerified: false as const, deployment: null,
    input, prepared: prepareArcV3Draft(input),
    remaining: ["Reviewed own V3 launcher/router/locker", "Actual token address and factory tick spacing", "Account-bound net-output quote and gas reserve", "Final wallet review and deployment approval"],
  };
}
function bounded(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > MAX_BYTES || new TextEncoder().encode(raw).length > MAX_BYTES) throw new Error("V3 draft must be valid JSON under 40,000 UTF-8 bytes.");
  return raw;
}
export function serializeArcV3Draft(input: ArcV3DraftInput): string {
  return bounded(JSON.stringify(envelope(input), null, 2));
}
export function loadArcV3Draft(raw: unknown) {
  const saved = record(JSON.parse(bounded(raw)));
  if (own(saved, "schemaVersion") !== 1 || own(saved, "kind") !== "arc-v3-draft" || own(saved, "chainId") !== 5042) throw new Error("This is not a supported Arc V3 draft.");
  // Saved calculations, addresses, fee policies and activation flags are untrusted.
  return envelope(own(saved, "input"));
}
