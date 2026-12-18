// UniLocker (token + LP locker) and UniAirdrop (claimable airdrop pools), the two ownerless /tools contracts.
// Same address on every EVM chain: both are created through the deterministic CREATE2 deployer, so the first person
// to use a tool on a new chain sets it up (one transaction, paid by them), and nobody owns either contract.
import { concat, decodeEventLog, encodeFunctionData, erc20Abi, parseAbi, type Address, type Hex } from "viem";
import { merkleProof, merkleRoot, packList, unpackList, type Drop } from "@/lib/tools/merkle";
import type { BulkChain } from "@/lib/bulk/chains";
import { evmClient, evmConfirm, evmWaitReceipt, type EvmWalletInfo } from "@/lib/client/bulk";
import { toolSend } from "@/lib/client/tools/actions";
import {
  CREATE2_DEPLOYER, UNI_AIRDROP_ABI, UNI_AIRDROP_ADDRESS, UNI_AIRDROP_INITCODE, UNI_LOCKER_ABI, UNI_LOCKER_ADDRESS, UNI_LOCKER_INITCODE, UNI_TOOLS_SALT,
} from "@/lib/generated/uniTools";

export type UniTool = "locker" | "airdrop";
const SPEC = {
  locker: { address: UNI_LOCKER_ADDRESS as Address, initcode: UNI_LOCKER_INITCODE as Hex },
  airdrop: { address: UNI_AIRDROP_ADDRESS as Address, initcode: UNI_AIRDROP_INITCODE as Hex },
} as const;
export const toolAddress = (t: UniTool) => SPEC[t].address;

type Req = { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] };
/** Every tool write: checked on the site's own node first (a refusal comes back in words, before any wallet prompt),
 *  then sent with that node's gas estimate + 30%, so the wallet never estimates against its own node, which may not
 *  have seen the approval of a moment ago yet (the lock then looked "certain to fail" in the wallet). */
async function writeChecked(w: EvmWalletInfo, from: Address, c: BulkChain, req: Req): Promise<Hex> {
  const pub = evmClient(c);
  const call = { account: from, address: req.address, abi: req.abi as never, functionName: req.functionName as never, args: req.args as never };
  await pub.simulateContract(call);
  const gas = await pub.estimateContractGas(call).catch(() => null);
  const data = encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args } as never);
  return toolSend(w, from, c, { to: req.address, data, ...(gas ? { gas: (gas * 13n) / 10n } : {}) });
}
/** After an approval: wait until the site's node sees the allowance (Arc's public nodes trail by a block or two). */
async function allowanceAtLeast(c: BulkChain, token: Address, from: Address, spender: Address, amount: bigint) {
  for (let i = 0; i < 20; i++) {
    const a = await evmClient(c).readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [from, spender] }).catch(() => 0n);
    if (a >= amount) return;
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error("The approval has not shown up on the network yet. Wait a few seconds and press the button again.");
}

/** Is the tool's contract on this chain yet. */
const live = new Set<string>();
export async function isLive(c: BulkChain, t: UniTool): Promise<boolean> {
  if (live.has(`${c.key}:${t}`)) return true; // once there, always there (no owner, no selfdestruct)
  const code = await evmClient(c).getCode({ address: SPEC[t].address }).catch(() => undefined);
  if (code && code !== "0x") live.add(`${c.key}:${t}`);
  return !!code && code !== "0x";
}
/** Can this chain host it at all (the deterministic deployer exists there). */
export async function canSetUp(c: BulkChain): Promise<boolean> {
  const code = await evmClient(c).getCode({ address: CREATE2_DEPLOYER as Address }).catch(() => undefined);
  return !!code && code !== "0x";
}
/** Put the tool's contract on this chain (one transaction from the visitor's wallet; same address everywhere). */
export async function setUp(w: EvmWalletInfo, from: Address, c: BulkChain, t: UniTool): Promise<Hex> {
  const h = await toolSend(w, from, c, { to: CREATE2_DEPLOYER as Address, data: concat([UNI_TOOLS_SALT as Hex, SPEC[t].initcode]) });
  await evmWaitReceipt(c, h);
  if (!(await isLive(c, t))) throw new Error(`The setup transaction landed but the contract is not at ${SPEC[t].address} yet. Try again in a minute.`);
  return h;
}

async function approveIfShort(w: EvmWalletInfo, from: Address, c: BulkChain, token: Address, spender: Address, amount: bigint) {
  const have = await evmClient(c).readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [from, spender] });
  if (have >= amount) return;
  const approve = (v: bigint) => toolSend(w, from, c, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, v] }) });
  // USDT-style tokens refuse to change a non-zero allowance to another non-zero one: set it to 0 first when the
  // straight approve would fail
  if (have > 0n) {
    const straight = await evmClient(c).simulateContract({ account: from, address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] }).then(() => true, () => false);
    if (!straight) await evmWaitReceipt(c, await approve(0n));
  }
  const h = await approve(amount);
  await evmWaitReceipt(c, h);
  await allowanceAtLeast(c, token, from, spender, amount);
}
function eventArg<T>(abi: readonly unknown[], logs: ReadonlyArray<{ data: Hex; topics: readonly Hex[]; address: Address }>, at: Address, name: string, field: string): T {
  for (const l of logs) {
    if (l.address.toLowerCase() !== at.toLowerCase()) continue;
    try { const ev = decodeEventLog({ abi: abi as never, data: l.data, topics: l.topics as never }) as unknown as { eventName: string; args: Record<string, unknown> }; if (ev.eventName === name) return ev.args[field] as T; } catch { /* other event */ }
  }
  throw new Error(`The transaction landed but its ${name} event was not found.`);
}

// ── locker ──
export interface LockView { id: bigint; kind: number; asset: Address; beneficiary: Address; creator: Address; amount: bigint; withdrawn: bigint; tokenId: bigint; start: number; end: number; claimableNow: bigint }
export async function lockToken(w: EvmWalletInfo, from: Address, c: BulkChain, p: { token: Address; amount: bigint; beneficiary: Address; start: number; end: number }): Promise<{ hash: Hex; id: bigint }> {
  const L = SPEC.locker.address;
  await approveIfShort(w, from, c, p.token, L, p.amount);
  const hash = await writeChecked(w, from, c, { address: L, abi: UNI_LOCKER_ABI, functionName: "lockToken", args: [p.token, p.amount, p.beneficiary, BigInt(p.start), BigInt(p.end)] });
  const r = await evmClient(c).waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error("The lock transaction reverted.");
  return { hash, id: eventArg<bigint>(UNI_LOCKER_ABI, r.logs, L, "LockCreated", "id") };
}
const nftAbi = parseAbi(["function getApproved(uint256) view returns (address)", "function approve(address,uint256)", "function ownerOf(uint256) view returns (address)"]);
export async function lockNft(w: EvmWalletInfo, from: Address, c: BulkChain, p: { nft: Address; tokenId: bigint; beneficiary: Address; end: number }): Promise<{ hash: Hex; id: bigint }> {
  const L = SPEC.locker.address;
  const pub = evmClient(c);
  const owner = await pub.readContract({ address: p.nft, abi: nftAbi, functionName: "ownerOf", args: [p.tokenId] }).catch(() => null);
  if (!owner) throw new Error("No position with that id on that contract.");
  if (owner.toLowerCase() !== from.toLowerCase()) throw new Error("That position belongs to another wallet.");
  if ((await pub.readContract({ address: p.nft, abi: nftAbi, functionName: "getApproved", args: [p.tokenId] })).toLowerCase() !== L.toLowerCase()) {
    const a = await toolSend(w, from, c, { to: p.nft, data: encodeFunctionData({ abi: nftAbi, functionName: "approve", args: [L, p.tokenId] }) });
    await evmWaitReceipt(c, a);
  }
  for (let i = 0; i < 20 && (await pub.readContract({ address: p.nft, abi: nftAbi, functionName: "getApproved", args: [p.tokenId] }).catch(() => "0x")).toLowerCase() !== L.toLowerCase(); i++) await new Promise((r) => setTimeout(r, 700));
  const hash = await writeChecked(w, from, c, { address: L, abi: UNI_LOCKER_ABI, functionName: "lockNft", args: [p.nft, p.tokenId, p.beneficiary, BigInt(p.end)] });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error("The lock transaction reverted.");
  return { hash, id: eventArg<bigint>(UNI_LOCKER_ABI, r.logs, L, "LockCreated", "id") };
}
export async function readLock(c: BulkChain, id: bigint): Promise<LockView | null> {
  const v = await evmClient(c).readContract({ address: SPEC.locker.address, abi: UNI_LOCKER_ABI, functionName: "lockInfo", args: [id] as never }).catch(() => null) as null | Omit<LockView, "id" | "start" | "end"> & { start: bigint; end: bigint };
  if (!v || v.asset === "0x0000000000000000000000000000000000000000") return null;
  return { ...v, id, start: Number(v.start), end: Number(v.end) };
}
/** Every lock listed under `who`, read in one multicall (one request instead of one per lock). */
export async function locksOf(c: BulkChain, who: Address): Promise<LockView[]> {
  const pub = evmClient(c);
  const ids = [...new Set(await pub.readContract({ address: SPEC.locker.address, abi: UNI_LOCKER_ABI, functionName: "locksOf", args: [who, 0n, 200n] as never }) as readonly bigint[])];
  if (!ids.length) return [];
  const got = await pub.multicall({ allowFailure: true, contracts: ids.map((id) => ({ address: SPEC.locker.address, abi: UNI_LOCKER_ABI as never, functionName: "lockInfo", args: [id] })) }).catch(() => null);
  const views = got ? got.map((r, i) => (r.status === "success" ? { ...(r.result as unknown as Omit<LockView, "id" | "start" | "end"> & { start: bigint; end: bigint }), id: ids[i] } : null))
    .filter((v): v is Omit<LockView, "start" | "end"> & { start: bigint; end: bigint } => !!v).map((v) => ({ ...v, start: Number(v.start), end: Number(v.end) }))
    : (await Promise.all(ids.map((id) => readLock(c, id)))).filter((x): x is LockView => !!x);
  return views.reverse();
}
export async function lockerCall(w: EvmWalletInfo, from: Address, c: BulkChain, fn: "withdraw" | "collectFees" | "extend" | "transferLock", args: readonly unknown[]): Promise<Hex> {
  const h = await writeChecked(w, from, c, { address: SPEC.locker.address, abi: UNI_LOCKER_ABI, functionName: fn, args });
  await evmConfirm(c, h);
  return h;
}

// ── airdrop ──
export { merkleProof, merkleRoot, packList, unpackList, type Drop };

export interface PoolView { id: bigint; token: Address; creator: Address; root: Hex; total: bigint; claimed: bigint; end: number; createdBlock: bigint; reclaimed: boolean }
const CHUNK = 800; // entries per publish transaction (~29 KB of calldata)
export async function createAirdrop(w: EvmWalletInfo, from: Address, c: BulkChain, p: { token: Address; list: Drop[]; end: number }, onStep: (s: string) => void): Promise<{ id: bigint; hashes: Hex[] }> {
  const A = SPEC.airdrop.address;
  const total = p.list.reduce((s, d) => s + d.amount, 0n);
  onStep("Approving the token");
  await approveIfShort(w, from, c, p.token, A, total);
  onStep("Creating the pool");
  const hash = await writeChecked(w, from, c, { address: A, abi: UNI_AIRDROP_ABI, functionName: "create", args: [p.token, total, merkleRoot(p.list), BigInt(p.end)] });
  const r = await evmClient(c).waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error("Creating the pool reverted.");
  const id = eventArg<bigint>(UNI_AIRDROP_ABI, r.logs, A, "PoolCreated", "id");
  const hashes: Hex[] = [hash];
  for (let i = 0; i < p.list.length; i += CHUNK) {
    onStep(`Publishing the list (${Math.min(i + CHUNK, p.list.length)} of ${p.list.length})`);
    const h = await writeChecked(w, from, c, { address: A, abi: UNI_AIRDROP_ABI, functionName: "publish", args: [id, packList(p.list.slice(i, i + CHUNK))] });
    await evmWaitReceipt(c, h); hashes.push(h);
  }
  return { id, hashes };
}
export async function readPool(c: BulkChain, id: bigint): Promise<PoolView | null> {
  const v = await evmClient(c).readContract({ address: SPEC.airdrop.address, abi: UNI_AIRDROP_ABI, functionName: "pool", args: [id] as never }).catch(() => null) as null | Omit<PoolView, "id" | "end"> & { end: bigint };
  if (!v || v.token === "0x0000000000000000000000000000000000000000") return null;
  return { ...v, id, end: Number(v.end) };
}
const listChunkEvent = parseAbi(["event ListChunk(uint256 indexed id, bytes packed)"])[0];
/** Rebuild the pool's list from its ListChunk logs (from the creation block on, until the amounts add up). */
export async function poolList(c: BulkChain, p: PoolView): Promise<Drop[]> {
  const pub = evmClient(c);
  const head = await pub.getBlockNumber();
  const out: Drop[] = [];
  let sum = 0n;
  for (let from = p.createdBlock, span = 2_000n; from <= head && sum < p.total; from += span) {
    const to = from + span - 1n > head ? head : from + span - 1n;
    const logs = await pub.getLogs({ address: SPEC.airdrop.address, event: listChunkEvent, args: { id: p.id }, fromBlock: from, toBlock: to });
    for (const l of logs) for (const d of unpackList(l.args.packed as Hex)) { out.push(d); sum += d.amount; }
    if (from - p.createdBlock > 200_000n) break;
  }
  if (merkleRoot(out) !== p.root) throw new Error("The published list does not match the pool yet (the creator may still be publishing it).");
  return out;
}
export async function claimDrop(w: EvmWalletInfo, from: Address, c: BulkChain, p: PoolView, list: Drop[], index: number): Promise<Hex> {
  const h = await writeChecked(w, from, c, { address: SPEC.airdrop.address, abi: UNI_AIRDROP_ABI, functionName: "claim", args: [p.id, BigInt(index), list[index].account, list[index].amount, merkleProof(list, index)] });
  await evmWaitReceipt(c, h);
  return h;
}
export async function isClaimed(c: BulkChain, id: bigint, index: number): Promise<boolean> {
  return evmClient(c).readContract({ address: SPEC.airdrop.address, abi: UNI_AIRDROP_ABI, functionName: "isClaimed", args: [id, BigInt(index)] as never }) as Promise<boolean>;
}
export async function poolsOf(c: BulkChain, who: Address): Promise<PoolView[]> {
  const ids = await evmClient(c).readContract({ address: SPEC.airdrop.address, abi: UNI_AIRDROP_ABI, functionName: "poolsOf", args: [who, 0n, 100n] as never }) as readonly bigint[];
  return (await Promise.all(ids.map((id) => readPool(c, id)))).filter((x): x is PoolView => !!x).reverse();
}
export async function reclaim(w: EvmWalletInfo, from: Address, c: BulkChain, id: bigint): Promise<Hex> {
  const h = await writeChecked(w, from, c, { address: SPEC.airdrop.address, abi: UNI_AIRDROP_ABI, functionName: "reclaim", args: [id] });
  await evmWaitReceipt(c, h);
  return h;
}
