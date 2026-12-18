/** Arc-only persistence boundary, not an event ingester or source verifier.
 * Configure from trusted server code only (the existing provider uses
 * KV_REST_API_URL / KV_REST_API_TOKEN). This module never reads environment variables,
 * creates a provider, falls back to local storage, or activates an API/job.
 * A release fingerprint binds a namespace; supplying it does not approve a release.
 * The caller must verify RPC identity, event/registry evidence and reorg continuity.
 */
export const ARC_V3_INDEX_MAX_RECORDS = 256;
export const ARC_V3_INDEX_MAX_STATE_BYTES = 262_144;
const MAX_RESPONSE_BYTES = 1_048_576;
const ZERO = `0x${"0".repeat(40)}`;
const USDC = "0x3600000000000000000000000000000000000000";
const FACTORY = "0xf0db7b58379503491d857db50ac9ece64c653918";

export interface ArcV3IndexBinding {
  readonly schemaVersion: 1;
  readonly chainId: 5042;
  readonly launcher: string;
  readonly deploymentBlock: string;
  readonly deploymentBlockHash: string;
  readonly releaseFingerprint: string;
}
export interface ArcV3IndexRecord {
  readonly registryIndex: string;
  readonly token: string;
  readonly pool: string;
  readonly creator: string;
  readonly event: Readonly<{ blockNumber: string; blockHash: string; transactionHash: string; transactionIndex: string; logIndex: string }>;
  /** Observations only: never substitute these for source-derived runtime approval. */
  readonly observedTokenRuntimeHash: string;
  readonly observedPoolRuntimeHash: string;
}
export interface ArcV3IndexSnapshot {
  readonly schemaVersion: 1;
  readonly binding: ArcV3IndexBinding;
  readonly revision: string;
  readonly evidence: "observed-only-not-source-verified";
  readonly checkpoint: Readonly<{ blockNumber: string; blockHash: string; timestamp: string }>;
  readonly records: readonly ArcV3IndexRecord[];
}
export type ArcV3IndexRead = Readonly<{ status: "not-configured" }> | Readonly<{ status: "absent" }>
  | Readonly<{ status: "found"; snapshot: ArcV3IndexSnapshot }>;
export type ArcV3IndexWrite = Readonly<{ status: "not-configured" | "conflict" }>
  | Readonly<{ status: "stored"; snapshot: ArcV3IndexSnapshot }>;
export interface ArcV3IndexStore {
  readonly configured: boolean;
  readonly key: string;
  read(): Promise<ArcV3IndexRead>;
  compareAndSet(input: { expected: ArcV3IndexSnapshot | null; next: ArcV3IndexSnapshot }): Promise<ArcV3IndexWrite>;
}
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export class ArcV3IndexStoreError extends Error {
  readonly code: "INVALID_INPUT" | "STORE_UNAVAILABLE" | "CORRUPT_STATE";
  constructor(code: ArcV3IndexStoreError["code"]) {
    super(code === "INVALID_INPUT" ? "Arc index input does not match its bounded deployment schema."
      : code === "CORRUPT_STATE" ? "Arc index stored state is invalid; no overwrite was attempted."
        : "Arc index durable store could not confirm the operation. Read and reconcile before retrying a write.");
    this.code = code;
  }
}
function check(ok: unknown): asserts ok { if (!ok) throw new ArcV3IndexStoreError("INVALID_INPUT"); }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  check(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  check(Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], "value")));
  return value as Record<string, unknown>;
}
function uint(value: unknown, bits = 64): string {
  check(typeof value === "string" && /^(?:0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 1n << BigInt(bits)); return value;
}
function address(value: unknown): string {
  check(typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) && value !== ZERO); return value;
}
function hash(value: unknown): string {
  check(typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) && BigInt(value) !== 0n); return value;
}
function bytes(value: string): number { return new TextEncoder().encode(value).byteLength; }
export function validateArcV3IndexBinding(value: unknown): ArcV3IndexBinding {
  const v = object(value, ["schemaVersion", "chainId", "launcher", "deploymentBlock", "deploymentBlockHash", "releaseFingerprint"]);
  check(v.schemaVersion === 1 && v.chainId === 5042);
  const launcher = address(v.launcher); check(launcher !== USDC && launcher !== FACTORY);
  return Object.freeze({ schemaVersion: 1, chainId: 5042, launcher, deploymentBlock: uint(v.deploymentBlock),
    deploymentBlockHash: hash(v.deploymentBlockHash), releaseFingerprint: hash(v.releaseFingerprint) });
}
export function arcV3IndexKey(binding: ArcV3IndexBinding): string {
  const b = validateArcV3IndexBinding(binding);
  return `arc:v3:index:v1:5042:${b.launcher}:${b.deploymentBlock}:${b.deploymentBlockHash}:${b.releaseFingerprint}`;
}
export function validateArcV3IndexSnapshot(value: unknown, expectedBinding: ArcV3IndexBinding): ArcV3IndexSnapshot {
  const v = object(value, ["schemaVersion", "binding", "revision", "evidence", "checkpoint", "records"]);
  check(v.schemaVersion === 1 && v.evidence === "observed-only-not-source-verified");
  const binding = validateArcV3IndexBinding(v.binding);
  check(arcV3IndexKey(binding) === arcV3IndexKey(expectedBinding));
  const revision = uint(v.revision); check(BigInt(revision) > 0n);
  const cp = object(v.checkpoint, ["blockNumber", "blockHash", "timestamp"]);
  const checkpoint = Object.freeze({ blockNumber: uint(cp.blockNumber), blockHash: hash(cp.blockHash), timestamp: uint(cp.timestamp) });
  check(BigInt(checkpoint.blockNumber) >= BigInt(binding.deploymentBlock));
  if (checkpoint.blockNumber === binding.deploymentBlock) check(checkpoint.blockHash === binding.deploymentBlockHash);
  check(Array.isArray(v.records) && v.records.length <= ARC_V3_INDEX_MAX_RECORDS);
  check(Reflect.ownKeys(v.records).length === v.records.length + 1);
  const arrayDescriptors = Object.getOwnPropertyDescriptors(v.records);
  for (let index = 0; index < v.records.length; index++) check(Object.hasOwn(arrayDescriptors, index) && Object.hasOwn(arrayDescriptors[index], "value"));
  const usedAddresses = new Set([binding.launcher, USDC, FACTORY]);
  const logKeys = new Set<string>();
  const blockHashes = new Map<string, string>();
  const blockNumbers = new Map<string, string>();
  const transactions = new Map<string, string>();
  const transactionLocations = new Map<string, string>();
  let previous: ArcV3IndexRecord["event"] | undefined;
  const records = v.records.map((item, index): ArcV3IndexRecord => {
    check(Object.hasOwn(v.records as object, index));
    const r = object(item, ["registryIndex", "token", "pool", "creator", "event", "observedTokenRuntimeHash", "observedPoolRuntimeHash"]);
    check(uint(r.registryIndex) === String(index));
    const token = address(r.token); const pool = address(r.pool); const creator = address(r.creator);
    check(token !== pool && !usedAddresses.has(token) && !usedAddresses.has(pool)); usedAddresses.add(token); usedAddresses.add(pool);
    const e = object(r.event, ["blockNumber", "blockHash", "transactionHash", "transactionIndex", "logIndex"]);
    const event = Object.freeze({ blockNumber: uint(e.blockNumber), blockHash: hash(e.blockHash), transactionHash: hash(e.transactionHash), transactionIndex: uint(e.transactionIndex, 32), logIndex: uint(e.logIndex, 32) });
    const number = BigInt(event.blockNumber);
    check(number >= BigInt(binding.deploymentBlock) && number <= BigInt(checkpoint.blockNumber));
    if (event.blockNumber === checkpoint.blockNumber) check(event.blockHash === checkpoint.blockHash);
    if (event.blockNumber === binding.deploymentBlock) check(event.blockHash === binding.deploymentBlockHash);
    check(!blockHashes.has(event.blockNumber) || blockHashes.get(event.blockNumber) === event.blockHash); blockHashes.set(event.blockNumber, event.blockHash);
    check(!blockNumbers.has(event.blockHash) || blockNumbers.get(event.blockHash) === event.blockNumber); blockNumbers.set(event.blockHash, event.blockNumber);
    const txKey = `${event.blockHash}:${event.transactionIndex}`;
    check(!transactions.has(txKey) || transactions.get(txKey) === event.transactionHash); transactions.set(txKey, event.transactionHash);
    check(!transactionLocations.has(event.transactionHash) || transactionLocations.get(event.transactionHash) === txKey); transactionLocations.set(event.transactionHash, txKey);
    const logKey = `${event.blockHash}:${event.transactionHash}:${event.logIndex}`;
    check(!logKeys.has(logKey)); logKeys.add(logKey);
    if (previous) {
      check(number > BigInt(previous.blockNumber) || (number === BigInt(previous.blockNumber)
        && BigInt(event.transactionIndex) >= BigInt(previous.transactionIndex) && BigInt(event.logIndex) > BigInt(previous.logIndex)));
    }
    previous = event;
    return Object.freeze({ registryIndex: String(index), token, pool, creator, event,
      observedTokenRuntimeHash: hash(r.observedTokenRuntimeHash), observedPoolRuntimeHash: hash(r.observedPoolRuntimeHash) });
  });
  const snapshot = Object.freeze({ schemaVersion: 1 as const, binding, revision, evidence: "observed-only-not-source-verified" as const, checkpoint, records: Object.freeze(records) });
  check(bytes(JSON.stringify(snapshot)) <= ARC_V3_INDEX_MAX_STATE_BYTES);
  return snapshot;
}

// One key holds the entire bounded checkpoint + records. No separate cursor write,
// lease, SET fallback or TTL can lose events while reporting a committed checkpoint.
const CAS_SCRIPT = `local cur = redis.call('GET', KEYS[1])
if (ARGV[1] == 'absent' and cur == false) or (ARGV[1] == 'present' and cur == ARGV[2]) then
  redis.call('SET', KEYS[1], ARGV[3])
  return 1
end
return 0`;

async function readEnvelope(response: Response, signal: AbortSignal): Promise<unknown> {
  const unavailable = () => new ArcV3IndexStoreError("STORE_UNAVAILABLE");
  if (!response.ok || !response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    void response.body?.cancel().catch(() => {}); throw unavailable();
  }
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d{1,10}$/.test(length) || BigInt(length) > BigInt(MAX_RESPONSE_BYTES))) {
    void response.body.cancel().catch(() => {}); throw unavailable();
  }
  const reader = response.body.getReader(); const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = []; let size = 0; let finished = false;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw unavailable();
      const item = await reader.read();
      if (item.done) { finished = true; break; }
      size += item.value.byteLength; if (size > MAX_RESPONSE_BYTES) throw unavailable();
      chunks.push(decoder.decode(item.value, { stream: true }));
    }
    if (signal.aborted) throw unavailable();
    chunks.push(decoder.decode());
    const value: unknown = JSON.parse(chunks.join(""));
    const body = object(value, ["result"]); return body.result;
  } catch { throw unavailable(); }
  finally { signal.removeEventListener("abort", abort); if (!finished) void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createArcV3IndexStore(options: {
  binding: ArcV3IndexBinding;
  /** Server configuration only. Do not accept credentials or endpoints from requests. */
  config?: { url: string; token: string };
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): ArcV3IndexStore {
  const binding = validateArcV3IndexBinding(options.binding); const key = arcV3IndexKey(binding);
  const timeoutMs = options.timeoutMs ?? 5_000;
  check(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 10_000);
  let config: { url: string; token: string } | undefined;
  if (options.config !== undefined) {
    const c = object(options.config, ["url", "token"]);
    check(typeof c.url === "string" && c.url.length <= 2_048 && typeof c.token === "string" && c.token.length > 0 && c.token.length <= 8_192 && !/[\s\p{Cc}\p{Cf}]/u.test(c.token));
    let url: URL; try { url = new URL(c.url); } catch { throw new ArcV3IndexStoreError("INVALID_INPUT"); }
    check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash);
    config = { url: url.href, token: c.token };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  async function command(cmd: (string | number)[]): Promise<unknown> {
    if (!config) throw new ArcV3IndexStoreError("STORE_UNAVAILABLE");
    const selected = config; const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async () => {
      const response = await fetchImpl(selected.url, { method: "POST", headers: { Authorization: `Bearer ${selected.token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(cmd), signal: controller.signal, redirect: "error", credentials: "omit", cache: "no-store" });
      return readEnvelope(response, controller.signal);
    };
    try {
      // No automatic retries: a timeout after EVAL may mean the write committed.
      return await Promise.race([work(), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new ArcV3IndexStoreError("STORE_UNAVAILABLE")); }, timeoutMs); })]);
    } catch { throw new ArcV3IndexStoreError("STORE_UNAVAILABLE"); }
    finally { if (timer) clearTimeout(timer); controller.abort(); }
  }
  function stored(raw: unknown): ArcV3IndexSnapshot {
    try {
      check(typeof raw === "string" && bytes(raw) <= ARC_V3_INDEX_MAX_STATE_BYTES);
      const snapshot = validateArcV3IndexSnapshot(JSON.parse(raw), binding);
      // Our canonical writer owns this key. Reject ambiguous/duplicate-key JSON and
      // noncanonical bytes rather than losing the exact value used by atomic CAS.
      check(JSON.stringify(snapshot) === raw); return snapshot;
    } catch { throw new ArcV3IndexStoreError("CORRUPT_STATE"); }
  }
  return Object.freeze({ configured: !!config, key,
    async read(): Promise<ArcV3IndexRead> {
      if (!config) return Object.freeze({ status: "not-configured" });
      const raw = await command(["GET", key]);
      if (raw === null) return Object.freeze({ status: "absent" });
      return Object.freeze({ status: "found", snapshot: stored(raw) });
    },
    async compareAndSet(input: { expected: ArcV3IndexSnapshot | null; next: ArcV3IndexSnapshot }): Promise<ArcV3IndexWrite> {
      object(input, ["expected", "next"]);
      const expected = input.expected === null ? null : validateArcV3IndexSnapshot(input.expected, binding);
      const next = validateArcV3IndexSnapshot(input.next, binding);
      check(BigInt(next.revision) === (expected === null ? 1n : BigInt(expected.revision) + 1n));
      if (!config) return Object.freeze({ status: "not-configured" });
      const result = await command(["EVAL", CAS_SCRIPT, 1, key, expected === null ? "absent" : "present", expected === null ? "" : JSON.stringify(expected), JSON.stringify(next)]);
      if (result === 0) return Object.freeze({ status: "conflict" });
      if (result !== 1) throw new ArcV3IndexStoreError("STORE_UNAVAILABLE");
      return Object.freeze({ status: "stored", snapshot: next });
    },
  });
}
