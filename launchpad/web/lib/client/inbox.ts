// Delivery for chains with no public sequencer (Elysium, an Arbitrum Orbit chain on HyperEVM). A signed L2 tx lands
// when someone posts it to the chain's inbox on the parent chain as sendL2Message(0x04 ++ rawTx); the signer comes
// from the signature, so any poster works. ElysPad's relay has no funded key ("wallet-posts" mode), so the visitor's
// own EVM wallet posts: every key-signed tx is queued here, and shortly after the last one the queue is posted as ONE
// Arbitrum batch message per 50 txs: sendL2Message(0x03 ++ [u64 BE length ++ 0x04 ++ raw]...). Proven on Elysium
// mainnet 2026-11-03 by the bots (pump-launcher lib/evm/relay/orbitInbox.ts): every tx of one post landed, 11-17 s later.
import { concat, createWalletClient, custom, encodeFunctionData, keccak256, parseAbi, size, toHex, type Address, type EIP1193Provider, type Hex } from "viem";
import type { BulkChain } from "@/lib/bulk/chains";

const INBOX_ABI = parseAbi(["function sendL2Message(bytes messageData) returns (uint256)"]);
export const INBOX_PER_POST = 50;

/** Posts inbox calls with the visitor's wallet on the parent chain; returns the parent tx hash. */
export type InboxPoster = (parent: BulkChain, to: Address, data: Hex) => Promise<Hex>;
let poster: InboxPoster | null = null;
/** The page registers the connected EVM wallet here (null when none). */
export const setInboxPoster = (p: InboxPoster | null) => { poster = p; };
export const hasInboxPoster = () => !!poster;

type Waiting = { raw: Hex; resolve: (parentTx: Hex) => void; reject: (e: Error) => void };
/** Why a queued tx was not posted, by its L2 hash (the receipt wait reads this and stops at once). */
const failed = new Map<string, string>();
export const inboxFailure = (l2Hash: string) => failed.get(l2Hash.toLowerCase()) ?? null;
const queues = new Map<string, { chain: BulkChain; parent: BulkChain; items: Waiting[]; timer: ReturnType<typeof setTimeout> | null }>();

/** The L2 message for these raw txs: kind 0x04 (one signed tx), or kind 0x03 (a batch of length-prefixed 0x04s). */
export function l2Message(raws: readonly Hex[]): Hex {
  if (raws.length === 1) return concat(["0x04", raws[0]]);
  return concat(["0x03", ...raws.flatMap((raw) => { const m = concat(["0x04", raw]); return [toHex(BigInt(size(m)), { size: 8 }), m]; })]);
}
/** The inbox call that delivers these raw txs in one parent-chain transaction. */
export function inboxCall(inbox: Address, raws: readonly Hex[]): { to: Address; data: Hex } {
  return { to: inbox, data: encodeFunctionData({ abi: INBOX_ABI, functionName: "sendL2Message", args: [l2Message(raws)] }) };
}

/** Queue a signed tx for `c`; resolves with the parent-chain post that delivered it. */
export function queueForInbox(c: BulkChain, parent: BulkChain, raw: Hex): Promise<Hex> {
  return new Promise((resolve, reject) => {
    let q = queues.get(c.key);
    if (!q) { q = { chain: c, parent, items: [], timer: null }; queues.set(c.key, q); }
    q.items.push({ raw, resolve, reject });
    if (q.timer) clearTimeout(q.timer);
    // a run signs its transfers back to back: wait for a quiet moment, then post them together
    q.timer = setTimeout(() => void flush(c.key), 1_200);
  });
}

async function flush(key: string) {
  const q = queues.get(key);
  if (!q) return;
  q.timer = null;
  const items = q.items.splice(0);
  for (let i = 0; i < items.length; i += INBOX_PER_POST) {
    const part = items.slice(i, i + INBOX_PER_POST);
    try {
      if (!poster) throw new Error(`Connect your EVM wallet: it posts the transfers to ${q.chain.name} through ${q.parent.name} (a little ${q.parent.gasSymbol} for gas).`);
      const call = inboxCall(q.chain.inbox!.address, part.map((x) => x.raw));
      const h = await poster(q.parent, call.to, call.data);
      part.forEach((x) => x.resolve(h));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      const why = /user rejected|denied/i.test(err.message) ? "You cancelled the post in your wallet; nothing was sent." : err.message.split("\n")[0];
      part.forEach((x) => { failed.set(keccak256(x.raw).toLowerCase(), why); x.reject(err); });
    }
  }
}

/** The standard poster: the visitor's EIP-1193 wallet, switched to the parent chain. */
export function walletPoster(provider: EIP1193Provider, from: Address,
  switchTo: (c: BulkChain) => Promise<void>, chainOf: (c: BulkChain) => Parameters<typeof createWalletClient>[0]["chain"]): InboxPoster {
  return async (parent, to, data) => {
    await switchTo(parent);
    const w = createWalletClient({ account: from, chain: chainOf(parent), transport: custom(provider) });
    return w.sendTransaction({ to, data } as never);
  };
}

const DEPOSIT_ABI = parseAbi(["function depositEth() payable returns (uint256)"]);
/** Bring the parent chain's coin onto an inbox chain for a generated wallet: the visitor's wallet sends it (plus a
 *  little gas) to that wallet on the parent chain, and the wallet's own key calls Inbox.depositEth. A wallet with no
 *  code that is also tx.origin is credited at the SAME address on the child chain (a smart account, such as an
 *  EIP-7702 wallet, would be credited at an aliased address instead, so the visitor's wallet never deposits itself). */
export async function fundViaParent(p: {
  chain: BulkChain; parent: BulkChain; walletSend: (parent: BulkChain, to: Address, value: bigint) => Promise<Hex>;
  waitParent: (h: Hex) => Promise<void>; keyClient: (key: Hex) => { sendTransaction: (a: { to: Address; data: Hex; value: bigint; gas: bigint }) => Promise<Hex> };
  gasPrice: bigint; target: { address: Address; key: Hex }; amount: bigint; onStep: (s: string, h?: Hex) => void;
}): Promise<void> {
  const gas = 160_000n, fee = gas * p.gasPrice * 2n;
  p.onStep(`Your wallet sends ${p.parent.gasSymbol} to the wallet on ${p.parent.name}…`);
  const h1 = await p.walletSend(p.parent, p.target.address, p.amount + fee);
  p.onStep(`Sent on ${p.parent.name}, confirming…`, h1);
  await p.waitParent(h1);
  p.onStep(`The wallet deposits it into ${p.chain.name}…`);
  const h2 = await p.keyClient(p.target.key).sendTransaction({ to: p.chain.inbox!.address, data: encodeFunctionData({ abi: DEPOSIT_ABI, functionName: "depositEth" }), value: p.amount, gas });
  await p.waitParent(h2);
  p.onStep(`Deposited: it shows on ${p.chain.name} within seconds.`, h2);
}

/** depositEth from a key in this tab, signed here (fixed gas, legacy price, the nonce given) so a wave of wallets costs
 *  the parent RPC one call each (HyperEVM's public RPC allows ~100 calls a minute). Returns the signed bytes. */
export async function signDeposit(p: { parentChainId: number; inbox: Address; key: Hex; value: bigint; gasPrice: bigint; nonce: number }): Promise<Hex> {
  const { privateKeyToAccount } = await import("viem/accounts");
  return privateKeyToAccount(p.key).signTransaction({ chainId: p.parentChainId, type: "legacy", nonce: p.nonce, to: p.inbox, value: p.value, gas: DEPOSIT_GAS, gasPrice: p.gasPrice, data: encodeFunctionData({ abi: DEPOSIT_ABI, functionName: "depositEth" }) });
}
/** Gas a depositEth needs on HyperEVM (measured ~95k; 160k leaves room). */
export const DEPOSIT_GAS = 160_000n;

/** MetaMask (and some other wallets) keep their own queue of "pending" transactions per chain and number every new one
 *  after it. On a chain with no public sequencer that queue never clears (a send that went nowhere stays "pending"), so
 *  every later transaction gets a number the chain is not at yet and never lands; a wallet with no such queue (Trust)
 *  is fine. Measured 2026-11-04 on Elysium: boxa showed "signed orders contain a nonce gap", MetaMask "internal error". */
export const STUCK_QUEUE_FIX = "If you use MetaMask: Settings → Advanced → \"Clear activity tab data\" (it only resets MetaMask's own list of pending transactions, never your funds), then send again.";

/** A transaction the visitor's OWN wallet sends on an inbox chain (Elysium), delivered end to end:
 *   1. the wallet is offered this chain with UniPad's RPC (ElysPad's relay) and switched to it;
 *   2. it signs and sends at a fee set here (2× the gas price, no tip: a wallet's default tip on an unknown chain can push
 *      amount + fee past the balance, which the relay refuses);
 *   3. the relay holds the signed tx and hands back the inbox call; the wallet posts that on the parent chain;
 *   4. the receipt is awaited on the chain; one that never comes is explained (usually a wallet's stuck queue). */
export async function walletSendOnInbox(p: {
  chain: BulkChain; parent: BulkChain; provider: EIP1193Provider; from: Address;
  switchTo: (c: BulkChain) => Promise<void>; chainOf: (c: BulkChain) => Parameters<typeof createWalletClient>[0]["chain"];
  tx: { to: Address; data?: Hex; value?: bigint; gas: bigint }; gasPrice: bigint;
  waitReceipt: (h: Hex) => Promise<void>; onStep?: (text: string, link?: { label: string; href: string }) => void;
}): Promise<{ l2: Hex; parentTx: Hex | null }> {
  const c = p.chain, relay = c.rpc.replace(/\/rpc\/?$/, "");
  await p.provider.request({ method: "wallet_addEthereumChain", params: [{
    chainId: `0x${c.chainId!.toString(16)}`, chainName: c.name, nativeCurrency: { name: c.gasSymbol, symbol: c.gasSymbol, decimals: 18 }, rpcUrls: [c.rpc], blockExplorerUrls: [c.explorer],
  }] } as never).catch((e: unknown) => {
    if (/user rejected|denied/i.test(e instanceof Error ? e.message : String(e))) throw new Error(`Using UniPad's ${c.name} RPC was declined in the wallet; nothing was sent.`);
  });
  await p.switchTo(c);
  const send = (chain: BulkChain, req: Record<string, unknown>) => createWalletClient({ account: p.from, chain: p.chainOf(chain), transport: custom(p.provider) }).sendTransaction(req as never);
  const l2 = await send(c, { to: p.tx.to, data: p.tx.data, value: p.tx.value ?? 0n, gas: p.tx.gas, maxFeePerGas: p.gasPrice * 2n, maxPriorityFeePerGas: 0n }).catch((e: unknown) => {
    const m = [e instanceof Error ? e.message : String(e), (e as { details?: string })?.details ?? ""].join(" ");
    if (/user rejected|denied/i.test(m)) throw new Error("You cancelled it in your wallet; nothing was sent.");
    if (/nonce|gap/i.test(m)) throw new Error(`Your wallet numbered this transaction after ones that never landed. ${STUCK_QUEUE_FIX}`);
    if (/not enough|insufficient/i.test(m)) throw new Error(`Not enough ${c.gasSymbol} on ${c.name} for this and its fee (keep the wallet's "site suggested" fee). Nothing was sent.`);
    throw new Error(`Your wallet could not send on ${c.name} (${m.split("\n")[0].slice(0, 120)}). Check its ${c.name} network uses ${c.rpc}. ${STUCK_QUEUE_FIX}`);
  });
  p.onStep?.("signed in your wallet · posting it through " + p.parent.name);
  let st: { status?: string; inbox?: { to: Address; data: Hex } } = {};
  for (let i = 0; i < 20; i++) {
    st = await fetch(`${relay}/api/relay/${l2}`).then((r) => r.json()).catch(() => ({}));
    if (st.inbox || st.status === "success" || st.status === "posted") break;
    await new Promise((r) => setTimeout(r, 1_500));
  }
  let parentTx: Hex | null = null;
  if (st.inbox) {
    await p.switchTo(p.parent);
    parentTx = await send(p.parent, { to: st.inbox.to, data: st.inbox.data });
    p.onStep?.(`posted on ${p.parent.name} · reaching ${c.name} (~15 s)`, { label: `${p.parent.name} post`, href: `${p.parent.explorer}/tx/${parentTx}` });
  } else if (st.status !== "success" && st.status !== "posted") {
    throw new Error(`Your wallet sent it through another ${c.name} RPC, so UniPad cannot deliver it: set your wallet's ${c.name} RPC to ${c.rpc} and send again. Nothing moved.`);
  }
  await p.waitReceipt(l2).catch(() => { throw new Error(`Posted, but ${c.name} has not run it yet. ${STUCK_QUEUE_FIX}`); });
  return { l2, parentTx };
}
