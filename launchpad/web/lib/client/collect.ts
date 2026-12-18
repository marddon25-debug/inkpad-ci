// "Collect": empty the visitor's generated wallets back into their main wallet, leaving nothing behind.
//
//   SOLANA  per wallet: its USDC → your USDC account, close its USDC account (the rent deposit goes straight to YOUR
//           wallet), then all its SOL → your wallet. Several wallets share one transaction: one of them pays the fee
//           (5,000 lamports per signature, no priority fee, so the fee is exact) and sends the rest, so every swept
//           wallet ends at exactly 0. No prompt from your wallet: the generated wallets sign for themselves.
//   EVM     per wallet on one chain: its USDC → your address, then all of its gas coin minus the exact cost of that
//           last transfer (a legacy-priced 21,000-gas transfer pays exactly gasPrice × 21,000). OP-stack chains add a
//           tiny L1 data fee, so a few wei of dust is kept back there.
// Nothing here is persisted; keys stay in WebCrypto / this tab.
import type { Address, Hex } from "viem";
import { AccountRole, type Address as SolAddress, type Instruction } from "@solana/kit";
import { MAX_TX_BYTES, SIMULATION_LIFETIME, addKeyPairSignatures, compileTx, txWireBytes } from "@/lib/sol/padSol";
import { prepareTx } from "@/lib/sol/wallet";
import { SOLANA_CCTP_V2, TOKEN_PROGRAM, createUsdcAtaIdempotentIx, systemTransferIx, usdcAta, usdcTransferIx } from "@/lib/solarc/solCctp";
import type { BulkChain } from "@/lib/bulk/chains";
import { coinGasTo } from "@/lib/bulk/gas";
import { SOL_MULTI_ACCOUNTS_MAX, solSendAll, solana, type MidWallet } from "@/lib/client/solarc";
import { evmBalances, evmClient, evmConfirm, evmGasPrice, evmWaitReceipt, keyWalletFor } from "@/lib/client/bulk";

/** Solana's base fee per signature (lamports). With no compute-budget instruction, a transaction costs exactly this × signers. */
export const SOL_SIG_FEE = 5_000n;
const SOL_READS_AT = SOL_MULTI_ACCOUNTS_MAX;

export interface SolCollectWallet { mid: MidWallet; lamports: bigint; usdc: bigint; ataLamports: bigint; hasAta: boolean }
export interface SolCollectPlan {
  to: SolAddress;
  wallets: SolCollectWallet[];
  groups: SolCollectWallet[][];
  /** What arrives in your wallet: SOL (balances + USDC-account deposits − fees) and USDC. */
  sol: bigint; usdc: bigint; fees: bigint; deposits: bigint;
  skipped: number;
}

/** closeAccount (SPL Token instruction 9): the token account's rent goes to `dest`; it must hold 0 tokens. */
function closeUsdcIx(ata: SolAddress, dest: SolAddress, owner: SolAddress): Instruction {
  return { programAddress: TOKEN_PROGRAM, accounts: [{ address: ata, role: AccountRole.WRITABLE }, { address: dest, role: AccountRole.WRITABLE }, { address: owner, role: AccountRole.READONLY_SIGNER }], data: Uint8Array.from([9]) };
}

/** Read every wallet (SOL, USDC, its USDC account's deposit) and pack them into as few transactions as fit. */
export async function solCollectPlan(mids: readonly MidWallet[], to: SolAddress): Promise<SolCollectPlan> {
  const rpc = solana();
  const wallets: SolCollectWallet[] = [];
  for (let i = 0; i < mids.length; i += SOL_READS_AT) {
    const chunk = mids.slice(i, i + SOL_READS_AT);
    const atas = await Promise.all(chunk.map((m) => usdcAta(m.address)));
    const [main, tok] = await Promise.all([rpc.getAccounts(chunk.map((m) => m.address)), rpc.getAccounts(atas)]);
    chunk.forEach((mid, j) => {
      const t = tok[j];
      wallets.push({ mid, lamports: main[j]?.lamports ?? 0n, hasAta: !!t, ataLamports: t?.lamports ?? 0n,
        usdc: t && t.data.length >= 72 ? new DataView(t.data.buffer, t.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n });
    });
  }
  // worth sweeping: anything it holds beyond the one signature it costs (wallets with nothing at all are skipped)
  const useful = wallets.filter((w) => w.mid.address !== to && (w.lamports + w.ataLamports > SOL_SIG_FEE || w.usdc > 0n));
  // payers first (most SOL), then the rest ride along in a payer's transaction
  const order = [...useful].sort((a, b) => (b.lamports > a.lamports ? 1 : b.lamports < a.lamports ? -1 : 0));
  const toAta = await usdcAta(to);
  const groups: SolCollectWallet[][] = [];
  const pool = [...order];
  while (pool.length) {
    const payer = pool.shift()!;
    if (payer.lamports < SOL_SIG_FEE) { pool.unshift(payer); break; } // nobody left who can pay a fee
    const g = [payer];
    for (let k = 0; k < pool.length; ) {
      const next = [...g, pool[k]];
      const fee = SOL_SIG_FEE * BigInt(next.length);
      if (payer.lamports >= fee && await fits(next, to, toAta)) { g.push(pool[k]); pool.splice(k, 1); } else k++;
      if (g.length >= 12) break;
    }
    groups.push(g);
  }
  const swept = groups.flat();
  const fees = SOL_SIG_FEE * BigInt(swept.length);
  const deposits = swept.reduce((s, w) => s + w.ataLamports, 0n);
  return {
    to, wallets, groups, fees, deposits,
    sol: swept.reduce((s, w) => s + w.lamports + w.ataLamports, 0n) - fees,
    usdc: swept.reduce((s, w) => s + w.usdc, 0n),
    skipped: useful.length - swept.length,
  };
}

async function groupIxs(g: SolCollectWallet[], to: SolAddress, toAta: SolAddress): Promise<Instruction[]> {
  const fee = SOL_SIG_FEE * BigInt(g.length);
  const ixs: Instruction[] = [];
  if (g.some((w) => w.usdc > 0n)) ixs.push(await createUsdcAtaIdempotentIx(g[0].mid.address, to)); // your USDC account, if it is new
  for (const [i, w] of g.entries()) {
    const ata = await usdcAta(w.mid.address);
    if (w.usdc > 0n) ixs.push(await usdcTransferIx(w.mid.address, to, w.usdc));
    if (w.hasAta) ixs.push(closeUsdcIx(ata, to, w.mid.address));
    const send = i === 0 ? w.lamports - fee : w.lamports;
    if (send > 0n) ixs.push(systemTransferIx(w.mid.address, to, send));
  }
  void toAta;
  return ixs;
}
async function fits(g: SolCollectWallet[], to: SolAddress, toAta: SolAddress): Promise<boolean> {
  return txWireBytes(compileTx(g[0].mid.address, await groupIxs(g, to, toAta), SIMULATION_LIFETIME)).length <= MAX_TX_BYTES;
}

/** Sweep every group (each simulated first), 6 transactions at a time. `onGroup` reports each one's outcome. */
export async function solCollect(plan: SolCollectPlan, onGroup: (g: SolCollectWallet[], sig: string | null, error: string | null) => void): Promise<void> {
  const rpc = solana();
  const toAta = await usdcAta(plan.to);
  const lifetime = await rpc.getLatestBlockhash();
  // build + simulate every group, then send them all at once and confirm with one batched status read a second
  const ready: Array<{ g: SolCollectWallet[]; tx: Awaited<ReturnType<typeof addKeyPairSignatures>> }> = [];
  for (let i = 0; i < plan.groups.length; i += 6) {
    await Promise.all(plan.groups.slice(i, i + 6).map(async (g) => {
      try {
        // the USDC account another group creates may already exist: the idempotent create then costs nothing
        const prepared = await prepareTx(rpc, SOLANA_CCTP_V2.tokenMessengerMinter, g[0].mid.address, await groupIxs(g, plan.to, toAta), { lifetime });
        ready.push({ g, tx: await addKeyPairSignatures(prepared.tx, g.map((w) => w.mid.keys)) });
      } catch (e) { onGroup(g, null, e instanceof Error ? e.message.split("\n")[0] : String(e)); }
    }));
  }
  const sigs: string[] = [];
  await solSendAll(rpc, ready.map((r) => r.tx), lifetime, { sent: (k, s) => { sigs[k] = s; }, done: (k, err) => onGroup(ready[k].g, sigs[k] ?? null, err) });
}

// ── EVM ──
export interface EvmCollectWallet { address: Address; key: Hex; usdc: bigint; gas: bigint; ok: boolean; why?: string; gasBack: bigint }
export interface EvmCollectPlan { chain: BulkChain; to: Address; wallets: EvmCollectWallet[]; usdc: bigint; gasBack: bigint; gasPrice: bigint; coinGas: bigint }


/** OP-stack chains charge an L1 data fee on top of gas: keep this much back so the last transfer cannot fail. */
const L1_FEE_KEEP: Record<string, bigint> = { bas: 30_000_000_000n, opt: 30_000_000_000n, uni: 30_000_000_000n, ink: 30_000_000_000n, wor: 30_000_000_000n, mode: 30_000_000_000n };
const isZk = (c: BulkChain) => c.key === "zksync" || c.key === "abstract";

/** What each wallet can send home on `c`: its USDC (needs gas for one transfer) and its gas coin minus the last fee. */
export async function evmCollectPlan(c: BulkChain, gens: ReadonlyArray<{ address: Address; key: Hex }>, to: Address): Promise<EvmCollectPlan> {
  const [bal, gasPrice, coinGas] = await Promise.all([evmBalances(c, gens.map((g) => g.address)), evmGasPrice(c), gens.length ? coinGasTo(evmClient(c) as never, gens[0].address, to, isZk(c)) : Promise.resolve(21_000n)]);
  const tokenGas = isZk(c) ? 600_000n : 70_000n;
  const wallets = gens.map((g): EvmCollectWallet => {
    const b = bal.get(g.address.toLowerCase());
    if (!b) return { ...g, usdc: 0n, gas: 0n, ok: false, why: "balance unread", gasBack: 0n };
    if (g.address.toLowerCase() === to.toLowerCase()) return { ...g, usdc: 0n, gas: 0n, ok: false, why: "is the destination", gasBack: 0n };
    if (c.gasInUsdc) {
      // Arc: the gas coin IS USDC (18 dp native view): one native transfer of everything minus its exact fee
      const back = b.gas - coinGas * gasPrice;
      return { ...g, usdc: 0n, gas: b.gas, ok: back > 0n, why: back > 0n ? undefined : "holds less than the transfer fee", gasBack: back > 0n ? back : 0n };
    }
    const usdcCost = b.usdc > 0n && c.usdc ? tokenGas * gasPrice : 0n;
    const back = b.gas - usdcCost - coinGas * gasPrice - (L1_FEE_KEEP[c.key] ?? 0n);
    if (b.usdc > 0n && b.gas < usdcCost) return { ...g, usdc: b.usdc, gas: b.gas, ok: false, why: `needs ${c.gasSymbol} for gas to move its USDC`, gasBack: 0n };
    return { ...g, usdc: c.usdc ? b.usdc : 0n, gas: b.gas, ok: b.usdc > 0n || back > 0n, why: b.usdc > 0n || back > 0n ? undefined : "nothing worth more than the fee", gasBack: back > 0n ? back : 0n };
  });
  const ok = wallets.filter((w) => w.ok);
  return { chain: c, to, wallets, gasPrice, coinGas, usdc: ok.reduce((s, w) => s + w.usdc, 0n), gasBack: ok.reduce((s, w) => s + w.gasBack, 0n) };
}

const transferAbi = [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] }] as const;

/** Each wallet: USDC home, then the gas coin home (legacy gas price, so the fee is exactly gasPrice × gas). 6 at a time. */
export async function evmCollect(plan: EvmCollectPlan, onWallet: (w: EvmCollectWallet, hashes: Hex[], error: string | null) => void): Promise<void> {
  const c = plan.chain, client = evmClient(c);
  const scale = 10n ** BigInt((c.usdcDecimals ?? 6) - 6);
  const coinGas = plan.coinGas;
  const ok = plan.wallets.filter((w) => w.ok);
  const at = c.inbox ? 50 : 6; // inbox chains: one wallet approval posts a whole wave (INBOX_PER_POST)
  for (let i = 0; i < ok.length; i += at) {
    await Promise.all(ok.slice(i, i + at).map(async (w) => {
      const hashes: Hex[] = [];
      try {
        const wc = keyWalletFor(c, w.key); // on an inbox chain the send is queued for the visitor's wallet to post
        if (w.usdc > 0n && c.usdc && !c.gasInUsdc) {
          const h = await wc.writeContract({ address: c.usdc, abi: transferAbi, functionName: "transfer", args: [plan.to, w.usdc * scale], type: "legacy", gasPrice: plan.gasPrice });
          hashes.push(h);
          await evmWaitReceipt(c, h);
        }
        // re-read: the USDC transfer's real fee may have differed from the estimate
        const left = await client.getBalance({ address: w.address });
        const value = left - coinGas * plan.gasPrice - (L1_FEE_KEEP[c.key] ?? 0n);
        if (value > 0n) {
          const h = await wc.sendTransaction({ to: plan.to, value, gas: coinGas, type: "legacy", gasPrice: plan.gasPrice });
          hashes.push(h);
          await evmConfirm(c, h); // a revert (out of gas, a refusing contract) is reported, not shown as collected
        }
        onWallet(w, hashes, null);
      } catch (e) { onWallet(w, hashes, e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : String(e)); }
    }));
  }
}
