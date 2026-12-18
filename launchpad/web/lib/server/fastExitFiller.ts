import "server-only";
// UniPad's own reserve for the Elysium fast exit: a wallet the owner funds on HyperEVM that pays open exit orders within
// seconds, at no fee (lib/bridge/fastExit.ts; the contracts have none to take). It is only a filler: the contracts give
// it no role, so its key can lose its own inventory and nothing else, never a user's locked funds. One pass (`tick`):
//   1. PAY     open orders inside every cap (pickFills), re-read from both chains first
//   2. CANCEL  orders past their deadline that nobody paid, so Elysium refunds their users about a minute later
//   3. HOME    what Elysium released to this wallet goes back through Elysium's own exit (HYPE: ArbSys.withdrawEth,
//              USDC: the token gateway), then is claimed on HyperEVM once the rollup confirms it
// Runs on the leader machine only (instrumentation.ts -> lib/server/fastExitFillerBoot.ts -> /api/elysium/fastexit/tick).
// Env (Fly secrets, set by the owner; the key is never in the repo or a log):
//   FASTEXIT_FILLER_KEY          the reserve wallet's key. Unset = no reserve.
//   FASTEXIT_FILLER              "off" = nothing runs; "pause" = no new payouts, cancels and the way home keep running;
//                                "sweep" = pause, and everything it holds on HyperEVM goes to the owner (FASTEXIT_OWNER)
//   FASTEXIT_HYPE_PER_ORDER / _DAILY / _MAX_AWAY / _PER_RECIPIENT      defaults 1 / 45 / 50 / 10 HYPE
//   FASTEXIT_USDC_PER_ORDER / _DAILY / _MAX_AWAY / _PER_RECIPIENT      defaults 500 / 4500 / 5000 / 2000 USDC
//   FASTEXIT_MAX_AWAY            another name for FASTEXIT_HYPE_MAX_AWAY
//   FASTEXIT_KEEP_HYPE           HYPE never spent on payouts (gas), default 0.05
//   FASTEXIT_HYPEREVM_RPC / FASTEXIT_ELYSIUM_RPC   optional private RPCs (lib/server/fastExitChain.ts)
// What this wallet's key ever signs, and nothing else: fill and cancel on the pair's receiver (and the one USDC approval
// fill needs), the withdrawal of its own Elysium balance to ITSELF, the claim of that withdrawal (paid to itself), and in
// sweep mode a transfer to FASTEXIT_OWNER. scripts/elysium-fastexit.test.mjs pins that list.
// It acts only on a pair whose code on BOTH chains hashes to the reviewed contracts (lib/server/fastExitChain.ts pairCode).
// The way home takes Elysium's challenge period, which its owner can change: read hourly from the rollup
// (lib/server/elysiumExitDelay.ts), and the 24 h limit shrinks with it (effectiveCaps); unread = a week assumed.
// Its ledger (payouts of the last days, withdrawals not yet claimed) is kept in the KV store. If the store doesn't
// answer, the pass pays nothing: a cap it can't check is a cap it would break.
import { concat, createWalletClient, encodeFunctionData, erc20Abi, formatUnits, keccak256, parseAbi, parseAbiItem, parseEventLogs, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ELYSIUM } from "@/lib/multichain/elysium";
import {
  FAST_EXIT_L2_ABI, FAST_EXIT_MAX_BATCH, FAST_EXIT_PAIRS, FAST_EXIT_RX_ABI, INBOX_FEE_ABI, cancelDataLen, cancelGasLimit, fillDataLen, fillGasLimit,
  effectiveCaps, fillerRoom, orderKey, pickFills, ticketCost, ticketTerms,
  type FastAsset, type FastAssetStatus, type FillCandidate, type FillerCaps, type FillLedgerRow, type TicketTerms,
} from "@/lib/bridge/fastExit";
import { ELYSIUM_SEND_RPC, MULTICALL3, elysium, elysiumChain, filledOnHyperEvm, hyperevm, hyperevmChain, hyperevmTransport, pairLive, syncBook, type KnownOrder } from "@/lib/server/fastExitChain";
import { KV_ENABLED, kvRead, kvSave } from "@/lib/server/kv";
import { warnInvalidKeyOnce } from "@/lib/server/fastExitKeyNotice";
import { elysiumExitDelay } from "@/lib/server/elysiumExitDelay";
import { pairCode } from "@/lib/server/fastExitChain";

const NET = ELYSIUM.mainnet;
const ARBSYS: Address = "0x0000000000000000000000000000000000000064";
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";
const ARBSYS_ABI = parseAbi([
  "function withdrawEth(address destination) payable returns (uint256)",
  "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)",
]);
const L2_ROUTER_ABI = parseAbi(["function outboundTransfer(address l1Token, address to, uint256 amount, bytes data) payable returns (bytes)"]);
const NODE_ABI = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
const OUTBOX_ABI = parseAbi([
  "function isSpent(uint256) view returns (bool)",
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
]);
const ROLLUP_ABI = parseAbi([
  "function latestConfirmed() view returns (bytes32)",
  "struct AssertionNode { uint64 firstChildBlock; uint64 secondChildBlock; uint64 createdAtBlock; bool isFirstChild; uint8 status; bytes32 configHash; }",
  "function getAssertion(bytes32) view returns (AssertionNode)",
]);
const ASSERTION_CREATED = parseAbiItem("event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, ((bytes32 prevPrevAssertionHash, bytes32 sequencerBatchAcc, (bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks, uint64 nextInboxPosition) configData) beforeStateData, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) beforeState, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) afterState) assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)");
const INBOX_SEND_ABI = parseAbi(["function sendL2Message(bytes) returns (uint256)"]);

const ASSETS: FastAsset[] = ["HYPE", "USDC"];
const DEFAULTS: Record<FastAsset, [string, string, string, string]> = { HYPE: ["1", "45", "50", "10"], USDC: ["500", "4500", "5000", "2000"] };
const env = (k: string) => process.env[k]?.trim() || "";
function capsOf(asset: FastAsset): FillerCaps {
  const d = FAST_EXIT_PAIRS[asset].decimals, [po, da, aw, pr] = DEFAULTS[asset];
  const alias = (suffix: string) => (asset === "HYPE" && suffix === "MAX_AWAY" ? env("FASTEXIT_MAX_AWAY") : "");
  const u = (suffix: string, def: string) => { try { return parseUnits(env(`FASTEXIT_${asset}_${suffix}`) || alias(suffix) || def, d); } catch { return parseUnits(def, d); } };
  return { perOrder: u("PER_ORDER", po), daily: u("DAILY", da), maxAway: u("MAX_AWAY", aw), perRecipient: u("PER_RECIPIENT", pr) };
}
const KEEP_HYPE = () => { try { return parseUnits(env("FASTEXIT_KEEP_HYPE") || "0.05", 18); } catch { return 5n * 10n ** 16n; } };
const L2_KEEP = 10n ** 16n; // HYPE left on Elysium for the withdrawals' gas
const WITHDRAW_MIN: Record<FastAsset, bigint> = { HYPE: 5n * 10n ** 17n, USDC: 50n * 10n ** 6n };
const WITHDRAW_EVERY_S = 1_800;

/** The reserve's key as the secret holds it: absent, present but not a private key (a placeholder, a typo), or usable.
 *  Only its shape is ever looked at or reported; the value itself never reaches a log, an error or a response. */
export type FillerKey = "none" | "invalid" | "ok";
function keyHex(): Hex | null {
  const raw = env("FASTEXIT_FILLER_KEY");
  const k = /^[0-9a-fA-F]{64}$/.test(raw) ? `0x${raw}` : raw; // a key pasted without its 0x is still that key
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null;
}
export const fillerKey = (): FillerKey => (!env("FASTEXIT_FILLER_KEY") ? "none" : keyHex() ? "ok" : "invalid");
function account() {
  const k = keyHex();
  if (k) return privateKeyToAccount(k);
  if (fillerKey() === "invalid") warnInvalidKeyOnce(); // once per process, shared with the boot file
  return null;
}
/** The only address the reserve ever sends its inventory to (sweep mode): the platform owner's wallet. */
export const FASTEXIT_OWNER: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";
type Mode = "run" | "pause" | "sweep" | "off";
const mode = (): Mode => { const m = env("FASTEXIT_FILLER"); return m === "off" || m === "pause" || m === "sweep" ? m : "run"; };
/** How long paid-out money takes to come home: the exit wait read from the rollup + the withdrawal batching. null = unread. */
async function cycleS(): Promise<number | null> {
  const d = await elysiumExitDelay().catch(() => null);
  return d ? d.etaS + WITHDRAW_EVERY_S : null;
}
export const fillerAddress = (): Address | null => (mode() === "off" ? null : account()?.address ?? null);

interface FillRow { t: number; asset: FastAsset; id: string; recipient: string; amount: string; tx: string }
interface ExitRow { asset: FastAsset; amount: string; tx: string; at: number; caller: Address; destination: Address; position: string; arbBlockNum: string; ethBlockNum: string; timestamp: string; callvalue: string; data: Hex }
interface Ledger { v: 1; fills: FillRow[]; exits: ExitRow[]; paid: Record<FastAsset, string>; back: Record<FastAsset, string>; lastWithdraw: Record<FastAsset, number> }
const empty = (): Ledger => ({ v: 1, fills: [], exits: [], paid: { HYPE: "0", USDC: "0" }, back: { HYPE: "0", USDC: "0" }, lastWithdraw: { HYPE: 0, USDC: 0 } });

interface Mem {
  ledger: Ledger | null; running: boolean; lastTickAt: number; lastError: string | null; lastClaimAt: number;
  status: Partial<Record<FastAsset, { at: number; reserve: NonNullable<FastAssetStatus["reserve"]> }>>;
  settled: Record<FastAsset, Set<string>>;
  /** passes left in which an asset's orders are paid one per transaction (after a batch was refused) */
  single: Record<FastAsset, number>;
}
const G = globalThis as { __fastExitFiller?: Mem };
const M = (G.__fastExitFiller ??= { ledger: null, running: false, lastTickAt: 0, lastError: null, lastClaimAt: 0, status: {}, settled: { HYPE: new Set(), USDC: new Set() }, single: { HYPE: 0, USDC: 0 } });
const log = (...a: unknown[]) => console.log("[fastexit-filler]", ...a);
const kvKey = (a: Address) => `fastexit-filler:v1:${a.toLowerCase()}`;

async function loadLedger(me: Address): Promise<Ledger | null> {
  if (M.ledger) return M.ledger;
  if (!KV_ENABLED) return (M.ledger = empty()); // local dev: memory only
  const got = await kvRead<Ledger | null>(kvKey(me), null);
  if (!got.read) return null; // the store didn't answer: unknown is not empty
  return (M.ledger = got.v?.v === 1 ? got.v : empty());
}
async function saveLedger(me: Address): Promise<void> {
  if (KV_ENABLED && M.ledger) await kvSave(kvKey(me), M.ledger);
}
const away = (L: Ledger, a: FastAsset) => BigInt(L.paid[a]) - BigInt(L.back[a]);
const ledger24h = (L: Ledger, a: FastAsset, now: number): FillLedgerRow[] => L.fills.filter((f) => f.asset === a && f.t > now - 86_400).map((f) => ({ t: f.t, recipient: f.recipient, amount: BigInt(f.amount) }));

/** What /api/elysium/fastexit reports for an asset's reserve: null unless a pass computed it in the last 60 s. */
export function reserveStatus(asset: FastAsset): FastAssetStatus["reserve"] {
  const s = M.status[asset];
  return s && Date.now() - s.at < 60_000 ? s.reserve : null;
}

async function ticket(dataLen: number, gasLimit: bigint): Promise<{ t: TicketTerms; cost: bigint }> {
  const base = (await hyperevm.getBlock()).baseFeePerGas ?? (await hyperevm.getGasPrice());
  const [sub, gp] = await Promise.all([
    hyperevm.readContract({ address: NET.inbox!, abi: INBOX_FEE_ABI, functionName: "calculateRetryableSubmissionFee", args: [BigInt(dataLen), base] }),
    elysium.getGasPrice(),
  ]);
  const t = ticketTerms(sub, gasLimit, gp);
  return { t, cost: ticketCost(t) };
}

type Acct = NonNullable<ReturnType<typeof account>>;
const wallet = (acct: Acct) => createWalletClient({ account: acct, chain: hyperevmChain, transport: hyperevmTransport });

/** A signed Elysium transaction: the sequencer's RPC first, HyperEVM's inbox as the fallback (it always includes it). */
async function elysiumSend(acct: Acct, req: { to: Address; data: Hex; value: bigint }) {
  const nonce = await elysium.getTransactionCount({ address: acct.address, blockTag: "pending" });
  const gas = ((await elysium.estimateGas({ account: acct.address, ...req })) * 13n) / 10n;
  const base = (await elysium.getBlock()).baseFeePerGas ?? 10n ** 8n;
  const raw = await acct.signTransaction({ chainId: elysiumChain.id, type: "eip1559", nonce, gas, maxFeePerGas: base * 3n, maxPriorityFeePerGas: 0n, ...req });
  const hash = keccak256(raw);
  try {
    const r = (await fetch(ELYSIUM_SEND_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] }), signal: AbortSignal.timeout(10_000) }).then((x) => x.json())) as { error?: { message?: string } };
    if (r.error) throw new Error(r.error.message ?? "refused");
  } catch {
    const h = await wallet(acct).sendTransaction({ to: NET.inbox!, data: encodeFunctionData({ abi: INBOX_SEND_ABI, functionName: "sendL2Message", args: [concat(["0x04", raw])] }) });
    await hyperevm.waitForTransactionReceipt({ hash: h });
  }
  for (let i = 0; i < 45; i++) {
    const rc = await elysium.getTransactionReceipt({ hash }).catch(() => null);
    if (rc) { if (rc.status !== "success") throw new Error(`Elysium tx reverted: ${hash}`); return rc; }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Elysium tx not seen after 90 s: ${hash}`);
}

/** Orders `picked` as they stand on Elysium right now: only those whose escrow row is this exact order, still open. */
async function stillOpen(asset: FastAsset, orders: KnownOrder[]): Promise<Set<string>> {
  const address = FAST_EXIT_PAIRS[asset].address;
  const [rows, cancelled] = await Promise.all([
    elysium.multicall({ multicallAddress: MULTICALL3, allowFailure: true, contracts: orders.map((o) => ({ address, abi: FAST_EXIT_L2_ABI, functionName: "orders", args: [o.id] }) as const) }),
    hyperevm.multicall({ multicallAddress: MULTICALL3, allowFailure: true, contracts: orders.map((o) => ({ address, abi: FAST_EXIT_RX_ABI, functionName: "cancelled", args: [orderKey(address, o)] }) as const) }),
  ]);
  const ok = new Set<string>();
  orders.forEach((o, i) => {
    const r = rows[i], c = cancelled[i];
    if (r.status !== "success" || c.status !== "success" || c.result) return;
    const [user, deadline, closed, recipient, amount] = r.result as readonly [Address, number, boolean, Address, bigint, bigint, bigint];
    if (!closed && user.toLowerCase() === o.user.toLowerCase() && BigInt(deadline) === o.deadline && recipient.toLowerCase() === o.recipient.toLowerCase() && amount === o.amount) ok.add(o.id.toString());
  });
  return ok;
}

async function spendableOf(asset: FastAsset, me: Address): Promise<{ spendable: bigint; hype: bigint }> {
  const pair = FAST_EXIT_PAIRS[asset], keep = KEEP_HYPE();
  const hype = await hyperevm.getBalance({ address: me });
  if (!pair.l1Token) return { spendable: hype > keep ? hype - keep : 0n, hype };
  const bal = await hyperevm.readContract({ address: pair.l1Token, abi: erc20Abi, functionName: "balanceOf", args: [me] });
  return { spendable: hype >= keep / 2n ? bal : 0n, hype }; // no HYPE for the message's gas = nothing can be paid
}

async function payAndCancel(acct: Acct, asset: FastAsset, L: Ledger, paying: boolean): Promise<void> {
  const me = acct.address, pair = FAST_EXIT_PAIRS[asset], caps = effectiveCaps(capsOf(asset), await cycleS()), now = Math.floor(Date.now() / 1000);
  const all = (await syncBook(asset)).filter((o) => !M.settled[asset].has(o.id.toString()));
  const filled = await filledOnHyperEvm(asset, all);
  const { spendable } = await spendableOf(asset, me);
  const rows = ledger24h(L, asset, now);
  // what the page is told the reserve can pay: published now, and again right after a payout (so it never promises
  // money this pass has just spent)
  // (not paying = no reserve as far as the page is concerned: it then doesn't offer the fast route at all)
  const publish = (spend: bigint) => {
    if (!paying) { delete M.status[asset]; return; }
    M.status[asset] = { at: Date.now(), reserve: { perOrder: caps.perOrder.toString(), room: fillerRoom(caps, ledger24h(L, asset, now), away(L, asset), spend).toString(), perRecipient: caps.perRecipient.toString() } };
  };
  publish(spendable);

  // ── 1. pay ──
  if (paying) {
    const open: (FillCandidate & { src: KnownOrder })[] = [];
    let safeBlock: bigint | null = null;
    for (let i = 0; i < all.length; i++) {
      const o = all[i], f = filled[i];
      if (f === null || f >= o.amount) continue;
      let safe = false;
      if (o.amount > pair.instantMax) {
        safeBlock ??= (await elysium.getBlock({ blockTag: "safe" }).catch(() => null))?.number ?? 0n;
        safe = o.block <= safeBlock;
      }
      open.push({ id: o.id, recipient: o.recipient, amount: o.amount, deadline: o.deadline, remaining: o.amount - f, safe, src: o });
    }
    const lines = M.single[asset] > 0 ? 1 : FAST_EXIT_MAX_BATCH;
    if (M.single[asset] > 0) M.single[asset]--;
    let pick = pickFills(open, pair, caps, rows, away(L, asset), spendable, now, lines);
    if (pick.refs.length) {
      const chosen = pick.refs.map((r) => open.find((o) => o.id === r.id)!.src);
      const ok = await stillOpen(asset, chosen);
      if (ok.size !== chosen.length) pick = pickFills(open.filter((o) => ok.has(o.id.toString())), pair, caps, rows, away(L, asset), spendable, now, lines);
    }
    if (pick.refs.length) {
      const { t, cost } = await ticket(fillDataLen(pick.refs.length), fillGasLimit(pick.refs.length));
      if (pair.l1Token) {
        const allowance = await hyperevm.readContract({ address: pair.l1Token, abi: erc20Abi, functionName: "allowance", args: [me, pair.address] });
        if (allowance < pick.paid) {
          const h = await wallet(acct).writeContract({ address: pair.l1Token, abi: erc20Abi, functionName: "approve", args: [pair.address, 2n ** 256n - 1n] });
          await hyperevm.waitForTransactionReceipt({ hash: h });
        }
      }
      // written down BEFORE sending: if this process dies mid-send, the payout still counts against every cap
      const pending: FillRow[] = pick.refs.map((r, i) => ({ t: now, asset, id: r.id.toString(), recipient: r.recipient, amount: pick.amounts[i].toString(), tx: "" }));
      L.fills.push(...pending);
      L.paid[asset] = (BigInt(L.paid[asset]) + pick.paid).toString();
      await saveLedger(me);
      const spentNow = pick.paid + (pair.l1Token ? 0n : cost);
      publish(spendable > spentNow ? spendable - spentNow : 0n);
      const undo = async () => { L.fills = L.fills.filter((f) => !pending.includes(f)); L.paid[asset] = (BigInt(L.paid[asset]) - pick.paid).toString(); await saveLedger(me); publish(spendable); };
      try {
        const hash = await wallet(acct).writeContract({ address: pair.address, abi: FAST_EXIT_RX_ABI, functionName: "fill", args: [pick.refs, pick.amounts, me, t], value: pair.l1Token ? cost : pick.paid + cost });
        const rc = await hyperevm.waitForTransactionReceipt({ hash });
        if (rc.status !== "success") { await undo(); log(`${asset} fill reverted ${hash}`); }
        else {
          for (const p of pending) p.tx = hash;
          L.fills = L.fills.filter((f) => f.t > now - 8 * 86_400);
          await saveLedger(me);
          log(`${asset} paid ${pick.refs.length} order(s) [${pick.refs.map((r) => r.id).join(",")}] = ${formatUnits(pick.paid, pair.decimals)} ${asset} ${hash}`);
        }
      } catch (e) {
        // not sent, or refused in simulation (one recipient the token won't pay undoes the batch): nothing left HyperEVM
        await undo();
        if (pick.refs.length > 1) M.single[asset] = 40; // one order per transaction for a while, so one bad order can't block the rest
        else M.settled[asset].add(pick.refs[0].id.toString()); // a single order that can't be paid: leave it to its own refund
        log(`${asset} fill failed: ${(e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message}`);
      }
    }
  }

  // ── 2. cancel what expired unpaid ──
  const due = all.map((o, i) => ({ o, f: filled[i] })).filter((x) => Number(x.o.deadline) + 20 < now && x.f !== null);
  for (const x of due) if (x.f! >= x.o.amount) M.settled[asset].add(x.o.id.toString());
  const maybe = due.filter((x) => x.f! < x.o.amount).map((x) => x.o).slice(0, FAST_EXIT_MAX_BATCH);
  if (maybe.length) {
    const ok = await stillOpen(asset, maybe); // not closed on Elysium and not yet cancelled on HyperEVM
    const batch = maybe.filter((o) => ok.has(o.id.toString()));
    for (const o of maybe) if (!ok.has(o.id.toString())) M.settled[asset].add(o.id.toString());
    if (batch.length) {
      const { t, cost } = await ticket(cancelDataLen(batch.length), cancelGasLimit(batch.length));
      const refs = batch.map((o) => ({ id: o.id, recipient: o.recipient, amount: o.amount, deadline: o.deadline }));
      const hash = await wallet(acct).writeContract({ address: pair.address, abi: FAST_EXIT_RX_ABI, functionName: "cancel", args: [refs, t, me], value: cost });
      const rc = await hyperevm.waitForTransactionReceipt({ hash });
      if (rc.status === "success") for (const o of batch) M.settled[asset].add(o.id.toString());
      log(`${asset} cancelled ${batch.length} expired order(s) [${batch.map((o) => o.id).join(",")}] ${rc.status} ${hash}`);
    }
  }
}

/** What Elysium has released to the reserve goes back through Elysium's own exit, at most once per WITHDRAW_EVERY_S. */
async function sendHome(acct: Acct, asset: FastAsset, L: Ledger): Promise<void> {
  const me = acct.address, pair = FAST_EXIT_PAIRS[asset], now = Math.floor(Date.now() / 1000);
  if (now - (L.lastWithdraw[asset] ?? 0) < WITHDRAW_EVERY_S) return;
  const hype = await elysium.getBalance({ address: me });
  let amount: bigint, req: { to: Address; data: Hex; value: bigint };
  if (!pair.l2Token) {
    if (hype < WITHDRAW_MIN.HYPE + L2_KEEP) return;
    amount = hype - L2_KEEP;
    req = { to: ARBSYS, value: amount, data: encodeFunctionData({ abi: ARBSYS_ABI, functionName: "withdrawEth", args: [me] }) };
  } else {
    amount = await elysium.readContract({ address: pair.l2Token, abi: erc20Abi, functionName: "balanceOf", args: [me] });
    if (amount < WITHDRAW_MIN[asset] || hype < L2_KEEP / 10n) return;
    req = { to: NET.l2GatewayRouter!, value: 0n, data: encodeFunctionData({ abi: L2_ROUTER_ABI, functionName: "outboundTransfer", args: [pair.l1Token!, me, amount, "0x"] }) };
  }
  L.lastWithdraw[asset] = now;
  await saveLedger(me);
  // (a withdrawal that couldn't be sent is tried again in 5 minutes, not in WITHDRAW_EVERY_S)
  const rc = await elysiumSend(acct, req).catch(async (e) => { L.lastWithdraw[asset] = now - WITHDRAW_EVERY_S + 300; await saveLedger(me); throw e; });
  const ev = parseEventLogs({ abi: ARBSYS_ABI, logs: rc.logs.filter((l) => l.address.toLowerCase() === ARBSYS), eventName: "L2ToL1Tx" })[0]?.args;
  if (!ev) throw new Error(`no L2ToL1Tx in ${rc.transactionHash}`);
  L.exits.push({ asset, amount: amount.toString(), tx: rc.transactionHash, at: now, caller: ev.caller, destination: ev.destination, position: ev.position.toString(), arbBlockNum: ev.arbBlockNum.toString(), ethBlockNum: ev.ethBlockNum.toString(), timestamp: ev.timestamp.toString(), callvalue: ev.callvalue.toString(), data: ev.data });
  await saveLedger(me);
  log(`${asset} withdrawal #${ev.position} for ${formatUnits(amount, pair.decimals)} ${asset} ${rc.transactionHash}`);
}

/** The newest confirmed send count, read off the rollup (the walk lib/client/elysiumBridge.ts does in the browser). */
async function confirmedSendCount(): Promise<bigint> {
  const h = await hyperevm.readContract({ address: NET.rollup!, abi: ROLLUP_ABI, functionName: "latestConfirmed" });
  const a = await hyperevm.readContract({ address: NET.rollup!, abi: ROLLUP_ABI, functionName: "getAssertion", args: [h] });
  const logs = await hyperevm.getLogs({ address: NET.rollup!, event: ASSERTION_CREATED, args: { assertionHash: h }, fromBlock: a.createdAtBlock, toBlock: a.createdAtBlock });
  const blockHash = logs[0]?.args.assertion?.afterState.globalState.bytes32Vals[0];
  if (!blockHash) return 0n;
  const b = (await elysium.request({ method: "eth_getBlockByHash" as never, params: [blockHash, false] as never })) as { sendCount?: string } | null;
  return b?.sendCount ? BigInt(b.sendCount) : 0n;
}

async function claimHome(acct: Acct, L: Ledger): Promise<void> {
  if (!L.exits.length || Date.now() - M.lastClaimAt < 5 * 60_000) return;
  M.lastClaimAt = Date.now();
  const me = acct.address, size = await confirmedSendCount();
  for (const e of [...L.exits]) {
    const done = async () => { L.exits = L.exits.filter((x) => x.position !== e.position); L.back[e.asset] = (BigInt(L.back[e.asset]) + BigInt(e.amount)).toString(); await saveLedger(me); };
    if (await hyperevm.readContract({ address: NET.outbox!, abi: OUTBOX_ABI, functionName: "isSpent", args: [BigInt(e.position)] })) { await done(); continue; }
    if (size <= BigInt(e.position)) continue; // still inside the challenge period
    const [, , proof] = await elysium.readContract({ address: NODE_INTERFACE, abi: NODE_ABI, functionName: "constructOutboxProof", args: [size, BigInt(e.position)] });
    const hash = await wallet(acct).writeContract({ address: NET.outbox!, abi: OUTBOX_ABI, functionName: "executeTransaction", args: [[...proof], BigInt(e.position), e.caller, e.destination, BigInt(e.arbBlockNum), BigInt(e.ethBlockNum), BigInt(e.timestamp), BigInt(e.callvalue), e.data] });
    const rc = await hyperevm.waitForTransactionReceipt({ hash });
    log(`${e.asset} claimed withdrawal #${e.position}: ${formatUnits(BigInt(e.amount), FAST_EXIT_PAIRS[e.asset].decimals)} ${e.asset} back on HyperEVM ${rc.status} ${hash}`);
    if (rc.status === "success") await done();
  }
}

/** Sweep mode: everything the reserve holds on HyperEVM goes to FASTEXIT_OWNER, and nowhere else. While money is still
 *  on its way home it keeps the gas to claim it; once nothing is away it sends the rest. */
async function sweepToOwner(acct: Acct, L: Ledger): Promise<void> {
  const me = acct.address, usdc = FAST_EXIT_PAIRS.USDC.l1Token!;
  const u = await hyperevm.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [me] });
  if (u > 0n) {
    const h = await wallet(acct).writeContract({ address: usdc, abi: erc20Abi, functionName: "transfer", args: [FASTEXIT_OWNER, u] });
    log(`sweep: ${formatUnits(u, 6)} USDC to the owner ${(await hyperevm.waitForTransactionReceipt({ hash: h })).status} ${h}`);
  }
  const bal = await hyperevm.getBalance({ address: me });
  const pending = L.exits.length > 0 || ASSETS.some((a) => away(L, a) > 0n);
  const gas = await hyperevm.estimateGas({ account: me, to: FASTEXIT_OWNER, value: 1n }).catch(() => 60_000n);
  const price = ((await hyperevm.getGasPrice()) * 12n) / 10n, fee = ((gas * 12n) / 10n) * price;
  const keep = pending ? KEEP_HYPE() : fee;
  if (bal > keep + 10n ** 16n) {
    const h = await wallet(acct).sendTransaction({ to: FASTEXIT_OWNER, value: bal - keep, gas: (gas * 12n) / 10n, gasPrice: price });
    log(`sweep: ${formatUnits(bal - keep, 18)} HYPE to the owner ${(await hyperevm.waitForTransactionReceipt({ hash: h })).status} ${h}`);
  }
}

/** One pass. Safe to call often: a pass already running, or a ledger that can't be read, returns at once. */
export async function fillerTick(): Promise<{ ran: boolean; skipped?: string }> {
  const acct = account(), m = mode();
  if (!acct || m === "off") return { ran: false, skipped: m === "off" ? "reserve switched off" : fillerKey() === "invalid" ? "key is not a valid private key; reserve off" : "no reserve configured" };
  if (M.running) return { ran: false, skipped: "already running" };
  M.running = true;
  try {
    const L = await loadLedger(acct.address);
    if (!L) { M.lastError = "ledger store unreachable: nothing paid this pass"; return { ran: false, skipped: M.lastError }; }
    M.lastError = null;
    for (const asset of ASSETS) {
      if (!(await pairLive(asset))) continue;
      for (const [name, step] of [["pay/cancel", () => payAndCancel(acct, asset, L, m === "run")], ["withdraw", () => sendHome(acct, asset, L)]] as const) {
        try { await step(); } catch (e) { M.lastError = `${asset} ${name}: ${(e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message}`; log(M.lastError); }
      }
    }
    try { await claimHome(acct, L); } catch (e) { M.lastError = `claim: ${(e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message}`; log(M.lastError); }
    if (m === "sweep") { try { await sweepToOwner(acct, L); } catch (e) { M.lastError = `sweep: ${(e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message}`; log(M.lastError); } }
    M.lastTickAt = Date.now();
    return { ran: true };
  } finally { M.running = false; }
}

/** For the owner page: where the reserve stands (addresses and amounts only, never the key). */
export async function fillerReport(): Promise<{ address: Address | null; key: FillerKey; mode: string; lastTickAt: number; lastError: string | null; owner: Address; cycleS: number | null; assets: Partial<Record<FastAsset, { code: string; caps: Record<keyof FillerCaps, string>; away: string; paid24h: string; pendingExits: number }>> }> {
  const acct = account(), now = Math.floor(Date.now() / 1000), cycle = await cycleS();
  const out: Awaited<ReturnType<typeof fillerReport>> = { address: acct?.address ?? null, key: fillerKey(), mode: mode(), lastTickAt: M.lastTickAt, lastError: M.lastError, owner: FASTEXIT_OWNER, cycleS: cycle, assets: {} };
  const L = acct ? await loadLedger(acct.address).catch(() => null) : null;
  for (const asset of ASSETS) {
    const c = effectiveCaps(capsOf(asset), cycle);
    out.assets[asset] = {
      code: await pairCode(asset).catch(() => "unread"),
      caps: { perOrder: c.perOrder.toString(), daily: c.daily.toString(), maxAway: c.maxAway.toString(), perRecipient: c.perRecipient.toString() },
      away: L ? away(L, asset).toString() : "0",
      paid24h: L ? ledger24h(L, asset, now).reduce((a, r) => a + r.amount, 0n).toString() : "0",
      pendingExits: L ? L.exits.filter((e) => e.asset === asset).length : 0,
    };
  }
  return out;
}
