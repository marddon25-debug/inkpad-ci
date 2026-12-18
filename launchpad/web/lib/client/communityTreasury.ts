"use client";
// Chain calls for the opt-in community treasury (lib/communityTreasury.ts has the pure rules). Reads go
// through the shared Arc public client (Multicall3-batched); writes through the connected wallet.
import { decodeEventLog, erc20Abi, getAddress, zeroAddress, type Address, type Hex } from "viem";
import { writeContract, waitForTransactionReceipt, getAccount } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { pub } from "@/lib/client/dividends";
import { communityTreasuryAbi } from "@/lib/generated/communityTreasury.abi";
import { communityTreasuryFactoryAbi } from "@/lib/generated/communityTreasuryFactory.abi";
import { CT_FACTORY, ctBisectMax, ctSaleFloor, type CtConfig, type CtDisclosure, type CtKind, type CtProposal } from "@/lib/communityTreasury";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const T = communityTreasuryAbi;

export interface CtSummary {
  treasury: Address;
  token: Address;
  creator: Address;
  disclosure: CtDisclosure;
  config: CtConfig;
  insiders: Address[];
  ownedTokens: bigint;
  ownedUsdc: bigint;
  totalLocked: bigint;
  totalSupply: bigint;
  symbol: string;
  proposalCount: number;
}

async function send(address: Address, abi: typeof T | typeof communityTreasuryFactoryAbi | typeof erc20Abi, functionName: string, args: readonly unknown[]) {
  const account = getAccount(wagmiConfig).address;
  if (!account) throw new Error("Connect a wallet.");
  const hash = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account, address, abi: abi as typeof T, functionName: functionName as "lock", args: args as [bigint] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 300 });
  if (rc.status !== "success") throw new Error(`${functionName} reverted.`);
  return rc;
}

/** The treasury bound to `token`, or null (factory not configured / no treasury). */
export async function treasuryOf(token: Address): Promise<Address | null> {
  if (!CT_FACTORY) return null;
  const t = (await pub.readContract({ address: CT_FACTORY, abi: communityTreasuryFactoryAbi, functionName: "treasuryOf", args: [token] })) as Address;
  return t === zeroAddress ? null : t;
}

export async function readTreasury(treasury: Address): Promise<CtSummary> {
  const r = <N extends string>(functionName: N) => pub.readContract({ address: treasury, abi: T, functionName: functionName as "token" }) as Promise<unknown>;
  const [token, creator, disclosure, config, insiders, ownedTokens, ownedUsdc, totalLocked, count] = await Promise.all([
    r("token"), r("creator"), r("disclosure"), r("config"), r("insiderList"), r("ownedTokens"), r("ownedUsdc"), r("totalLocked"), r("proposalCount"),
  ]);
  const [totalSupply, symbol] = await Promise.all([
    pub.readContract({ address: token as Address, abi: erc20Abi, functionName: "totalSupply" }),
    pub.readContract({ address: token as Address, abi: erc20Abi, functionName: "symbol" }).catch(() => "tokens"),
  ]);
  const c = config as Record<keyof CtConfig, number>;
  return {
    treasury,
    token: token as Address,
    creator: creator as Address,
    disclosure: disclosure as CtDisclosure,
    config: { votingDelay: c.votingDelay, votingPeriod: c.votingPeriod, timelock: c.timelock, executionWindow: c.executionWindow, quorumBps: c.quorumBps, proposalThresholdBps: c.proposalThresholdBps, maxSpendBps: c.maxSpendBps },
    insiders: insiders as Address[],
    ownedTokens: ownedTokens as bigint,
    ownedUsdc: ownedUsdc as bigint,
    totalLocked: totalLocked as bigint,
    totalSupply,
    symbol,
    proposalCount: Number(count),
  };
}

export async function readProposals(treasury: Address, count: number): Promise<CtProposal[]> {
  const ids = Array.from({ length: count }, (_, i) => count - 1 - i).slice(0, 50); // newest first, last 50
  const rows = await Promise.all(ids.map((id) => pub.readContract({ address: treasury, abi: T, functionName: "getProposal", args: [BigInt(id)] })));
  return rows.map((p, i) => {
    const x = p as unknown as Record<string, unknown>;
    return {
      id: ids[i],
      kind: Number(x.kind) as CtKind,
      executed: x.executed as boolean,
      canceled: x.canceled as boolean,
      proposer: x.proposer as Address,
      payee: x.payee as Address,
      snapshot: Number(x.snapshot),
      voteEnd: Number(x.voteEnd),
      eta: Number(x.eta),
      expiresAt: Number(x.expiresAt),
      amount: x.amount as bigint,
      minUsdcOut: x.minUsdcOut as bigint,
      quorumVotes: x.quorumVotes as bigint,
      forVotes: x.forVotes as bigint,
      againstVotes: x.againstVotes as bigint,
    };
  });
}

export interface CtMine { locked: bigint; unlockableAt: number; balance: bigint; rewardsUsdc: bigint; rewardsToken: bigint; insider: boolean; voted: Record<number, boolean> }

export async function readMine(s: CtSummary, who: Address, proposalIds: number[]): Promise<CtMine> {
  const [locked, unlockableAt, balance, rewards, insider, ...voted] = await Promise.all([
    pub.readContract({ address: s.treasury, abi: T, functionName: "lockedOf", args: [who] }),
    pub.readContract({ address: s.treasury, abi: T, functionName: "unlockableAt", args: [who] }),
    pub.readContract({ address: s.token, abi: erc20Abi, functionName: "balanceOf", args: [who] }),
    pub.readContract({ address: s.treasury, abi: T, functionName: "rewardsOf", args: [who] }),
    pub.readContract({ address: s.treasury, abi: T, functionName: "isInsider", args: [who] }),
    ...proposalIds.map((id) => pub.readContract({ address: s.treasury, abi: T, functionName: "hasVoted", args: [BigInt(id), who] })),
  ]);
  const [rq, rt] = rewards as readonly [bigint, bigint];
  return {
    locked: locked as bigint,
    unlockableAt: Number(unlockableAt),
    balance: balance as bigint,
    rewardsUsdc: rq,
    rewardsToken: rt,
    insider: insider as boolean,
    voted: Object.fromEntries(proposalIds.map((id, i) => [id, voted[i] as boolean])),
  };
}

/** Step 1 of an opted-in launch: the PENDING treasury (token bound after launchAndBundle). Returns its address. */
export async function createPendingTreasury(launcher: Address, config: CtConfig, disclosure: CtDisclosure, insiders: Address[]): Promise<Address> {
  if (!CT_FACTORY) throw new Error("Community treasury factory is not configured.");
  const rc = await send(CT_FACTORY, communityTreasuryFactoryAbi, "create", [launcher, zeroAddress, config, disclosure, insiders]);
  for (const log of rc.logs) {
    if (getAddress(log.address) !== CT_FACTORY) continue;
    try {
      const ev = decodeEventLog({ abi: communityTreasuryFactoryAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (ev.eventName === "TreasuryCreated") return getAddress((ev.args as { treasury: Address }).treasury);
    } catch { /* another event */ }
  }
  throw new Error("Treasury created but its address was not in the receipt.");
}

export const bindTreasury = (treasury: Address, token: Address) => send(treasury, T, "bind", [token]);

export async function lockTokens(s: CtSummary, amount: bigint) {
  const owner = getAccount(wagmiConfig).address;
  if (!owner) throw new Error("Connect a wallet.");
  const allowance = await pub.readContract({ address: s.token, abi: erc20Abi, functionName: "allowance", args: [owner, s.treasury] });
  // Exact-amount approval to the treasury only (never unlimited); the lock spends it in full.
  if (allowance < amount) await send(s.token, erc20Abi, "approve", [s.treasury, amount]);
  return send(s.treasury, T, "lock", [amount]);
}

export const unlockTokens = (s: CtSummary, amount: bigint) => send(s.treasury, T, "unlock", [amount]);
export const claimTreasuryRewards = (s: CtSummary) => send(s.treasury, T, "claimRewards", []);
export const castVote = (s: CtSummary, id: number, support: boolean) => send(s.treasury, T, "castVote", [BigInt(id), support]);
export const executeProposal = (s: CtSummary, id: number) => send(s.treasury, T, "execute", [BigInt(id)]);

/** The USDC a sale proposal would pay out RIGHT NOW, through the treasury's own execution path (venue, hook fees,
 *  app fee): `executeAtLeast(id, m)` simulates OK iff the live payout is >= m, so a bisection over `m` finds it
 *  without a separate quoter. Throws when even the voted floor no longer clears. */
export async function liveSaleQuote(s: CtSummary, id: number, floor: bigint): Promise<bigint> {
  const account = getAccount(wagmiConfig).address;
  if (!account) throw new Error("Connect a wallet.");
  const ok = (m: bigint) =>
    pub.simulateContract({ account, address: s.treasury, abi: T, functionName: "executeAtLeast", args: [BigInt(id), m] }).then(() => true, () => false);
  return ctBisectMax(ok, floor);
}

/** Execute a passed proposal. A sale is priced at the live quote minus `slippageBps` (never below the voted
 *  floor), so a sandwich cannot push it down to the floor; sends and USDC spends just execute. */
export async function executeAtLive(s: CtSummary, p: CtProposal, slippageBps = 50) {
  if (p.kind !== 0) return executeProposal(s, p.id);
  const live = await liveSaleQuote(s, p.id, p.minUsdcOut);
  return send(s.treasury, T, "executeAtLeast", [BigInt(p.id), ctSaleFloor(live, p.minUsdcOut, slippageBps)]);
}
export const cancelProposal = (s: CtSummary, id: number) => send(s.treasury, T, "cancel", [BigInt(id)]);
export const propose = (s: CtSummary, kind: CtKind, amount: bigint, minUsdcOut: bigint, payee: Address, description: string) =>
  send(s.treasury, T, "propose", [kind, amount, minUsdcOut, payee, description]);

/** Proposal descriptions live only in the ProposalCreated event (the contract stores their hash). Best effort:
 *  an RPC that refuses the log range just leaves the descriptions out; the on-chain fields still render. */
export async function readDescriptions(treasury: Address): Promise<Record<number, string>> {
  try {
    const logs = await pub.getContractEvents({ address: treasury, abi: T, eventName: "ProposalCreated", fromBlock: 0n });
    return Object.fromEntries(logs.map((l) => {
      const a = l.args as { id?: bigint; description?: string };
      return [Number(a.id ?? -1n), a.description ?? ""];
    }));
  } catch {
    return {};
  }
}
