// ScVal encoding for the pad's arguments and decoding of what it returns and emits.
// stellar-sdk 17 decodes XDR into PLAIN OBJECTS (ContractEvent.contractId.value, .body.v0.topics);
// scValToNative works on both those and the classic objects, so every decoder goes through it.
import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

// ── arguments ─────────────────────────────────────────────────────────────────────────────────
export const scAddr = (s: string) => new Address(s).toScVal();
export const scI128 = (v: bigint | number | string) => nativeToScVal(BigInt(v), { type: "i128" });
export const scU32 = (v: number | bigint) => nativeToScVal(Number(v), { type: "u32" });
export const scU64 = (v: number | bigint) => nativeToScVal(BigInt(v), { type: "u64" });
export const scStr = (s: string) => nativeToScVal(String(s), { type: "string" });
export const scBytes = (b: Uint8Array) => xdr.ScVal.scvBytes(b as never);
export const scAddrVec = (xs: string[]) => xdr.ScVal.scvVec(xs.map(scAddr));

export function isAccountId(s: string | null | undefined): boolean {
  return typeof s === "string" && StrKey.isValidEd25519PublicKey(s);
}
export function isContractId(s: string | null | undefined): boolean {
  return typeof s === "string" && StrKey.isValidContract(s);
}

// ── values ────────────────────────────────────────────────────────────────────────────────────
const big = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(String(v ?? 0)));
const num = (v: unknown): number => Number(v ?? 0);
const str = (v: unknown): string => (v == null ? "" : String(v));

/** base64 ScVal -> native JS (bigint for 64/128-bit ints, strkey strings for addresses). */
export function nativeFromB64(b64: string): unknown {
  return scValToNative(xdr.ScVal.fromXDR(b64, "base64"));
}

/** Fee terms, from either pad generation. On-chain-fee pads (2026-10-16+) store `platform_fee_bps`
 *  + `creator_fee_bps` and their tokens levy the platform rate on every Soroswap trade (any app);
 *  earlier pads store `fee_bps` + `creator_share_bps` and charge nothing after graduation. */
export interface StlFeeTerms {
  /** Total curve fee (platform + creator). */
  feeBps: bigint;
  /** The creator's share of the curve fee, in bps of the fee (derived on new pads). */
  creatorShareBps: bigint;
  platformFeeBps: bigint;
  creatorFeeBps: bigint;
  /** The token's levy on every Soroswap trade after graduation (0 on earlier pads). */
  poolLevyBps: bigint;
  onchainFee: boolean;
}
export function decodeFeeTerms(o: Record<string, unknown>): StlFeeTerms {
  if (o.platform_fee_bps !== undefined && o.platform_fee_bps !== null) {
    const platformFeeBps = big(o.platform_fee_bps);
    const creatorFeeBps = big(o.creator_fee_bps);
    const feeBps = o.fee_bps !== undefined && o.fee_bps !== null ? big(o.fee_bps) : platformFeeBps + creatorFeeBps;
    return { feeBps, creatorShareBps: feeBps > 0n ? (creatorFeeBps * 10_000n) / feeBps : 0n, platformFeeBps, creatorFeeBps, poolLevyBps: platformFeeBps, onchainFee: true };
  }
  const feeBps = big(o.fee_bps);
  const creatorShareBps = big(o.creator_share_bps);
  const creatorFeeBps = (feeBps * creatorShareBps) / 10_000n;
  return { feeBps, creatorShareBps, platformFeeBps: feeBps - creatorFeeBps, creatorFeeBps, poolLevyBps: 0n, onchainFee: false };
}

export interface StlMarket extends StlFeeTerms {
  id: number; token: string; creator: string; treasury: string;
  graduationFee: bigint; virtualXlm: bigint;
  vN: bigint; vT: bigint; realXlm: bigint; realTokens: bigint; graduated: boolean;
  pair: string; lp: bigint; poolXlm: bigint; poolTokens: bigint; burned: bigint;
  creatorFees: bigint; treasuryFees: bigint; creatorUnclaimed: bigint; treasuryUnclaimed: bigint;
  trades: number; volumeXlm: bigint; createdAt: number; graduatedAt: number;
  /** The platform's supply cut stamped at launch (0 on earlier pads) and this market's curve
   *  constants after it (the base constants on earlier pads). */
  supplyCutBps: bigint; supplyCut: bigint; supplyCutTo: string | null;
  /** The pad holds the cut until graduation; true once released to the platform (or nothing held). */
  supplyCutReleased: boolean;
  virtualToken: bigint; curveSupply: bigint; poolSupply: bigint;
}
export interface StlMeta { name: string; symbol: string; icon: string; description: string; website: string }
export interface StlMarketView { market: StlMarket; meta: StlMeta }
export interface StlConfig extends StlFeeTerms {
  admin: string; pendingAdmin: string | null; treasury: string;
  createFee: bigint; graduationFee: bigint; defaultVirtualXlm: bigint; paused: boolean;
  /** Pads from 2026-10-17: every trading call takes the app fee as its LAST argument (<= 1%) and
   *  pays it in the same transaction; earlier pads take no such argument (false). */
  atomicAppFee: boolean;
  /** The platform's share of every creator-fee payout, all markets (0 on earlier pads; cap 50%). */
  platformShareBps: bigint;
  /** The app fee the pad publishes (owner setter, cap 1%) and its recipient; null on earlier pads. */
  appFeeBps: bigint | null;
  appFeeRecipient: string | null;
  /** The platform's cut of each NEW launch's total supply, to the treasury in the launch call
   *  (cap 1%, lower-only); 0 on earlier pads. */
  supplyCutBps: bigint;
}
export interface StlImmutables { tokenWasm: string; xlm: string; factory: string; minVirtualXlm: bigint }

type Obj = Record<string, unknown>;

export function decodeMarket(n: unknown): StlMarket {
  const m = n as Obj;
  return {
    id: num(m.id), token: str(m.token), creator: str(m.creator), treasury: str(m.treasury),
    ...decodeFeeTerms(m), graduationFee: big(m.graduation_fee), virtualXlm: big(m.virtual_xlm),
    vN: big(m.v_n), vT: big(m.v_t), realXlm: big(m.real_xlm), realTokens: big(m.real_tokens), graduated: m.graduated === true,
    pair: str(m.pair), lp: big(m.lp), poolXlm: big(m.pool_xlm), poolTokens: big(m.pool_tokens), burned: big(m.burned),
    creatorFees: big(m.creator_fees), treasuryFees: big(m.treasury_fees), creatorUnclaimed: big(m.creator_unclaimed), treasuryUnclaimed: big(m.treasury_unclaimed),
    trades: num(m.trades), volumeXlm: big(m.volume_xlm), createdAt: num(m.created_at), graduatedAt: num(m.graduated_at),
    supplyCutBps: m.supply_cut_bps == null ? 0n : big(m.supply_cut_bps), supplyCut: m.supply_cut == null ? 0n : big(m.supply_cut),
    supplyCutTo: m.supply_cut_to == null ? null : str(m.supply_cut_to),
    supplyCutReleased: m.supply_cut_released == null ? true : m.supply_cut_released === true,
    virtualToken: m.virtual_token == null ? BASE_VIRTUAL_TOKEN : big(m.virtual_token),
    curveSupply: m.curve_supply == null ? BASE_CURVE_SUPPLY : big(m.curve_supply),
    poolSupply: m.pool_supply == null ? BASE_POOL_SUPPLY : big(m.pool_supply),
  };
}
// The uncut constants (lib/stellar/curve.ts), repeated here so the codec stays dependency-light.
const BASE_VIRTUAL_TOKEN = 1_073_000_000n * 10_000_000n;
const BASE_CURVE_SUPPLY = 793_100_000n * 10_000_000n;
const BASE_POOL_SUPPLY = 206_900_000n * 10_000_000n;
export function decodeMeta(n: unknown): StlMeta {
  const m = (n ?? {}) as Obj;
  return { name: str(m.name), symbol: str(m.symbol), icon: str(m.icon), description: str(m.description), website: str(m.website) };
}
export function decodeMarketView(n: unknown): StlMarketView {
  const v = n as Obj;
  return { market: decodeMarket(v.market), meta: decodeMeta(v.meta) };
}
export function decodeConfig(n: unknown): StlConfig {
  const c = n as Obj;
  return {
    admin: str(c.admin), pendingAdmin: c.pending_admin == null ? null : str(c.pending_admin), treasury: str(c.treasury),
    ...decodeFeeTerms(c), createFee: big(c.create_fee), graduationFee: big(c.graduation_fee),
    defaultVirtualXlm: big(c.default_virtual_xlm), paused: c.paused === true,
    atomicAppFee: c.app_fee_bps !== undefined && c.app_fee_bps !== null,
    platformShareBps: c.platform_share_bps == null ? 0n : big(c.platform_share_bps),
    appFeeBps: c.app_fee_bps == null ? null : big(c.app_fee_bps),
    appFeeRecipient: c.app_fee_recipient == null ? null : str(c.app_fee_recipient),
    supplyCutBps: c.supply_cut_bps == null ? 0n : big(c.supply_cut_bps),
  };
}
export function decodeImmutables(n: unknown): StlImmutables {
  const c = n as Obj;
  const w = c.token_wasm;
  const hex = w instanceof Uint8Array ? [...w].map((b) => b.toString(16).padStart(2, "0")).join("") : str(w);
  return { tokenWasm: hex, xlm: str(c.xlm), factory: str(c.factory), minVirtualXlm: big(c.min_virtual_xlm) };
}

/** JSON-safe copy (bigint -> decimal string) for API answers. */
export function jsonSafe<T>(v: T): unknown {
  return JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
}

// ── events ────────────────────────────────────────────────────────────────────────────────────
export type PadEvent =
  | { kind: "launched"; token: string; id: number; creator: string; name: string; symbol: string; icon: string; virtualXlm: bigint; feeBps: bigint; creatorShareBps: bigint; treasury: string; graduationFee: bigint; createFee: bigint; pair: string; ts: number }
  | { kind: "trade"; token: string; trader: string; id: number; isBuy: boolean; xlm: bigint; tokens: bigint; fee: bigint; vN: bigint; vT: bigint; realXlm: bigint; realTokens: bigint; graduated: boolean; ts: number }
  | { kind: "graduated"; token: string; id: number; pair: string; poolXlm: bigint; poolTokens: bigint; lp: bigint; burned: bigint; graduationFee: bigint; ts: number }
  | { kind: "fees_claimed"; token: string; creatorPaid: bigint; treasuryPaid: bigint }
  | { kind: "bundled"; token: string; payer: string; legs: number; xlmSpent: bigint; tokens: bigint }
  | { kind: "config_updated" }
  /** On-chain-fee pads: a `sell_pool` (tokens = sold into the pool + levy to the platform). */
  | { kind: "pool_sold"; token: string; seller: string; tokens: bigint; sold: bigint; levy: bigint; xlmOut: bigint }
  /** Atomic-app-fee pads: a `buy_pool` (xlmIn = appFee + toPool; the buyer received `received`). */
  | { kind: "pool_bought"; token: string; buyer: string; xlmIn: bigint; appFee: bigint; toPool: bigint; tokensOut: bigint; received: bigint }
  /** Atomic-app-fee pads: one call's app fee, paid to `recipient` (or escrowed if it refused). */
  | { kind: "app_fee_taken"; token: string; payer: string; bps: number; amount: bigint; recipient: string; escrowed: boolean };

export type TokenEvent =
  | { kind: "transfer"; from: string; to: string; amount: bigint }
  | { kind: "mint"; to: string; amount: bigint }
  | { kind: "burn"; from: string; amount: bigint };

/** A pad event from its (native) topics and data; null for anything else. */
export function decodePadEvent(topics: unknown[], data: unknown): PadEvent | null {
  const d = (data ?? {}) as Obj;
  switch (topics[0]) {
    case "launched":
      return {
        kind: "launched", token: str(topics[1]), id: num(d.id), creator: str(d.creator), name: str(d.name), symbol: str(d.symbol), icon: str(d.icon),
        virtualXlm: big(d.virtual_xlm), feeBps: decodeFeeTerms(d).feeBps, creatorShareBps: decodeFeeTerms(d).creatorShareBps, treasury: str(d.treasury),
        graduationFee: big(d.graduation_fee), createFee: big(d.create_fee), pair: str(d.pair), ts: num(d.ts),
      };
    case "trade":
      return {
        kind: "trade", token: str(topics[1]), trader: str(topics[2]), id: num(d.id), isBuy: d.is_buy === true, xlm: big(d.xlm), tokens: big(d.tokens),
        fee: big(d.fee), vN: big(d.v_n), vT: big(d.v_t), realXlm: big(d.real_xlm), realTokens: big(d.real_tokens), graduated: d.graduated === true, ts: num(d.ts),
      };
    case "graduated":
      return {
        kind: "graduated", token: str(topics[1]), id: num(d.id), pair: str(d.pair), poolXlm: big(d.pool_xlm), poolTokens: big(d.pool_tokens),
        lp: big(d.lp), burned: big(d.burned), graduationFee: big(d.graduation_fee), ts: num(d.ts),
      };
    case "fees_claimed":
      return { kind: "fees_claimed", token: str(topics[1]), creatorPaid: big(d.creator_paid), treasuryPaid: big(d.treasury_paid) };
    case "bundled":
      return { kind: "bundled", token: str(topics[1]), payer: str(topics[2]), legs: num(d.legs), xlmSpent: big(d.xlm_spent), tokens: big(d.tokens) };
    case "config_updated":
      return { kind: "config_updated" };
    case "pool_sold":
      return { kind: "pool_sold", token: str(topics[1]), seller: str(topics[2]), tokens: big(d.tokens), sold: big(d.sold), levy: big(d.levy), xlmOut: big(d.xlm_out) };
    case "pool_bought":
      return {
        kind: "pool_bought", token: str(topics[1]), buyer: str(topics[2]), xlmIn: big(d.xlm_in), appFee: big(d.app_fee), toPool: big(d.to_pool),
        tokensOut: big(d.tokens_out), received: big(d.received),
      };
    case "app_fee_taken":
      return { kind: "app_fee_taken", token: str(topics[1]), payer: str(topics[2]), bps: num(d.bps), amount: big(d.amount), recipient: str(d.recipient), escrowed: d.escrowed === true };
    default:
      return null;
  }
}

/** SEP-41 amounts arrive as a bare i128 or as a map {amount, to_muxed_id?} (CAP-67). */
function amountOf(data: unknown): bigint | null {
  if (typeof data === "bigint" || typeof data === "number" || (typeof data === "string" && /^-?\d+$/.test(data))) return BigInt(data);
  if (data && typeof data === "object" && "amount" in (data as Obj)) return big((data as Obj).amount);
  return null;
}

export function decodeTokenEvent(topics: unknown[], data: unknown): TokenEvent | null {
  const amount = amountOf(data);
  if (amount === null) return null;
  switch (topics[0]) {
    case "transfer":
      return topics.length >= 3 ? { kind: "transfer", from: str(topics[1]), to: str(topics[2]), amount } : null;
    case "mint":
      // SEP-41 mint: [mint, to] (older SAC shape [mint, admin, to] puts the recipient last).
      return topics.length >= 2 ? { kind: "mint", to: str(topics[topics.length - 1]), amount } : null;
    case "burn":
      return topics.length >= 2 ? { kind: "burn", from: str(topics[1]), amount } : null;
    default:
      return null;
  }
}

/** A getEvents row, decoded. `ok` = emitted by a call that succeeded. */
export interface DecodedRawEvent { id: string; ledger: number; ts: number; tx: string; contract: string; topics: unknown[]; data: unknown; ok: boolean }

export function decodeRawEvent(e: { id: string; ledger: number; ledgerClosedAt?: string; txHash?: string; contractId: string; topic: string[]; value: string; inSuccessfulContractCall?: boolean }): DecodedRawEvent {
  const ts = e.ledgerClosedAt ? Math.floor(Date.parse(e.ledgerClosedAt) / 1000) : 0;
  return {
    id: e.id, ledger: e.ledger, ts: Number.isFinite(ts) ? ts : 0, tx: e.txHash ?? "", contract: e.contractId,
    topics: e.topic.map(nativeFromB64), data: nativeFromB64(e.value), ok: e.inSuccessfulContractCall !== false,
  };
}

/** A ContractEvent from getTransaction's contractEventsXdr (base64), plain-object or classic. */
export function decodeContractEventXdr(b64: string): { contract: string | null; topics: unknown[]; data: unknown } {
  const ev = xdr.ContractEvent.fromXDR(b64, "base64") as unknown as Obj;
  const call = (v: unknown) => (typeof v === "function" ? (v as () => unknown).call(ev) : v);
  const bodyRaw = call(ev.body) as Obj;
  const body = (typeof bodyRaw.v0 === "function" ? (bodyRaw.v0 as () => Obj)() : bodyRaw.v0) as Obj;
  const topics = (typeof body.topics === "function" ? (body.topics as () => unknown[])() : body.topics) as unknown[];
  const data = typeof body.data === "function" ? (body.data as () => unknown)() : body.data;
  const cid = call(ev.contractId) as { value?: Uint8Array } | Uint8Array | null;
  const bytes = cid instanceof Uint8Array ? cid : cid?.value ?? null;
  return {
    contract: bytes ? StrKey.encodeContract(toBuf(bytes)) : null,
    topics: topics.map((t) => scValToNative(t as xdr.ScVal)),
    data: scValToNative(data as xdr.ScVal),
  };
}

/** The Soroban return value of a confirmed transaction, from its result meta (v3 or v4). */
export function returnValueFromMeta(metaB64: string): unknown {
  const meta = xdr.TransactionMeta.fromXDR(metaB64, "base64") as unknown as Obj;
  const pick = (o: Obj, k: string) => (typeof o[k] === "function" ? (o[k] as () => unknown)() : o[k]);
  const inner = (pick(meta, "v4") ?? pick(meta, "v3")) as Obj | undefined;
  if (!inner) return undefined;
  const sm = pick(inner, "sorobanMeta") as Obj | undefined;
  const rv = sm ? pick(sm, "returnValue") : undefined;
  return rv === undefined || rv === null ? undefined : scValToNative(rv as xdr.ScVal);
}

function toBuf(b: Uint8Array) {
  // StrKey wants a Buffer-like; the SDK ships a Buffer polyfill where needed.
  const B = (globalThis as { Buffer?: { from(x: Uint8Array): Uint8Array } }).Buffer;
  return (B ? B.from(b) : b) as never;
}

// ── ledger keys ───────────────────────────────────────────────────────────────────────────────
/** The launch token's persistent balance key: DataKey::Balance(Address) = Vec[Symbol, Address]. */
export function tokenBalanceKey(token: string, holder: string): string {
  const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), scAddr(holder)]);
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(token).toScAddress(), key, durability: xdr.ContractDataDurability.persistent,
  })).toXDR("base64");
}

export function accountKey(account: string): string {
  return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() })).toXDR("base64");
}

export type LedgerValue =
  | { type: "contractData"; contract: string; key: unknown; value: unknown }
  | { type: "account"; account: string; balance: bigint; seq: bigint; subEntries: number; sponsoring: number; sponsored: number; buyingLiabilities: bigint; sellingLiabilities: bigint }
  | { type: "other" };

export function decodeLedgerEntry(b64: string): LedgerValue {
  const d = xdr.LedgerEntryData.fromXDR(b64, "base64") as unknown as Obj;
  const get = (o: Obj | undefined, k: string): unknown => (o ? (typeof o[k] === "function" ? (o[k] as () => unknown)() : o[k]) : undefined);
  const cd = get(d, "contractData") as Obj | undefined;
  if (cd) {
    const c = get(cd, "contract");
    return { type: "contractData", contract: scAddressToString(c), key: scValToNative(get(cd, "key") as xdr.ScVal), value: scValToNative(get(cd, "val") as xdr.ScVal) };
  }
  const a = get(d, "account") as Obj | undefined;
  if (a) {
    const v1 = (get(get(a, "ext") as Obj, "v1") ?? null) as Obj | null;
    const liab = v1 ? (get(v1, "liabilities") as Obj) : undefined;
    const v2 = v1 ? ((get(get(v1, "ext") as Obj, "v2") ?? null) as Obj | null) : null;
    return {
      type: "account",
      account: accountIdToString(get(a, "accountId")),
      balance: big(get(a, "balance")),
      seq: big(get(a, "seqNum")),
      subEntries: num(get(a, "numSubEntries")),
      sponsoring: v2 ? num(get(v2, "numSponsoring")) : 0,
      sponsored: v2 ? num(get(v2, "numSponsored")) : 0,
      buyingLiabilities: liab ? big(get(liab, "buying")) : 0n,
      sellingLiabilities: liab ? big(get(liab, "selling")) : 0n,
    };
  }
  return { type: "other" };
}

function scAddressToString(v: unknown): string {
  try { return Address.fromScAddress(v as xdr.ScAddress).toString(); } catch { return String(v ?? ""); }
}
function accountIdToString(v: unknown): string {
  if (typeof v === "string") return v;
  const o = v as Obj | null;
  const k = o ? (typeof o.ed25519 === "function" ? (o.ed25519 as () => unknown)() : o.ed25519) : undefined;
  const raw = k instanceof Uint8Array ? k : (k as { value?: Uint8Array } | undefined)?.value;
  return raw ? StrKey.encodeEd25519PublicKey(toBuf(raw)) : String(v ?? "");
}

/** XLM an account can spend: balance - minimum reserve - selling liabilities (0.5 XLM base reserve). */
export function spendableXlm(a: Extract<LedgerValue, { type: "account" }>, baseReserve = 5_000_000n): bigint {
  const entries = 2n + BigInt(a.subEntries) + BigInt(a.sponsoring) - BigInt(a.sponsored);
  const min = (entries > 0n ? entries : 0n) * baseReserve;
  const s = a.balance - min - a.sellingLiabilities;
  return s > 0n ? s : 0n;
}
