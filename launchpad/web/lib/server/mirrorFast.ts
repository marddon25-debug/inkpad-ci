// Hub v2 fast mint vouchers (contracts/src/mirror/MirrorHubBase.sol `fastMint`): a deposit into the
// UniPad vault on Robinhood Chain is final there in seconds, but its CCIP MINT reaches Arc ~40 min
// later. This checks the deposit ON the home chain (its receipt, from the vault, a listed stock, to an
// Arc address) and signs a voucher the depositor submits on Arc to receive the Uni token at once; the
// CCIP MINT then confirms it. The key (MIRROR_FAST_KEY) can only sign; the hub caps what unconfirmed
// vouchers can ever mint per mirror (fastCap) and never lets unconfirmed supply unlock real stock.
import { createPublicClient, encodeAbiParameters, fallback, getAddress, http, keccak256, nonceManager, parseEventLogs, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { MIRROR_EVM_SOURCES, mirrorDeploymentFor } from "@/lib/mirrors";

export class FastError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

const ARC = 5042;
const VOUCHER_S = 15 * 60;
const depositedAbi = [{
  type: "event", name: "Deposited", inputs: [
    { name: "token", type: "address", indexed: true }, { name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true },
    { name: "amount", type: "uint256", indexed: false }, { name: "depositId", type: "uint64", indexed: false }, { name: "messageId", type: "bytes32", indexed: false },
  ],
}] as const;

/** The relayer as a viem account with a shared nonce manager: concurrent sends from one process take consecutive
 *  nonces instead of the same one (many users landing at once). */
export function relayerAccount(key: Hex): PrivateKeyAccount {
  return privateKeyToAccount(key, { nonceManager });
}

/** Send with the relayer, retried on a nonce clash (the other app machine sends from the same key): the manager
 *  re-reads the chain's nonce and the next try takes the following one. Anything else is thrown as is. */
export async function relaySend(account: PrivateKeyAccount, chainId: number, send: () => Promise<Hex>): Promise<Hex> {
  for (let i = 0; ; i++) {
    try {
      return await send();
    } catch (e) {
      const m = (e as Error).message ?? "";
      if (i >= 4 || !/nonce too low|nonce has already been used|replacement transaction underpriced|already known|invalid nonce/i.test(m)) throw e;
      nonceManager.reset({ address: account.address, chainId });
      await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 300)));
    }
  }
}

/** UniPad's relayer (MIRROR_RELAYER_KEY[_FILE]): sends the Arc deliveries, and in v6 is the queue router's executor on
 *  Robinhood Chain (it pays gas + the CCIP fee in ETH and is repaid in USDG, at most what each buyer signed for). */
export function relayerKey(): Hex | null {
  let k = (process.env.MIRROR_RELAYER_KEY || "").trim();
  const file = (process.env.MIRROR_RELAYER_KEY_FILE || "").trim();
  if (!k && file) {
    try { k = readFileSync(file, "utf8").replace(/^MIRROR_RELAYER_KEY=/m, "").trim(); } catch { k = ""; }
  }
  const m = k.match(/0x[0-9a-fA-F]{64}/);
  return m ? (m[0] as Hex) : null;
}

export function fastKey(): Hex | null {
  let k = (process.env.MIRROR_FAST_KEY || "").trim();
  const file = (process.env.MIRROR_FAST_KEY_FILE || "").trim();
  if (!k && file) {
    try { k = readFileSync(file, "utf8").replace(/^MIRROR_FAST_KEY=/m, "").trim(); } catch { k = ""; }
  }
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null;
}

/** The digest MirrorHubBase.fastDigest signs over, before EIP-191 (signMessage adds the prefix). */
export function fastInner(chainId: number, hub: Address, token: Address, to: Address, amount: bigint, depositId: bigint, deadline: bigint): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "uint64" }],
    ["UniPad fast mint v1", BigInt(chainId), hub, token, to, amount, depositId, deadline],
  ));
}

/** A v6 batch delivery leg (MirrorBatchCourier.Leg): the router's queue id, the buyer, the referrer, raw stock units. */
export interface BatchLeg { buyId: bigint; to: Address; ref: Address; amount: bigint }
const legsType = [{ type: "tuple[]", components: [{ name: "buyId", type: "uint64" }, { name: "to", type: "address" }, { name: "ref", type: "address" }, { name: "amount", type: "uint256" }] }] as const;

/** The digest MirrorBatchCourier.digest signs over, before EIP-191. */
export function batchInner(chainId: number, courier: Address, token: Address, depositId: bigint, total: bigint, legs: BatchLeg[]): Hex {
  const legsHash = keccak256(encodeAbiParameters(legsType, [legs]));
  return keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint64" }, { type: "uint256" }, { type: "bytes32" }],
    ["UniPad batch courier v1", BigInt(chainId), courier, token, depositId, total, legsHash],
  ));
}

export interface FastVoucher { hub: Address; token: Address; to: Address; amount: string; depositId: string; deadline: string; sig: Hex }

/** Vouchers for every Express-eligible deposit in a Robinhood Chain transaction. */
export async function fastVouchers(body: unknown): Promise<FastVoucher[]> {
  const tx = String((body as { txHash?: unknown })?.txHash ?? "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new FastError("Send the Robinhood Chain deposit transaction hash.");
  const key = fastKey();
  if (!key) throw new FastError("Instant delivery is off right now: the token arrives by Chainlink in about 40 minutes.", 503);
  const dep = mirrorDeploymentFor(ARC);
  const res = dep?.reserves.robinhood;
  const hub = dep?.hubs.robinhood;
  if (!dep || !res?.vault || !hub) throw new FastError("Robinhood Uni stocks aren't live.", 503);
  const vaultAddr = getAddress(res.vault);
  const src = MIRROR_EVM_SOURCES.robinhood;
  const rh = createPublicClient({ transport: fallback([src.rpc, "https://robinhood.drpc.org", "https://4663.rpc.thirdweb.com"].map((h) => http(h, { retryCount: 1 }))) });
  const rc = await rh.getTransactionReceipt({ hash: tx as Hex }).catch(() => null);
  if (!rc) throw new FastError("That transaction isn't on Robinhood Chain yet: try again in a few seconds.", 404);
  if (rc.status !== "success") throw new FastError("That deposit reverted on Robinhood Chain.");
  const head = await rh.getBlockNumber();
  if (head < rc.blockNumber + 1n) throw new FastError("Waiting for one more Robinhood Chain block: try again in a second.", 409);
  const logs = parseEventLogs({ abi: depositedAbi, logs: rc.logs.filter((l) => getAddress(l.address) === vaultAddr), eventName: "Deposited" });
  const byUnderlying = new Map(dep.stocks.filter((s) => s.source === "robinhood").map((s) => [s.underlying.toLowerCase(), s]));
  const acct = privateKeyToAccount(key);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + VOUCHER_S);
  // the hub accepts a voucher only with the independent cosigner's signature too (MirrorQuorum, 2 of 2)
  const { cosignDeposit, quorumSig } = await import("@/lib/server/mirrorCosigner");
  const co = await cosignDeposit(tx as Hex, deadline);
  const out: FastVoucher[] = [];
  for (const l of logs) {
    const stock = byUnderlying.get(l.args.token.toLowerCase());
    if (!stock) continue;
    const token = getAddress(stock.token), to = getAddress(l.args.to);
    const inner = fastInner(ARC, getAddress(hub), token, to, l.args.amount, l.args.depositId, deadline);
    const c = co.find((v) => BigInt(v.depositId) === l.args.depositId && getAddress(v.to) === to && BigInt(v.amount) === l.args.amount && getAddress(v.token) === token);
    if (!c) continue; // the cosigner didn't confirm this deposit: no voucher
    const sig = quorumSig({ signer: acct.address, sig: await acct.signMessage({ message: { raw: inner } }) }, { signer: c.signer, sig: c.hubSig });
    out.push({ hub: getAddress(hub), token, to, amount: l.args.amount.toString(), depositId: l.args.depositId.toString(), deadline: deadline.toString(), sig });
  }
  if (!out.length) throw new FastError("No UniPad vault deposit of a listed stock in that transaction.");
  return out;
}
