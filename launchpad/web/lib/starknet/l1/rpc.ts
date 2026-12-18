// Starknet L1 node API client: the ONE module that knows the wire format of the node's JSON-RPC 2.0 API
// (starkware-libs/starknet-l1, crates/starknet-pq-api, API version 0.1.x, POST /v0, params by name).
// Prototype for STARKPad's L1 explorer, dark behind NEXT_PUBLIC_STARKNET_L1=1 (lib/starknet/l1/flag.ts).
//
// Wire conventions (pinned by scripts/starknet-l1.test.mjs against answers recorded from a real devnet,
// scripts/fixtures/starknet-l1): hashes and addresses are "0x" + 64 lowercase hex digits; amounts and prices
// are decimal strings of a u128 (kept as strings here, never JS numbers); heights, times, nonces and gas are
// JSON numbers. Reads only: v1 signs nothing (no vetted SLH-DSA library for the browser yet), so
// spq_submitTransaction is named but no helper sends one.
//
// Self-contained (no imports) so node --test can load it with --experimental-strip-types.

export const SPQ = {
  network: "spq_getNetwork",
  tip: "spq_getTip",
  account: "spq_getAccount",
  submit: "spq_submitTransaction",
  status: "spq_getTransactionStatus",
  block: "spq_getBlock",
} as const;

/** The methods STARKPad may call: every read, never the submission. */
export const L1_READ_METHODS: readonly string[] = [SPQ.network, SPQ.tip, SPQ.account, SPQ.status, SPQ.block];

/** The node's batch limit (ApiLimits::max_batch_calls). */
export const L1_MAX_BATCH = 50;

/** The API major version this client speaks: the path is /v0 and the version 0.x. */
export const L1_API_MAJOR = 0;

// ---- values ----------------------------------------------------------------------------------------------------

const HEX32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const U128_MAX = (1n << 128n) - 1n;

/** A 32-byte hash or address exactly as the node writes and reads it. */
export function isHex32(s: unknown): s is string {
  return typeof s === "string" && HEX32.test(s);
}

/** What a person typed or pasted, as the node's form of a 32-byte value: trimmed, "0x" added, lowercased.
 *  `null` unless it is exactly 64 hex digits (the node refuses uppercase and short forms). */
export function normalizeHex32(input: string | null | undefined): string | null {
  if (typeof input !== "string") return null;
  const t = input.trim();
  const digits = t.startsWith("0x") || t.startsWith("0X") ? t.slice(2) : t;
  if (!/^[0-9a-fA-F]{64}$/.test(digits)) return null;
  return `0x${digits.toLowerCase()}`;
}

/** A u128 decimal string as the node writes amounts and prices. */
export function isU128String(s: unknown): s is string {
  return typeof s === "string" && DECIMAL.test(s) && s.length <= 39 && BigInt(s) <= U128_MAX;
}

/** A block id as the node takes it: a hash, a height on the current chain, or "latest". */
export type L1BlockId = string | number | "latest";

/** A person's search box text as a block id or a 32-byte value; `null` for neither. */
export function parseL1Query(input: string): { kind: "height"; height: number } | { kind: "hex32"; value: string } | null {
  const t = input.trim().replace(/,/g, "");
  if (/^[0-9]{1,15}$/.test(t)) return { kind: "height", height: Number(t) };
  const h = normalizeHex32(t);
  return h ? { kind: "hex32", value: h } : null;
}

// ---- results ---------------------------------------------------------------------------------------------------

export interface L1Network {
  apiVersion: string;
  networkId: number;
  genesisHash: string;
  /** "SLH-BLAKE2s-128s" (the devnet default) or "SLH-DSA-SHA2-128s". */
  scheme: string;
  txFormat: string;
  blockIntervalSecs: number;
  maxFutureTimestampSecs: number;
  /** Accounts a devnet's genesis funds (keys anyone can derive); null on a network that is not a devnet. */
  fundedAccounts: number | null;
  nodeCommit: string | null;
}

export interface L1TipRef { hash: string; height: number }

export interface L1Tip extends L1TipRef {
  /** Seconds since the Unix epoch. */
  timestamp: number;
  /** Base price per unit of gas the next block carries, base units (decimal string). */
  nextBasePrice: string;
}

export interface L1Account {
  /** The tip the read was made at. */
  tip: L1TipRef;
  address: string;
  /** False when the state holds no record: balance and nonce are then zero. */
  exists: boolean;
  /** Base units, decimal string. */
  balance: string;
  nonce: number;
  /** The account's transaction in the pool, or null. */
  poolTx: string | null;
}

export type L1TxStatusName = "unknown" | "pool" | "waiting" | "included";

/** Design-only (ACCOUNT_TX_DESIGN.md 4.4): not served by any node yet; parsed when present. */
export interface L1DelayedState {
  state: "waiting" | "released" | "dropped";
  reason: "canceled" | "insufficient_funds" | null;
  releaseTime: number | null;
  blockHash: string | null;
}

export interface L1TxStatus {
  tip: L1TipRef;
  status: L1TxStatusName;
  /** Only with "pool": its price is below the next block's base price, so no block takes it until that falls. */
  priceBelowBase: boolean | null;
  /** Only with "included". */
  blockHash: string | null;
  height: number | null;
  /** Place in the block's transaction list, from 0. */
  position: number | null;
  /** Blocks from the including block to the tip, both counted: 1 in the tip. */
  depth: number | null;
  delayed: L1DelayedState | null;
}

export interface L1Transfer { recipient: string; amount: string }

export interface L1Body {
  hash: string;
  sender: string;
  nonce: number;
  /** The most it pays per unit of gas, base units. */
  price: string;
  /** The most of `price` per unit of gas that goes to the producer, base units. */
  priority: string;
  transfers: L1Transfer[];
  /** A new account definition the body carries, hex; null for none. */
  definition: string | null;
  /** Design-only (4.4): "paid", or "delayed" with its release time. */
  effect: { kind: "paid" | "delayed"; releaseTime: number | null } | null;
}

/** Design-only (4.4): one outcome of a block's release phase. */
export interface L1Release {
  hash: string;
  sender: string;
  outcome: "released" | "rescheduled" | "dropped";
  reason: "canceled" | "insufficient_funds" | null;
  releaseTime: number | null;
}

export interface L1Block {
  hash: string;
  height: number;
  parentHash: string;
  timestamp: number;
  /** Gas of the block's transactions. */
  gas: number;
  /** Base price per unit of gas, base units (burned). */
  basePrice: string;
  rewardAddress: string;
  txListCommitment: string;
  txHashes: string[];
  /** undefined: not asked for; null: the node does not hold every body of the block. */
  transactions?: L1Body[] | null;
  /** Design-only (4.3): the header field the account design adds; null until a node serves it. */
  releaseCommitment: string | null;
  /** Design-only (4.4): undefined unless served. */
  releases?: L1Release[] | null;
}

// ---- parsing (strict: a shape the client does not know is an error, never a guess) ------------------------------

export class L1ParseError extends Error {
  constructor(what: string, value: unknown) {
    super(`unexpected ${what}: ${JSON.stringify(value)?.slice(0, 120)}`);
    this.name = "L1ParseError";
  }
}

type Obj = Record<string, unknown>;
const obj = (v: unknown, what: string): Obj => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new L1ParseError(what, v);
  return v as Obj;
};
const hex32 = (v: unknown, what: string): string => {
  if (!isHex32(v)) throw new L1ParseError(what, v);
  return v;
};
const u128 = (v: unknown, what: string): string => {
  if (!isU128String(v)) throw new L1ParseError(what, v);
  return v;
};
const uint = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new L1ParseError(what, v);
  return v;
};
const str = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw new L1ParseError(what, v);
  return v;
};
const optHex32 = (v: unknown, what: string): string | null => (v == null ? null : hex32(v, what));
const optUint = (v: unknown, what: string): number | null => (v == null ? null : uint(v, what));

export function parseNetwork(v: unknown): L1Network {
  const o = obj(v, "network");
  return {
    apiVersion: str(o.api_version, "api_version"),
    networkId: uint(o.network_id, "network_id"),
    genesisHash: hex32(o.genesis_hash, "genesis_hash"),
    scheme: str(o.scheme, "scheme"),
    txFormat: str(o.tx_format, "tx_format"),
    blockIntervalSecs: uint(o.block_interval_secs, "block_interval_secs"),
    maxFutureTimestampSecs: uint(o.max_future_timestamp_secs, "max_future_timestamp_secs"),
    fundedAccounts: optUint(o.funded_accounts, "funded_accounts"),
    nodeCommit: o.node_commit == null ? null : str(o.node_commit, "node_commit"),
  };
}

export function parseTipRef(v: unknown): L1TipRef {
  const o = obj(v, "tip");
  return { hash: hex32(o.hash, "tip.hash"), height: uint(o.height, "tip.height") };
}

export function parseTip(v: unknown): L1Tip {
  const o = obj(v, "tip");
  return { ...parseTipRef(o), timestamp: uint(o.timestamp, "timestamp"), nextBasePrice: u128(o.next_base_price, "next_base_price") };
}

export function parseAccount(v: unknown): L1Account {
  const o = obj(v, "account");
  if (typeof o.exists !== "boolean") throw new L1ParseError("exists", o.exists);
  return {
    tip: parseTipRef(o.tip),
    address: hex32(o.address, "address"),
    exists: o.exists,
    balance: u128(o.balance, "balance"),
    nonce: uint(o.nonce, "nonce"),
    poolTx: optHex32(o.pool_tx, "pool_tx"),
  };
}

const STATUS_NAMES: readonly L1TxStatusName[] = ["unknown", "pool", "waiting", "included"];

function parseDelayed(v: unknown): L1DelayedState | null {
  if (v == null) return null;
  const o = obj(v, "delayed");
  const state = str(o.state, "delayed.state");
  if (state !== "waiting" && state !== "released" && state !== "dropped") throw new L1ParseError("delayed.state", state);
  const reason = o.reason == null ? null : str(o.reason, "delayed.reason");
  if (reason !== null && reason !== "canceled" && reason !== "insufficient_funds") throw new L1ParseError("delayed.reason", reason);
  return { state, reason, releaseTime: optUint(o.release_time, "delayed.release_time"), blockHash: optHex32(o.block_hash, "delayed.block_hash") };
}

export function parseTxStatus(v: unknown): L1TxStatus {
  const o = obj(v, "status");
  const status = str(o.status, "status") as L1TxStatusName;
  if (!STATUS_NAMES.includes(status)) throw new L1ParseError("status", status);
  const out: L1TxStatus = {
    tip: parseTipRef(o.tip),
    status,
    priceBelowBase: o.price_below_base == null ? null : (() => {
      if (typeof o.price_below_base !== "boolean") throw new L1ParseError("price_below_base", o.price_below_base);
      return o.price_below_base;
    })(),
    blockHash: optHex32(o.block_hash, "block_hash"),
    height: optUint(o.height, "height"),
    position: optUint(o.position, "position"),
    depth: optUint(o.depth, "depth"),
    delayed: parseDelayed(o.delayed),
  };
  if (status === "included" && (out.blockHash == null || out.height == null || out.position == null || out.depth == null)) {
    throw new L1ParseError("included status without its block", v);
  }
  return out;
}

function parseEffect(v: unknown): L1Body["effect"] {
  if (v == null) return null;
  if (typeof v === "string") {
    if (v !== "paid" && v !== "delayed") throw new L1ParseError("effect", v);
    return { kind: v, releaseTime: null };
  }
  const o = obj(v, "effect");
  const kind = str(o.kind ?? o.effect, "effect.kind");
  if (kind !== "paid" && kind !== "delayed") throw new L1ParseError("effect.kind", kind);
  return { kind, releaseTime: optUint(o.release_time, "effect.release_time") };
}

export function parseBody(v: unknown): L1Body {
  const o = obj(v, "body");
  if (!Array.isArray(o.transfers)) throw new L1ParseError("transfers", o.transfers);
  const definition = o.definition == null ? null : str(o.definition, "definition");
  if (definition !== null && !HEX_BYTES.test(definition)) throw new L1ParseError("definition", definition);
  return {
    hash: hex32(o.hash, "body.hash"),
    sender: hex32(o.sender, "sender"),
    nonce: uint(o.nonce, "nonce"),
    price: u128(o.price, "price"),
    priority: u128(o.priority, "priority"),
    transfers: o.transfers.map((t) => {
      const x = obj(t, "transfer");
      return { recipient: hex32(x.recipient, "recipient"), amount: u128(x.amount, "amount") };
    }),
    definition,
    effect: parseEffect(o.effect),
  };
}

function parseRelease(v: unknown): L1Release {
  const o = obj(v, "release");
  const outcome = str(o.outcome, "release.outcome");
  if (outcome !== "released" && outcome !== "rescheduled" && outcome !== "dropped") throw new L1ParseError("release.outcome", outcome);
  const reason = o.reason == null ? null : str(o.reason, "release.reason");
  if (reason !== null && reason !== "canceled" && reason !== "insufficient_funds") throw new L1ParseError("release.reason", reason);
  return { hash: hex32(o.hash, "release.hash"), sender: hex32(o.sender, "release.sender"), outcome, reason, releaseTime: optUint(o.release_time, "release.release_time") };
}

/** A block, or null for one the node does not store. */
export function parseBlock(v: unknown): L1Block | null {
  if (v === null) return null;
  const o = obj(v, "block");
  if (!Array.isArray(o.tx_hashes)) throw new L1ParseError("tx_hashes", o.tx_hashes);
  const block: L1Block = {
    hash: hex32(o.hash, "block.hash"),
    height: uint(o.height, "block.height"),
    parentHash: hex32(o.parent_hash, "parent_hash"),
    timestamp: uint(o.timestamp, "block.timestamp"),
    gas: uint(o.gas, "gas"),
    basePrice: u128(o.base_price, "base_price"),
    rewardAddress: hex32(o.reward_address, "reward_address"),
    txListCommitment: hex32(o.tx_list_commitment, "tx_list_commitment"),
    txHashes: o.tx_hashes.map((h, i) => hex32(h, `tx_hashes[${i}]`)),
    releaseCommitment: optHex32(o.release_commitment, "release_commitment"),
  };
  if ("transactions" in o) {
    if (o.transactions === null) block.transactions = null;
    else if (Array.isArray(o.transactions)) {
      block.transactions = o.transactions.map(parseBody);
      if (block.transactions.length !== block.txHashes.length || block.transactions.some((b, i) => b.hash !== block.txHashes[i])) {
        throw new L1ParseError("bodies out of step with tx_hashes", block.hash);
      }
    } else throw new L1ParseError("transactions", o.transactions);
  }
  if ("releases" in o) block.releases = o.releases === null ? null : Array.isArray(o.releases) ? o.releases.map(parseRelease) : (() => { throw new L1ParseError("releases", o.releases); })();
  return block;
}

/** GET /health: 200 "ok", 503 "syncing" / "tip_behind" / "stopped". */
export interface L1Health { ok: boolean; status: string; tipHeight: number | null; peers: number | null }

export function parseHealth(httpStatus: number, body: unknown): L1Health {
  const o = obj(body, "health");
  const status = str(o.status, "health.status");
  return { ok: httpStatus === 200 && status === "ok", status, tipHeight: optUint(o.tip_height, "tip_height"), peers: optUint(o.peers, "peers") };
}

// ---- errors ----------------------------------------------------------------------------------------------------

/** The node's own error codes (api_error.rs): a wallet acts on the code, never on the words. */
export const L1_ERROR_NAMES: Readonly<Record<number, string>> = {
  1: "MALFORMED_TRANSACTION",
  2: "INVALID_SIGNATURE",
  3: "NEVER_INCLUDABLE",
  4: "NONCE_EXPIRED",
  5: "NONCE_AHEAD",
  6: "GAS_ABOVE_MAX",
  7: "BALANCE_NOT_COVERED",
  8: "POOL_FULL",
  9: "MARGIN_NOT_MET",
  10: "WAITING_FULL",
  20: "TIP_MOVED",
};

export class L1RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "L1RpcError";
    this.code = code;
    this.data = data;
  }
  /** The node's error name (TIP_MOVED, ...), or JSON-RPC's own for -32xxx codes. */
  get kind(): string {
    if (L1_ERROR_NAMES[this.code]) return L1_ERROR_NAMES[this.code];
    if (this.code === -32601) return "METHOD_NOT_FOUND";
    if (this.code === -32602) return "INVALID_PARAMS";
    if (this.code === -32600) return "INVALID_REQUEST";
    if (this.code === -32700) return "PARSE_ERROR";
    if (this.code === -32603) return this.message === "NODE_STOPPED" ? "NODE_STOPPED" : "INTERNAL";
    return "UNKNOWN";
  }
}

/** Short English text for an error (callers pass it through t()). */
export function describeL1Error(e: unknown): string {
  if (e instanceof L1RpcError) {
    switch (e.kind) {
      case "TIP_MOVED": return "The chain moved on; reading again";
      case "INVALID_PARAMS": return "Not a valid hash, address or height";
      case "METHOD_NOT_FOUND": return "This node does not serve that read";
      case "NODE_STOPPED": return "The node is stopping";
      default: return "The node refused the read";
    }
  }
  if (e instanceof L1ParseError) return "The node answered in a format this page does not know";
  return "Could not reach the node";
}

// ---- transport -------------------------------------------------------------------------------------------------

export interface L1Request { jsonrpc: "2.0"; id: number; method: string; params?: Record<string, unknown> }
export type L1Transport = (body: L1Request | L1Request[]) => Promise<unknown>;

/** POSTs JSON-RPC to `url` (the node's ".../v0"). `fetchImpl` for tests. */
export function httpTransport(url: string, opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): L1Transport {
  const f = opts.fetchImpl ?? fetch;
  return async (body) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 8_000);
    try {
      const r = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal, cache: "no-store" });
      const text = await r.text();
      if (!text) throw new L1RpcError(-32603, `HTTP ${r.status}`);
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The node's /health URL from its /v0 URL. */
export function healthUrl(rpcUrl: string): string {
  return rpcUrl.replace(/\/v0\/?$/, "") + "/health";
}

function unwrap(envelope: unknown): unknown {
  const e = obj(envelope, "response");
  if (e.error != null) {
    const err = obj(e.error, "error");
    throw new L1RpcError(typeof err.code === "number" ? err.code : -32603, typeof err.message === "string" ? err.message : "error", err.data);
  }
  if (!("result" in e)) throw new L1ParseError("response without result", envelope);
  return e.result;
}

/** One entry of a batch answer: the parsed result or the error. */
export type L1Settled<T> = { ok: true; value: T } | { ok: false; error: L1RpcError | L1ParseError };

// ---- the client ------------------------------------------------------------------------------------------------

export interface L1TxView {
  status: L1TxStatus;
  /** The body, from the including block; null unless included and the node holds it. */
  body: L1Body | null;
  /** The including block's header fields. */
  block: Pick<L1Block, "hash" | "height" | "timestamp" | "basePrice" | "gas" | "txHashes"> | null;
}

export class L1Client {
  private nextId = 1;
  private readonly transport: L1Transport;
  // (no parameter property: node's --experimental-strip-types cannot load one)
  constructor(transport: L1Transport) {
    this.transport = transport;
  }

  private request(method: string, params?: Record<string, unknown>): L1Request {
    return params ? { jsonrpc: "2.0", id: this.nextId++, method, params } : { jsonrpc: "2.0", id: this.nextId++, method };
  }

  private async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    return unwrap(await this.transport(this.request(method, params)));
  }

  network(): Promise<L1Network> { return this.call(SPQ.network).then(parseNetwork); }
  tip(): Promise<L1Tip> { return this.call(SPQ.tip).then(parseTip); }

  account(address: string, at?: string): Promise<L1Account> {
    return this.call(SPQ.account, at ? { address, at } : { address }).then(parseAccount);
  }

  txStatus(hash: string, at?: string): Promise<L1TxStatus> {
    return this.call(SPQ.status, at ? { hash, at } : { hash }).then(parseTxStatus);
  }

  block(id: L1BlockId, bodies = false): Promise<L1Block | null> {
    return this.call(SPQ.block, bodies ? { block_id: id, bodies: true } : { block_id: id }).then(parseBlock);
  }

  /** Several blocks in one batch (at most L1_MAX_BATCH), in the order asked. */
  async blocks(ids: L1BlockId[], bodies = false): Promise<L1Settled<L1Block | null>[]> {
    if (ids.length > L1_MAX_BATCH) throw new RangeError(`at most ${L1_MAX_BATCH} blocks per batch`);
    if (!ids.length) return [];
    const reqs = ids.map((id) => this.request(SPQ.block, bodies ? { block_id: id, bodies: true } : { block_id: id }));
    const answer = await this.transport(reqs);
    // A batch answer is an array in any order, matched by id; a node that refuses the batch answers one error.
    if (!Array.isArray(answer)) unwrap(answer);
    const byId = new Map<number, unknown>();
    for (const e of answer as unknown[]) {
      const id = (e as { id?: unknown })?.id;
      if (typeof id === "number") byId.set(id, e);
    }
    return reqs.map((r) => {
      try {
        const e = byId.get(r.id);
        if (e === undefined) throw new L1ParseError("batch answer missing an id", r.id);
        return { ok: true as const, value: parseBlock(unwrap(e)) };
      } catch (error) {
        return { ok: false as const, error: error as L1RpcError | L1ParseError };
      }
    });
  }

  /** Up to `count` blocks from `fromHeight` down, newest first, with bodies. */
  async recentBlocks(fromHeight: number, count: number): Promise<L1Block[]> {
    const n = Math.max(0, Math.min(count, L1_MAX_BATCH, fromHeight + 1));
    const ids = Array.from({ length: n }, (_, i) => fromHeight - i);
    const settled = await this.blocks(ids, true);
    return settled.flatMap((s) => (s.ok && s.value ? [s.value] : []));
  }

  /** A transaction by hash: where the node holds it, and its body from the block that includes it. The API has no
   *  read of a transaction's body by hash, so an included one is read from its block at its position; a pool
   *  transaction's body is not served. */
  async transaction(hash: string): Promise<L1TxView> {
    const status = await this.txStatus(hash);
    if (status.status !== "included" || !status.blockHash) return { status, body: null, block: null };
    const block = await this.block(status.blockHash, true);
    if (!block) return { status, body: null, block: null };
    const body = block.transactions?.[status.position ?? -1] ?? null;
    return {
      status,
      body: body && body.hash === hash ? body : null,
      block: { hash: block.hash, height: block.height, timestamp: block.timestamp, basePrice: block.basePrice, gas: block.gas, txHashes: block.txHashes },
    };
  }

  /** What a 32-byte value names: a block, a transaction the node holds, or else an account. */
  async find(value: string): Promise<{ kind: "block" | "tx" | "account"; value: string }> {
    const block = await this.block(value).catch(() => null);
    if (block) return { kind: "block", value: block.hash };
    const st = await this.txStatus(value).catch(() => null);
    if (st && st.status !== "unknown") return { kind: "tx", value };
    return { kind: "account", value };
  }
}

// ---- gas and fees (computed from the node's v0 placeholder constants, ledger_core/src/gas.rs) --------------------

/** ledger_core gas constants at the commit the notes record. Placeholders upstream: re-check on every API bump. */
export const L1_GAS = {
  signatureVerification: 50_000,
  balanceChange: 500,
  bodyByte: 16,
  recordCreate: 20_000,
  definitionByte: 64,
  /** sender 32 + nonce 8 + two prices 2 x 16 + two 4-byte length prefixes */
  minBodyBytes: 80,
  /** recipient 32 + amount 16 */
  transferBytes: 48,
  blockGasLimit: 30_000_000,
  maxRecipients: 16,
} as const;

/** The body's encoded length in bytes. */
export function bodyBytes(body: Pick<L1Body, "transfers" | "definition">): number {
  const def = body.definition ? (body.definition.length - 2) / 2 : 0;
  return L1_GAS.minBodyBytes + body.transfers.length * L1_GAS.transferBytes + def;
}

/** The least and most gas a transfer body can have: least where every recipient has a record, most where every
 *  distinct recipient is new (tx_min_gas / tx_max_gas). */
export function txGasBounds(body: Pick<L1Body, "transfers" | "definition">): { min: number; max: number } {
  const n = body.transfers.length;
  const def = body.definition ? (body.definition.length - 2) / 2 : 0;
  const min = L1_GAS.signatureVerification + (1 + n) * L1_GAS.balanceChange + bodyBytes(body) * L1_GAS.bodyByte + def * L1_GAS.definitionByte;
  const distinct = new Set(body.transfers.map((t) => t.recipient)).size;
  return { min, max: min + distinct * L1_GAS.recordCreate };
}

/** A block's header gas against its bodies: the gas left above every body's minimum is 20,000 per record created.
 *  `exactGas[i]` is body i's gas when the block pins it (one transaction, no records created, or all possible). */
export function blockGasBreakdown(block: Pick<L1Block, "gas" | "transactions">): {
  sumMin: number; sumMax: number; consistent: boolean; recordsCreated: number | null; exactGas: (number | null)[];
} | null {
  if (!block.transactions) return null;
  const bounds = block.transactions.map(txGasBounds);
  const sumMin = bounds.reduce((a, b) => a + b.min, 0);
  const sumMax = bounds.reduce((a, b) => a + b.max, 0);
  const extra = block.gas - sumMin;
  const consistent = block.gas >= sumMin && block.gas <= sumMax && extra % L1_GAS.recordCreate === 0;
  const recordsCreated = consistent ? extra / L1_GAS.recordCreate : null;
  const exactGas = bounds.map((b) => {
    if (!consistent) return null;
    if (bounds.length === 1) return block.gas;
    if (recordsCreated === 0) return b.min;
    if (block.gas === sumMax) return b.max;
    return b.min === b.max ? b.min : null;
  });
  return { sumMin, sumMax, consistent, recordsCreated, exactGas };
}

/** Per unit of gas: the priority fee the producer gets, min(priority, price - base); null when price < base. */
export function priorityFeePerGas(price: string, priority: string, basePrice: string): bigint | null {
  const p = BigInt(price), base = BigInt(basePrice), tip = BigInt(priority);
  if (p < base) return null;
  return tip < p - base ? tip : p - base;
}

/** What a transaction of `gas` pays in a block at `basePrice`: burned (gas x base) and to the producer. */
export function txFee(gas: number, price: string, priority: string, basePrice: string): { burned: bigint; toProducer: bigint; total: bigint } | null {
  const pf = priorityFeePerGas(price, priority, basePrice);
  if (pf == null) return null;
  const g = BigInt(gas), burned = g * BigInt(basePrice), toProducer = g * pf;
  return { burned, toProducer, total: burned + toProducer };
}

/** Base units burned by a block: its transactions' gas at its base price. */
export function blockBurned(block: Pick<L1Block, "gas" | "basePrice">): bigint {
  return BigInt(block.gas) * BigInt(block.basePrice);
}

/** Sum of a body's transfer amounts. */
export function bodyTotal(body: Pick<L1Body, "transfers">): bigint {
  return body.transfers.reduce((a, t) => a + BigInt(t.amount), 0n);
}

/** An address's movements in some blocks (no node keeps an index by account; this scans what it is given). */
export interface L1Movement { height: number; blockHash: string; timestamp: number; tx: string; direction: "out" | "in" | "self"; counterparty: string | null; amount: string; recipients: number }

export function movementsOf(address: string, blocks: L1Block[]): L1Movement[] {
  const out: L1Movement[] = [];
  for (const b of blocks) {
    for (const body of b.transactions ?? []) {
      const mine = body.transfers.filter((t) => t.recipient === address);
      if (body.sender === address) {
        const self = mine.length === body.transfers.length && mine.length > 0;
        out.push({ height: b.height, blockHash: b.hash, timestamp: b.timestamp, tx: body.hash, direction: self ? "self" : "out", counterparty: body.transfers.length === 1 ? body.transfers[0].recipient : null, amount: bodyTotal(body).toString(), recipients: body.transfers.length });
      } else if (mine.length) {
        out.push({ height: b.height, blockHash: b.hash, timestamp: b.timestamp, tx: body.hash, direction: "in", counterparty: body.sender, amount: mine.reduce((a, t) => a + BigInt(t.amount), 0n).toString(), recipients: body.transfers.length });
      }
    }
  }
  return out.sort((a, b) => b.height - a.height);
}
