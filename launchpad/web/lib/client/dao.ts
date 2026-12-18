"use client";
import { signMessage } from "wagmi/actions";
import { getAddress, keccak256, stringToHex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import type {
  MissedAxis,
  MultisigCheck,
  PayoutClaim,
  PayoutTarget,
  ProposalKind,
  ProposalView,
  SeriesRound,
  Vote,
} from "@/lib/server/dao";

export type { MissedAxis, MultisigCheck, PayoutClaim, PayoutTarget, ProposalKind, ProposalView, SeriesRound, Vote };

/** One wallet that voted FOR a passed cto_elect. `holding` is re-read live by the server,
 *  so someone who has since sold shows up here as no longer holding. */
export interface CtoTeamMember {
  voter: string;
  weight: string;
  holding: boolean;
}

// The wallet signs; the server verifies the signature AND reads the balance on-chain.
// Nothing here is trusted - the client can't claim voting weight it doesn't hold.

async function post(body: any): Promise<any> {
  const r = await fetch(withBase("/api/dao"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j;
}

// Hand-copied mirrors of lib/server/dao.ts. They can't be imported: that module is
// "server-only" and pulls in node:crypto + the RPC clients, so touching it from a client
// bundle is a build error. Every helper below therefore has to be kept byte-identical by
// hand - a one-character drift makes the server reject EVERY propose with a 403.

/** Same normalisers the server applies before it builds the message (`cap`, `isAddr`). */
const cap = (s: unknown, n: number) => String(s ?? "").slice(0, n);
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
/** Whitelist, not a cast - `kind` is signed, so an unrecognised value has to collapse to
 *  "standard" HERE too, or the client signs one kind and the server checks another. */
const KINDS: readonly ProposalKind[] = ["standard", "cto_elect", "cto_fees", "cto_dividend", "buyback"];
/** Free-text and list fields ride in the message as a keccak of their JSON, so the wallet
 *  prompt stays readable while still committing to the exact bytes. */
const digestOf = (v: unknown): string => keccak256(stringToHex(JSON.stringify(v)));
const MAX_SIGNERS = 20;

/** Mirror of lib/server/dao.ts normalizePayout. The claim's JSON digest is signed, so the
 *  two must agree field-for-field AND key-order-for-key-order (JSON.stringify follows
 *  insertion order) - a drift here is a 403 on every proposal carrying a payout target. */
export function normalizePayout(raw: unknown): PayoutClaim | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const address = isAddr(r.address) ? getAddress(String(r.address).toLowerCase()) : "";
  const seen = new Set<string>();
  const signers: string[] = [];
  for (const s of Array.isArray(r.signers) ? r.signers : []) {
    if (!isAddr(s) || signers.length >= MAX_SIGNERS) continue;
    const a = getAddress(String(s).toLowerCase());
    if (seen.has(a)) continue;
    seen.add(a);
    signers.push(a);
  }
  const threshold = Math.floor(Number(r.threshold) || 0);
  const label = cap(r.label, 40).trim();
  const delayHours = Math.min(720, Math.max(0, Math.floor(Number(r.delayHours) || 0)));
  if (!address && signers.length === 0) return null;
  return { address, signers, threshold, label, delayHours };
}

/** Must mirror lib/server/dao.ts proposalMessage EXACTLY or the signature won't verify. */
const proposalMessage = (f: {
  author: string; chain: string; token: string; kind: ProposalKind;
  steward: string; requires: string; title: string; choices: string[]; body: string; endsAt: number;
  rerunOf: string; payout: PayoutClaim | null; amountBase: string;
}) =>
  [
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
    `payout: ${digestOf(f.payout)}`,
    `amountBase: ${f.amountBase || "-"}`,
  ].join("\n");
const voteMessage = (voter: string, proposalId: string, choice: number) =>
  `0xvault.fun vote\nvoter: ${getAddress(voter)}\nproposal: ${proposalId}\nchoice: ${choice}`;

export interface ProposeInput {
  chain: string;
  token: string;
  author: string;
  title: string;
  body?: string;
  choices: string[];
  durationSec: number;
  /** Governance track. A CTO stage is sequenced server-side and needs 10% of supply to vote. */
  kind?: ProposalKind;
  /** cto_elect only: the wallet being put forward as steward. */
  steward?: string;
  /** cto_fees / cto_dividend: the id of the PASSED stage this one follows. */
  requires?: string;
  /** The closed round this re-runs. Keeps the earlier answer visible instead of replacing it. */
  rerunOf?: string;
  /** Multisig payout target. A deployed address is re-read on-chain by the server. */
  payout?: unknown;
  /** buyback only: retained funds to spend, in the chain's base asset. */
  amountBase?: string;
}

export async function proposeClient(input: ProposeInput): Promise<ProposalView> {
  // Normalize exactly as the server will, so the signed bytes match - and send the
  // ABSOLUTE endsAt we signed rather than a duration the server would re-derive from
  // its own clock (that would break every signature not delivered within one second).
  const author = getAddress(input.author);
  const token = getAddress(input.token);
  const title = cap(input.title, 140).trim();
  const chain = cap(input.chain, 40);
  const kind: ProposalKind = KINDS.includes(input.kind as ProposalKind) ? (input.kind as ProposalKind) : "standard";
  // lowercase first: getAddress THROWS on a mixed-case address whose checksum is broken,
  // and the server does the same, so skipping it would also change the signed bytes.
  const steward = isAddr(input.steward) ? getAddress(input.steward.toLowerCase()) : "";
  const requires = input.requires ? cap(input.requires, 64) : "";
  const body = cap(input.body, 4000);
  const raw = Array.isArray(input.choices) ? input.choices : [];
  const choices = (raw.length ? raw : ["For", "Against"]).map((c) => cap(c, 60).trim()).filter(Boolean).slice(0, 6);
  // Choice 0 is read as approval by passed(), so a CTO stage gets it forced to "For"
  // BEFORE the digest is taken - the server coerces at the same point, and a list coerced
  // on only one side hashes differently.
  if (kind !== "standard" && choices.length && !/^for$/i.test(choices[0])) choices[0] = "For";
  const rerunOf = input.rerunOf ? cap(input.rerunOf, 64) : "";
  const payout = normalizePayout(input.payout);
  const amountBase = cap(input.amountBase, 30).trim();
  const endsAt = Math.floor(Date.now() / 1000) + Math.floor(input.durationSec);
  const signature = await signMessage(wagmiConfig, {
    message: proposalMessage({ author, chain, token, kind, steward, requires, title, choices, body, endsAt, rerunOf, payout, amountBase }),
  });
  // POST the normalised values, not the raw input: the server re-normalises whatever it
  // receives and rebuilds the message from THAT, so anything sent un-normalised would be
  // hashed differently than what the wallet signed.
  const j = await post({
    action: "propose", author, chain, token, kind, steward, requires, title, choices, body, endsAt,
    rerunOf, payout, amountBase, signature,
  });
  return j.proposal as ProposalView;
}

/** Read a payout address's REAL owners and threshold before you sign. The server answers
 *  from the chain, so a "3/5 multisig" that is actually one EOA is visible up front. */
export async function checkMultisigClient(chain: string, address: string): Promise<MultisigCheck> {
  const q = new URLSearchParams({ chain, multisig: address });
  const r = await fetch(withBase(`/api/dao?${q}`), { cache: "no-store" });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.multisig as MultisigCheck;
}

/** The wallets that voted a takeover through, with whether each one still holds. */
export async function ctoTeamClient(electProposalId: string): Promise<CtoTeamMember[]> {
  const r = await fetch(withBase(`/api/dao?ctoTeam=${encodeURIComponent(electProposalId)}`), { cache: "no-store" });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return (j.team ?? []) as CtoTeamMember[];
}

export async function voteClient(id: string, voter: string, choice: number): Promise<{ proposal: ProposalView; weight: string; historical: boolean }> {
  const signature = await signMessage(wagmiConfig, { message: voteMessage(voter, id, choice) });
  return post({ action: "vote", id, voter, choice, signature });
}

export async function listProposalsClient(chain: string, token?: string, voter?: string): Promise<ProposalView[]> {
  const q = new URLSearchParams({ chain });
  if (token) q.set("token", token);
  if (voter) q.set("voter", voter); // so each card can show the ballot YOU already cast
  const r = await fetch(withBase(`/api/dao?${q}`), { cache: "no-store" });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.proposals as ProposalView[];
}

export async function getProposalClient(id: string, voter?: string): Promise<{ proposal: ProposalView; votes: Vote[]; mine?: Vote }> {
  const q = new URLSearchParams({ id });
  if (voter) q.set("voter", voter);
  const r = await fetch(withBase(`/api/dao?${q}`), { cache: "no-store" });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}
