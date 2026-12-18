"use client";
// The browser's half of the zero-fee Elysium fast exit (rules: lib/bridge/fastExit.ts). Leaving: lock HYPE as an order
// on Elysium. Arriving: the same HYPE deposit that would go through Inbox.depositEth instead pays waiting orders on
// HyperEVM and reaches Elysium from their escrow (one HyperEVM tx). Every order a deposit pays is first re-read from
// BOTH chains here (never trusted from the server list), so a deposit can't be steered into paying a stranger.
import { encodeFunctionData, erc20Abi, keccak256, parseEventLogs, type Address, type Hex } from "viem";
import { getAccount, getPublicClient, readContract, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { sendBridgeTx } from "@/lib/client/bridgeTx";
import { ELYSIUM_ID, HYPEREVM_ID, NET } from "@/lib/bridge/elysium";
import {
  FAST_EXIT_L2_ABI, FAST_EXIT_PAIRS, FAST_EXIT_RX_ABI, FAST_EXIT_TOKEN_L2_ABI, FAST_EXIT_WINDOW_S, INBOX_FEE_ABI, cancelDataLen, cancelGasLimit, fillDataLen, fillGasLimit,
  orderKey, orderPhase, planFill, ticketCost, ticketTerms, type FastAsset, type FastOrder, type FillPlan, type OpenOrder, type OrderPhase, type TicketTerms,
} from "@/lib/bridge/fastExit";

const l1 = () => getPublicClient(wagmiConfig, { chainId: HYPEREVM_ID })!;
const l2c = () => getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID })!;
/** A pair's two halves share one address (lib/bridge/fastExit.ts): the escrow on Elysium, the receiver on HyperEVM. */
const need = (asset: FastAsset = "HYPE") => ({ l2: FAST_EXIT_PAIRS[asset].address, rx: FAST_EXIT_PAIRS[asset].address });
const deployed = new Set<string>();
/** Refuse to send anything unless the pair's address on that chain holds exactly the reviewed contract (by code hash):
 *  funds sent to an empty address would be stuck there, and other code is not ours. Read from the chain itself right
 *  before signing, never taken from the server's word. */
async function assertDeployed(asset: FastAsset, chainId: 999 | 99901): Promise<void> {
  const k = `${asset}:${chainId}`;
  if (deployed.has(k)) return;
  const code = await getPublicClient(wagmiConfig, { chainId: chainId as never })!.getCode({ address: FAST_EXIT_PAIRS[asset].address });
  if (!code || code.length <= 2) throw new Error("The free fast exit isn't live yet: nothing was sent.");
  if (keccak256(code) !== FAST_EXIT_PAIRS[asset].codeHash[chainId]) throw new Error("The contract at the fast-exit address isn't the reviewed one: nothing was sent.");
  deployed.add(k);
}

async function onChain(chainId: number): Promise<Address> {
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  if (a.chainId !== chainId) await (chainId === ELYSIUM_ID ? ensureElysiumNetwork() : switchChain(wagmiConfig, { chainId }));
  return a.address as Address;
}

// ── my orders (this browser) ─────────────────────────────────────────────────────────────────────
/** `asset` is absent on orders saved before USDC existed: those are HYPE. */
export interface MyOrder { id: string; recipient: string; amount: string; deadline: number; openHash: string; at: number; withdrawn?: boolean; asset?: FastAsset }
export const orderAsset = (o: MyOrder): FastAsset => o.asset ?? "HYPE";
const KEY = "unipad.fastexit.orders.v1";
export function myOrders(): MyOrder[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function saveOrders(v: MyOrder[]) { try { localStorage.setItem(KEY, JSON.stringify(v.slice(-50))); } catch { /* private mode */ } }
// (ids count per pair, so an order is named by its asset too)
const same = (o: MyOrder, id: string, asset: FastAsset) => o.id === id && orderAsset(o) === asset;
export function markOrder(id: string, patch: Partial<MyOrder>, asset: FastAsset = "HYPE") { saveOrders(myOrders().map((o) => (same(o, id, asset) ? { ...o, ...patch } : o))); }
export function forgetOrder(id: string, asset: FastAsset = "HYPE") { saveOrders(myOrders().filter((o) => !same(o, id, asset))); }
const toRef = (o: MyOrder): FastOrder => ({ id: BigInt(o.id), recipient: o.recipient as Address, amount: BigInt(o.amount), deadline: BigInt(o.deadline) });

// ── leaving Elysium ──────────────────────────────────────────────────────────────────────────────
/** Lock `amount` of HYPE or USDC on Elysium as an order paying `recipient` on HyperEVM within `windowS` (one of
 *  FAST_EXIT_WINDOWS_S). The recipient gets exactly `amount`: nothing is taken on either chain. */
export async function openFastExit(amount: bigint, recipient: string, onHash?: (h: Hex) => void, windowS: number = FAST_EXIT_WINDOW_S, asset: FastAsset = "HYPE"): Promise<MyOrder> {
  const { l2 } = need(asset), pair = FAST_EXIT_PAIRS[asset];
  const me = await onChain(ELYSIUM_ID);
  await assertDeployed(asset, ELYSIUM_ID);
  if (pair.l2Token) {
    const have = (await readContract(wagmiConfig, { chainId: ELYSIUM_ID as never, address: pair.l2Token, abi: erc20Abi, functionName: "allowance", args: [me, l2] })) as bigint;
    if (have < amount) {
      const h = await sendBridgeTx({ chainId: ELYSIUM_ID, account: me, to: pair.l2Token, value: 0n, label: `${asset} approval`, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [l2, amount] }) });
      await waitForTransactionReceipt(wagmiConfig, { chainId: ELYSIUM_ID, hash: h });
    }
  }
  const head = await l2c().getBlock();
  const deadline = Number(head.timestamp) + windowS;
  const hash = await sendBridgeTx({
    chainId: ELYSIUM_ID, account: me, to: l2, value: pair.l2Token ? 0n : amount, label: "Free fast exit", onHash,
    data: pair.l2Token
      ? encodeFunctionData({ abi: FAST_EXIT_TOKEN_L2_ABI, functionName: "open", args: [recipient as Address, amount, BigInt(deadline)] })
      : encodeFunctionData({ abi: FAST_EXIT_L2_ABI, functionName: "open", args: [recipient as Address, BigInt(deadline)] }),
  });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ELYSIUM_ID, hash });
  const ev = parseEventLogs({ abi: FAST_EXIT_L2_ABI, logs: rc.logs, eventName: "Opened" }).find((l) => l.address.toLowerCase() === l2.toLowerCase());
  if (!ev) throw new Error("The order didn't open (no Opened event): nothing was locked.");
  const o: MyOrder = { id: ev.args.id.toString(), recipient: ev.args.recipient, amount: ev.args.amount.toString(), deadline: Number(ev.args.deadline), openHash: hash, at: Date.now(), asset };
  saveOrders([...myOrders(), o]);
  return o;
}

export interface OrderStatus { phase: OrderPhase; paid: bigint; refunded: bigint; owed: bigint }
/** An order's state from both chains: HyperEVM's filled(key) is what the user has been PAID. */
export async function orderStatus(o: MyOrder): Promise<OrderStatus> {
  const { l2, rx } = need(orderAsset(o));
  const ref = toRef(o);
  const [row, paid] = await Promise.all([
    l2c().readContract({ address: l2, abi: FAST_EXIT_L2_ABI, functionName: "orders", args: [ref.id] }),
    l1().readContract({ address: rx, abi: FAST_EXIT_RX_ABI, functionName: "filled", args: [orderKey(l2, ref)] }),
  ]);
  const [user, , closed, , amount, , finalFilled] = row as readonly [Address, number, boolean, Address, bigint, bigint, bigint];
  const owed = closed ? await l2c().readContract({ address: l2, abi: FAST_EXIT_L2_ABI, functionName: "owed", args: [user] }) as bigint : 0n;
  return { phase: orderPhase({ amount, deadline: ref.deadline, closed }, paid as bigint, Math.floor(Date.now() / 1000)), paid: paid as bigint, refunded: closed ? amount - finalFilled : 0n, owed };
}

async function terms(dataLen: number, gasLimit: bigint): Promise<TicketTerms> {
  const base = (await l1().getBlock()).baseFeePerGas ?? (await l1().getGasPrice());
  const sub = (await l1().readContract({ address: NET.inbox!, abi: INBOX_FEE_ABI, functionName: "calculateRetryableSubmissionFee", args: [BigInt(dataLen), base] })) as bigint;
  return ticketTerms(sub, gasLimit, await l2c().getGasPrice());
}

/** Cancel my unpaid orders myself (anyone may; UniPad's reserve normally does it): HyperEVM gas + Elysium gas. All of
 *  `orders` must be the same asset. */
export async function cancelFastExit(orders: MyOrder[], onHash?: (h: Hex) => void): Promise<Hex> {
  const asset = orderAsset(orders[0]);
  if (orders.some((o) => orderAsset(o) !== asset)) throw new Error("Cancel one asset's orders at a time.");
  const { rx } = need(asset);
  const me = await onChain(HYPEREVM_ID);
  await assertDeployed(asset, HYPEREVM_ID);
  const t = await terms(cancelDataLen(orders.length), cancelGasLimit(orders.length));
  return sendBridgeTx({
    chainId: HYPEREVM_ID, account: me, to: rx, value: ticketCost(t), label: "Cancel fast exit",
    data: encodeFunctionData({ abi: FAST_EXIT_RX_ABI, functionName: "cancel", args: [orders.map(toRef), t, me] }), onHash,
  });
}
/** What cancelling costs (an upper bound: unused gas comes back on Elysium). */
export async function cancelCost(n: number): Promise<bigint> { return ticketCost(await terms(cancelDataLen(n), cancelGasLimit(n))); }

/** The last resort, 2 days after the deadline: take the unpaid part back on Elysium. */
export async function reclaimFastExit(o: MyOrder, onHash?: (h: Hex) => void): Promise<Hex> {
  const { l2 } = need(orderAsset(o));
  const me = await onChain(ELYSIUM_ID);
  return sendBridgeTx({ chainId: ELYSIUM_ID, account: me, to: l2, value: 0n, label: "Reclaim fast exit", data: encodeFunctionData({ abi: FAST_EXIT_L2_ABI, functionName: "reclaim", args: [BigInt(o.id)] }), onHash });
}

// ── arriving on Elysium ──────────────────────────────────────────────────────────────────────────
/** Orders from the server list, each re-read from Elysium (its exact terms, still open) and HyperEVM (what's left). */
export async function verifiedOpenOrders(): Promise<OpenOrder[]> {
  const { l2, rx } = need();
  const r = await fetch(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/api/elysium/fastexit`, { cache: "no-store" }).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as { orders?: { id: string; recipient: string; amount: string; deadline: number }[] } | null) : null;
  const list = (j?.orders ?? []).slice(0, 60);
  if (!list.length) return [];
  const rows = await l2c().multicall({
    multicallAddress: "0xcA11bde05977b3631167028862bE2a173976CA11", allowFailure: true,
    contracts: list.map((o) => ({ address: l2, abi: FAST_EXIT_L2_ABI, functionName: "orders", args: [BigInt(o.id)] }) as const),
  });
  const ok: FastOrder[] = [];
  list.forEach((o, i) => {
    const res = rows[i];
    if (res.status !== "success") return;
    const [, deadline, closed, recipient, amount] = res.result as readonly [Address, number, boolean, Address, bigint, bigint, bigint];
    if (closed || amount === 0n || recipient.toLowerCase() !== o.recipient.toLowerCase() || amount.toString() !== o.amount || deadline !== o.deadline) return;
    ok.push({ id: BigInt(o.id), recipient, amount, deadline: BigInt(deadline) });
  });
  if (!ok.length) return [];
  const filled = await l1().multicall({
    multicallAddress: "0xcA11bde05977b3631167028862bE2a173976CA11", allowFailure: true,
    contracts: ok.map((o) => ({ address: rx, abi: FAST_EXIT_RX_ABI, functionName: "filled", args: [orderKey(l2, o)] }) as const),
  });
  return ok.flatMap((o, i) => (filled[i].status === "success" ? [{ ...o, remaining: o.amount - (filled[i].result as bigint) }] : []));
}

/** What a deposit of `amount` would pay out right now (null: nothing to match, deposit as usual). */
export async function planDepositFill(amount: bigint): Promise<FillPlan | null> {
  return planFill(amount, await verifiedOpenOrders(), Math.floor(Date.now() / 1000));
}

/** HyperEVM -> Elysium deposit that pays `plan`'s orders on the way. The whole `amount` reaches `to` on Elysium (the
 *  orders' escrow plus the carried rest); the only extra is the message's gas, unused part refunded on Elysium. */
export async function depositWithFills(amount: bigint, plan: FillPlan, to: string, onHash?: (h: Hex) => void): Promise<Hex> {
  const { rx } = need();
  const me = await onChain(HYPEREVM_ID);
  await assertDeployed("HYPE", HYPEREVM_ID);
  if (plan.paid + plan.carry !== amount) throw new Error("The match plan doesn't add up: nothing was sent.");
  const t = await terms(fillDataLen(plan.refs.length), fillGasLimit(plan.refs.length));
  return sendBridgeTx({
    chainId: HYPEREVM_ID, account: me, to: rx, value: amount + ticketCost(t), label: "Elysium deposit",
    data: encodeFunctionData({ abi: FAST_EXIT_RX_ABI, functionName: "fill", args: [plan.refs, plan.amounts, to as Address, t] }), onHash,
  });
}
/** The message gas a matched deposit adds (upper bound). */
export async function fillCost(n: number): Promise<bigint> { return ticketCost(await terms(fillDataLen(n), fillGasLimit(n))); }
