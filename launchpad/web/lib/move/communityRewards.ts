/** CREATOR-REWARDS ROUTE on the UniPad Move launchpads (Sui `launchpad`, Aptos v3 `launchpad`).
 *
 * The platform admin can send a market's creator share of trade fees to another address, or to a
 * "community" epoch: an off-chain holders' snapshot committed on chain as a merkle root
 * (lib/move/communityMerkle.ts), which each snapshot holder claims with its proof. Routes:
 *   0 creator (receiver = the creator), 1 reassigned to `receiver`, 2 community (epoch = current).
 *
 * This file holds the pure transaction builders the page AND the ops script use, and the view
 * readers (Sui: a simulated moveCall, Aptos: /view). A package without these functions (Sui testnet
 * 0xd24b…/0xc579…, Aptos v2) is "feature not available": the readers return null, never an error
 * the page would print as a fact. Isomorphic, no Next imports.
 */
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import type { MoveConfig } from "../chains";
import {
  SHARED_MUTABILITY, SUI_CALLS, SUI_GENESIS, U64_MAX, explainSuiError, marketCoinType, suiClient, suiGraphql, suiId, tradePackage,
  type OwnedRef, type SharedRef, type SuiLaunchpadConfig,
} from "./suiLaunchpad";
import { aptosAddress, aptosView, explainAptosAbort, type AptosLaunchpadConfig } from "./aptosLaunchpad";
import { fromHex, moveAddr } from "./communityMerkle";

export const ROUTE_CREATOR = 0;
export const ROUTE_RECEIVER = 1;
export const ROUTE_COMMUNITY = 2;
export const MAX_SNAPSHOT_REF_BYTES = 256;

export interface RewardsRoute {
  mode: 0 | 1 | 2;
  /** creator (mode 0), the reassigned address (1), 0x0 (2). 0x + 64 hex. */
  receiver: string;
  /** The latest community epoch (0 = none yet); in mode 2 the one accruing now. */
  epoch: bigint;
}

export interface CommunityEpochView {
  epoch: bigint;
  root: string; // 0x + 64 hex
  totalWeight: bigint;
  accrued: bigint; // native base units credited to the epoch so far
  paid: bigint; // claimed so far
  snapshotRef: string;
}

/** Whether a chain's launchpad package has the creator-rewards route: on Sui only a fresh publish
 *  of the current source (latestPackageId === packageId, the mainnet config), on Aptos the v3 ABI. */
export function moveCommunityFeature(m: Pick<MoveConfig, "vm" | "packageId" | "latestPackageId" | "aptosAbi"> | undefined | null): boolean {
  if (!m) return false;
  if (m.vm === "sui") return !!m.packageId && !!m.latestPackageId && moveAddr(m.packageId) === moveAddr(m.latestPackageId);
  return m.vm === "aptos" && m.aptosAbi === "v3";
}

/** A view/simulation error that means "this package does not have the function". */
export function isMissingFunctionError(error: unknown): boolean {
  const text = typeof error === "string" ? error : `${(error as { message?: unknown })?.message ?? ""} ${safeJson(error)}`;
  return /FUNCTION_RESOLUTION_FAILURE|FUNCTION_NOT_FOUND|FunctionNotFound|LINKER_ERROR|LOOKUP_FAILED|MODULE_NOT_FOUND|function[^.]{0,80}(not found|does not exist|cannot be found)|(could not|unable to) (find|resolve)[^.]{0,40}function|no function named/i.test(text);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) ?? "";
  } catch {
    return "";
  }
}

const u64 = (v: unknown, what: string): bigint => {
  const s = String(v ?? "");
  if (!/^\d{1,20}$/.test(s) || BigInt(s) > U64_MAX) throw new Error(`The chain returned an unreadable ${what}.`);
  return BigInt(s);
};
const hex32 = (bytes: ArrayLike<number>): string => {
  if (bytes.length !== 32) throw new Error("The chain returned a root that is not 32 bytes.");
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
};
const mode = (v: unknown): 0 | 1 | 2 => {
  const n = Number(v);
  if (n !== 0 && n !== 1 && n !== 2) throw new Error("The chain returned an unknown rewards route.");
  return n;
};
function positive(v: bigint, what: string) {
  if (typeof v !== "bigint" || v <= 0n || v > U64_MAX) throw new Error(`${what} must be a positive u64.`);
}
function hash32(h: string, what: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(h ?? ""))) throw new Error(`${what} must be 32 bytes (0x + 64 hex).`);
  return fromHex(h);
}
function snapshotBytes(ref: string): Uint8Array {
  const b = new TextEncoder().encode(String(ref ?? ""));
  if (b.length > MAX_SNAPSHOT_REF_BYTES) throw new Error(`The snapshot reference is longer than ${MAX_SNAPSHOT_REF_BYTES} bytes.`);
  return b;
}
function nonZeroAddress(a: string, what: string): string {
  const id = suiId(a);
  if (!id || /^0x0+$/.test(id)) throw new Error(`${what} must be a non-zero address.`);
  return id;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Sui: transactions
// ─────────────────────────────────────────────────────────────────────────────────────────────

type SuiCallCfg = Pick<SuiLaunchpadConfig, "packageId" | "callPackageId">;

export interface SuiClaimCommunityParams {
  coinType: string;
  market: SharedRef;
  epoch: bigint;
  holder: string;
  weight: bigint;
  proof: string[]; // 0x + 64 hex each, leaf to root
  /** The account that signs (and pays gas); anyone may claim, the SUI always goes to `holder`. */
  sender?: string;
}

/** One `claim_community` call; the returned Transaction still needs gas (prepareSuiTx). */
export function suiClaimCommunityTx(cfg: SuiCallCfg, p: SuiClaimCommunityParams): Transaction {
  positive(p.epoch, "The epoch");
  positive(p.weight, "The weight");
  const holder = nonZeroAddress(p.holder, "The holder");
  if (!Array.isArray(p.proof) || p.proof.length > 64) throw new Error("The proof is malformed.");
  const proof = p.proof.map((x) => hash32(x, "A proof node"));
  const tx = new Transaction();
  if (p.sender) tx.setSender(nonZeroAddress(p.sender, "The sender"));
  const market = tx.sharedObjectRef({ ...p.market, mutable: SHARED_MUTABILITY.market });
  SUI_CALLS.claimCommunity(tx, tradePackage(cfg), normalizeType(p.coinType), market, p.epoch, holder, p.weight, proof);
  return tx;
}

export interface SuiAdminRouteBase {
  coinType: string;
  /** The launchpad's AdminCap: a full ref (offline build) or its id (resolved when built with a client). */
  adminCap: OwnedRef | string;
  market: SharedRef;
  sender?: string;
}

/** Admin: `set_creator_receiver(cap, market, receiver)`. The creator's own address restores mode 0. */
export function suiSetCreatorReceiverTx(cfg: SuiCallCfg, p: SuiAdminRouteBase & { receiver: string }): Transaction {
  const receiver = nonZeroAddress(p.receiver, "The receiver");
  const tx = new Transaction();
  if (p.sender) tx.setSender(nonZeroAddress(p.sender, "The sender"));
  SUI_CALLS.setCreatorReceiver(tx, tradePackage(cfg), normalizeType(p.coinType), capArg(tx, p.adminCap), tx.sharedObjectRef({ ...p.market, mutable: true }), receiver);
  return tx;
}

/** Admin: `set_community(cap, market, root, total_weight, snapshot_ref)` starts the next epoch. */
export function suiSetCommunityTx(cfg: SuiCallCfg, p: SuiAdminRouteBase & { root: string; totalWeight: bigint; snapshotRef: string }): Transaction {
  const root = hash32(p.root, "The root");
  positive(p.totalWeight, "The total weight");
  const ref = snapshotBytes(p.snapshotRef);
  const tx = new Transaction();
  if (p.sender) tx.setSender(nonZeroAddress(p.sender, "The sender"));
  SUI_CALLS.setCommunity(tx, tradePackage(cfg), normalizeType(p.coinType), capArg(tx, p.adminCap), tx.sharedObjectRef({ ...p.market, mutable: true }), root, p.totalWeight, ref);
  return tx;
}

function capArg(tx: Transaction, cap: OwnedRef | string) {
  if (typeof cap === "string") return tx.object(nonZeroAddress(cap, "The AdminCap id"));
  return tx.objectRef({ objectId: nonZeroAddress(cap.objectId, "The AdminCap id"), version: cap.version, digest: cap.digest });
}

function normalizeType(t: string): string {
  try {
    return normalizeStructTag(String(t ?? "").trim());
  } catch {
    throw new Error("That is not a Sui coin type.");
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Sui: views (simulated moveCalls)
// ─────────────────────────────────────────────────────────────────────────────────────────────

const VIEW_SENDER = "0x0000000000000000000000000000000000000000000000000000000000000000";

/** A market's shared ref and coin type from its object (one GraphQL read), checked to be an UniPad
 *  Market of this package. For callers that hold only the id (the proof route, the ops script). */
export async function suiMarketRef(cfg: SuiLaunchpadConfig, market: string, fetchImpl?: typeof fetch): Promise<{ market: SharedRef; coinType: string }> {
  const id = suiId(market);
  if (!id) throw new Error("That is not a Sui market id.");
  type O = { address?: string; owner?: { __typename?: string; initialSharedVersion?: string | number } | null; asMoveObject?: { contents?: { type?: { repr?: string } } } } | null;
  const data = await suiGraphql<{ chainIdentifier: string; market: O }>(cfg,
    "query($id:SuiAddress!){chainIdentifier market:object(address:$id){address owner{__typename ...on Shared{initialSharedVersion}} asMoveObject{contents{type{repr}}}}}", { id }, fetchImpl);
  const genesis = SUI_GENESIS[cfg.network];
  if (genesis && data.chainIdentifier !== genesis) throw new Error(`The Sui GraphQL endpoint is not Sui ${cfg.network}.`);
  const o = data.market;
  const coinType = o?.asMoveObject?.contents?.type?.repr ? marketCoinType(cfg, o.asMoveObject.contents.type.repr) : null;
  if (!o || !coinType || o.owner?.__typename !== "Shared") throw new Error("That object is not a market on this launchpad.");
  return { market: { objectId: id, initialSharedVersion: u64(o.owner.initialSharedVersion, "shared version").toString() }, coinType };
}

/** Runs one view; null = the package has no such function. A Move abort throws its sentence. */
async function suiViewCall(cfg: SuiLaunchpadConfig, build: (tx: Transaction, market: ReturnType<Transaction["sharedObjectRef"]>) => void, market: SharedRef, fetchImpl?: typeof fetch): Promise<Uint8Array[] | null> {
  const tx = new Transaction();
  tx.setSender(VIEW_SENDER);
  build(tx, tx.sharedObjectRef({ ...market, mutable: SHARED_MUTABILITY.marketInQuote }));
  let result;
  try {
    result = await suiClient(cfg, fetchImpl).core.simulateTransaction({ transaction: tx, include: { commandResults: true, effects: true }, checksEnabled: false });
  } catch (e) {
    if (isMissingFunctionError(e)) return null;
    throw e;
  }
  if (result.$kind !== "Transaction" || result.Transaction.effects?.status.success !== true) {
    const failed = result.FailedTransaction ?? result.Transaction;
    const error = failed?.effects?.status?.error ?? failed?.status?.error ?? "The view failed.";
    if (isMissingFunctionError(error)) return null;
    throw new Error(explainSuiError(error));
  }
  const [first] = result.commandResults ?? [];
  if (!first) throw new Error("The view returned nothing.");
  return first.returnValues.map((v) => {
    if (!v.bcs) throw new Error("The view returned no value.");
    return v.bcs;
  });
}

const vecU8 = bcs.vector(bcs.u8());

/** `rewards_route(market)`, or null when this package has no rewards route. */
export async function suiRewardsRoute(cfg: SuiLaunchpadConfig, market: SharedRef, coinType: string, fetchImpl?: typeof fetch): Promise<RewardsRoute | null> {
  const v = await suiViewCall(cfg, (tx, m) => SUI_CALLS.rewardsRoute(tx, tradePackage(cfg), normalizeType(coinType), m), market, fetchImpl);
  if (!v) return null;
  if (v.length !== 3) throw new Error("rewards_route returned an unexpected shape.");
  return { mode: mode(bcs.u8().parse(v[0])), receiver: normalizeSuiAddress(bcs.Address.parse(v[1])), epoch: BigInt(bcs.u64().parse(v[2])) };
}

/** `community_epoch(market, epoch)`, or null when the package has no community epochs. */
export async function suiCommunityEpoch(cfg: SuiLaunchpadConfig, market: SharedRef, coinType: string, epoch: bigint, fetchImpl?: typeof fetch): Promise<CommunityEpochView | null> {
  positive(epoch, "The epoch");
  const v = await suiViewCall(cfg, (tx, m) => SUI_CALLS.communityEpoch(tx, tradePackage(cfg), normalizeType(coinType), m, epoch), market, fetchImpl);
  if (!v) return null;
  if (v.length !== 5) throw new Error("community_epoch returned an unexpected shape.");
  return {
    epoch, root: hex32(vecU8.parse(v[0])), totalWeight: BigInt(bcs.u64().parse(v[1])), accrued: BigInt(bcs.u64().parse(v[2])),
    paid: BigInt(bcs.u64().parse(v[3])), snapshotRef: new TextDecoder().decode(Uint8Array.from(vecU8.parse(v[4]))),
  };
}

/** `community_claimed(market, epoch, holder)`. */
export async function suiCommunityClaimed(cfg: SuiLaunchpadConfig, market: SharedRef, coinType: string, epoch: bigint, holder: string, fetchImpl?: typeof fetch): Promise<bigint | null> {
  const who = nonZeroAddress(holder, "The holder");
  const v = await suiViewCall(cfg, (tx, m) => SUI_CALLS.communityClaimed(tx, tradePackage(cfg), normalizeType(coinType), m, epoch, who), market, fetchImpl);
  return v ? BigInt(bcs.u64().parse(v[0])) : null;
}

/** `community_claimable(market, epoch, holder, weight)`: what a claim would pay now (proof unchecked). */
export async function suiCommunityClaimable(cfg: SuiLaunchpadConfig, market: SharedRef, coinType: string, epoch: bigint, holder: string, weight: bigint, fetchImpl?: typeof fetch): Promise<bigint | null> {
  const who = nonZeroAddress(holder, "The holder");
  positive(weight, "The weight");
  const v = await suiViewCall(cfg, (tx, m) => SUI_CALLS.communityClaimable(tx, tradePackage(cfg), normalizeType(coinType), m, epoch, who, weight), market, fetchImpl);
  return v ? BigInt(bcs.u64().parse(v[0])) : null;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Aptos: views (payload builders live in aptosCalls: claimCommunity, setCommunity, setCreatorReceiver)
// ─────────────────────────────────────────────────────────────────────────────────────────────

async function aptosViewOrNull(cfg: AptosLaunchpadConfig, name: string, args: unknown[], fetchImpl?: typeof fetch): Promise<unknown[] | null> {
  if (cfg.abi !== "v3") return null;
  try {
    return await aptosView(cfg, name, args, fetchImpl);
  } catch (e) {
    if (isMissingFunctionError(e)) return null;
    throw new Error(explainAptosAbort(e));
  }
}

const aptosHex32 = (v: unknown): string => {
  const s = String(v ?? "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(s)) throw new Error("The chain returned a root that is not 32 bytes.");
  return s.toLowerCase();
};

/** `rewards_route(token)`, or null when this module has no rewards route (v2). */
export async function aptosRewardsRoute(cfg: AptosLaunchpadConfig, token: string, fetchImpl?: typeof fetch): Promise<RewardsRoute | null> {
  const v = await aptosViewOrNull(cfg, "rewards_route", [aptosAddress(token)], fetchImpl);
  if (!v) return null;
  if (v.length !== 3) throw new Error("rewards_route returned an unexpected shape.");
  return { mode: mode(v[0]), receiver: aptosAddress(String(v[1])), epoch: u64(v[2], "epoch") };
}

/** `community_epoch(token, epoch)`. */
export async function aptosCommunityEpoch(cfg: AptosLaunchpadConfig, token: string, epoch: bigint, fetchImpl?: typeof fetch): Promise<CommunityEpochView | null> {
  positive(epoch, "The epoch");
  const v = await aptosViewOrNull(cfg, "community_epoch", [aptosAddress(token), epoch.toString()], fetchImpl);
  if (!v) return null;
  if (v.length !== 5) throw new Error("community_epoch returned an unexpected shape.");
  return { epoch, root: aptosHex32(v[0]), totalWeight: u64(v[1], "total weight"), accrued: u64(v[2], "accrued"), paid: u64(v[3], "paid"), snapshotRef: String(v[4] ?? "") };
}

export async function aptosCommunityClaimed(cfg: AptosLaunchpadConfig, token: string, epoch: bigint, holder: string, fetchImpl?: typeof fetch): Promise<bigint | null> {
  const v = await aptosViewOrNull(cfg, "community_claimed", [aptosAddress(token), epoch.toString(), aptosAddress(holder)], fetchImpl);
  return v ? u64(v[0], "claimed amount") : null;
}

export async function aptosCommunityClaimable(cfg: AptosLaunchpadConfig, token: string, epoch: bigint, holder: string, weight: bigint, fetchImpl?: typeof fetch): Promise<bigint | null> {
  positive(weight, "The weight");
  const v = await aptosViewOrNull(cfg, "community_claimable", [aptosAddress(token), epoch.toString(), aptosAddress(holder), weight.toString()], fetchImpl);
  return v ? u64(v[0], "claimable amount") : null;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Events
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Event names the contracts emit (RewardsRouteChanged on every route change, CommunityClaimed per claim). */
export const COMMUNITY_EVENTS = { routeChanged: "RewardsRouteChanged", claimed: "CommunityClaimed" } as const;
