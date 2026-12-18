// HOLDER REWARDS on ElysPad launches (owner 2026-11-05: "the bundle claim rewards for holders"). No new contract: pad
// v3.2 already pays them. A creator who picks a creator tax and a "Holders" share on the create page gets a per-token
// RewardsVault from the Launchpad (Launchpad.vaultOf(token)); the token reports every balance to it, the v4 hook pays the
// creator tax into it, `distribute()` (anyone) books the holders' share, and each holder claims it in the quote (WHYPE on
// Elysium). The pool, the locker, the fee recipient and the v4 PoolManager are excluded at launch, so the liquidity never
// dilutes holders. Launches made without a holders share have no vault (vaultOf = 0) and cannot get one later.
//
// viem only, no "@/" imports: the bundle panel and the token card run it in the browser against ElysPad's /rpc, and the
// fork proof runs these same functions from node.
import { createPublicClient, encodeFunctionData, http, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ELYSIUM_CHAIN_ID = 99901;
const clients = new Map<string, PublicClient>();
function elysiumClient(rpc: string): PublicClient {
  let c = clients.get(rpc);
  if (!c) {
    c = createPublicClient({ chain: { id: ELYSIUM_CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }, transport: http(rpc, { batch: { batchSize: 20 }, retryCount: 2, timeout: 15_000 }) }) as PublicClient;
    clients.set(rpc, c);
  }
  return c;
}

export const ELYSPAD_LAUNCHPAD: Address = "0x24b5bCB1791e5f5356e4F4C614F5731820373FBC";
const PAD = parseAbi(["function vaultOf(address) view returns (address)"]);
export const REWARDS_VAULT_ABI = parseAbi([
  "function quote() view returns (address)",
  "function withdrawableOf(address) view returns (uint256)",
  "function claim() returns (uint256)",
  "function claimFor(address holder) returns (uint256)",
  "function distribute()",
  "function holdersBps() view returns (uint16)",
  "function reservedQuote() view returns (uint256)",
]);
const WRAPPED = parseAbi(["function withdraw(uint256)"]);
/** Elysium's wrapped HYPE: a claim paid in it is unwrapped to native HYPE in the same go (sweeps move HYPE, not WHYPE). */
export const ELYSIUM_WHYPE: Address = "0xba876237b0f021a6c6d852d6c26e107997cc5e81";

/** `vault`: the contract a holder claims from (the RewardsVault, or for "boxa" the token's hook). */
export type HolderRewards = { token: Address; vault: Address; quote: Address; holdersBps: number; kind?: "vault" | "boxa" };

// BOXA-launched tokens (owner 2026-11-06, $ELYSPAD 0x75fd: "there are holders rewards .. when i rescan and collect it
// doesn't collect anything"): Boxa's "uni" hooks pay holders their share of the trade tax themselves, in native HYPE. Read
// from boxa.club's own code + on chain: the TOKEN reports `rewardsOf(holder)` and its `hook()`; the holder calls
// `hook.claimRewards(token, recipient)` (~106k gas); the split is `hook.pools(hook.poolOf(token)).holdersBps`. No
// distribute step: the hook books rewards as trades happen.
const BOXA_TOKEN = parseAbi(["function hook() view returns (address)", "function rewardsOf(address) view returns (uint256)"]);
const BOXA_HOOK = parseAbi([
  "function poolOf(address) view returns (bytes32)",
  "function pools(bytes32) view returns (address token, address quote, address creator, address pendingCreator, uint16 creatorBps, uint16 buybackBps, uint16 holdersBps, uint16 extraCutBps, uint24 buyExtraPips, uint24 sellExtraPips, uint64 launchTime, bool antiSnipe, bool quoteIs0)",
  "function claimRewards(address token, address recipient)",
]);
const NATIVE: Address = "0x0000000000000000000000000000000000000000";

/** A Boxa launch's holder rewards (token.hook() + token.rewardsOf), or null when the token isn't one / pays holders 0. */
export async function boxaHolderRewardsOf(rpc: string, token: Address): Promise<HolderRewards | null> {
  const p = elysiumClient(rpc);
  const hook = await p.readContract({ address: token, abi: BOXA_TOKEN, functionName: "hook" }).catch(() => null);
  if (!hook || BigInt(hook) === 0n) return null;
  const ok = await p.readContract({ address: token, abi: BOXA_TOKEN, functionName: "rewardsOf", args: [NATIVE] }).then(() => true, () => false);
  if (!ok) return null;
  const id = await p.readContract({ address: hook as Address, abi: BOXA_HOOK, functionName: "poolOf", args: [token] }).catch(() => null);
  const pool = id ? await p.readContract({ address: hook as Address, abi: BOXA_HOOK, functionName: "pools", args: [id] }).catch(() => null) : null;
  const bps = pool ? Number(pool[6]) : 0;
  if (pool && bps === 0) return null;
  return { token, vault: hook as Address, quote: pool ? (pool[1] as Address) : NATIVE, holdersBps: bps, kind: "boxa" };
}
export type HolderOwed = { address: Address; secret: Hex; amount: bigint };

/** The token's holder-rewards vault, or null when the launch has none (not an ElysPad launch, or no holders share). */
export async function holderRewardsOf(rpc: string, launchpad: Address, token: Address): Promise<HolderRewards | null> {
  const p = elysiumClient(rpc);
  const vault = await p.readContract({ address: launchpad, abi: PAD, functionName: "vaultOf", args: [token] }).catch(() => null);
  if (!vault || BigInt(vault) === 0n) return boxaHolderRewardsOf(rpc, token);
  const [quote, bps] = await Promise.all([
    p.readContract({ address: vault, abi: REWARDS_VAULT_ABI, functionName: "quote" }),
    p.readContract({ address: vault, abi: REWARDS_VAULT_ABI, functionName: "holdersBps" }).catch(() => 0),
  ]);
  return { token, vault, quote: quote as Address, holdersBps: Number(bps), kind: "vault" };
}

/** What each wallet can claim now. */
export async function readHolderOwed(rpc: string, r: HolderRewards, wallets: readonly { address: Address; secret: Hex }[]): Promise<HolderOwed[]> {
  const p = elysiumClient(rpc);
  return Promise.all(wallets.map(async (w) => ({
    address: w.address, secret: w.secret,
    amount: (await (r.kind === "boxa"
      ? p.readContract({ address: r.token, abi: BOXA_TOKEN, functionName: "rewardsOf", args: [w.address] })
      : p.readContract({ address: r.vault, abi: REWARDS_VAULT_ABI, functionName: "withdrawableOf", args: [w.address] })).catch(() => 0n)) as bigint,
  })));
}

/** The calls one holder makes to collect: claim(), then unwrap what it paid when it pays wrapped HYPE. A Boxa launch:
 *  one hook.claimRewards(token, recipient), paid to `recipient` (the holder itself). */
export function holderClaimCalls(r: HolderRewards, amount: bigint, recipient?: Address): { to: Address; data: Hex; gas?: bigint }[] {
  if (r.kind === "boxa") {
    if (!recipient) throw new Error("A Boxa rewards claim needs the holder's address.");
    return [{ to: r.vault, data: encodeFunctionData({ abi: BOXA_HOOK, functionName: "claimRewards", args: [r.token, recipient] }) }];
  }
  const calls: { to: Address; data: Hex; gas?: bigint }[] = [{ to: r.vault, data: encodeFunctionData({ abi: REWARDS_VAULT_ABI, functionName: "claim" }) }];
  if (r.quote.toLowerCase() === ELYSIUM_WHYPE && amount > 0n) calls.push({ to: r.quote, data: encodeFunctionData({ abi: WRAPPED, functionName: "withdraw", args: [amount] }), gas: 60_000n });
  return calls;
}

/** The shared sender (lib/elysium/bundleClaims.ts: retries, nonce numbering, gas check, receipt wait), loaded when a
 *  claim is made, so this file still imports with plain node (scripts/elysium-holder-rewards.test.mjs). */
const sender = () => import("./bundleClaims");
type SendRaw = (raw: Hex) => Promise<Hex>;

/** One bundle wallet collects its holder rewards, signed with its own key (claim + unwrap, nonces in order). `send`: how
 *  a signed tx goes out (the page passes market.ts elysiumSendRaw); default: `rpc`. */
export async function claimHolder(rpc: string, r: HolderRewards, w: HolderOwed, send?: SendRaw): Promise<Hex[]> {
  const p = elysiumClient(rpc);
  const { signAndSend, waitReceipt, ELYSIUM_RECEIPT_MS } = await sender();
  const me = privateKeyToAccount(w.secret).address;
  // the unwrap can't be estimated before the claim lands (the WHYPE isn't there yet): it has a fixed gas
  const txs = holderClaimCalls(r, w.amount, me).map((c) => ({ to: c.to, data: c.data, value: 0n, gas: c.gas }));
  const { hashes } = await signAndSend(p, { secret: w.secret, chainId: ELYSIUM_CHAIN_ID, txs, send: send ?? ((raw) => p.sendRawTransaction({ serializedTransaction: raw })) });
  const rcs = await Promise.all(hashes.map((hash) => waitReceipt(p, hash, { timeoutMs: ELYSIUM_RECEIPT_MS, pollMs: 1_500 })));
  if (rcs.some((x) => x.status !== "success")) throw new Error("The rewards claim reverted.");
  return hashes;
}

/** Creator tax paid into the vault but not yet shared out (`distribute()` books it, anyone may call it). */
export async function pendingOf(rpc: string, r: HolderRewards): Promise<bigint> {
  if (r.kind === "boxa") return 0n; // Boxa's hook books holder rewards itself; there is nothing to share out
  const p = elysiumClient(rpc);
  const [bal, reserved] = await Promise.all([
    p.readContract({ address: r.quote, abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [r.vault] }),
    p.readContract({ address: r.vault, abi: REWARDS_VAULT_ABI, functionName: "reservedQuote" }),
  ]);
  return (bal as bigint) > (reserved as bigint) ? (bal as bigint) - (reserved as bigint) : 0n;
}

/** Shares out the pending creator tax (one `distribute()`), signed by `w` (any bundle wallet). */
export async function distributeFrom(rpc: string, r: HolderRewards, w: { secret: Hex }, send?: SendRaw): Promise<Hex> {
  if (r.kind === "boxa") throw new Error("Boxa shares rewards out by itself.");
  const p = elysiumClient(rpc);
  const { signAndSend, waitReceipt, ELYSIUM_RECEIPT_MS } = await sender();
  const data = encodeFunctionData({ abi: REWARDS_VAULT_ABI, functionName: "distribute" });
  const { hashes: [hash] } = await signAndSend(p, { secret: w.secret, chainId: ELYSIUM_CHAIN_ID, txs: [{ to: r.vault, data, value: 0n }], send: send ?? ((raw) => p.sendRawTransaction({ serializedTransaction: raw })) });
  const rc = await waitReceipt(p, hash, { timeoutMs: ELYSIUM_RECEIPT_MS, pollMs: 1_500 });
  if (rc.status !== "success") throw new Error("Sharing out the rewards reverted.");
  return hash;
}

/** Many wallets, `parallel` at a time (a queue: one slow wallet holds one slot); each stands or falls alone. */
export async function claimHolderMany(rpc: string, r: HolderRewards, rows: readonly HolderOwed[], parallel = 24, send?: SendRaw, sendBatch?: (raws: readonly Hex[]) => Promise<({ hash: Hex } | { error: unknown })[]>): Promise<{ ok: Address[]; failed: { address: Address; error: unknown }[] }> {
  // with sendBatch: every wallet's claim in ONE burst, landing together (owner 2026-11-08: "needs everything to land at once")
  if (sendBatch && send) {
    const { claimBurst } = await sender();
    return claimBurst(rpc, rows.map((w) => ({ address: w.address, secret: w.secret, txs: holderClaimCalls(r, w.amount, privateKeyToAccount(w.secret).address).map((c) => ({ to: c.to, data: c.data, value: 0n, gas: c.gas })) })), sendBatch, send);
  }
  const { pool } = await sender();
  const ok: Address[] = [], failed: { address: Address; error: unknown }[] = [];
  await pool(rows, parallel, (w) => claimHolder(rpc, r, w, send).then(() => { ok.push(w.address); }, (error) => { failed.push({ address: w.address, error }); }));
  return { ok, failed };
}
