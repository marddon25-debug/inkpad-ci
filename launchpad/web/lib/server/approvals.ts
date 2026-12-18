import "server-only";
import { getAddress, parseAbiItem, type Address } from "viem";
import { clientsFor } from "./client";
import { chainWirings } from "./padWiring";
import type { Approval, ApprovalScan } from "../approvalTypes";
import { MULTICALL3 } from "./cache";

// Token-approval scanner: every ERC-20 allowance the wallet has ever granted and has not
// since zeroed. An approval is a standing permission for another contract to move that
// token out of the wallet, so a stale one from a dapp you used once is a live risk that
// outlives the visit - this is what lets someone find and cancel them.
//
// How the list is built (and why it is trustworthy):
//   1. `Approval(owner, spender, value)` logs filtered by owner, across ALL contracts.
//      That is history - it says what was granted, not what is still granted.
//   2. Every (token, spender) pair is then re-read with `allowance(owner, spender)`.
//      Only a CURRENT non-zero allowance is shown. Revoked or spent approvals disappear
//      on their own, so nobody is told to cancel something that is already gone.
// Nothing here signs or sends anything; revoking is a transaction the user's own wallet
// makes, from the client.

const APPROVAL_EVENT = parseAbiItem("event Approval(address indexed owner, address indexed spender, uint256 value)");

const erc20Abi = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

/** At or above this, an allowance is effectively unlimited (the common max-uint pattern,
 *  and anything of this size is unbounded in practice regardless of the exact constant). */
const UNLIMITED = 2n ** 128n;
const MAX_PAIRS = 400; // bound the work a single wallet can ask of the server


const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

export async function scanApprovals(chainKey: string, owner: string): Promise<ApprovalScan> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(owner)) throw bad("bad address");
  const who = getAddress(owner) as Address;
  const c = clientsFor(chainKey);

  // Blockscout serves keyless full-history getLogs; a bare public RPC does not, so on
  // those chains the scan can only start at the launchpad's deploy block.
  const fullHistory = !!c.blockscout;
  const fromBlock = fullHistory ? 0n : c.fromBlock;

  let logs: { address: string; args: { spender?: string }; blockNumber: bigint }[] = [];
  try {
    logs = (await c.logClient.getLogs({
      event: APPROVAL_EVENT,
      args: { owner: who },
      fromBlock,
      toBlock: "latest",
    })) as any[];
  } catch {
    // A chain whose log source refuses the scan yields nothing to show. Report that as
    // "we could not look" (fullHistory: false) rather than as an empty, reassuring list.
    return { approvals: [], truncated: false, fullHistory: false };
  }

  // Latest log wins per (token, spender) - only the pair matters, the value is re-read.
  const pairs = new Map<string, { token: Address; spender: Address; block: number }>();
  for (const l of logs) {
    const spender = l.args?.spender;
    if (!spender) continue;
    const token = getAddress(l.address) as Address;
    const sp = getAddress(spender) as Address;
    pairs.set(`${token}:${sp}`, { token, spender: sp, block: Number(l.blockNumber) });
  }
  const all = [...pairs.values()].sort((a, b) => b.block - a.block);
  const truncated = all.length > MAX_PAIRS;
  const list = all.slice(0, MAX_PAIRS);
  if (list.length === 0) return { approvals: [], truncated, fullHistory };

  // Re-read the CURRENT allowance for each pair (plus token metadata) in one multicall.
  const tokens = [...new Set(list.map((p) => p.token))];
  const contracts = [
    ...list.map((p) => ({ address: p.token, abi: erc20Abi as any, functionName: "allowance", args: [who, p.spender] })),
    ...tokens.map((t) => ({ address: t, abi: erc20Abi as any, functionName: "symbol" })),
    ...tokens.map((t) => ({ address: t, abi: erc20Abi as any, functionName: "decimals" })),
    ...tokens.map((t) => ({ address: t, abi: erc20Abi as any, functionName: "balanceOf", args: [who] })),
  ];
  let results: { status: string; result?: unknown }[];
  try {
    results = (await c.publicClient.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3 })) as any[];
  } catch {
    throw bad("could not read allowances on this chain", 503);
  }

  const n = list.length;
  const meta = new Map(
    tokens.map((t, i) => [
      t,
      {
        symbol: (results[n + i]?.result as string) ?? "?",
        decimals: Number(results[n + tokens.length + i]?.result ?? 18),
        balance: (results[n + tokens.length * 2 + i]?.result as bigint) ?? 0n,
      },
    ]),
  );

  // Our own contracts, so the UI can say "this is the app you're using" instead of
  // leaving the user to guess whether an address is hostile.
  const known = new Map<string, string>([
    [c.addr.router.toLowerCase(), "0xvault router (trading)"],
    [c.addr.launchpad.toLowerCase(), "0xvault launchpad (bonding curve)"],
    [c.addr.locker.toLowerCase(), "0xvault LP locker"],
  ]);
  const vault = c.cfg.contracts.presaleVault;
  if (vault) known.set(vault.toLowerCase(), "0xvault presale vault");
  // Tokens launched before a redeploy trade through the pad that launched them, so a user
  // can hold approvals for an earlier pad's router too.
  for (const w of await chainWirings(c).catch(() => [])) {
    if (w.current) continue;
    if (!known.has(w.router.toLowerCase())) known.set(w.router.toLowerCase(), "0xvault router (earlier launches)");
    if (!known.has(w.pad.toLowerCase())) known.set(w.pad.toLowerCase(), "0xvault launchpad (earlier launches)");
    if (!known.has(w.locker.toLowerCase())) known.set(w.locker.toLowerCase(), "0xvault LP locker (earlier launches)");
  }

  const approvals: Approval[] = [];
  list.forEach((p, i) => {
    const r = results[i];
    if (r?.status !== "success") return; // not an ERC-20, or the read failed - skip rather than guess
    const allowance = r.result as bigint;
    if (allowance <= 0n) return; // already revoked or fully spent
    const m = meta.get(p.token)!;
    approvals.push({
      token: p.token,
      symbol: m.symbol,
      decimals: m.decimals,
      spender: p.spender,
      allowance: allowance.toString(),
      unlimited: allowance >= UNLIMITED,
      balance: m.balance.toString(),
      known: known.get(p.spender.toLowerCase()),
      lastBlock: p.block,
    });
  });

  // Riskiest first: unlimited allowances on tokens you actually hold.
  approvals.sort((a, b) => {
    const risk = (x: Approval) => (BigInt(x.balance) > 0n ? 2 : 0) + (x.unlimited ? 1 : 0);
    return risk(b) - risk(a) || b.lastBlock - a.lastBlock;
  });
  return { approvals, truncated, fullHistory };
}
