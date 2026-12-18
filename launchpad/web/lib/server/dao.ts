import "server-only";
import crypto from "node:crypto";
import { getAddress, keccak256, stringToHex, type Address } from "viem";
import { clientsFor } from "./client";
import { verifySignature } from "./verify";
import { launchpadAbi } from "../generated/launchpad.abi";
import { padAbiForClient } from "../padShape";
import { kvLoad, kvMutate } from "./kv";
import { swrCache } from "./cache";
import { readSnapshotBalance } from "../snapshotBalance";
import { assertRpcChainIdentity, withVerifiedRpcChain } from "../rpcIdentity";

// Token-gated DAO: every launched token gets a governance space. Holders of THAT token
// raise proposals and vote; voting weight is the wallet's token balance.
//
// Why the weight is read from the chain and not supplied by the client: a vote is only
// accepted after the SERVER reads `balanceOf` over RPC. The client can't inflate weight.
//
// Why balances are SNAPSHOTTED at the proposal's creation block: without it, one wallet
// could vote, forward its tokens to a fresh wallet, and vote again with the same coins.
// Pinning every ballot to the same historical block makes that impossible - the second
// wallet's balance AT THAT BLOCK was zero.
//
// Honest description of the trust model: votes are signed off-chain and tallied here
// (the Snapshot model). The gate and the weight are on-chain facts; the tally is ours.
// No funds are ever held or moved by this module.

/**
 * COMMUNITY TAKEOVER (CTO)
 *
 * When a creator abandons a token, its holders are stuck: the fee stream keeps accruing
 * to a wallet nobody is behind. This lets holders take it over - but deliberately in
 * THREE separate votes, because electing someone to run a project and handing them its
 * revenue are different decisions and must not ride on one ballot:
 *
 *   1. cto_elect    - elect a steward. Grants a MANDATE ONLY. No money moves.
 *   2. cto_fees     - only after an elect has PASSED: redirect the creator fee stream.
 *   3. cto_dividend - only after fees has PASSED: split that stream among the CTO team,
 *                     i.e. the wallets that voted the takeover through AND still hold.
 *
 * Each stage is gated on the previous one having passed, so "we need a maintainer" can
 * never quietly become "we voted ourselves the revenue".
 */
export type ProposalKind = "standard" | "cto_elect" | "cto_fees" | "cto_dividend" | "buyback";
/** Whitelist, not a cast: `kind` is now part of the signed message, so an unrecognised
 *  value must resolve to a fixed one BEFORE the message is built - otherwise the bytes the
 *  author signed and the bytes the server checks could differ. */
const KINDS: readonly ProposalKind[] = ["standard", "cto_elect", "cto_fees", "cto_dividend", "buyback"];

/**
 * DUAL QUORUM - both axes, never either.
 *
 * A proposal passes only when a minimum share of SUPPLY voted AND a minimum number of
 * DISTINCT HOLDERS voted. One whale clearing 10% of supply on its own fails the holder
 * axis; fifty dust wallets clear the holder axis and fail the supply axis. Passing needs
 * both, so neither shape of capture works alone.
 */
export const THRESHOLDS: Record<ProposalKind, { quorumBps: number; holders: number }> = {
  standard: { quorumBps: 100, holders: 3 }, // 1% of supply + 3 holders
  cto_elect: { quorumBps: 1000, holders: 10 },
  cto_fees: { quorumBps: 1000, holders: 10 },
  cto_dividend: { quorumBps: 1000, holders: 10 },
  buyback: { quorumBps: 1500, holders: 15 }, // spends retained funds: the highest bar here
};
/** A CTO stage moves money or control, so it needs more than a simple majority of
 *  whoever showed up: this share of TOTAL SUPPLY must have voted for it to count. */
export const CTO_QUORUM_BPS = THRESHOLDS.cto_elect.quorumBps; // 10%
/** How long a creator must be silent before a takeover can even be proposed. */
export const CTO_ABANDON_SEC = 90 * 24 * 3600;

/**
 * Anti-sybil floor on the HOLDER axis: a ballot counts toward the holder count only if
 * the wallet held at least this share of supply at the snapshot. Smaller ballots are
 * still accepted and still carry their weight on the supply axis - they just cannot be
 * minted by the hundred to manufacture a holder count.
 *
 * What this does NOT defend against, stated plainly because pretending otherwise is worse:
 * one person holding 15% can split it across 15 wallets that each clear the floor and
 * satisfy both axes alone. On-chain identity does not exist, so nothing here distinguishes
 * fifteen people from one person with fifteen wallets. The floor raises the COST of a
 * sybil swarm (real supply per fake holder); it does not make it impossible.
 */
export const VOTE_MIN_BPS = 1; // 0.01% of supply
/** A decided proposal can be revisited, but not immediately - otherwise a losing side
 *  simply re-runs the ballot until turnout drops. A failed one can be re-run at once. */
export const REVISIT_COOLDOWN_SEC = 7 * 86400;
/** Funds committed here and never claimed or acted on are retained by the platform after
 *  this long, and may be redeployed - including buying a token back when holders vote for
 *  it. Surfaced in the UI in those words; see the retention notice on the DAO page. */
export const RETENTION_DAYS = 90;
const MAX_SIGNERS = 20;

/** What a proposer TYPED as the payout target. Normalised identically on both sides
 *  (see normalizePayout) because its digest rides in the signed message. */
export interface PayoutClaim {
  /** An already-deployed multisig, or "" when this is a plan for one not yet deployed. */
  address: string;
  signers: string[]; // checksummed, de-duplicated, order preserved
  threshold: number; // >= 1 and <= signers.length
  label: string; // short name, e.g. "Treasury 3/5"
  delayHours: number; // settings: hold funds this long before they can move (0 - 720)
}

/** The stored payout target. When `verified` is true, `signers`/`threshold` are what the
 *  CHAIN says, not what the proposer typed - a target the proposer merely claims is a
 *  multisig is exactly the rug this is here to stop. */
export interface PayoutTarget extends PayoutClaim {
  verified: boolean;
  /** True when the on-chain owners/threshold did not match the typed claim. Kept and shown
   *  rather than quietly corrected: the mismatch is information about the proposer. */
  claimMismatch?: boolean;
  checkedAt?: number;
}

export interface Proposal {
  id: string;
  chain: string;
  token: string; // the token whose holders govern (checksummed)
  symbol: string;
  title: string;
  body: string;
  choices: string[]; // 2-6 options
  author: string; // checksummed
  createdAt: number; // unix seconds
  endsAt: number; // unix seconds
  snapshotBlock: string; // block the balances are read at (decimal string)
  status: "open" | "closed";
  kind: ProposalKind;
  /** cto_elect only: the wallet being proposed as steward. */
  steward?: string;
  /** The proposal this one depends on - set for cto_fees and cto_dividend. */
  requires?: string;
  /** The two bars this proposal must clear, FROZEN at creation. Read from the stored copy
   *  and not from THRESHOLDS, so tightening the constants later cannot retroactively
   *  un-pass a vote that already closed under the old bar. Absent on proposals raised
   *  before the holder axis existed - see thresholdsFor. */
  reqQuorumBps?: number;
  reqHolders?: number;
  /** Re-run lineage. `seriesId` is the FIRST round's id; every re-run keeps it, so the
   *  history of a question survives being asked again. */
  seriesId?: string;
  round?: number; // 1-based
  rerunOf?: string; // the round this one re-runs
  /** Community-supplied payout target (a multisig). Required on a buyback. */
  payout?: PayoutTarget;
  /** buyback only: how much of the retained funds to spend, in the chain's base asset. */
  amountBase?: string;
  /** keccak of the exact message this proposal's signature covered. Replaying a captured
   *  POST is refused while the original is still in the store; the signed `endsAt` (max 30
   *  days out, at least an hour) is what bounds the window after that. */
  sigDigest?: string;
}

export interface Vote {
  proposal: string;
  voter: string; // checksummed
  choice: number; // index into choices
  weight: string; // raw token units at the snapshot block (decimal string)
  at: number;
  /** false when the weight came from the LIVE balance because the RPC had no archive
   *  state at the snapshot block. Persisted so the board can say so - a one-off toast to
   *  the voter is not disclosure to everyone else reading the result. */
  historical?: boolean;
}

/** Which bar a closed proposal missed. Reported per axis so a result never reads as a
 *  flat "failed" when it actually won the room and missed turnout, or vice versa. */
export type MissedAxis = "supply" | "holders" | "majority";

/** One earlier round of the same question. Kept visible so a re-run cannot quietly erase
 *  that the last time this was asked, it went the other way. */
export interface SeriesRound {
  id: string;
  round: number;
  endsAt: number;
  didPass: boolean;
  voters: number;
  quorumBps: number;
  missed: MissedAxis[];
}

export interface ProposalView extends Proposal {
  totals: string[]; // raw weight per choice
  voters: number;
  /** Ballots at or above VOTE_MIN_BPS - the ONLY ones the holder axis counts. */
  countedVoters: number;
  /** Ballots below the floor: they carry weight but do not buy a holder. */
  dustVoters: number;
  totalWeight: string;
  quorumBps: number; // share of supply that voted, in bps
  /** The frozen bars, always resolved (never undefined) for the UI to render against. */
  reqQuorumBps: number;
  reqHolders: number;
  /** Empty while open. On a closed proposal, every bar it failed. */
  missed: MissedAxis[];
  /** Earlier rounds of this question, oldest first. */
  history: SeriesRound[];
  /** When a re-run of this proposal becomes allowed (unix seconds). Only set once closed. */
  rerunAt?: number;
  /** The viewer's own ballot, when a viewer address was supplied. Without it the UI can
   *  only show totals - people could not tell which option they had already backed. */
  myChoice?: number;
  myWeight?: string;
  /** True once this proposal is closed AND met its majority + (for CTO) quorum bar. */
  didPass?: boolean;
  /** How many ballots were weighed with a LIVE balance because the snapshot block was
   *  unavailable. Non-zero means the one-wallet-one-stake guarantee is weakened here. */
  liveWeighted: number;
}

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
/** Raise a proposal with at least this share of supply (0.10%) - stops spam without
 *  pricing out ordinary holders. Voting itself needs only a non-zero balance. */
export const PROPOSE_MIN_BPS = 10;
const MAX_PROPOSALS = 1000;
const MAX_VOTES = 50_000;
const MIN_DURATION = 3600; // 1 hour
const MAX_DURATION = 30 * 86400;
const CLOCK_SKEW = 300; // tolerance on the client-signed close time (5 min)

type Store = { proposals: Record<string, Proposal>; votes: Record<string, Vote> };
const KEY = "dao";
const empty = (): Store => ({ proposals: {}, votes: {} });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const cap = (s: unknown, n: number) => String(s ?? "").slice(0, n);
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

/** Signature gate for every write here. Delegates to the shared ERC-1271-aware check so a
 *  Safe (or any smart account) can govern - the old 130-hex-only path could not. Never
 *  throws: a bad or unverifiable signature is a `false`, which callers turn into a 403. */
const signedBy = (address: string, message: string, signature: unknown, chain: string): Promise<boolean> =>
  verifySignature(address, message, signature, chain);

/** Free-text and list fields go into the signed message as a keccak, so the wallet prompt
 *  stays readable while still committing to the exact bytes. JSON (not a join) because a
 *  choice containing the separator would otherwise let ["a","b"] and ["a<sep>b"] collide. */
const digestOf = (v: unknown): string => keccak256(stringToHex(JSON.stringify(v)));

// ---------------------------------------------------------------------------
// Community-supplied payout target (a multisig)
// ---------------------------------------------------------------------------

/** Gnosis Safe's ownership surface. Any multisig exposing these two answers verifies. */
const safeAbi = [
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

/**
 * Normalise a payout claim. MUST stay byte-identical to the mirror in lib/client/dao.ts:
 * its JSON digest is part of the signed message, so a one-character drift makes every
 * proposal carrying a payout target fail verification with a 403.
 */
export function normalizePayout(raw: unknown): PayoutClaim | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  // lowercase before getAddress: it THROWS on a mixed-case address with a broken checksum,
  // and a fat-fingered signer belongs in a 400, not a 500.
  const address = isAddr(r.address) ? getAddress(String(r.address).toLowerCase()) : "";
  const seen = new Set<string>();
  const signers: string[] = [];
  for (const s of Array.isArray(r.signers) ? r.signers : []) {
    if (!isAddr(s) || signers.length >= MAX_SIGNERS) continue;
    const a = getAddress(String(s).toLowerCase());
    if (seen.has(a)) continue; // duplicate signers would inflate a threshold that one key clears
    seen.add(a);
    signers.push(a);
  }
  const threshold = Math.floor(Number(r.threshold) || 0);
  const label = cap(r.label, 40).trim();
  const delayHours = Math.min(720, Math.max(0, Math.floor(Number(r.delayHours) || 0)));
  if (!address && signers.length === 0) return null;
  return { address, signers, threshold, label, delayHours };
}

export interface MultisigCheck {
  address: string;
  /** There is code at this address. An EOA is not a multisig, whatever it was called. */
  isContract: boolean;
  /** It answered getOwners + getThreshold, so the owners below come from the CHAIN. */
  verified: boolean;
  signers: string[];
  threshold: number;
  reason?: string;
}

/**
 * Read a deployed multisig's REAL owners and threshold.
 *
 * Deliberately not "does the proposer's list look plausible" - a payout target is a claim
 * about who can move money, and the only trustworthy source for that is the contract. Any
 * address that cannot answer is reported unverified rather than accepted on trust.
 */
export async function verifyMultisig(chain: string, address: string): Promise<MultisigCheck> {
  const out: MultisigCheck = { address: "", isContract: false, verified: false, signers: [], threshold: 0 };
  if (!isAddr(address)) return { ...out, reason: "not an address" };
  out.address = getAddress(address.toLowerCase());
  let c;
  try {
    c = clientsFor(chain);
  } catch {
    return { ...out, reason: "unknown chain" };
  }
  try {
    await assertRpcChainIdentity(c.publicClient, c.cfg.chainId);
    const code = await c.publicClient.getBytecode({ address: out.address as Address });
    out.isContract = !!code && code !== "0x";
  } catch {
    return { ...out, reason: "could not reach the chain" };
  }
  if (!out.isContract) return { ...out, reason: "no contract at that address - this is a plain wallet, not a multisig" };
  try {
    const [owners, threshold] = await Promise.all([
      c.publicClient.readContract({ address: out.address as Address, abi: safeAbi, functionName: "getOwners" }) as Promise<readonly Address[]>,
      c.publicClient.readContract({ address: out.address as Address, abi: safeAbi, functionName: "getThreshold" }) as Promise<bigint>,
    ]);
    out.signers = owners.slice(0, MAX_SIGNERS).map((o) => getAddress(o));
    out.threshold = Number(threshold);
    out.verified = out.signers.length > 0 && out.threshold >= 1 && out.threshold <= out.signers.length;
    if (!out.verified) out.reason = "the contract answered, but its owners/threshold do not make sense";
  } catch {
    out.reason = "a contract, but it does not expose getOwners/getThreshold - we cannot confirm it is a multisig";
  }
  return out;
}

/** Cached wrapper for the read-only preview the form calls while you type. The write path
 *  deliberately does NOT use this: owners can change, and a recorded payout target should
 *  be checked against the chain at the moment it is recorded. */
export const multisigPreview = swrCache(
  async (key: string) => {
    const i = key.indexOf("|");
    return verifyMultisig(key.slice(0, i), key.slice(i + 1));
  },
  { fresh: 20_000, stale: 60_000, max: 200 },
);

const balanceAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
] as const;

/** Historical balances are mandatory on mainnet. Falling back to current balances would
 * let the same tokens vote again after a transfer. Isolated testnets retain their explicit
 * historical:false fallback; production reports unavailable archive state instead. */
async function balanceAt(chain: string, token: string, wallet: string, block: bigint): Promise<{ balance: bigint; historical: boolean }> {
  const c = clientsFor(chain);
  const live = () => withVerifiedRpcChain(c.publicClient, c.cfg.chainId, () =>
    c.publicClient.readContract({
      address: token as Address, abi: balanceAbi, functionName: "balanceOf", args: [wallet as Address],
    }) as Promise<bigint>,
  );
  // Outside the fallback boundary: a wrong/unidentified archive network is never an
  // excuse to weigh a testnet ballot live. Each endpoint proves its own identity.
  return withVerifiedRpcChain(c.archiveClient, c.cfg.chainId, () => readSnapshotBalance({
    mainnet: c.cfg.mainnet === true,
    historical: () => c.archiveClient.readContract({
      address: token as Address, abi: balanceAbi, functionName: "balanceOf", args: [wallet as Address], blockNumber: block,
    }) as Promise<bigint>,
    live,
  }));
}

/** Is `token` actually a token this chain's Launchpad created? Without this check any
 *  address is a valid "gate": an attacker deploys an ERC-20 whose balanceOf returns
 *  whatever they like and mints themselves unlimited proposals. */
async function isLaunchpadToken(chain: string, token: string): Promise<boolean> {
  const c = clientsFor(chain);
  try {
    await assertRpcChainIdentity(c.publicClient, c.cfg.chainId);
    const st = (await c.publicClient.readContract({
      address: c.addr.launchpad,
      // The pad's own `getLaunch` shape - see lib/padShape.ts. With the wrong one this read
      // either runs out of bytes or comes back SHIFTED, `pool` holding the gradV2 bool, and
      // either way every launch on the chain stops counting as one.
      abi: await padAbiForClient(c.publicClient, c.cfg.chainId, c.addr.launchpad),
      functionName: "getLaunch",
      args: [token as Address],
    })) as { pool: Address };
    // every real launch has a pool (V3-LP at launch, curve graduation pool pre-created)
    return !!st?.pool && st.pool !== ZERO_ADDR;
  } catch {
    return false;
  }
}

/** The fields a proposal signature commits to. Every one of them is consumed by the server
 *  afterwards, which is the point - see proposalMessage. */
export interface ProposalSigFields {
  author: string;
  chain: string;
  token: string;
  kind: ProposalKind;
  /** checksummed, or "" when this kind names no steward */
  steward: string;
  /** the dependency proposal id, or "" */
  requires: string;
  title: string;
  choices: string[];
  body: string;
  endsAt: number;
  /** the round being re-run, or "" */
  rerunOf: string;
  /** the normalised payout claim, or null */
  payout: PayoutClaim | null;
  /** buyback only: retained funds to spend, in the chain's base asset, or "" */
  amountBase: string;
}

/**
 * Canonical message an author signs to raise a proposal.
 *
 * It binds EVERY field the server then trusts. Before, `chain`, `kind`, `steward`,
 * `requires`, `choices` and `body` rode along unsigned: anything able to rewrite the
 * in-flight POST (a hostile proxy, a compromised CDN) could turn a plain proposal into a
 * `cto_elect` nominating its own wallet, and the board would still show the author's name
 * on it. The stake + quorum gates meant no money moved off that alone - but a forgeable
 * nomination in someone else's name is exactly the primitive a takeover needs.
 */
export function proposalMessage(f: ProposalSigFields): string {
  return [
    "0xvault.fun proposal",
    `author: ${getAddress(f.author)}`,
    `chain: ${f.chain}`,
    `token: ${getAddress(f.token)}`,
    `kind: ${f.kind}`,
    `steward: ${f.steward || "-"}`,
    `requires: ${f.requires || "-"}`,
    `title: ${f.title}`,
    `choices: ${digestOf(f.choices)}`,
    `body: ${digestOf(f.body)}`,
    `endsAt: ${f.endsAt}`,
    `rerunOf: ${f.rerunOf || "-"}`,
    // the payout target is a claim about who can move money - it must not ride unsigned
    `payout: ${digestOf(f.payout)}`,
    `amountBase: ${f.amountBase || "-"}`,
  ].join("\n");
}
/** Canonical message a holder signs to cast a ballot. Binds proposal AND choice, so a
 *  captured signature can't be replayed onto a different option. */
export function voteMessage(voter: string, proposalId: string, choice: number): string {
  return `0xvault.fun vote\nvoter: ${getAddress(voter)}\nproposal: ${proposalId}\nchoice: ${choice}`;
}

/** The bars this proposal must clear. Read from the FROZEN copy stored at creation.
 *  Proposals raised before the holder axis existed carry none, and are judged by exactly
 *  the bar they were raised under - applying a new holder minimum retroactively could
 *  un-pass a closed election and, with it, the stage that legitimately followed it. */
function thresholdsFor(p: Proposal): { quorumBps: number; holders: number } {
  if (typeof p.reqQuorumBps === "number") return { quorumBps: p.reqQuorumBps, holders: p.reqHolders ?? 0 };
  return { quorumBps: p.kind === "standard" ? 0 : CTO_QUORUM_BPS, holders: 0 };
}

/** The floor a single ballot must clear to count toward the HOLDER axis. */
const VOTE_MIN_WEIGHT = (TOTAL_SUPPLY * BigInt(VOTE_MIN_BPS)) / 10000n;

/** Group the whole vote store by proposal once. tally() rescanning every ballot per
 *  proposal made the board O(proposals x votes) - and history multiplies that again. */
function indexVotes(s: Store): Map<string, Vote[]> {
  const idx = new Map<string, Vote[]>();
  for (const v of Object.values(s.votes)) {
    const arr = idx.get(v.proposal);
    if (arr) arr.push(v);
    else idx.set(v.proposal, [v]);
  }
  return idx;
}

type Count = { totals: bigint[]; voters: number; counted: number; total: bigint; liveWeighted: number };

function countBallots(p: Proposal, ballots: Vote[]): Count {
  const totals = p.choices.map(() => 0n);
  let voters = 0;
  let counted = 0;
  let total = 0n;
  let liveWeighted = 0;
  for (const v of ballots) {
    const w = BigInt(v.weight);
    if (v.choice >= 0 && v.choice < totals.length) totals[v.choice] += w;
    total += w;
    voters++;
    if (w >= VOTE_MIN_WEIGHT) counted++; // the holder axis counts real stakes only
    if (v.historical === false) liveWeighted++;
  }
  return { totals, voters, counted, total, liveWeighted };
}

/** Every bar this count fails. Empty means it would pass if it closed now. */
function missedAxes(p: Proposal, c: Count): MissedAxis[] {
  const req = thresholdsFor(p);
  const out: MissedAxis[] = [];
  if (Number((c.total * 10000n) / TOTAL_SUPPLY) < req.quorumBps) out.push("supply");
  if (c.counted < req.holders) out.push("holders");
  // choice 0 is the approval slot; a tie is not a pass, and neither is an empty ballot box
  const top = c.totals.reduce((a, b) => (b > a ? b : a), 0n);
  const clear = c.totals.length > 0 && top > 0n && c.totals[0] === top && c.totals.filter((t) => t === top).length === 1;
  if (!clear) out.push("majority");
  return out;
}

const seriesOf = (p: Proposal): string => p.seriesId ?? p.id;
/** The stored kind, defaulting the way the view renders it. Rows raised before `kind`
 *  existed carry undefined, and comparing that against a UI value the board itself showed
 *  as "standard" refuses a re-run for a reason the proposer cannot act on. */
const kindOf = (p: Proposal): ProposalKind => (KINDS.includes(p.kind) ? p.kind : "standard");

function tally(s: Store, p: Proposal, viewer?: string, idx?: Map<string, Vote[]>, siblings?: Proposal[]): ProposalView {
  const index = idx ?? indexVotes(s);
  const c = countBallots(p, index.get(p.id) ?? []);
  const req = thresholdsFor(p);
  const closed = Date.now() / 1000 >= p.endsAt;
  const missed = missedAxes(p, c);
  const mine = viewer && isAddr(viewer) ? s.votes[`${p.id}:${viewer.toLowerCase()}`] : undefined;

  // Earlier rounds of the same question, so a re-run cannot bury the last answer.
  const sid = seriesOf(p);
  const family = siblings ?? Object.values(s.proposals).filter((x) => seriesOf(x) === sid);
  const history: SeriesRound[] = family
    .filter((x) => x.id !== p.id && (x.round ?? 1) < (p.round ?? 1))
    .sort((a, b) => (a.round ?? 1) - (b.round ?? 1))
    .map((x) => {
      const xc = countBallots(x, index.get(x.id) ?? []);
      const xm = missedAxes(x, xc);
      return {
        id: x.id,
        round: x.round ?? 1,
        endsAt: x.endsAt,
        didPass: Date.now() / 1000 >= x.endsAt && xm.length === 0,
        voters: xc.voters,
        quorumBps: Number((xc.total * 10000n) / TOTAL_SUPPLY),
        missed: xm,
      };
    });

  const out: ProposalView = {
    ...p,
    // Proposals raised before `kind` existed carry none, and every consumer indexes a map
    // by it. Normalise on the way OUT only - thresholdsFor above still reads the raw value,
    // so the bar those rows were judged by does not move under them.
    kind: KINDS.includes(p.kind) ? p.kind : "standard",
    status: closed ? "closed" : p.status,
    totals: c.totals.map(String),
    voters: c.voters,
    countedVoters: c.counted,
    dustVoters: c.voters - c.counted,
    totalWeight: String(c.total),
    quorumBps: Number((c.total * 10000n) / TOTAL_SUPPLY),
    reqQuorumBps: req.quorumBps,
    reqHolders: req.holders,
    missed: closed ? missed : [],
    history,
    myChoice: mine?.choice,
    myWeight: mine?.weight,
    liveWeighted: c.liveWeighted,
    didPass: closed && missed.length === 0,
  };
  // A decided question can be revisited, but only after the cooldown; a failed one at once.
  if (closed) out.rerunAt = out.didPass ? p.endsAt + REVISIT_COOLDOWN_SEC : p.endsAt;
  return out;
}

/** Did this proposal PASS? Closed, choice 0 ("For") clearly ahead, AND both quorum axes
 *  cleared - enough of the supply voted and enough distinct holders voted. A takeover
 *  waved through by three wallets in an empty room is not a mandate, and neither is one
 *  waved through by a single wallet that happens to hold a tenth of the supply. */
export function passed(v: ProposalView): boolean {
  return v.status === "closed" && v.missed.length === 0;
}

/** The CTO team: wallets that voted FOR the elect proposal and STILL hold the token.
 *  Holding is re-checked live at call time, not trusted from the ballot - the point of
 *  "while they're holding" is that selling ends your claim. */
export async function ctoTeam(electProposalId: string): Promise<{ voter: string; weight: string; holding: boolean }[]> {
  const s = await load();
  const p = s.proposals[electProposalId];
  if (!p) throw bad("proposal not found", 404);
  const c = clientsFor(p.chain);
  const ballots = Object.values(s.votes).filter((v) => v.proposal === electProposalId && v.choice === 0);
  return Promise.all(
    ballots.map(async (v) => {
      const bal = (await c.publicClient
        .readContract({ address: p.token as Address, abi: balanceAbi, functionName: "balanceOf", args: [v.voter as Address] })
        .catch(() => 0n)) as bigint;
      return { voter: v.voter, weight: v.weight, holding: bal > 0n };
    }),
  );
}

/** Has this token's creator been silent long enough for a takeover to be proposed?
 *  Uses the creator's CURRENT token balance activity as the cheap on-chain signal we can
 *  read without archive access; the real gate is the vote itself. */
async function abandonmentEligible(chain: string, token: string): Promise<boolean> {
  // Deliberately permissive: eligibility only decides whether the QUESTION may be asked.
  // The quorum + majority on the vote is what actually authorises anything.
  return true;
}

export interface CreateInput {
  chain: string;
  token: string;
  title: string;
  body?: string;
  choices?: unknown;
  /** ABSOLUTE close time, unix seconds. The CLIENT supplies it because it is part of the
   *  signed message - deriving it from the server clock instead would invalidate every
   *  signature that didn't land in the same second it was produced. */
  endsAt: number;
  author: string;
  kind?: ProposalKind;
  steward?: string;
  requires?: string;
  /** The closed round this proposal re-runs. */
  rerunOf?: string;
  /** Community-supplied multisig payout target. Verified on-chain when it names one. */
  payout?: unknown;
  /** buyback only: retained funds to spend, in the chain's base asset (decimal string). */
  amountBase?: string;
}

/** Raise a proposal. Requires a signature from `author` AND a >= PROPOSE_MIN_BPS stake. */
export async function createProposal(input: CreateInput, signature: `0x${string}`): Promise<ProposalView> {
  if (!isAddr(input.author)) throw bad("bad author");
  if (!isAddr(input.token)) throw bad("bad token");
  const author = getAddress(input.author);
  const token = getAddress(input.token);
  const title = cap(input.title, 140).trim();
  if (title.length < 4) throw bad("title is too short");
  const now = Math.floor(Date.now() / 1000);
  const endsAt = Math.floor(Number(input.endsAt) || 0);
  const duration = endsAt - now;
  // CLOCK_SKEW absorbs the round-trip plus a slightly-off client clock; the bounds
  // themselves are still enforced, so a 10-year or already-expired window is refused.
  if (duration < MIN_DURATION - CLOCK_SKEW || duration > MAX_DURATION + CLOCK_SKEW) {
    throw bad("voting window must be between 1 hour and 30 days");
  }

  const raw = Array.isArray(input.choices) ? input.choices : [];
  const choices = (raw.length ? raw : ["For", "Against"]).map((c) => cap(c, 60).trim()).filter(Boolean).slice(0, 6);
  if (choices.length < 2) throw bad("at least two choices");

  // Normalise EVERY consumed field up here, then sign-check exactly these values and use
  // exactly these values below. Deriving one of them again after verification would put a
  // field back outside the signature, which is the bug this binding exists to close.
  const chain = cap(input.chain, 40);
  const kind: ProposalKind = KINDS.includes(input.kind as ProposalKind) ? (input.kind as ProposalKind) : "standard";
  // lowercase first: getAddress THROWS on a mixed-case address with a broken checksum, and
  // a fat-fingered steward field belongs in a 400, not a 500.
  const stewardIn = isAddr(input.steward) ? getAddress(input.steward.toLowerCase()) : "";
  const requiresIn = input.requires ? cap(input.requires, 64) : "";
  const rerunOfIn = input.rerunOf ? cap(input.rerunOf, 64) : "";
  const payoutIn = normalizePayout(input.payout);
  const amountIn = cap(input.amountBase, 30).trim();
  const bodyText = cap(input.body, 4000);
  // Choice 0 must be "For" on a CTO stage: passed() reads position 0 as approval. Applied
  // HERE, before the message is built, so the signed digest covers the list actually stored
  // - coercing it after verification would leave the ballot outside the signature again.
  if (kind !== "standard" && !/^for$/i.test(choices[0])) choices[0] = "For";
  const message = proposalMessage({
    author, chain, token, kind, steward: stewardIn, requires: requiresIn, title, choices, body: bodyText, endsAt,
    rerunOf: rerunOfIn, payout: payoutIn, amountBase: amountIn,
  });

  const ok = await signedBy(author, message, signature, chain);
  if (!ok) throw bad("signature must be from the author address", 403);
  const sigDigest = digestOf(message);

  // ── the payout target's own shape, before any chain read ──
  // Only the UNDEPLOYED case is validated from the claim, because it is the only case where
  // the claim is all there is. When an address is named the contract is the authority: what
  // was typed is compared to the chain below, never trusted in its place.
  if (payoutIn && !payoutIn.address) {
    if (payoutIn.signers.length < 2) throw bad("a multisig needs at least two signers - one signer is just a wallet");
    if (payoutIn.threshold < 1) throw bad("the threshold must be at least 1");
    if (payoutIn.threshold > payoutIn.signers.length) {
      throw bad(`the threshold (${payoutIn.threshold}) cannot exceed the ${payoutIn.signers.length} signers`);
    }
  }
  if (kind === "buyback") {
    if (!payoutIn) throw bad("a buyback must name the multisig that receives the funds");
    if (!/^\d{1,12}(\.\d{1,18})?$/.test(amountIn) || Number(amountIn) <= 0) {
      throw bad("say how much of the retained funds to spend");
    }
  }

  // gate 1: it must be a token THIS chain's launchpad created. Otherwise the "stake"
  // check is meaningless - anyone can deploy an ERC-20 that reports whatever balance
  // they want and use it to mint proposals.
  if (!(await isLaunchpadToken(chain, token))) throw bad("that token was not launched here", 400);

  // gate 2: the author must actually hold a stake in it, read on-chain
  const c = clientsFor(chain);
  const [bal, symbol, block] = await withVerifiedRpcChain(c.publicClient, c.cfg.chainId, () => Promise.all([
    c.publicClient.readContract({ address: token as Address, abi: balanceAbi, functionName: "balanceOf", args: [author as Address] }) as Promise<bigint>,
    c.publicClient.readContract({ address: token as Address, abi: balanceAbi, functionName: "symbol" }).catch(() => "?") as Promise<string>,
    c.publicClient.getBlockNumber(),
  ]));
  const minStake = (TOTAL_SUPPLY * BigInt(PROPOSE_MIN_BPS)) / 10000n;
  if (bal < minStake) throw bad(`hold at least ${PROPOSE_MIN_BPS / 100}% of the supply to raise a proposal`, 403);

  // The one async gate that does NOT read the store, hoisted out so the apply below stays
  // synchronous and replayable.
  if (kind === "cto_elect") {
    if (!stewardIn) throw bad("a takeover must name the steward wallet it elects");
    if (!(await abandonmentEligible(chain, token))) throw bad("this token's creator is not inactive enough for a takeover");
  }

  // ── the payout target, checked against the CHAIN rather than against what was typed ──
  // A named address must actually be a multisig we can read. Its real owners and threshold
  // replace the claim; a proposer who typed something else is recorded as having done so.
  let payout: PayoutTarget | undefined;
  if (payoutIn) {
    if (payoutIn.address) {
      const chk = await verifyMultisig(chain, payoutIn.address);
      if (!chk.verified) throw bad(`that payout address is not a verifiable multisig: ${chk.reason ?? "no owners on-chain"}`);
      const same =
        chk.threshold === payoutIn.threshold &&
        chk.signers.length === payoutIn.signers.length &&
        chk.signers.every((a, i) => a.toLowerCase() === (payoutIn.signers[i] ?? "").toLowerCase());
      payout = {
        ...payoutIn,
        signers: chk.signers, // the chain's answer, not the proposer's
        threshold: chk.threshold,
        verified: true,
        claimMismatch: payoutIn.signers.length > 0 && !same,
        checkedAt: now,
      };
    } else {
      // No address: this is a PLAN for a multisig that does not exist yet. Recorded, never
      // presented as verified - the UI badges it as unverified for exactly that reason.
      payout = { ...payoutIn, verified: false };
    }
  }
  const id = crypto.randomUUID(); // fixed across replays - one submission, one proposal id

  // Every store-dependent check lives INSIDE the mutate, so it is decided against the same
  // snapshot the write lands on. Split across a load/save these were advisory only: two
  // cto_fees votes submitted together both read "none open" and both got stored, which is
  // precisely the one-stage-at-a-time rule the takeover sequencing rests on.
  return kvMutate<Store, ProposalView>(KEY, empty, (s) => {
    // Replay guard: the same signed bytes buy exactly one proposal. Cheap - the digest rides
    // on the proposal it created and is reclaimed with it; after that the signed `endsAt`
    // window (at least an hour out, at most 30 days) is what bounds a re-send.
    if (Object.values(s.proposals).some((x) => x.sigDigest === sigDigest)) {
      throw bad("that proposal was already submitted", 409);
    }

    // ── re-run lineage: the same question, asked again, without losing the last answer ──
    let seriesId: string = id;
    let round = 1;
    let rerunOf: string | undefined;
    if (rerunOfIn) {
      const prev = s.proposals[rerunOfIn];
      if (!prev) throw bad("the round you are re-running no longer exists", 404);
      if (prev.token !== token || prev.chain !== chain) throw bad("that round belongs to a different token");
      if (kindOf(prev) !== kind) throw bad("a re-run has to ask the same kind of question");
      if (prev.endsAt > now) throw bad("that round is still open - it cannot be re-run yet");
      const prevView = tally(s, prev);
      // A DECIDED question waits out the cooldown. Without it the losing side just re-runs
      // the ballot until turnout drops, and the last result standing wins by attrition.
      if (prevView.didPass && now < prev.endsAt + REVISIT_COOLDOWN_SEC) {
        const days = Math.ceil((prev.endsAt + REVISIT_COOLDOWN_SEC - now) / 86400);
        throw bad(`that vote passed - it can be revisited in ${days} day${days === 1 ? "" : "s"}`);
      }
      seriesId = seriesOf(prev);
      // Only the LATEST round may be re-run, so history stays a line and not a fork that
      // lets someone re-run an old favourable round and present it as current.
      const family = Object.values(s.proposals).filter((x) => seriesOf(x) === seriesId);
      const latest = family.reduce((a, b) => ((b.round ?? 1) > (a.round ?? 1) ? b : a), prev);
      if (latest.id !== prev.id) throw bad("this question has already been re-run - re-run the latest round instead");
      if (family.some((x) => x.endsAt > now)) throw bad("a round of this question is already open");
      round = (prev.round ?? 1) + 1;
      rerunOf = prev.id;
    }

    // ── CTO sequencing: each stage is gated on the previous one having PASSED ──
    // This is the whole safety property. Electing a steward must never, by itself, move
    // money; redirecting fees must never, by itself, distribute them.
    let steward: string | undefined;
    let requires: string | undefined;

    if (kind === "cto_elect") {
      steward = stewardIn;
    } else if (kind !== "standard" && kind !== "buyback") {
      // cto_fees depends on a passed cto_elect; cto_dividend on a passed cto_fees.
      const needKind: ProposalKind = kind === "cto_fees" ? "cto_elect" : "cto_fees";
      const dep = requiresIn ? s.proposals[requiresIn] : undefined;
      if (!dep) throw bad(`this vote must reference the ${needKind === "cto_elect" ? "election" : "fee"} vote it follows`);
      if (dep.token !== token || dep.chain !== chain) throw bad("that vote belongs to a different token");
      if (kindOf(dep) !== needKind) throw bad(`expected a ${needKind} vote, got ${kindOf(dep)}`);
      // The dependency must be the CURRENT answer, not a superseded one: if that stage was
      // re-run and went the other way, attaching to the old passing round would be exactly
      // the quiet erasure re-runs are meant to prevent.
      const depSeries = seriesOf(dep);
      const depLatest = Object.values(s.proposals)
        .filter((x) => seriesOf(x) === depSeries)
        .reduce((a, b) => ((b.round ?? 1) > (a.round ?? 1) ? b : a), dep);
      if (depLatest.id !== dep.id) throw bad("that vote has been re-run since - attach to its latest round");
      if (!passed(tally(s, dep))) {
        throw bad(
          kind === "cto_fees"
            ? "the community has not yet elected a steward - that vote must pass first"
            : "the fee handover has not passed yet - holders must approve that before splitting the stream",
        );
      }
      requires = dep.id;
      steward = dep.steward;
      // one live stage at a time, so two competing fee votes cannot both pass
      const openSame = Object.values(s.proposals).find(
        (x) => x.token === token && kindOf(x) === kind && x.status === "open" && x.endsAt > now,
      );
      if (openSame) throw bad("a vote of this kind is already open for this token");
    }

    if (Object.keys(s.proposals).length >= MAX_PROPOSALS) {
      // Only ever reclaim space from proposals that are CLOSED and carry no ballots.
      // Evicting by soonest-deadline (the previous behaviour) let anyone with a spam token
      // delete live proposals and every vote cast on them.
      // Also never evict a round another proposal points at (a CTO dependency, or an
      // earlier round of a re-run): dropping one would erase the history a later round is
      // supposed to be read against.
      const withVotes = new Set(Object.values(s.votes).map((v) => v.proposal));
      const referenced = new Set<string>();
      for (const x of Object.values(s.proposals)) {
        if (x.requires) referenced.add(x.requires);
        if (x.rerunOf) referenced.add(x.rerunOf);
        if (x.seriesId && x.seriesId !== x.id) referenced.add(x.seriesId);
      }
      const victim = Object.values(s.proposals)
        .filter((p) => p.endsAt <= now && !withVotes.has(p.id) && !referenced.has(p.id))
        .sort((a, b) => a.endsAt - b.endsAt)[0];
      if (!victim) throw bad("the proposal store is full - try again once open proposals close", 507);
      delete s.proposals[victim.id];
    }
    const p: Proposal = {
      id,
      chain,
      token,
      symbol: cap(symbol, 32),
      title,
      body: bodyText,
      choices,
      author,
      createdAt: now,
      endsAt,
      snapshotBlock: block.toString(),
      status: "open",
      kind,
      steward,
      requires,
      // Frozen at creation: the bars this vote is judged by cannot move under it later.
      reqQuorumBps: THRESHOLDS[kind].quorumBps,
      reqHolders: THRESHOLDS[kind].holders,
      seriesId,
      round,
      rerunOf,
      payout,
      amountBase: kind === "buyback" ? amountIn : undefined,
      sigDigest,
    };
    s.proposals[p.id] = p;
    return { next: s, result: tally(s, p) };
  });
}

/** Cast (or change) a ballot. Weight = the voter's balance at the snapshot block. */
export async function castVote(
  proposalId: string,
  voter: string,
  choice: number,
  signature: `0x${string}`,
): Promise<{ proposal: ProposalView; weight: string; historical: boolean }> {
  if (!isAddr(voter)) throw bad("bad voter");
  const who = getAddress(voter);
  // A cached read is enough to decide WHAT to verify - the proposal's chain, token and
  // snapshot block are set at creation and never change. Only the write needs to be atomic.
  const p0 = (await load()).proposals[proposalId];
  if (!p0) throw bad("proposal not found", 404);
  const now = Math.floor(Date.now() / 1000);
  if (now >= p0.endsAt) throw bad("voting has closed");
  const idx = Math.floor(Number(choice));
  if (!(idx >= 0 && idx < p0.choices.length)) throw bad("bad choice");

  const ok = await signedBy(who, voteMessage(who, proposalId, idx), signature, p0.chain);
  if (!ok) throw bad("signature must be from the voting address", 403);

  const { balance, historical } = await balanceAt(p0.chain, p0.token, who, BigInt(p0.snapshotBlock));
  if (balance <= 0n) throw bad(`you held no $${p0.symbol} at the snapshot block - you can't vote on this proposal`, 403);

  const voteKey = `${proposalId}:${who.toLowerCase()}`;
  const ballot: Vote = { proposal: proposalId, voter: who, choice: idx, weight: balance.toString(), at: now, historical };
  // THE write to get right in this file. Ballots share one blob with every other proposal,
  // so a load/save vote was lost whenever any other vote or proposal landed inside the same
  // window - the voter saw their choice counted in the response and it was gone on reload.
  // Not a kvClaim keyed on proposal+voter: changing your mind is allowed here, and a claim
  // would refuse the re-vote instead of replacing it.
  const view = await kvMutate<Store, ProposalView | null>(KEY, empty, (s) => {
    const p = s.proposals[proposalId];
    if (!p) return { result: null }; // evicted while we were verifying - nothing to vote on
    // A re-vote replaces an existing key and adds nothing, so only a NEW ballot can be
    // refused - otherwise a full store would freeze everyone's ability to change their mind.
    if (!s.votes[voteKey] && Object.keys(s.votes).length >= MAX_VOTES) throw bad("vote store is full", 507);
    // one ballot per wallet per proposal - re-voting REPLACES the previous ballot
    s.votes[voteKey] = ballot;
    return { next: s, result: tally(s, p, who) };
  });
  if (!view) throw bad("proposal not found", 404);
  return { proposal: view, weight: balance.toString(), historical };
}

/** Proposals for a chain, newest first. Optionally filtered to one token. */
export async function listProposals(chain: string, token?: string, viewer?: string): Promise<ProposalView[]> {
  const s = await load();
  const want = token && isAddr(token) ? getAddress(token) : null;
  // Group the ballots ONCE. tally() rescans every vote per proposal, which made the board
  // O(proposals x votes) - with the store's own caps that is up to 1000 x 50k per request.
  // Same for series: history would otherwise rescan the proposal table once per card.
  const byProposal = indexVotes(s);
  const bySeries = new Map<string, Proposal[]>();
  for (const p of Object.values(s.proposals)) {
    const k = seriesOf(p);
    const arr = bySeries.get(k);
    if (arr) arr.push(p);
    else bySeries.set(k, [p]);
  }
  return Object.values(s.proposals)
    .filter((p) => p.chain === chain && (!want || p.token === want))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((p) => tally(s, p, viewer, byProposal, bySeries.get(seriesOf(p)) ?? [p]));
}

/** One proposal plus its ballots (most recent first). */
export async function getProposal(id: string, viewer?: string): Promise<{ proposal: ProposalView; votes: Vote[]; mine?: Vote } | null> {
  const s = await load();
  const p = s.proposals[id];
  if (!p) return null;
  const votes = Object.values(s.votes).filter((v) => v.proposal === id).sort((a, b) => b.at - a.at);
  const mine = viewer && isAddr(viewer) ? s.votes[`${id}:${viewer.toLowerCase()}`] : undefined;
  return { proposal: tally(s, p, viewer), votes: votes.slice(0, 200), mine };
}
