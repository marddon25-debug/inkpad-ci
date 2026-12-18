/**
 * PLATFORM OWNER ADMIN (2026-10-16): the pure logic behind /dev/admin.
 *
 * The page lets the platform owner act on a launch whose creator walks away or tries to rug:
 * reassign the creator's FEE STREAMS (LP-fee share, creator tax), hand both to the token's
 * community (holder snapshot + merkle proofs + `setCommunity`), and lower the platform fee.
 * It never moves liquidity, because on pad v3.2 there is no liquidity to move: see
 * LP_STATEMENT. Everything here is isomorphic and side-effect free (unit-tested in
 * scripts/admin-gating.test.mjs); the reads and writes live in components/admin/* and
 * lib/server/adminCommunity.ts.
 */
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { buildCommunityTree, verifyCommunityProof, RECEIVER_MODES, type CommunityHolder, type CommunityProofFile } from "../communityRewards";

/** Said plainly on the page: there is no "LP ownership" to transfer on pad v3.2. */
export const LP_STATEMENT =
  "On pad v3.2 the liquidity is locked forever: burned on v2-levy chains, or owned by the PadV4Venue with no exit on Uniswap-v4 chains. " +
  "Nobody, the platform included, can move or withdraw it, so there is no LP ownership to transfer. " +
  "What the platform can move are the creator's fee streams (the LP-fee share and the creator tax) and the community mode.";

// ── which chain families the page serves ──────────────────────────────────────────────────

/** live = actions on this page; ops = deployed with the powers, but driven by the ops tool;
 *  off = not deployed (or the deployed code has no admin powers). */
export type GateStatus = "live" | "ops" | "off";
export type FamilyKey = "evm" | "starknet" | "sui" | "aptos" | "near" | "stellar" | "tron";
export interface NetworkGate { key: string; label: string; status: GateStatus; reason: string }
export interface FamilyGate { key: FamilyKey; label: string; status: GateStatus; reason: string; ops?: string; networks: NetworkGate[] }

/** The ops tools that already exist per family (the page never rebuilds them). */
export const OPS_TOOLS: Record<FamilyKey, string> = {
  evm: "contracts/ops/pad-v3.1-2026-10-09/community-snapshot.mjs",
  starknet: "components/starknet/Takeover.tsx (embedded on this page)",
  sui: "contracts/ops/move-mainnet-2026-10-12/community.ts",
  aptos: "contracts/ops/move-mainnet-2026-10-12/community.ts",
  near: "web/scripts/near-community-snapshot.mjs",
  stellar: "contracts/stellar/pad_launch/scripts/community-snapshot.mjs",
  tron: "contracts/tron/script/community-snapshot.mjs",
};

export interface GateInput {
  /** EVM chains this build serves, with whether their v3 pad stack is configured. */
  evm: { key: string; label: string; v3: boolean }[];
  /** Live STARKPad networks. */
  starknet: number;
  /** Move chains in CHAINS, with whether their package has the creator-rewards route. */
  move: { key: string; label: string; vm: "sui" | "aptos"; mainnet: boolean; feature: boolean }[];
  near: { key: string; label: string; live: boolean; mainnet: boolean }[];
  stellar: { key: string; label: string; live: boolean; mainnet: boolean }[];
  tron: { key: string; label: string; live: boolean; mainnet: boolean }[];
}

const roll = (nets: NetworkGate[]): GateStatus => (nets.some((n) => n.status === "live") ? "live" : nets.some((n) => n.status === "ops") ? "ops" : "off");

/** Per family: whether this page acts there, and why not when it does not. */
export function adminFamilies(g: GateInput): FamilyGate[] {
  const evmNets: NetworkGate[] = g.evm.map((c) => ({
    key: c.key, label: c.label,
    status: c.v3 ? "live" : "off",
    reason: c.v3 ? "Opens per token once its pad answers v3lpOff() (pad v3.2)." : "No v3 pad configured on this chain.",
  }));
  const evm: FamilyGate = {
    key: "evm", label: "EVM", status: roll(evmNets), networks: evmNets, ops: OPS_TOOLS.evm,
    reason: evmNets.some((n) => n.status === "live")
      ? "Pad v3.2 launches only: the page reads the token's pad on chain and refuses older pads (they predate the receiver powers or the per-launch platform fee)."
      : "No EVM chain in this build has a v3 pad.",
  };
  const starknet: FamilyGate = {
    key: "starknet", label: "Starknet", status: g.starknet > 0 ? "live" : "off", networks: [], ops: OPS_TOOLS.starknet,
    reason: g.starknet > 0
      ? "STARKPad's own takeover tool (locker v5 and the fee locker). Community mode streams to holders, so there is no snapshot or proof step."
      : "STARKPad is not live in this build.",
  };
  const moveFamily = (vm: "sui" | "aptos", label: string): FamilyGate => {
    const nets: NetworkGate[] = g.move.filter((m) => m.vm === vm).map((m) => ({
      key: m.key, label: m.label,
      status: m.feature ? "ops" : "off",
      reason: m.feature
        ? "Deployed with the rewards route; this page does not sign Move transactions yet, use the ops tool."
        : `${m.mainnet ? "Mainnet" : "This testnet"} package has no rewards route (set_creator_receiver / set_community / lower_platform_fee).`,
    }));
    const mainnet = g.move.some((m) => m.vm === vm && m.mainnet);
    if (!mainnet) nets.push({ key: `${vm}-mainnet`, label: `${label} mainnet`, status: "off", reason: "Not deployed (lib/generated/move-mainnet.json is empty)." });
    return { key: vm, label, status: roll(nets), networks: nets, ops: OPS_TOOLS[vm], reason: summary(nets, label) };
  };
  const simple = (key: "near" | "stellar" | "tron", label: string, list: GateInput["near"]): FamilyGate => {
    const nets: NetworkGate[] = list.map((c) => ({
      key: c.key, label: c.label,
      status: c.live ? "ops" : "off",
      reason: c.live
        ? `${c.mainnet ? "Mainnet" : "Testnet"} pad is live; this page does not sign ${label} transactions yet, use the ops tool.`
        : `${c.mainnet ? "Mainnet" : "Testnet"} pad is not deployed.`,
    }));
    return { key, label, status: roll(nets), networks: nets, ops: OPS_TOOLS[key], reason: summary(nets, label) };
  };
  return [
    evm,
    starknet,
    moveFamily("sui", "Sui"),
    moveFamily("aptos", "Aptos"),
    simple("near", "NEAR", g.near),
    simple("stellar", "Stellar", g.stellar),
    simple("tron", "Tron", g.tron),
  ];
}

function summary(nets: NetworkGate[], label: string): string {
  const s = roll(nets);
  if (s === "live") return `${label}: live on this page.`;
  if (s === "ops") return `${label}: gated off on this page (testnet only, no mainnet pad); the ops tool drives the admin powers there.`;
  return `${label}: gated off, no pad with the admin powers is deployed.`;
}

// ── EVM roles and inputs ──────────────────────────────────────────────────────────────────

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Which owner actions the connected wallet may take on one token. Receiver powers belong to
 *  the token's TimelockLocker owner; lowering the platform fee to its pad's admin. */
export function evmRoles(account: string | undefined | null, lockerOwner: string | null, padAdmin: string | null) {
  const receivers = same(account, lockerOwner);
  const fee = same(account, padAdmin);
  return { receivers, fee, any: receivers || fee };
}

export type ReceiverInput = { ok: true; address: Address; restore: boolean } | { ok: false; error: string };

/** A new receiver as typed. "creator" or the zero address restores the default (the creator);
 *  the locker itself is refused (the contract would revert "locker: self"). */
export function parseReceiver(raw: string, locker?: string | null): ReceiverInput {
  const s = raw.trim();
  if (!s) return { ok: false, error: "Enter an address, or \"creator\" to restore the default." };
  if (/^creator$/i.test(s) || /^0x0+$/i.test(s)) return { ok: true, address: zeroAddress, restore: true };
  if (!isAddress(s, { strict: false })) return { ok: false, error: "Not an EVM address." };
  const a = getAddress(s);
  if (same(a, locker)) return { ok: false, error: "The locker cannot receive its own streams." };
  return { ok: true, address: a, restore: false };
}

/** Rates the platform fee can be lowered to: strictly below the current one, in 0.25% steps,
 *  down to 0, highest first (the token refuses anything that is not strictly lower). */
export function lowerFeeOptions(currentBps: number): number[] {
  if (!Number.isInteger(currentBps) || currentBps <= 0) return [];
  const out = new Set<number>([0]);
  for (let b = 25; b < currentBps; b += 25) out.add(b);
  return [...out].filter((b) => b < currentBps).sort((a, b) => b - a);
}

export const pctBps = (b: number) => `${(b / 100).toFixed(b % 100 === 0 ? 0 : b % 10 === 0 ? 1 : 2)}%`;

/** TimelockLocker.ReceiverMode, as words. */
export function modeLabel(mode: number): string {
  const m = RECEIVER_MODES[mode];
  return m === "creator" ? "creator (default)" : m === "reassigned" ? "reassigned by the platform" : m === "community" ? "community (snapshot holders)" : `unknown mode ${mode}`;
}

// ── community snapshot (EVM) ──────────────────────────────────────────────────────────────

const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";

/** Balances from Transfer logs (the indexer the ops script uses). */
export function foldTransfers(logs: readonly { from: string; to: string; value: bigint }[]): Map<string, bigint> {
  const bal = new Map<string, bigint>();
  for (const l of logs) {
    const f = l.from.toLowerCase();
    const t = l.to.toLowerCase();
    bal.set(f, (bal.get(f) ?? 0n) - l.value);
    bal.set(t, (bal.get(t) ?? 0n) + l.value);
  }
  return bal;
}

/** The community: positive balances that are not machinery. Sorted by address so the same
 *  balances always give the same tree (and the same root). */
export function snapshotHolders(bal: ReadonlyMap<string, bigint>, excluded: Iterable<string>): CommunityHolder[] {
  const ex = new Set([ZERO, DEAD, ...[...excluded].map((a) => a.toLowerCase())]);
  return [...bal.entries()]
    .filter(([a, v]) => v > 0n && !ex.has(a.toLowerCase()))
    .sort(([a], [b]) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
    .map(([address, v]) => ({ address: getAddress(address), weight: v.toString() }));
}

/** The proof file CommunityRewards reads (lib/communityRewards.ts's CommunityProofFile). */
export function buildProofFile(p: {
  chainId: number; chainKey: string; token: string; locker: string; epoch: number; block: bigint; holders: CommunityHolder[]; excluded: string[]; ref?: string;
}): CommunityProofFile {
  const tree = buildCommunityTree(p.holders);
  const token = getAddress(p.token).toLowerCase();
  return {
    version: 1, chainId: p.chainId, chainKey: p.chainKey, token, locker: getAddress(p.locker), epoch: p.epoch,
    root: tree.root, total: tree.total.toString(), snapshotBlock: Number(p.block),
    snapshotRef: p.ref ?? `${p.chainKey}:${getAddress(p.token)}:block-${p.block}:epoch-${p.epoch}`,
    excluded: [...new Set([ZERO, DEAD, ...p.excluded.map((a) => a.toLowerCase())])].map((a) => getAddress(a)),
    holders: tree.proofs,
  };
}

/** Why a proof file must not be published or committed, or null. Every proof must fold to the
 *  root, weights must be positive and sum to `total`, and the header must be well formed. */
export function proofFileProblem(f: unknown): string | null {
  const x = f as Partial<CommunityProofFile> | null;
  if (!x || typeof x !== "object") return "not a proof file";
  if (x.version !== 1) return "unknown proof file version";
  if (!Number.isInteger(x.chainId) || (x.chainId as number) <= 0) return "bad chainId";
  if (typeof x.chainKey !== "string" || !/^[a-z0-9-]{1,40}$/.test(x.chainKey)) return "bad chainKey";
  if (typeof x.token !== "string" || !isAddress(x.token, { strict: false })) return "bad token";
  if (typeof x.locker !== "string" || !isAddress(x.locker, { strict: false })) return "bad locker";
  if (!Number.isInteger(x.epoch) || (x.epoch as number) < 1) return "bad epoch";
  if (typeof x.root !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x.root)) return "bad root";
  if (typeof x.total !== "string" || !/^\d{1,78}$/.test(x.total) || BigInt(x.total) === 0n) return "bad total";
  if (typeof x.snapshotRef !== "string" || x.snapshotRef.length === 0 || x.snapshotRef.length > 256) return "bad snapshotRef";
  if (!x.holders || typeof x.holders !== "object") return "no holders";
  const rows = Object.entries(x.holders);
  if (rows.length === 0) return "no holders";
  let sum = 0n;
  for (const [addr, e] of rows) {
    if (!isAddress(addr, { strict: false }) || addr !== addr.toLowerCase()) return `bad holder ${addr.slice(0, 50)}`;
    if (!e || typeof e.weight !== "string" || !/^\d{1,78}$/.test(e.weight) || BigInt(e.weight) === 0n) return `bad weight for ${addr}`;
    if (!Array.isArray(e.proof) || e.proof.length > 64 || e.proof.some((p) => typeof p !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(p))) return `bad proof for ${addr}`;
    if (!verifyCommunityProof(x.root as Hex, addr, BigInt(e.weight), e.proof as Hex[])) return `the proof for ${addr} does not fold to the root`;
    sum += BigInt(e.weight);
  }
  if (sum !== BigInt(x.total)) return "the holders' weights do not sum to total";
  return null;
}

/** The epoch `setCommunity` opens next: 1 for a launch with no CommunityPool yet. */
export function nextEpoch(pool: string | null | undefined, poolEpoch: bigint | number | null | undefined): number {
  if (!pool || /^0x0+$/i.test(pool)) return 1;
  return Number(poolEpoch ?? 0) + 1;
}

/** The message the locker owner signs to publish a snapshot's proofs. */
export function publishMessage(f: Pick<CommunityProofFile, "chainId" | "token" | "locker" | "epoch" | "root" | "total">, issuedAt: number): string {
  return [
    "UniPad: publish community snapshot proofs",
    `chain: ${f.chainId}`,
    `token: ${f.token.toLowerCase()}`,
    `locker: ${f.locker.toLowerCase()}`,
    `epoch: ${f.epoch}`,
    `root: ${f.root.toLowerCase()}`,
    `total: ${f.total}`,
    `issued: ${new Date(issuedAt).toISOString()}`,
  ].join("\n");
}

export const PUBLISH_MAX_AGE_MS = 10 * 60_000;
export const publishFresh = (issuedAt: unknown, now: number) =>
  typeof issuedAt === "number" && Number.isFinite(issuedAt) && Math.abs(now - issuedAt) <= PUBLISH_MAX_AGE_MS;

/** Where a published EVM snapshot lives in the durable store. */
export const evmCommunityKey = (chainKey: string, token: string, epoch: number) => `evm-community:v1:${chainKey}:${token.toLowerCase()}:${epoch}`;
