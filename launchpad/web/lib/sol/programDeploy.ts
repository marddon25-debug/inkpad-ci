/** DEPLOY THE SOLANA LAUNCH PROGRAM (`contracts/solana/pad_launch`) FROM A WALLET.
 *
 *  `solana program deploy`, done with the owner's browser wallet instead of a key file. The upgradeable loader
 *  takes a program in three moves, and so does this:
 *
 *    1. OPEN    the owner pays for a buffer account (rent comes back in step 3) and hands a small fee float to a
 *               one-time WRITER key made in this browser. One owner signature.
 *    2. WRITE   the writer uploads the program in ~1,000 byte pieces (about 190 transactions). No wallet prompts:
 *               the writer can write this buffer and nothing else. The upload is then read back and compared byte
 *               for byte with the build this app shipped.
 *    3. DEPLOY  the writer hands the buffer to the owner, and the owner deploys it: the owner's wallet becomes the
 *               program's upgrade authority, the buffer's rent returns to the owner. One owner signature.
 *    4. INIT    the upgrade authority runs InitializeConfig (only that key can), which makes it the config admin.
 *    5. AUTHORITY  keep it, move it to a multisig, or make the program immutable. The owner's choice, later or now.
 *
 *  One engine, two drivers: components/owner/DeploySolanaPad.tsx (owner wallet) and
 *  scripts/sol-program-deploy-rehearsal.mjs (a throwaway key on a local validator or devnet).
 *
 *  The writer and the two address keys (buffer, program) are throwaway. They are kept in this browser until the
 *  deploy lands so a closed tab can resume, and they can only: write/close the buffer (writer), and sign the one
 *  creation of their own account (buffer, program). `closeBuffer` gets the rent back if a deploy is abandoned.
 */
import { AccountRole, getAddressFromPublicKey, type Address, type Instruction, type Transaction } from "@solana/kit";
import {
  LOADER_V3_PROGRAM, SYSTEM_PROGRAM, addKeyPairSignatures, addressBytes, addressFromBytes, compileTx, configPda,
  decodeConfig, initializeConfigIx, programDataPda, toBase64, fromBase64, txBase64, txId, type Lifetime, type SolConfig,
} from "./padSol";

export const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111" as Address;
export const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
/** UpgradeableLoaderState sizes: Buffer header, ProgramData header, Program account. */
export const BUFFER_META = 37, PROGRAMDATA_META = 45, PROGRAM_ACCOUNT_LEN = 36;
/** Program bytes per Write transaction: one signature + 3 accounts + the 16-byte header fit 1,232 bytes with this. */
export const WRITE_CHUNK = 1000;
/** Lamports the writer gets for fees: 5,000 per write with room for three full passes. */
export const writerFloat = (soLen: number) => BigInt(Math.ceil(soLen / WRITE_CHUNK)) * 5_000n * 3n + 50_000n;
/** Rent-exempt minimum for `len` bytes (the cluster constant; checked against the RPC by the rehearsal). */
export const rentFor = (len: number) => BigInt(len + 128) * 6_960n;

const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const meta = (address: Address, role: AccountRole) => ({ address, role });
const W = AccountRole.WRITABLE, R = AccountRole.READONLY, WS = AccountRole.WRITABLE_SIGNER, RS = AccountRole.READONLY_SIGNER;

// ── instructions ─────────────────────────────────────────────────────────────────────────────────────────────
export const ix = {
  transfer: (from: Address, to: Address, lamports: bigint): Instruction => ({
    programAddress: SYSTEM_PROGRAM, accounts: [meta(from, WS), meta(to, W)], data: cat(u32(2), u64(lamports)),
  }),
  createAccount: (payer: Address, account: Address, lamports: bigint, space: number, owner: Address): Instruction => ({
    programAddress: SYSTEM_PROGRAM, accounts: [meta(payer, WS), meta(account, WS)], data: cat(u32(0), u64(lamports), u64(BigInt(space)), addressBytes(owner)),
  }),
  initBuffer: (buffer: Address, authority: Address): Instruction => ({
    programAddress: LOADER_V3_PROGRAM, accounts: [meta(buffer, W), meta(authority, R)], data: u32(0),
  }),
  write: (buffer: Address, authority: Address, offset: number, bytes: Uint8Array): Instruction => ({
    programAddress: LOADER_V3_PROGRAM, accounts: [meta(buffer, W), meta(authority, RS)], data: cat(u32(1), u32(offset), u64(BigInt(bytes.length)), bytes),
  }),
  deploy: (payer: Address, programData: Address, program: Address, buffer: Address, authority: Address, maxDataLen: number): Instruction => ({
    programAddress: LOADER_V3_PROGRAM,
    accounts: [meta(payer, WS), meta(programData, W), meta(program, W), meta(buffer, W), meta(RENT_SYSVAR, R), meta(CLOCK_SYSVAR, R), meta(SYSTEM_PROGRAM, R), meta(authority, RS)],
    data: cat(u32(2), u64(BigInt(maxDataLen))),
  }),
  /** Buffer or ProgramData. `next` null on a ProgramData account makes the program IMMUTABLE, forever. */
  setAuthority: (account: Address, current: Address, next: Address | null): Instruction => ({
    programAddress: LOADER_V3_PROGRAM, accounts: [meta(account, W), meta(current, RS), ...(next ? [meta(next, R)] : [])], data: u32(4),
  }),
  closeBuffer: (buffer: Address, recipient: Address, authority: Address): Instruction => ({
    programAddress: LOADER_V3_PROGRAM, accounts: [meta(buffer, W), meta(recipient, W), meta(authority, RS)], data: u32(5),
  }),
};

// ── throwaway keys ───────────────────────────────────────────────────────────────────────────────────────────
export interface DeployKeys { writer: CryptoKeyPair; buffer: CryptoKeyPair; program: CryptoKeyPair }
export interface DeployAddrs { writer: Address; buffer: Address; program: Address; programData: Address }
const gen = () => crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
export async function newDeployKeys(): Promise<DeployKeys> {
  const [writer, buffer, program] = await Promise.all([gen(), gen(), gen()]);
  return { writer, buffer, program };
}
export async function addrsOf(k: DeployKeys): Promise<DeployAddrs> {
  const [writer, buffer, program] = await Promise.all([k.writer, k.buffer, k.program].map((p) => getAddressFromPublicKey(p.publicKey)));
  return { writer, buffer, program, programData: await programDataPda(program) };
}
async function exportPair(p: CryptoKeyPair) {
  const [sk, pk] = await Promise.all([crypto.subtle.exportKey("pkcs8", p.privateKey), crypto.subtle.exportKey("raw", p.publicKey)]);
  return { sk: toBase64(new Uint8Array(sk)), pk: toBase64(new Uint8Array(pk)) };
}
async function importPair(s: { sk: string; pk: string }): Promise<CryptoKeyPair> {
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey("pkcs8", fromBase64(s.sk) as BufferSource, "Ed25519", true, ["sign"]),
    crypto.subtle.importKey("raw", fromBase64(s.pk) as BufferSource, "Ed25519", true, ["verify"]),
  ]);
  return { privateKey, publicKey };
}
/** For the driver's own storage (this browser only). Never sent anywhere. */
export async function serializeKeys(k: DeployKeys): Promise<string> {
  return JSON.stringify({ writer: await exportPair(k.writer), buffer: await exportPair(k.buffer), program: await exportPair(k.program) });
}
export async function restoreKeys(s: string): Promise<DeployKeys> {
  const j = JSON.parse(s);
  return { writer: await importPair(j.writer), buffer: await importPair(j.buffer), program: await importPair(j.program) };
}

// ── a small RPC of its own (rent, raw sends, batched statuses), on top of the same JSON-RPC ───────────────────
export function deployRpc(url: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  let id = 0;
  async function call<T>(method: string, params: unknown[]): Promise<T> {
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { code: j.error.code, data: j.error.data });
    return j.result as T;
  }
  return {
    rent: async (len: number) => BigInt(await call<number>("getMinimumBalanceForRentExemption", [len])),
    balance: async (a: Address) => BigInt((await call<{ value: number }>("getBalance", [a, { commitment: "confirmed" }])).value),
    blockhash: async (): Promise<Lifetime> => {
      const r = await call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: BigInt(r.value.lastValidBlockHeight) };
    },
    blockHeight: async () => BigInt(await call<number>("getBlockHeight", [{ commitment: "confirmed" }])),
    account: async (a: Address): Promise<{ lamports: bigint; owner: Address; data: Uint8Array; executable: boolean } | null> => {
      const r = await call<{ value: { lamports: number; owner: string; data: [string, string]; executable: boolean } | null }>("getAccountInfo", [a, { encoding: "base64", commitment: "confirmed" }]);
      return r.value ? { lamports: BigInt(r.value.lamports), owner: r.value.owner as Address, data: fromBase64(r.value.data[0]), executable: r.value.executable } : null;
    },
    send: (tx: Transaction, skipPreflight = false) => call<string>("sendTransaction", [txBase64(tx), { encoding: "base64", skipPreflight, preflightCommitment: "confirmed", maxRetries: 3 }]),
    simulate: async (tx: Transaction) => (await call<{ value: { err: unknown; logs: string[] | null; unitsConsumed?: number } }>("simulateTransaction", [txBase64(tx), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }])).value,
    statuses: async (sigs: string[]) => (await call<{ value: ({ err: unknown; confirmationStatus: string | null } | null)[] }>("getSignatureStatuses", [sigs, { searchTransactionHistory: false }])).value,
    airdrop: (a: Address, lamports: bigint) => call<string>("requestAirdrop", [a, Number(lamports)]),
  };
}
export type DeployRpc = ReturnType<typeof deployRpc>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Send one signed transaction and wait for it. Throws with the chain's own error. */
export async function sendOne(rpc: DeployRpc, tx: Transaction, lifetime: Lifetime, what: string): Promise<string> {
  const sig = txId(tx);
  await rpc.send(tx);
  for (;;) {
    const [st] = await rpc.statuses([sig]);
    if (st?.err) throw new Error(`${what} failed on-chain: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    if ((await rpc.blockHeight()) > lifetime.lastValidBlockHeight) throw new Error(`${what} expired before it landed. Nothing changed; try again.`);
    await sleep(700);
  }
}

/** The owner's signature on transactions this module built: a wallet in the browser, a key in the rehearsal. */
export type OwnerSign = (txs: Transaction[]) => Promise<Transaction[]>;

export interface DeployCosts {
  soLen: number; writes: number;
  bufferRent: bigint; programDataRent: bigint; programRent: bigint; writerFloat: bigint; fees: bigint;
  /** What the owner must hold to start: both rents at once (the buffer's comes back at deploy). */
  needAtOnce: bigint;
  /** What stays spent after the deploy. */
  netCost: bigint;
}
export async function deployCosts(rpc: DeployRpc, soLen: number): Promise<DeployCosts> {
  const [bufferRent, programDataRent, programRent] = await Promise.all([rpc.rent(BUFFER_META + soLen), rpc.rent(PROGRAMDATA_META + soLen), rpc.rent(PROGRAM_ACCOUNT_LEN)]);
  const writes = Math.ceil(soLen / WRITE_CHUNK);
  const fees = BigInt(writes) * 5_000n + 4n * 15_000n;
  const float = writerFloat(soLen);
  return { soLen, writes, bufferRent, programDataRent, programRent, writerFloat: float, fees, needAtOnce: bufferRent + programDataRent + programRent + float + 100_000n, netCost: programDataRent + programRent + fees };
}

export type Stage = "none" | "buffer-open" | "buffer-written" | "deployed" | "initialized";
export interface DeployStatus {
  stage: Stage;
  /** Chunks of the buffer that do not match the program yet (indices). */
  missing: number[];
  upgradeAuthority: Address | null;
  /** True once ProgramData has no upgrade authority: nobody can ever change the program. */
  immutable: boolean;
  /** The deployed bytes equal the shipped build. */
  bytesMatch: boolean;
  config: SolConfig | null;
}

function missingChunks(data: Uint8Array | null, so: Uint8Array): number[] {
  const out: number[] = [];
  const n = Math.ceil(so.length / WRITE_CHUNK);
  for (let c = 0; c < n; c++) {
    const from = c * WRITE_CHUNK, to = Math.min(so.length, from + WRITE_CHUNK);
    let same = !!data && data.length >= BUFFER_META + to;
    for (let i = from; same && i < to; i++) if (data![BUFFER_META + i] !== so[i]) same = false;
    if (!same) out.push(c);
  }
  return out;
}
const sameBytes = (data: Uint8Array, off: number, so: Uint8Array) => {
  if (data.length < off + so.length) return false;
  for (let i = 0; i < so.length; i++) if (data[off + i] !== so[i]) return false;
  for (let i = off + so.length; i < data.length; i++) if (data[i] !== 0) return false; // nothing after the program
  return true;
};

/** Where the deploy stands, read from the chain alone. */
export async function deployStatus(rpc: DeployRpc, a: DeployAddrs, so: Uint8Array): Promise<DeployStatus> {
  const pd = await rpc.account(a.programData);
  if (pd && pd.owner === LOADER_V3_PROGRAM && pd.data.length >= PROGRAMDATA_META) {
    const has = pd.data[12] === 1;
    const upgradeAuthority = has ? addressFromBytes(pd.data.subarray(13, 45)) : null;
    const cfgAcct = await rpc.account(await configPda(a.program));
    const config = cfgAcct && cfgAcct.owner === a.program ? decodeConfig(cfgAcct.data) : null;
    return { stage: config ? "initialized" : "deployed", missing: [], upgradeAuthority, immutable: !has, bytesMatch: sameBytes(pd.data, PROGRAMDATA_META, so), config };
  }
  const buf = await rpc.account(a.buffer);
  if (!buf || buf.owner !== LOADER_V3_PROGRAM) return { stage: "none", missing: missingChunks(null, so), upgradeAuthority: null, immutable: false, bytesMatch: false, config: null };
  const missing = missingChunks(buf.data, so);
  return { stage: missing.length ? "buffer-open" : "buffer-written", missing, upgradeAuthority: null, immutable: false, bytesMatch: false, config: null };
}

/** 1. OPEN: buffer account (owner pays its rent) + the writer's fee float. One owner signature. */
export async function openBuffer(rpc: DeployRpc, owner: Address, k: DeployKeys, soLen: number, sign: OwnerSign): Promise<string> {
  const a = await addrsOf(k);
  const lifetime = await rpc.blockhash();
  const built = compileTx(owner, [
    ix.transfer(owner, a.writer, writerFloat(soLen)),
    ix.createAccount(owner, a.buffer, await rpc.rent(BUFFER_META + soLen), BUFFER_META + soLen, LOADER_V3_PROGRAM),
    ix.initBuffer(a.buffer, a.writer),
  ], lifetime);
  const [signed] = await sign([built]);
  return sendOne(rpc, await addKeyPairSignatures(signed, [k.buffer]), lifetime, "Opening the buffer");
}

/** 2. WRITE: upload every chunk the buffer does not have yet, then read it back. No owner signature. */
export async function writeBuffer(rpc: DeployRpc, k: DeployKeys, so: Uint8Array, onProgress?: (done: number, total: number) => void): Promise<void> {
  const a = await addrsOf(k);
  const total = Math.ceil(so.length / WRITE_CHUNK);
  for (let pass = 0; pass < 6; pass++) {
    const buf = await rpc.account(a.buffer);
    if (!buf) throw new Error("The buffer account is gone.");
    const missing = missingChunks(buf.data, so);
    onProgress?.(total - missing.length, total);
    if (!missing.length) return;
    // windows of 24 writes on one blockhash, sent together, then confirmed together
    for (let i = 0; i < missing.length; i += 24) {
      const lifetime = await rpc.blockhash();
      const txs = await Promise.all(missing.slice(i, i + 24).map((c) => {
        const from = c * WRITE_CHUNK;
        return addKeyPairSignatures(compileTx(a.writer, [ix.write(a.buffer, a.writer, from, so.subarray(from, Math.min(so.length, from + WRITE_CHUNK)))], lifetime), [k.writer]);
      }));
      await Promise.all(txs.map((t) => rpc.send(t, true).catch(() => null)));
      const sigs = txs.map(txId);
      for (let tries = 0; tries < 60; tries++) {
        const st = await rpc.statuses(sigs).catch(() => []);
        if (st.length && st.every((s) => s && (s.err || s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized"))) break;
        if ((await rpc.blockHeight().catch(() => 0n)) > lifetime.lastValidBlockHeight) break;
        await sleep(500);
      }
      onProgress?.(Math.min(total, total - missing.length + i + txs.length), total);
    }
    // the read at the top of the next pass is the truth: whatever did not land is sent again
  }
  throw new Error("The upload did not complete after several passes. It is safe to press Continue.");
}

/** 3. DEPLOY: the writer hands the buffer to the owner and returns its change; the owner deploys. One owner signature. */
export async function deployProgram(rpc: DeployRpc, owner: Address, k: DeployKeys, soLen: number, sign: OwnerSign): Promise<string> {
  const a = await addrsOf(k);
  const [lifetime, change, programRent] = await Promise.all([rpc.blockhash(), rpc.balance(a.writer), rpc.rent(PROGRAM_ACCOUNT_LEN)]);
  const built = compileTx(owner, [
    ix.setAuthority(a.buffer, a.writer, owner),
    ...(change > 0n ? [ix.transfer(a.writer, owner, change)] : []),
    ix.createAccount(owner, a.program, programRent, PROGRAM_ACCOUNT_LEN, LOADER_V3_PROGRAM),
    ix.deploy(owner, a.programData, a.program, a.buffer, owner, soLen),
  ], lifetime);
  const sim = await rpc.simulate(built);
  if (sim.err) throw new Error(`The deploy would fail: ${JSON.stringify(sim.err)} ${(sim.logs ?? []).slice(-3).join(" | ")}`);
  const [signed] = await sign([built]);
  return sendOne(rpc, await addKeyPairSignatures(signed, [k.writer, k.program]), lifetime, "The deploy");
}

/** 4. INIT: InitializeConfig, signed by the upgrade authority (the only key the program accepts). */
export async function initConfig(rpc: DeployRpc, owner: Address, program: Address, treasury: Address, sign: OwnerSign): Promise<string> {
  for (let i = 0; ; i++) {
    const lifetime = await rpc.blockhash();
    const built = compileTx(owner, [await initializeConfigIx(program, owner, treasury)], lifetime);
    const sim = await rpc.simulate(built);
    // A program is callable from the slot AFTER its deploy: give it a few seconds before believing an error.
    if (sim.err && i < 8) { await sleep(1500); continue; }
    if (sim.err) throw new Error(`InitializeConfig would fail: ${JSON.stringify(sim.err)} ${(sim.logs ?? []).slice(-2).join(" | ")}`);
    const [signed] = await sign([built]);
    return sendOne(rpc, signed, lifetime, "InitializeConfig");
  }
}

/** 5. AUTHORITY: move the upgrade authority (`next`), or make the program immutable (`next` null, irreversible). */
export async function setUpgradeAuthority(rpc: DeployRpc, owner: Address, program: Address, next: Address | null, sign: OwnerSign): Promise<string> {
  const lifetime = await rpc.blockhash();
  const built = compileTx(owner, [ix.setAuthority(await programDataPda(program), owner, next)], lifetime);
  const sim = await rpc.simulate(built);
  if (sim.err) throw new Error(`The authority change would fail: ${JSON.stringify(sim.err)}`);
  const [signed] = await sign([built]);
  return sendOne(rpc, signed, lifetime, "The authority change");
}

/** Abandon a deploy: close the buffer and return its rent (and the writer's change) to the owner. Writer-signed. */
export async function closeBuffer(rpc: DeployRpc, owner: Address, k: DeployKeys): Promise<string> {
  const a = await addrsOf(k);
  const [lifetime, change] = await Promise.all([rpc.blockhash(), rpc.balance(a.writer)]);
  // the writer pays this one fee (5,000 lamports) and sends everything else it holds back with the buffer's rent
  const tx = await addKeyPairSignatures(compileTx(a.writer, [
    ix.closeBuffer(a.buffer, owner, a.writer),
    ...(change > 5_000n ? [ix.transfer(a.writer, owner, change - 5_000n)] : []),
  ], lifetime), [k.writer]);
  return sendOne(rpc, tx, lifetime, "Closing the buffer");
}

export interface SolCheck { label: string; ok: boolean; detail: string }
/** What must hold before the site may point at the program. */
export function deployChecks(s: DeployStatus, a: DeployAddrs, owner: Address, treasury: Address, expect: { feeBps: bigint }): SolCheck[] {
  const c = s.config;
  return [
    { label: "Program deployed", ok: s.stage === "deployed" || s.stage === "initialized", detail: a.program },
    { label: "Deployed bytes equal the shipped build", ok: s.bytesMatch, detail: s.bytesMatch ? "byte for byte, nothing after it" : "MISMATCH" },
    { label: "Upgrade authority is your wallet", ok: s.upgradeAuthority === owner, detail: s.immutable ? "none (immutable)" : String(s.upgradeAuthority) },
    { label: "Config initialized", ok: !!c, detail: c ? "yes" : "not yet" },
    { label: "Config admin is your wallet", ok: !!c && c.admin === owner, detail: c ? c.admin : "-" },
    { label: "Treasury", ok: !!c && c.treasury === treasury, detail: c ? c.treasury : "-" },
    { label: "Trade fee", ok: !!c && c.feeBps === expect.feeBps, detail: c ? `${Number(c.feeBps) / 100}%` : "-" },
    { label: "Not paused", ok: !!c && !c.paused, detail: c ? (c.paused ? "PAUSED" : "open") : "-" },
  ];
}
