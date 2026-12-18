import "server-only";
// How long an Elysium exit started NOW waits before it can be claimed on HyperEVM, read from the rollup itself.
// It is the rollup's challenge period, and its owner can change it at any time in either direction (Kinetiq did on
// 2026-11-11 16:03 UTC: confirmPeriodBlocks 483,840 -> 86,400), so nothing here is a constant.
//
// What is read (HyperEVM): the current confirmPeriodBlocks, and every assertion still waiting to be confirmed, each
// with the period it must wait. BOLD confirms assertions in order, each no earlier than its own creation + the period
// its PARENT was created with (the parent's config is hashed into it), so right after a change the old period still
// rules the assertions already in line. lib/bridge/elysium.ts exitClaimBlock turns that into one number.
// Read once at boot on EVERY machine (lib/server/elysiumExitDelayBoot.ts; it needs no key, no leader and no KV), then
// it drives itself: again every hour after a good read, after 60 s (backing off to 10 min) after a failed one. One log
// line per read, good or bad. The first walk reads two calls per waiting assertion (about 70 on 2026-11-12: 25-50 s),
// later ones only what is new. Kept in KV too, so a restart answers at once. Unread (or older than 3 h) = null: every
// caller then shows "-" or assumes the worst, never a guess.
import { parseAbi, parseAbiItem, type Hex } from "viem";
import { ELYSIUM } from "@/lib/multichain/elysium";
import { exitClaimBlock, exitDelayText, type ExitDelay } from "@/lib/bridge/elysium";
import { hyperevm } from "@/lib/server/fastExitChain";
import { KV_ENABLED, kvLoad, kvSave } from "@/lib/server/kv";

const ROLLUP = ELYSIUM.mainnet.rollup!;
const ROLLUP_ABI = parseAbi([
  "function confirmPeriodBlocks() view returns (uint64)",
  "function latestConfirmed() view returns (bytes32)",
  "struct AssertionNode { uint64 firstChildBlock; uint64 secondChildBlock; uint64 createdAtBlock; bool isFirstChild; uint8 status; bytes32 configHash; }",
  "function getAssertion(bytes32) view returns (AssertionNode)",
]);
const ASSERTION_CREATED = parseAbiItem("event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, ((bytes32 prevPrevAssertionHash, bytes32 sequencerBatchAcc, (bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks, uint64 nextInboxPosition) configData) beforeStateData, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) beforeState, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) afterState) assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)");

const REFRESH_MS = 60 * 60_000, STALE_S = 3 * 3600, MAX_STEPS = 600, KV_KEY = "elysium:exit-delay:v1";
/** A waiting assertion: created at this HyperEVM block, must wait `waitBlocks` (its parent's period); its own children wait `childPeriod`. */
interface Waiting { hash: Hex; createdAt: number; waitBlocks: number; childPeriod: number }
interface Mem { value: ExitDelay | null; confirmed: Hex | null; confirmedChildPeriod: number; line: Waiting[]; at: number; run: Promise<void> | null; lastError: string | null; loaded: boolean; timer: ReturnType<typeof setTimeout> | null; fails: number }
const G = globalThis as { __elysiumExitDelay?: Mem };
const M = (G.__elysiumExitDelay ??= { value: null, confirmed: null, confirmedChildPeriod: 0, line: [], at: 0, run: null, lastError: null, loaded: false, timer: null, fails: 0 });
const log = (...a: unknown[]) => console.log("[elysium-exit-delay]", ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function createdEvent(filter: { assertionHash?: Hex; parentAssertionHash?: Hex }, block: bigint) {
  const logs = await hyperevm.getLogs({ address: ROLLUP, event: ASSERTION_CREATED, args: filter, fromBlock: block, toBlock: block });
  return logs[0] ?? null;
}

async function refresh(): Promise<void> {
  const [period, confirmed] = await Promise.all([
    hyperevm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "confirmPeriodBlocks" }),
    hyperevm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "latestConfirmed" }),
  ]);
  if (confirmed !== M.confirmed) {
    const i = M.line.findIndex((w) => w.hash === confirmed);
    if (i >= 0) { M.confirmedChildPeriod = M.line[i].childPeriod; M.line = M.line.slice(i + 1); }
    else {
      const node = await hyperevm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "getAssertion", args: [confirmed] });
      const ev = await createdEvent({ assertionHash: confirmed }, node.createdAtBlock);
      if (!ev) throw new Error("the confirmed assertion's creation event wasn't found");
      M.confirmedChildPeriod = Number(ev.args.confirmPeriodBlocks);
      M.line = [];
    }
    M.confirmed = confirmed;
  }
  // follow the line of waiting assertions from where the last read stopped
  let tip: { hash: Hex; childPeriod: number } = M.line.length ? M.line[M.line.length - 1] : { hash: confirmed, childPeriod: M.confirmedChildPeriod };
  for (let step = 0; step < MAX_STEPS; step++) {
    const node = await hyperevm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "getAssertion", args: [tip.hash] });
    if (node.firstChildBlock === 0n) break;
    const ev = await createdEvent({ parentAssertionHash: tip.hash }, node.firstChildBlock);
    if (!ev?.args.assertionHash) break;
    const next: Waiting = { hash: ev.args.assertionHash, createdAt: Number(node.firstChildBlock), waitBlocks: tip.childPeriod, childPeriod: Number(ev.args.confirmPeriodBlocks) };
    M.line.push(next);
    tip = next;
    await sleep(120); // the public RPCs rate-limit bursts
  }
  const head = await hyperevm.getBlock();
  const back = await hyperevm.getBlock({ blockNumber: head.number - 50_000n });
  const secPerBlock = Number(head.timestamp - back.timestamp) / 50_000;
  // how often assertions are posted lately (an exit waits for the next one before its period even starts)
  const recent = M.line.slice(-7).map((w) => w.createdAt);
  const gaps = recent.slice(1).map((b, i) => b - recent[i]).sort((a, b) => a - b);
  const gapBlocks = gaps.length ? gaps[gaps.length >> 1] : 3_600;
  const ownWait = Math.max(tip.childPeriod, Number(period)); // whichever of "the tip's period" and "today's" is longer
  const h = Number(head.number);
  const claimBlock = exitClaimBlock(h, M.line, ownWait, gapBlocks);
  M.value = { etaS: Math.round((claimBlock - h) * secPerBlock), floorS: Math.round((gapBlocks + ownWait) * secPerBlock), periodBlocks: Number(period), readAt: Math.floor(Date.now() / 1000) };
  M.at = Date.now();
  M.lastError = null;
  if (KV_ENABLED) await kvSave(KV_KEY, M.value).catch(() => {});
}

/** The next read, on a timer of its own: no request has to come in for it. */
function schedule(ms: number): void {
  if (M.timer) clearTimeout(M.timer);
  M.timer = setTimeout(() => { M.timer = null; kick(true); }, ms);
  (M.timer as unknown as { unref?: () => void }).unref?.();
}
function kick(force = false): void {
  if (M.run || (!force && Date.now() - M.at < REFRESH_MS)) return;
  M.at = Date.now();
  M.run = refresh()
    .then(() => {
      M.fails = 0;
      log(`read: period ${M.value!.periodBlocks} blocks, an exit started now is claimable in ${exitDelayText(M.value)} (${M.line.length} assertions waiting in line)`);
      schedule(REFRESH_MS);
    })
    .catch((e) => {
      M.lastError = (e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message;
      const again = Math.min(10 * 60_000, 60_000 * 2 ** Math.min(4, M.fails++));
      log(`read failed (${M.lastError}); again in ${Math.round(again / 1000)} s${M.value ? "" : "; pages show \"-\" until a read succeeds"}`);
      schedule(again);
    })
    .finally(() => { M.run = null; });
}

/** The latest read, or null when there is none younger than 3 h. Never waits on the chain: starts a refresh in the background when due. */
export async function elysiumExitDelay(): Promise<ExitDelay | null> {
  if (!M.loaded) {
    M.loaded = true;
    if (KV_ENABLED) { const saved = await kvLoad<ExitDelay | null>(KV_KEY, null).catch(() => null); if (saved?.readAt && !M.value) M.value = saved; }
  }
  kick();
  // the very first read is in flight (a cold boot with nothing in KV): wait for it a little rather than answer "unread"
  if (!M.value && M.run) await Promise.race([M.run, sleep(10_000)]);
  return M.value && Math.floor(Date.now() / 1000) - M.value.readAt < STALE_S ? M.value : null;
}
/** Read now and wait for it (the reserve's hourly check, and the rehearsal). */
export async function refreshElysiumExitDelay(): Promise<ExitDelay | null> {
  if (M.run) await M.run;
  kick(true);
  if (M.run) await M.run;
  return elysiumExitDelay();
}
export const elysiumExitDelayError = (): string | null => M.lastError;
