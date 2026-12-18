import "server-only";
// UniPad's Uni-stock fees, and the sweep of the sell fees (owner 2026-10-31: "tell me where [fees] could be collected").
//   buys:  3.6% arrives as USDG in the owner wallet on Robinhood Chain inside each buy (nothing to collect), and the
//          hub's 0.4% instant fee is minted as Uni tokens to the owner wallet on Arc
//   sells: the 4% stays in the sell router as USDG, movable only by a 2-of-2 payout. Both signers sign only "to the
//          owner wallet, at most the fees the router's own Sold events earned less what was already swept"
//          (launchpad/cosigner /v1/sweep re-derives it from the chain itself).
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, fallback, getAddress, http, keccak256, parseAbi, parseEventLogs, type Address, type Hex, type Log, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { FastError, fastKey, relayerAccount, relaySend } from "@/lib/server/mirrorFast";
import { RH_RPC_HOSTS } from "@/lib/server/mirrors";
import { ask, quorumSig } from "@/lib/server/mirrorCosigner";
import { relayerKey } from "@/lib/server/mirrorSellRoute";

const RH = 4663;
const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
export const FEE_TO = getAddress("0xa6274c9b22C127143B201294EDdc51C344444444");
const SWEEP_FROM = 101_900_000n; // before the v5 sell router existed (same as the cosigner's)
const abi = parseAbi([
  "event Sold(uint64 indexed nonce, address indexed token, address indexed payee, uint256 amount, uint256 usdgOut, uint256 minUsdg, bytes32 relayId, bool fast)",
  "event Swept(address token, address to, uint256 amount)",
  "function payout(address to, uint256 amount, bytes32 ref, uint64 deadline, bytes sig)",
]);
const rh = () => createPublicClient({ transport: fallback(RH_RPC_HOSTS.map((h) => http(h, { retryCount: 1, timeout: 8_000 }))) });
// log scans: the official RPC alone (measured 2026-10-31: dRPC's free plan serves only the last 10k blocks of
// history, thirdweb rate-limits a scan's burst of calls), patient: retried, 20 s per call, 50k-block pieces
const rhLogs = (): PublicClient => createPublicClient({ transport: http(RH_RPC_HOSTS[0], { retryCount: 4, retryDelay: 1_500, timeout: 20_000 }) });

function router(): Address {
  const r = mirrorDeploymentFor(5042)?.sellRouter;
  if (!r) throw new FastError("The sell router isn't live.", 503);
  return getAddress(r);
}

let ledger: { router: Address; next: bigint; earned: bigint; swept: bigint; sales: number } = { router: "0x0000000000000000000000000000000000000000", next: 0n, earned: 0n, swept: 0n, sales: 0 };

/** A host that refuses a range (dRPC's free plan: 10k blocks; thirdweb: -32005 "Request exceeds defined limit") gets
 *  it again in halves, down to 1k blocks. Any other failure still throws (never read as "no fees"). */
async function logs(c: PublicClient, address: Address, from: bigint, to: bigint): Promise<Log[]> {
  try { return await c.getLogs({ address, fromBlock: from, toBlock: to }); } catch (e) {
    if (to - from < 1_000n) throw e;
    const mid = from + (to - from) / 2n;
    return [...(await logs(c, address, from, mid)), ...(await logs(c, address, mid + 1n, to))];
  }
}

export interface FeeState { earned: string; swept: string; sweepable: string; routerUsdg: string; walletUsdg: string; sales: number }

/** The sell router's fee ledger, read from its own events, plus what sits in the router and in the owner wallet. */
export async function feeState(): Promise<FeeState> {
  const c = rh(), r = router();
  const head = await c.getBlockNumber();
  // incremental: the ledger is kept per process and only new blocks are read (the first read covers ~500k blocks)
  const L = ledger.router === r ? ledger : (ledger = { router: r, next: SWEEP_FROM, earned: 0n, swept: 0n, sales: 0 });
  try {
    for (let from = L.next; from <= head; from += 50_000n) {
      const to = from + 49_999n > head ? head : from + 49_999n;
      for (const l of parseEventLogs({ abi, logs: await logs(rhLogs(), r, from, to) })) {
        if (l.eventName === "Sold") { L.earned += l.args.usdgOut - l.args.minUsdg; L.sales++; }
        else if (l.eventName === "Swept" && getAddress(l.args.token) === USDG) L.swept += l.args.amount;
      }
      L.next = to + 1n;
    }
  } catch (e) {
    // the official RPC rate-limits (429 for 60 s): what was already read stands, the rest is read on the next call.
    // A partial ledger can only UNDER-count earnings, so a sweep from it never takes more than was earned.
    if (L.next === SWEEP_FROM) throw e;
  }
  const { earned, swept, sales } = L;
  const [routerUsdg, walletUsdg] = await Promise.all([
    c.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [r] }),
    c.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [FEE_TO] }),
  ]);
  const left = earned > swept ? earned - swept : 0n;
  const sweepable = left < routerUsdg ? left : routerUsdg;
  return { earned: earned.toString(), swept: swept.toString(), sweepable: sweepable.toString(), routerUsdg: routerUsdg.toString(), walletUsdg: walletUsdg.toString(), sales };
}

/** Sweep every sell fee earned so far to the owner wallet (anyone may trigger it: the destination is fixed). */
export async function sweepFees(): Promise<{ tx: Hex; amount: string }> {
  const st = await feeState();
  const amount = BigInt(st.sweepable);
  if (amount < 10_000n) throw new FastError("Less than 0.01 USDG of fees to collect.", 409);
  const key = fastKey(), rk = relayerKey();
  if (!key || !rk) throw new FastError("Fee collection isn't configured on this server.", 503);
  const r = router();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 * 60);
  const co = await ask<{ signer: Address; to: Address; amount: string; ref: Hex; sig: Hex }>("/v1/sweep", { amount: amount.toString(), deadline });
  if (getAddress(co.to) !== FEE_TO || BigInt(co.amount) !== amount) throw new FastError("The cosigner's sweep differs: nothing was sent.", 409);
  const ref = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }], ["UniPad fee sweep", BigInt(st.swept) + amount]));
  if (ref !== co.ref) throw new FastError("The cosigner's fee ledger differs from this server's: nothing was sent.", 409);
  const inner = keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint64" }],
    ["UniPad sell payout v1", BigInt(RH), r, FEE_TO, amount, ref, deadline],
  ));
  const signer = privateKeyToAccount(key);
  const sig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: inner } }) }, { signer: co.signer, sig: co.sig });
  const relayer = relayerAccount(rk);
  const w = createWalletClient({ account: relayer, transport: fallback(RH_RPC_HOSTS.map((h) => http(h))) });
  const tx = await relaySend(relayer, RH, () => w.writeContract({ chain: null, address: r, abi, functionName: "payout", args: [FEE_TO, amount, ref, deadline, sig] } as never));
  return { tx, amount: amount.toString() };
}
