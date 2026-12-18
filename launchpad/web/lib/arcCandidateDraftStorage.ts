import {
  prepareArcCandidateDraft,
  type ArcCandidateDraft,
  type ArcCandidateDraftInput,
} from "./arcCandidatePreparation";

/** Pure draft-file boundary. Browser storage and downloads belong to the UI. */
export const ARC_CANDIDATE_DRAFT_MAX_BYTES = 40_000;
const encoder = new TextEncoder();

export class ArcCandidateDraftStorageError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ArcCandidateDraftStorageError";
    this.code = code;
  }
}

export type ArcCandidateStoredDraft = {
  schemaVersion: 1;
  kind: "arc-v4-candidate-draft";
  chainId: 5042;
  input: ArcCandidateDraftInput;
  prepared: ArcCandidateDraft;
  writeEnabled: false;
  orderingVerified: false;
  deployment: null;
  remaining: string[];
};

function fail(code: string, message: string): never {
  throw new ArcCandidateDraftStorageError(code, message);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    fail("INVALID_SHAPE", `${field} must be a plain JSON object.`);
  }
  return value as Record<string, unknown>;
}

function ownValue(value: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  // Serialization can also be called directly, not only with JSON.parse output.
  // Never invoke getters or accept fields inherited through a prototype.
  if (!("value" in descriptor)) fail("INVALID_FIELD", `Draft field ${key} must be a data property, not an accessor.`);
  return descriptor.value;
}

function textField(value: Record<string, unknown>, key: string, optional = false): string {
  const field = ownValue(value, key);
  if (optional && field === undefined) return "";
  if (typeof field !== "string") fail("INVALID_FIELD", `Draft field ${key} must be text.`);
  return field;
}

function draftInput(value: unknown): ArcCandidateDraftInput {
  const source = record(value, "Draft input");
  const tokenIsCurrency0 = ownValue(source, "tokenIsCurrency0");
  if (typeof tokenIsCurrency0 !== "boolean") fail("INVALID_FIELD", "Draft field tokenIsCurrency0 must be an explicit boolean.");
  // An explicit whitelist, not a spread/merge: unknown fields, including address,
  // release and prototype-shaped keys, cannot become trusted draft parameters.
  return {
    name: textField(source, "name"),
    symbol: textField(source, "symbol"),
    initialFdvUsdc: textField(source, "initialFdvUsdc"),
    milestoneFdvUsdc: textField(source, "milestoneFdvUsdc"),
    openingUsdc: textField(source, "openingUsdc"),
    buyTaxPercent: textField(source, "buyTaxPercent"),
    sellTaxPercent: textField(source, "sellTaxPercent"),
    tokenIsCurrency0,
    description: textField(source, "description", true),
    website: textField(source, "website", true),
    imageUrl: textField(source, "imageUrl", true),
  };
}

function envelope(value: unknown): ArcCandidateStoredDraft {
  const input = draftInput(value);
  // Recalculate on both save and load. No supplied preview, address prediction,
  // readiness assertion or chain-write flag is ever restored from the document.
  const prepared = prepareArcCandidateDraft(input);
  return {
    schemaVersion: 1,
    kind: "arc-v4-candidate-draft",
    chainId: 5042,
    writeEnabled: false,
    orderingVerified: false,
    deployment: null,
    input,
    prepared,
    remaining: [
      "Verified own deployment",
      "Final account-bound CREATE2 addresses and ordering",
      "Current net-output quote and minimum received",
      "Wallet transaction review",
    ],
  };
}

function boundedJson(value: unknown): string {
  if (typeof value !== "string") fail("INVALID_JSON", "Draft JSON must be text.");
  // Check code units before encoding to bound the allocation as well as the file.
  if (value.length > ARC_CANDIDATE_DRAFT_MAX_BYTES || encoder.encode(value).length > ARC_CANDIDATE_DRAFT_MAX_BYTES) {
    fail("DRAFT_TOO_LARGE", "Draft JSON must not exceed 40,000 UTF-8 bytes.");
  }
  return value;
}

export function serializeArcCandidateDraft(input: ArcCandidateDraftInput): string {
  return boundedJson(JSON.stringify(envelope(input), null, 2));
}

/** Read untrusted JSON, keep only validated inputs, and regenerate all output. */
export function loadArcCandidateDraft(raw: unknown): ArcCandidateStoredDraft {
  const json = boundedJson(raw);
  let parsed: unknown;
  try { parsed = JSON.parse(json); }
  catch { fail("INVALID_JSON", "Draft JSON is malformed or unreadable."); }
  const source = record(parsed, "Draft document");
  if (ownValue(source, "schemaVersion") !== 1) fail("SCHEMA_MISMATCH", "Draft schemaVersion must be 1.");
  if (ownValue(source, "kind") !== "arc-v4-candidate-draft") fail("KIND_MISMATCH", "This file is not an Arc V4 candidate draft.");
  if (ownValue(source, "chainId") !== 5042) fail("CHAIN_MISMATCH", "Draft chainId must be Arc 5042; another chain cannot be restored here.");
  return envelope(ownValue(source, "input"));
}
