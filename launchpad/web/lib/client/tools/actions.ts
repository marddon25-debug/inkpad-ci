// /tools one-off actions that need no contract of ours: on-chain messages, token burns, approval revokes.
//   EVM     signed by the visitor's own wallet (EIP-6963); every chain in WITHIN_CHAINS.
//   Solana  signed by the connected Solana wallet; Memo program for messages, BurnChecked for burns.
import { AccountRole, address, type Address as SolAddress, type Instruction } from "@solana/kit";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, fromHex, isAddress, parseAbi, toHex, type Address, type Hex } from "viem";
import { bulkChain, type BulkChain } from "@/lib/bulk/chains";
import { evmClient, evmConfirm, evmWaitReceipt, switchEvm, viemChain, type EvmWalletInfo } from "@/lib/client/bulk";
import { walletSendOnInbox } from "@/lib/client/inbox";
import { solana } from "@/lib/client/solarc";
import { ataOf } from "@/lib/solarc/tokenIx";
import { prepareTx, signAndSendAll, type SolanaWalletState } from "@/lib/sol/wallet";

export const DEAD: Address = "0x000000000000000000000000000000000000dEaD";
const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
type Signer = ReturnType<SolanaWalletState["capture"]>;

/** A wallet client for `c`, after asking the wallet to switch to it. */
export async function evmWallet(w: EvmWalletInfo, from: Address, c: BulkChain) {
  await switchEvm(w, c);
  // some wallets answer the switch before they have moved: wait until they report the chain (viem refuses otherwise)
  for (let i = 0; i < 20; i++) {
    const id = await Promise.resolve().then(() => w.provider.request({ method: "eth_chainId" })).catch(() => null) as string | null;
    if (id && parseInt(id, 16) === c.chainId) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return createWalletClient({ account: from, chain: viemChain(c), transport: custom(w.provider) });
}

/** Every /tools wallet send. Inbox chains (Elysium) have no public sequencer: the wallet signs there on UniPad's RPC
 *  and posts the relay's inbox call on the parent chain (lib/client/inbox.ts); the hash returned has already run.
 *  Elsewhere the wallet sends it straight; the caller waits for the receipt. */
export async function toolSend(w: EvmWalletInfo, from: Address, c: BulkChain, tx: { to: Address; data?: Hex; value?: bigint; gas?: bigint },
  onStep?: (text: string) => void): Promise<Hex> {
  if (c.inbox) {
    const pub = evmClient(c);
    const [gas, gasPrice] = await Promise.all([
      tx.gas ?? pub.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value ?? 0n }).then((g) => (g * 13n) / 10n, (e: unknown) => {
        throw new Error(`${c.name} would refuse this (${(e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 140)}). Nothing was sent.`);
      }),
      pub.getGasPrice(),
    ]);
    const r = await walletSendOnInbox({ chain: c, parent: bulkChain(c.inbox.parent), provider: w.provider, from, switchTo: (x) => switchEvm(w, x), chainOf: viemChain,
      tx: { to: tx.to, data: tx.data, value: tx.value, gas }, gasPrice, waitReceipt: (h) => evmConfirm(c, h, 120_000), onStep });
    return r.l2;
  }
  const client = await evmWallet(w, from, c);
  return client.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ?? 0n, ...(tx.gas ? { gas: tx.gas } : {}) } as never);
}

// ── messages ──
/** EVM: a 0-value transaction to `to` whose data is the UTF-8 message (shows as "input data" on every explorer). */
export async function evmMessage(w: EvmWalletInfo, from: Address, c: BulkChain, to: Address, text: string): Promise<Hex> {
  if (!text.trim()) throw new Error("Write a message first.");
  const h = await toolSend(w, from, c, { to, data: toHex(text) });
  await evmWaitReceipt(c, h);
  return h;
}
/** Solana: a Memo, plus a 0-lamport transfer to `to` so the message shows in the recipient's history too. */
export async function solMessage(signer: Signer, walletChain: string, to: string | null, text: string): Promise<string> {
  if (!text.trim()) throw new Error("Write a message first.");
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 560) throw new Error("Solana fits about 560 characters in one message.");
  const ixs: Instruction[] = [];
  if (to) {
    const data = new Uint8Array(12); new DataView(data.buffer).setUint32(0, 2, true); // SystemProgram.Transfer, 0 lamports
    ixs.push({ programAddress: SYSTEM_PROGRAM, accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER }, { address: address(to), role: AccountRole.WRITABLE }], data });
  }
  ixs.push({ programAddress: MEMO_PROGRAM, accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER }], data: bytes });
  const rpc = solana();
  const prepared = await prepareTx(rpc, MEMO_PROGRAM, signer.address, ixs);
  const [ex] = await signAndSendAll({ rpc, programId: MEMO_PROGRAM, walletChain, signer, prepared: [prepared] });
  return ex.signature;
}
/** Read the message in an EVM transaction (its input data as text). */
/** A tx input that IS a message: valid UTF-8 and (almost) all printable. A contract call's calldata decoded as text was
 *  shown as garbage (audit r6-tools-3); now it is "no message". */
export function messageText(input: Hex): string | null {
  if (!input || input === "0x") return null;
  let t: string;
  try { t = new TextDecoder("utf-8", { fatal: true }).decode(fromHex(input, "bytes")).replace(/\0+$/g, ""); } catch { return null; }
  if (!t.trim()) return null;
  const bad = [...t].filter((ch) => { const c = ch.codePointAt(0)!; return (c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0xfffd; }).length;
  return bad / [...t].length <= 0.02 ? t : null;
}
export async function readEvmMessage(c: BulkChain, hash: Hex): Promise<{ from: Address; to: Address | null; text: string }> {
  const tx = await evmClient(c).getTransaction({ hash });
  const text = messageText(tx.input);
  if (text === null) throw new Error("That transaction carries no message.");
  return { from: tx.from, to: tx.to, text };
}

// ── burns ──
const burnAbi = parseAbi(["function burn(uint256 amount)"]);
/** EVM: the token's own burn() when it has one (supply goes down), else a transfer to 0x…dEaD. */
export async function evmBurn(w: EvmWalletInfo, from: Address, c: BulkChain, token: Address, amount: bigint): Promise<{ hash: Hex; how: "burn" | "dead" }> {
  const pub = evmClient(c);
  const real = await pub.simulateContract({ account: from, address: token, abi: burnAbi, functionName: "burn", args: [amount] }).then(() => true, () => false);
  const data = real
    ? encodeFunctionData({ abi: burnAbi, functionName: "burn", args: [amount] })
    : encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [DEAD, amount] });
  const hash = await toolSend(w, from, c, { to: token, data });
  await evmWaitReceipt(c, hash);
  return { hash, how: real ? "burn" : "dead" };
}
/** Solana: BurnChecked from your token account (supply goes down). */
export async function solBurn(signer: Signer, walletChain: string, t: { mint: string; program: string; decimals: number }, amount: bigint): Promise<string> {
  const R = AccountRole;
  const ix: Instruction = {
    programAddress: address(t.program),
    accounts: [{ address: await ataOf(signer.address, t.mint, t.program), role: R.WRITABLE }, { address: address(t.mint), role: R.WRITABLE }, { address: signer.address, role: R.READONLY_SIGNER }],
    data: new Uint8Array([15, ...u64le(amount), t.decimals]),
  };
  const rpc = solana();
  const prepared = await prepareTx(rpc, address(t.program) as SolAddress, signer.address, [ix]);
  const [ex] = await signAndSendAll({ rpc, programId: address(t.program), walletChain, signer, prepared: [prepared] });
  return ex.signature;
}

// ── approvals ──
export async function allowanceOf(c: BulkChain, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return evmClient(c).readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
}
export async function evmRevoke(w: EvmWalletInfo, from: Address, c: BulkChain, token: Address, spender: Address): Promise<Hex> {
  if (!isAddress(spender)) throw new Error("Paste the spender's address (0x…).");
  const h = await toolSend(w, from, c, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, 0n] }) });
  await evmWaitReceipt(c, h);
  return h;
}

/** Every spender `owner` ever approved for `token` that may still spend it, from the token's Approval logs (Elysium's
 *  node answers getLogs over ≤10,000 blocks, so the whole chain is read in such slices), with the allowance left now. */
export async function approvalsOf(c: BulkChain, token: Address, owner: Address, onProgress?: (done: number, total: number) => void): Promise<Array<{ spender: Address; raw: bigint }>> {
  const pub = evmClient(c);
  const head = await pub.getBlockNumber();
  const ev = parseAbi(["event Approval(address indexed owner, address indexed spender, uint256 value)"])[0];
  const spenders = new Set<string>();
  const STEP = 10_000n;
  const total = Number(head / STEP) + 1;
  let done = 0;
  for (let from = 0n; from <= head; from += STEP * 4n) {
    await Promise.all([0n, 1n, 2n, 3n].map(async (k) => {
      const a = from + k * STEP;
      if (a > head) return;
      const b = a + STEP - 1n > head ? head : a + STEP - 1n;
      const logs = await pub.getLogs({ address: token, event: ev, args: { owner }, fromBlock: a, toBlock: b }).catch(() => []);
      for (const l of logs) if (l.args.spender) spenders.add(l.args.spender.toLowerCase());
      onProgress?.(++done, total);
    }));
  }
  const list = [...spenders] as Address[];
  const left = await Promise.all(list.map((s) => allowanceOf(c, token, owner, s).catch(() => 0n)));
  return list.map((spender, i) => ({ spender, raw: left[i] })).filter((x) => x.raw > 0n);
}
