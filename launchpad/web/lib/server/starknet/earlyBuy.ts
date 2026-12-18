import "server-only";
// Early-buy permits for STARKPad v7 launches (StarkPadTokenV7): wallets holding >= 0.1% of $STARKPAD's supply may buy
// in the launch's short early window, before the public anti-snipe window. The server signs ONLY after reading the
// buyer's $STARKPAD balance at the snapshot (the last block BEFORE the launch) and at the latest block; both must
// clear the minimum. The permit is bound on chain to chain id, token, buyer, max amount and deadline, usable once;
// the token also caps each wallet (early_wallet_bps) and the whole launch (early_cap_bps).
// Key: STARKPAD_EARLY_SIGNER_KEY, else ALLOC_SIGNER_KEY (Fly secrets; never logged). Its EVM address must be the
// locker's early signer (lib/starknet/v7.json earlySigner), or nothing is signed.
import { V7, EARLY_HARD_CAPS, EARLY_MIN_HOLD_RAW, STARKPAD_TOKEN } from "@/lib/starknet/v7";
import { V2 } from "@/lib/starknet/v2";
import { EKUBO } from "@/lib/starknet/constants";
import { earlyEligible, earlySignerAddress, signEarlyPermit, type EarlyPermit } from "@/lib/starknet/earlyPermit";
import { sameAddress, snAddress } from "@/lib/starknet/encode";
import { snCall, snRpc } from "./rpc";

export class EarlyRefused extends Error {
  constructor(msg: string, readonly status = 400) { super(msg); }
}
const u256 = (lo: string, hi: string) => BigInt(lo) + (BigInt(hi) << 128n);

function signerKey(): `0x${string}` | null {
  const k = (process.env.STARKPAD_EARLY_SIGNER_KEY || process.env.ALLOC_SIGNER_KEY || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) return null;
  return (k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`;
}

/** The last block before `ts` (seconds), searched backwards from the head (early windows are <= 10 min). Cached. */
const snapCache = new Map<string, number>();
async function blockBefore(token: string, ts: number): Promise<number> {
  const hit = snapCache.get(token);
  if (hit !== undefined) return hit;
  const head = Number(await snRpc<number>("starknet_blockNumber", []));
  const tsOf = async (n: number) => Number((await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: n } })).timestamp);
  let lo = Math.max(0, head - 20_000), hi = head; // tsOf(lo) < ts assumed; widen once if not
  if ((await tsOf(lo)) >= ts) lo = Math.max(0, head - 200_000);
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((await tsOf(mid)) < ts) lo = mid; else hi = mid;
  }
  snapCache.set(token, lo);
  if (snapCache.size > 500) snapCache.delete(snapCache.keys().next().value!);
  return lo;
}

const recent = new Map<string, number>();
export async function earlyPermit(tokenIn: unknown, buyerIn: unknown, nowMs = Date.now()): Promise<EarlyPermit> {
  if (!V7 || !V7.earlySigner) throw new EarlyRefused("early buy is not live", 503);
  const key = signerKey();
  if (!key || !sameAddress(earlySignerAddress(key), V7.earlySigner)) throw new EarlyRefused("early buy is not configured", 503);
  const token = snAddress(tokenIn), buyer = snAddress(buyerIn);
  if (!token || !buyer) throw new EarlyRefused("token and buyer must be Starknet addresses");
  const rl = `${token}|${buyer}`;
  if ((recent.get(rl) ?? 0) > nowMs - 10_000) throw new EarlyRefused("slow down", 429);
  recent.set(rl, nowMs);
  if (recent.size > 5_000) recent.delete(recent.keys().next().value!);
  // a STARKPad v7 launch token made for our locker, with its early window open and naming our signer
  const cls = await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: token }).catch(() => "0x0");
  if (BigInt(cls) !== BigInt(V7.tokenClass)) throw new EarlyRefused("not a STARKPad v7 launch", 404);
  const [lockerOf, early, prot, wiring, pass, supplyW, posOf] = await Promise.all([
    snCall(token, "locker"), snCall(token, "early"), snCall(token, "protection"), snCall(token, "wiring"), snCall(token, "pass_through"),
    snCall(token, "total_supply"), snCall(V7.locker, "position_of_token", [token]),
  ]);
  if (!sameAddress(lockerOf[0], V7.locker)) throw new EarlyRefused("not a STARKPad v7 launch", 404);
  // audit H-1 / H-2 (as the locker checks): the token's pool / position manager / router are Ekubo's, its only
  // pass-through hops are STARKPad's (AVNU exchange, vault), and the locker launched it
  if (!sameAddress(wiring[0], EKUBO.core) || !sameAddress(wiring[1], EKUBO.positions) || !sameAddress(wiring[2], EKUBO.router)) throw new EarlyRefused("not a STARKPad v7 launch: the token trusts other contracts", 404);
  const hops = pass.slice(1, 1 + Number(BigInt(pass[0] ?? "0x0")));
  if (hops.some((a) => !sameAddress(a, V2.avnuExchange) && !sameAddress(a, V2.vault))) throw new EarlyRefused("not a STARKPad v7 launch: extra exemptions", 404);
  if (BigInt(posOf[0] ?? "0x0") === 0n) throw new EarlyRefused("not launched yet", 409);
  const until = Number(BigInt(early[0]));
  const cap = u256(early[2], early[3]);
  const supply = u256(supplyW[0], supplyW[1]);
  // audit M-1: sign at most 0.5% of supply, and nothing for a token whose caps exceed the hard caps
  const walletCap = (supply * BigInt(EARLY_HARD_CAPS.walletBps)) / 10_000n;
  if (cap * 10_000n > supply * BigInt(EARLY_HARD_CAPS.capBps)) throw new EarlyRefused("this launch's early caps are over STARKPad's limits", 404);
  const walletMax = u256(early[6], early[7]) < walletCap ? u256(early[6], early[7]) : walletCap;
  if (!(until > 0) || !sameAddress(early[1], V7.earlySigner)) throw new EarlyRefused("this launch has no early window", 404);
  const now = Math.floor(nowMs / 1000);
  if (now >= until) throw new EarlyRefused("the early window is over", 410);
  // the holder rule: >= 0.1% of $STARKPAD at the block before the launch AND now
  const launchedAt = Number(BigInt(prot[0]));
  const snap = await blockBefore(token, launchedAt);
  const [atSnap, atHead] = await Promise.all([
    snCall(STARKPAD_TOKEN, "balance_of", [buyer], { block_number: snap }),
    snCall(STARKPAD_TOKEN, "balance_of", [buyer], "latest"),
  ]);
  if (!earlyEligible(u256(atSnap[0], atSnap[1]), u256(atHead[0], atHead[1]), EARLY_MIN_HOLD_RAW)) throw new EarlyRefused("early buy needs at least 0.1% of $STARKPAD (1,000,000), held before this launch and now", 403);
  const deadline = Math.min(until, now + 300);
  const permit = await signEarlyPermit(key, token, buyer, walletMax, deadline);
  // the token's own hash must match ours (guards against a chain id / layout mismatch)
  const onchain = await snCall(token, "early_message_hash", [buyer, permit.call.calldata[0], permit.call.calldata[1], permit.call.calldata[2]]);
  if (u256(onchain[0], onchain[1]) !== BigInt(permit.hash)) throw new EarlyRefused("permit hash mismatch", 500);
  return permit;
}
