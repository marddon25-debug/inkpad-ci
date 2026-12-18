// SOLANA MEMBER, chain side: runs the setup plan of lib/multichain/solana.ts against a cluster, reads a member back
// and moves tokens out of / tracks deliveries into Solana. Signer-agnostic: the token page passes the connected Wallet
// Standard wallet; scripts/multichain-solana-devnet.mjs passes a keypair, so the live rehearsal runs THIS code.
//
// Resumable at every step, and the chain is the truth: the buffer is read back and only differing chunks are rewritten,
// a deployed program skips straight to setup, an initialized token skips init, enrolled routers skip their batch. The
// page's throwaway keys are kept in localStorage only until the program is immutable (they control nothing after the
// deploy; before it, at most the buffer, whose bytes are checked against the pinned hash before deploying).
import { AccountRole, createKeyPairFromPrivateKeyBytes, getAddressFromPublicKey, type Address, type Instruction, type Transaction } from "@solana/kit";
import { keccak256 } from "viem";
import { SPL_TOKEN, WSOL, decodeMarket, marketIx, marketKeys, wsolAtaOf, type MarketKeys, type MarketState } from "@/lib/multichain/solanaMarket";
import {
  addKeyPairSignatures, compileTx, sendAndConfirm, txBase64, type Lifetime, type SolRpc,
} from "@/lib/sol/padSol";
import {
  ATA_PROGRAM, BUFFER_HEADER, PROGRAMDATA_HEADER, SYNTHETIC_SO, SYSTEM, TOKEN_2022, WRITE_CHUNK, ata2022, checkSolanaMember, decodeMint2022, decodeWarpToken,
  dispatchedMessage, dispatchedMessagePda, hex, loaderIx, systemIx, transferOutIxs, processedMessagePda, solanaSetupPlan, unhex, warpPdas, writerFunding,
  type CheckOptions, type ExpectedMember, type MemberSnapshot, type PlannedTx, type SetupPlanInput, type SolanaRouteMember, type SolanaWarpNet,
} from "@/lib/multichain/solana";

/** Whoever pays and signs for the creator: a wallet (one prompt per call) or a keypair. Must return exactly the
 *  transactions it was given, signed by `address` (the wallet path checks that with assertWalletSigned). */
export interface SolSigner { address: Address; sign: (txs: Transaction[]) => Promise<Transaction[]> }

// ───────────────────────────── page keys ─────────────────────────────

export interface MemberKeys { program: string; writer: string; buffer: string } // 32-byte ed25519 seeds, hex
export interface LoadedKeys { program: Address; writer: Address; buffer: Address; pairs: Record<keyof MemberKeys, CryptoKeyPair> }

export function newMemberKeys(): MemberKeys {
  const seed = () => hex(crypto.getRandomValues(new Uint8Array(32)));
  return { program: seed(), writer: seed(), buffer: seed() };
}

export async function loadKeys(k: MemberKeys): Promise<LoadedKeys> {
  const pairs = {} as Record<keyof MemberKeys, CryptoKeyPair>;
  const out = {} as Record<keyof MemberKeys, Address>;
  for (const name of ["program", "writer", "buffer"] as const) {
    pairs[name] = await createKeyPairFromPrivateKeyBytes(unhex(k[name]));
    out[name] = await getAddressFromPublicKey(pairs[name].publicKey);
  }
  return { ...out, pairs };
}

const KEY = "unipad:multichain:solana:v1";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const ls = (): Store | null => { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } };
const keyFor = (net: string, home: number, token: string) => `${KEY}:${net}:${home}:${token.toLowerCase()}`;
const isSeed = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** The page keys of this token's Solana member (planned by its creator in this browser), or null. */
export function loadMemberKeys(net: string, home: number, token: string, store = ls()): MemberKeys | null {
  try {
    const o = JSON.parse(store?.getItem(keyFor(net, home, token)) ?? "null") as MemberKeys | null;
    return o && isSeed(o.program) && isSeed(o.writer) && isSeed(o.buffer) ? o : null;
  } catch { return null; }
}
export function saveMemberKeys(net: string, home: number, token: string, k: MemberKeys, store = ls()): void {
  try { store?.setItem(keyFor(net, home, token), JSON.stringify(k)); } catch { /* storage off: the program id is in the spec, setup can't resume */ }
}
/** Once the program is immutable the keys are worthless: drop them. */
export function forgetMemberKeys(net: string, home: number, token: string, store = ls()): void {
  try { store?.removeItem(keyFor(net, home, token)); } catch { /* storage off */ }
}

// ───────────────────────────── the pinned bytes ─────────────────────────────

export async function sha256Hex(b: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)));
}

/** The program bytes, refused unless they are exactly the pinned build. */
export async function pinnedProgram(fetchImpl: () => Promise<Uint8Array>): Promise<Uint8Array> {
  const b = await fetchImpl();
  if (b.length !== SYNTHETIC_SO.size || (await sha256Hex(b)) !== SYNTHETIC_SO.sha256) throw new Error("The Hyperlane program file is not the pinned build. Nothing was sent.");
  return b;
}

// ───────────────────────────── sending ─────────────────────────────

async function signKeys(tx: Transaction, keys: CryptoKeyPair[]) { return keys.length ? addKeyPairSignatures(tx, keys) : tx; }

/** A rate limit (HTTP 429), a server hiccup (5xx) or a dropped connection: worth retrying. A program error or a
 *  refused simulation (JSON-RPC error codes) is not. */
export function transientRpcError(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "number" && (code === 429 || (code >= 500 && code < 600))) return true;
  return e instanceof TypeError || /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network/i.test(String((e as Error)?.message));
}

/** The same RPC with every call retried on transient errors, backing off (0.5 s, 1 s, 2 s … up to ~30 s in all). The
 *  public RPCs rate-limit a setup's ~400 writes (devnet answered HTTP 429 mid-write in the live run, 2026-10-29). */
export function resilientRpc(rpc: SolRpc, opts: { tries?: number; baseMs?: number } = {}): SolRpc {
  const tries = opts.tries ?? 7, base = opts.baseMs ?? 500;
  const wrap = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    for (let i = 0; ; i++) {
      try { return await f(...a); } catch (e) {
        if (i >= tries - 1 || !transientRpcError(e)) throw e;
        await new Promise((r) => setTimeout(r, base * 2 ** i));
      }
    }
  };
  const out = { ...rpc } as Record<string, unknown>;
  for (const [k, v] of Object.entries(rpc)) if (typeof v === "function") out[k] = wrap((v as (...a: unknown[]) => Promise<unknown>).bind(rpc));
  return out as SolRpc;
}

/** Send many independent page-signed transactions (the buffer writes) a few at a time without preflight, with a fresh
 *  blockhash every few seconds, then wait for them to settle. The caller re-reads the buffer afterwards, so a dropped
 *  one is simply written again. */
async function sendMany(rpc: SolRpc, n: number, build: (i: number, life: Lifetime) => Promise<Transaction>, onProgress?: (done: number) => void) {
  // ≈4 sends a second: inside the public RPCs' sendTransaction budget (devnet: 40 per 10 s per IP)
  const CONCURRENCY = 4;
  let life = await rpc.getLatestBlockhash();
  let lifeAt = Date.now();
  const sent: { sig: string; life: Lifetime }[] = [];
  for (let i = 0; i < n; i += CONCURRENCY) {
    if (Date.now() - lifeAt > 20_000) { life = await rpc.getLatestBlockhash(); lifeAt = Date.now(); }
    const ids = Array.from({ length: Math.min(CONCURRENCY, n - i) }, (_, k) => i + k);
    const txs = await Promise.all(ids.map((j) => build(j, life)));
    const sigs = await Promise.all(txs.map((tx) => rpc.call<string>("sendTransaction", [txBase64(tx), { encoding: "base64", skipPreflight: true, maxRetries: 3 }]).catch(() => "")));
    for (const sig of sigs) if (sig) sent.push({ sig, life });
    onProgress?.(Math.min(i + CONCURRENCY, n));
    await new Promise((r) => setTimeout(r, 1_000)); // public RPCs throttle bursts
  }
  // settle: every signature confirmed, or past the last blockhash used
  const last = life.lastValidBlockHeight;
  for (;;) {
    let open = 0;
    for (let i = 0; i < sent.length; i += 200) {
      const st = await rpc.call<{ value: ({ confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [sent.slice(i, i + 200).map((x) => x.sig)]);
      open += st.value.filter((x) => !x || (x.confirmationStatus !== "confirmed" && x.confirmationStatus !== "finalized")).length;
    }
    if (!open || (await rpc.getBlockHeight()) > last) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

export type SetupStage = "fund" | "buffer" | "write" | "deploy" | "configure" | "verify" | "done";
export interface SetupProgress { stage: SetupStage; text: string; done?: number; total?: number; tx?: string }

export interface RunSetup {
  rpc: SolRpc; net: SolanaWarpNet; signer: SolSigner; keys: LoadedKeys; program: Uint8Array;
  name: string; symbol: string; evmDecimals: number; members: SolanaRouteMember[];
  onProgress?: (p: SetupProgress) => void;
}

/** Run (or resume) the whole setup. Ends with checkSolanaMember on the chain's state; throws with its problems. */
export async function runSolanaSetup(run: RunSetup): Promise<{ signatures: string[] }> {
  const p = { ...run, rpc: resilientRpc(run.rpc) };
  const say = (x: SetupProgress) => p.onProgress?.(x);
  const input: SetupPlanInput = {
    net: p.net, program: p.keys.program, creator: p.signer.address, writer: p.keys.writer, buffer: p.keys.buffer,
    name: p.name, symbol: p.symbol, evmDecimals: p.evmDecimals, members: p.members,
  };
  const plan = await solanaSetupPlan(input);
  const sigs: string[] = [];
  const send = async (t: PlannedTx, keys: CryptoKeyPair[], byWallet: boolean) => {
    const life = await p.rpc.getLatestBlockhash();
    let tx = compileTx(t.feePayer, t.instructions, life);
    if (byWallet) [tx] = await p.signer.sign([tx]);
    tx = await signKeys(tx, keys);
    const ex = await sendAndConfirm(p.rpc, tx, life, p.keys.program);
    sigs.push(ex.signature);
    return ex.signature;
  };

  const [programAcct, bufferAcct, writerBal] = await Promise.all([
    p.rpc.getAccount(p.keys.program), p.rpc.getAccount(p.keys.buffer), p.rpc.getBalance(p.keys.writer),
  ]);

  if (!programAcct) {
    if (!bufferAcct && writerBal < writerFunding(plan.size)) {
      say({ stage: "fund", text: "Approve in your wallet: fund the page's writer key (the buffer's rent is refunded at deploy)" });
      await send({ ...plan.fundWriter, instructions: [plan.fundWriter.instructions[0]] }, [], true);
    }
    if (!bufferAcct) {
      say({ stage: "buffer", text: "Creating the write buffer…" });
      await send(plan.createBuffer, [p.keys.pairs.writer, p.keys.pairs.buffer], false);
    }
    // write until the buffer holds exactly the pinned bytes
    for (let round = 0; round < 6; round++) {
      const buf = await p.rpc.getAccount(p.keys.buffer);
      if (!buf) throw new Error("The write buffer disappeared.");
      const have = buf.data.subarray(BUFFER_HEADER);
      const todo: number[] = [];
      for (let i = 0; i < plan.writes; i++) {
        const a = i * WRITE_CHUNK, b = Math.min(a + WRITE_CHUNK, plan.size);
        if (have.subarray(a, b).some((x, j) => x !== p.program[a + j])) todo.push(i);
      }
      if (!todo.length) break;
      if (round === 5) throw new Error(`${todo.length} chunks would not land. Try again later; nothing is lost.`);
      say({ stage: "write", text: `Writing the program: ${plan.writes - todo.length} of ${plan.writes} chunks`, done: plan.writes - todo.length, total: plan.writes });
      await sendMany(p.rpc, todo.length, (k, life) => {
        const a = todo[k] * WRITE_CHUNK;
        return signKeys(compileTx(p.keys.writer, [plan.write(a, p.program.subarray(a, Math.min(a + WRITE_CHUNK, plan.size)))], life), [p.keys.pairs.writer]);
      }, (d) => say({ stage: "write", text: `Writing the program: ${plan.writes - todo.length + d} of ${plan.writes} chunks sent`, done: plan.writes - todo.length + d, total: plan.writes }));
    }
    const buf = await p.rpc.getAccount(p.keys.buffer);
    if (!buf || (await sha256Hex(buf.data.subarray(BUFFER_HEADER, BUFFER_HEADER + plan.size))) !== SYNTHETIC_SO.sha256) throw new Error("The buffer does not hold the pinned program. Nothing was deployed.");
    say({ stage: "deploy", text: "Approve in your wallet: deploy the program" });
    // no sweep inside the deploy: an exact sweep there fails if anyone dusts the (public) writer key meanwhile
    const tx = await send(plan.deploy(0n), [p.keys.pairs.writer, p.keys.pairs.program], true);
    say({ stage: "deploy", text: "Deployed", tx });
    await sweepWriter(p.rpc, p.keys, p.signer.address);
    // a program is invocable from the slot after its deploy
    const at = (await p.rpc.call<number>("getSlot", [{ commitment: "confirmed" }]));
    for (let i = 0; i < 30 && (await p.rpc.call<number>("getSlot", [{ commitment: "confirmed" }])) <= at + 1; i++) await new Promise((r) => setTimeout(r, 400));
  }

  else await sweepWriter(p.rpc, p.keys, p.signer.address); // a resumed run: anything an earlier run left on the writer key

  // configure, then check, then give up control. Nothing is handed over (finalize) before the chain shows exactly the
  // route's member with NO copies minted: a token initialized by someone else (or minted into before the mint went to
  // the program) is refused, and the creator, still holding the upgrade authority, can close the program for its rent.
  const pd = plan.pdas;
  const expected: ExpectedMember = { net: p.net, program: p.keys.program, pdas: pd, name: p.name, symbol: p.symbol, evmDecimals: p.evmDecimals, members: p.members };
  const ready = { stage: "ready" as const, creator: p.signer.address, supplyCap: 0n };
  const FRONT_RUN = "Someone else initialized this program first. Close it from the panel to get its rent back, then start over.";
  const [init, ...rest] = plan.setup;
  const enroll = rest.slice(0, -1);
  const finalize = rest[rest.length - 1];
  const signSend = async (txs: PlannedTx[], what: string) => {
    say({ stage: "configure", text: `Approve in your wallet: ${what}` });
    const life = await p.rpc.getLatestBlockhash();
    const signed = await p.signer.sign(txs.map((t) => compileTx(t.feePayer, t.instructions, life)));
    for (let i = 0; i < signed.length; i++) {
      say({ stage: "configure", text: `${txs[i].label}…` });
      sigs.push((await sendAndConfirm(p.rpc, signed[i], life, p.keys.program)).signature);
    }
  };
  const readToken = async () => {
    const a = await p.rpc.getAccount(pd.token);
    return a && a.owner === p.keys.program ? decodeWarpToken(a.data) : null;
  };

  let token = await readToken();
  if (!token) {
    await signSend([init, ...enroll], `${1 + enroll.length} setup transaction${enroll.length ? "s" : ""} (one prompt)`);
  } else {
    // a token already exists: ours from an interrupted run, or a front-runner's. It must be exactly what our init makes.
    const r = await readSolanaMember(p.rpc, expected, { ...ready, routers: false });
    if (r.problems.length) throw new Error(`${FRONT_RUN} (${r.problems.join(" ")})`);
    const enrolled = p.members.every((m) => token!.routers.get(m.domain) === hex(m.router) && token!.gas.get(m.domain) === m.gas);
    if (!enrolled) {
      if (token.owner !== p.signer.address) throw new Error(FRONT_RUN);
      await signSend(enroll, `${enroll.length} setup transaction${enroll.length > 1 ? "s" : ""} (one prompt)`);
    }
  }
  token = await readToken();
  say({ stage: "verify", text: "Checking everything before giving up control…" });
  const before = await readSolanaMember(p.rpc, expected, ready);
  if (before.problems.length) throw new Error(`${FRONT_RUN} (${before.problems.join(" ")})`);
  const pdataAcct = await p.rpc.getAccount(pd.programData);
  const hasAuthority = !!pdataAcct && pdataAcct.data[12] === 1;
  const last = [...(token?.owner ? [finalize.instructions[0]] : []), ...(hasAuthority ? [finalize.instructions[1]] : [])];
  if (last.length) await signSend([{ ...finalize, instructions: last }], "give up control (owner and upgrades → nobody)");
  say({ stage: "verify", text: "Checking the program on chain…" });
  const r = await readSolanaMember(p.rpc, expected, { supplyCap: 0n });
  if (r.problems.length) throw new Error(r.problems.join(" "));
  say({ stage: "done", text: "Solana is set up: immutable, ownerless, enrolled" });
  return { signatures: sigs };
}

/** Close a program the creator still controls (an Init someone else front-ran): its rent comes back. */
export async function closeOwnProgram(rpc0: SolRpc, signer: SolSigner, program: Address, mailbox: Address): Promise<string> {
  const rpc = resilientRpc(rpc0);
  const pd = await warpPdas(program, mailbox);
  const life = await rpc.getLatestBlockhash();
  const [tx] = await signer.sign([compileTx(signer.address, [loaderIx.close(pd.programData, signer.address, signer.address, program)], life)]);
  return (await sendAndConfirm(rpc, tx, life, program)).signature;
}

/** Return what is left on the page's writer key to the creator (writer pays its own fee). Best effort: a few
 *  lamports of dust arriving in between only make this attempt fail; it retries, then leaves them. */
async function sweepWriter(rpc: SolRpc, keys: LoadedKeys, to: Address) {
  for (let i = 0; i < 3; i++) {
    const bal = await rpc.getBalance(keys.writer).catch(() => 0n);
    if (bal <= 5_000n) return;
    const life = await rpc.getLatestBlockhash();
    const tx = await signKeys(compileTx(keys.writer, [systemIx.transfer(keys.writer, to, bal - 5_000n)], life), [keys.pairs.writer]);
    if (await sendAndConfirm(rpc, tx, life, keys.writer).then(() => true, () => false)) return;
  }
}

// ───────────────────────────── reading ─────────────────────────────

export interface SolanaMemberRead { snapshot: MemberSnapshot; problems: string[]; supply: bigint | null; ataPayer: bigint | null }

export async function readSolanaMember(rpc: SolRpc, e: ExpectedMember, o: CheckOptions = {}): Promise<SolanaMemberRead> {
  const [program, programData, token, mint, ataPayer] = await rpc.getAccounts([e.program, e.pdas.programData, e.pdas.token, e.pdas.mint, e.pdas.ataPayer]);
  const codeSha256 = programData ? await sha256Hex(programData.data.subarray(PROGRAMDATA_HEADER, PROGRAMDATA_HEADER + SYNTHETIC_SO.size)) : null;
  const snapshot: MemberSnapshot = { program, programData, token, mint, codeSha256 };
  let supply: bigint | null = null;
  try { supply = mint ? decodeMint2022(mint.data).supply : null; } catch { /* reported by the check */ }
  const problems = checkSolanaMember(snapshot, e, o);
  return { snapshot, problems, supply, ataPayer: ataPayer?.lamports ?? null };
}

export async function solanaBalance(rpc: SolRpc, mint: Address, owner: Address): Promise<bigint> {
  const a = await rpc.getAccount(await ata2022(owner, mint));
  return a && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : 0n;
}

// ───────────────────────────── moving ─────────────────────────────

/** Burn `amount` (Solana units) of the signer's copy and send it to `recipient` (an EVM address, as 32 bytes) on
 *  `destination`. Pays the IGP in SOL. Returns the Hyperlane message id, read from the dispatch record. */
export async function moveFromSolana(p0: { rpc: SolRpc; net: SolanaWarpNet; program: Address; signer: SolSigner; destination: number; recipient: `0x${string}`; amount: bigint }): Promise<{ signature: string; messageId: `0x${string}` }> {
  const p = { ...p0, rpc: resilientRpc(p0.rpc) };
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const unique = await createKeyPairFromPrivateKeyBytes(seed);
  const uniqueAddr = await getAddressFromPublicKey(unique.publicKey);
  const to = new Uint8Array(32);
  to.set(unhex(p.recipient).slice(-20), 12);
  const ixs = await transferOutIxs(p.program, p.net, p.signer.address, uniqueAddr, p.destination, to, p.amount);
  const life = await p.rpc.getLatestBlockhash();
  const [signed] = await p.signer.sign([compileTx(p.signer.address, ixs, life)]);
  const ex = await sendAndConfirm(p.rpc, await addKeyPairSignatures(signed, [unique]), life, p.program);
  const dm = await p.rpc.getAccount(await dispatchedMessagePda(p.net.mailbox, uniqueAddr));
  if (!dm) throw new Error("Sent, but the dispatch record could not be read.");
  return { signature: ex.signature, messageId: keccak256(dispatchedMessage(dm.data).message) };
}

/** A message to Solana has been delivered when the Mailbox recorded it as processed. */
export async function deliveredOnSolana(rpc: SolRpc, net: SolanaWarpNet, messageId: `0x${string}`): Promise<boolean> {
  return !!(await rpc.getAccount(await processedMessagePda(net.mailbox, unhex(messageId))));
}


// ───────────────────────────── the copy's market (contracts/solana/uni_oracle_market) ─────────────────────────────

export interface MarketView { keys: MarketKeys; state: MarketState; slot: bigint; vaultTokens: bigint; vaultLamports: bigint }

/** The copy's market, if one is open (null otherwise): state, the slot it was read at, and the inventory. */
export async function readMarket(rpc0: SolRpc, program: Address, mint: Address): Promise<MarketView | null> {
  const rpc = resilientRpc(rpc0);
  const keys = await marketKeys(program, mint);
  // ONE call, and its own context slot: a load-balanced RPC can answer an account read and a getSlot from different
  // nodes, and an old account judged against a newer slot looks stale (seen on devnet, 2026-10-29)
  type Raw = { context: { slot: number }; value: ({ owner: string; data: [string, string] } | null)[] };
  const r = await rpc.call<Raw>("getMultipleAccounts", [[keys.market, keys.vault, keys.quoteVault], { encoding: "base64", commitment: "confirmed" }]);
  const [m, v, q] = r.value.map((a) => (a ? { owner: a.owner, data: Uint8Array.from(atob(a.data[0]), (c) => c.charCodeAt(0)) } : null));
  if (!m || m.owner !== program) return null;
  const amt = (a: { data: Uint8Array } | null) => (a && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : 0n);
  return { keys, state: decodeMarket(m.data), slot: BigInt(r.context.slot), vaultTokens: amt(v), vaultLamports: amt(q) };
}

/** Buy copies with SOL or sell them for SOL, in one transaction: the SOL is wrapped into the user's wSOL account
 *  before a buy (and its copy account made if missing), and unwrapped (the wSOL account closed) after a sell. */
export async function tradeOnMarket(p: { rpc: SolRpc; keys: MarketKeys; signer: SolSigner; side: "buy" | "sell"; amount: bigint; minOut: bigint }): Promise<string> {
  const rpc = resilientRpc(p.rpc);
  const me = p.signer.address;
  const wsolAta = await wsolAtaOf(me);
  const R = AccountRole;
  const createAta = (mint: Address, tokenProgram: Address, ata: Address): Instruction => ({
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: me, role: R.WRITABLE_SIGNER }, { address: ata, role: R.WRITABLE }, { address: me, role: R.READONLY }, { address: mint, role: R.READONLY },
      { address: SYSTEM, role: R.READONLY }, { address: tokenProgram, role: R.READONLY },
    ],
    data: Uint8Array.of(1),
  });
  const closeWsol: Instruction = { programAddress: SPL_TOKEN, accounts: [{ address: wsolAta, role: R.WRITABLE }, { address: me, role: R.WRITABLE }, { address: me, role: R.READONLY_SIGNER }], data: Uint8Array.of(9) };
  const ixs: Instruction[] = [createAta(WSOL, SPL_TOKEN, wsolAta), createAta(p.keys.mint, TOKEN_2022, await ata2022(me, p.keys.mint))];
  if (p.side === "buy") {
    ixs.push(systemIx.transfer(me, wsolAta, p.amount), { programAddress: SPL_TOKEN, accounts: [{ address: wsolAta, role: R.WRITABLE }], data: Uint8Array.of(17) });
    ixs.push(await marketIx.buy(p.keys, me, p.amount, p.minOut), closeWsol);
  } else {
    ixs.push(await marketIx.sell(p.keys, me, p.amount, p.minOut), closeWsol);
  }
  const life = await rpc.getLatestBlockhash();
  const [tx] = await p.signer.sign([compileTx(me, ixs, life)]);
  return (await sendAndConfirm(rpc, tx, life, p.keys.program)).signature;
}
