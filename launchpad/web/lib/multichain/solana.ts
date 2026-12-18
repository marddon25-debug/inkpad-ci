// A SOLANA MEMBER of a multi-chain route (UniWarpHub `RouteSpec.ext`). Pure: no wallet, no fetch; unit-tested in
// scripts/multichain-solana.test.mjs and replayed against the real programs in contracts/solana/hyperlane_warp (litesvm).
//
// Each token gets its own copy of Hyperlane's synthetic warp program (hyperlane-sealevel-token), deployed from the
// creator's wallet. The bytes are Hyperlane's own published build, pinned by hash (SYNTHETIC_SO). Its program id is the
// router the EVM members enroll, so it is generated first and goes into the spec before any EVM chain is turned on.
// Setup, in order (the plan below builds every instruction):
//   1. fund a throwaway key in the page, which writes the program into a buffer (≈400 small transactions, no prompts);
//   2. ONE wallet transaction: buffer → creator, create the program account, deploy, sweep the throwaway key back;
//   3. ONE wallet prompt for the rest: init (mint + metadata in the same transaction, mint authority handed to the
//      program's PDA), enroll every EVM router with its delivery gas, then owner → None and upgrade authority → None.
// After step 3 nobody (the creator included) can change the program, its routers, its security module or its gas
// payment. `checkSolanaMember` verifies all of that from the chain; the app turns no EVM chain on until it passes.
import { getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, AccountRole, address, type Address, type Instruction } from "@solana/kit";
import type { HubNet } from "./core";

// ───────────────────────────── the pinned program ─────────────────────────────

/** hyperlane-sealevel-token (synthetic), the `tokenSynthetic` bytes embedded in Hyperlane's npm package
 *  @hyperlane-xyz/sealevel-sdk@45.0.1 (tarball sha512 cqM4SAaR…406XA==, SEALEVEL_SOURCE_HASH 8d382f89…e8d0), extracted
 *  byte for byte. Served at /hyperlane/<file>; the page refuses any other bytes. Record: contracts/solana/hyperlane_warp/PINNED.md */
export const SYNTHETIC_SO = {
  source: "@hyperlane-xyz/sealevel-sdk@45.0.1 (src/hyperlane/program-bytes.ts: tokenSynthetic)",
  file: "hyperlane_sealevel_token-2ca96fb5.so",
  size: 402_856,
  sha256: "2ca96fb5e6d4ec0ae93a2fa84c0dd8444d7e8cb029b055fb5a207ab854edb846",
} as const;

// ───────────────────────────── Hyperlane on Solana, per network ─────────────────────────────

export interface SolanaWarpNet {
  net: HubNet;
  domain: number;
  cluster: "devnet" | "mainnet";
  walletChain: `solana:${string}`;
  rpcUrl: string;
  mailbox: Address;
  igpProgram: Address;
  /** kind 0 = Igp (the account is the IGP), 1 = OverheadIgp (the account wraps `igpInner`). */
  igp: { kind: 0 | 1; account: Address; inner?: Address };
  explorer: (kind: "address" | "tx", id: string) => string;
}

/** Read on chain 2026-10-29. Mainnet: the IGP setup every Hyperlane-deployed synthetic uses (OverheadIgp AkeHBbE5… over
 *  JAvHW21…, as in TONY Fa4zQ… and DIME 48UM41…). Devnet: the registry's solanadevnet IGP (an Igp account). The
 *  security module is left unset on purpose: the Mailbox default (Hyperlane's validators), the same as on the EVM side. */
export const SOLANA_WARP: Record<HubNet, SolanaWarpNet> = {
  mainnet: {
    net: "mainnet", domain: 1399811149, cluster: "mainnet", walletChain: "solana:mainnet", rpcUrl: "https://solana-rpc.publicnode.com",
    mailbox: address("E588QtVUvresuXq2KoNEwAmoifCzYGpRBdHByN9KQMbi"),
    igpProgram: address("BhNcatUDC2D5JTyeaqrdSukiVFsEHK7e3hVmKMztwefv"),
    igp: { kind: 1, account: address("AkeHBbE5JkwVppujCQQ6WuxsVsJtruBAjUo6fDCFp6fF"), inner: address("JAvHW21tYXE9dtdG83DReqU2b4LUexFuCbtJT5tF8X6M") },
    explorer: (k, id) => `https://solscan.io/${k === "tx" ? "tx" : "account"}/${id}`,
  },
  testnet: {
    net: "testnet", domain: 1399811151, cluster: "devnet", walletChain: "solana:devnet", rpcUrl: "https://api.devnet.solana.com",
    mailbox: address("5yM5YrrzHCrp4ZPLKN9Y2eUAqEWsTbBqaorgbngQcR54"),
    igpProgram: address("9N7WmRUVL6b8agkS2GMephafHpwMWKAKAyjoNyW3j4Fi"),
    igp: { kind: 0, account: address("7QRetu6N7iBJEMe7Zd9Ur7toLqegxcHLQSFGQXb9aZLP") },
    explorer: (k, id) => `https://explorer.solana.com/${k === "tx" ? "tx" : "address"}/${id}?cluster=devnet`,
  },
};

/** EVM domains each Solana IGP has NO gas oracle for (read on chain 2026-10-29: mainnet JAvHW21…, devnet 7QRetu6N…).
 *  A transfer FROM Solana to one of them reverts at PayForGas (nothing is lost: the whole transaction reverts), until
 *  Hyperlane adds the oracle to that IGP account, which then works for every existing program too. Into Solana is fine. */
export const SOLANA_IGP_MISSING: Record<HubNet, ReadonlySet<number>> = {
  mainnet: new Set([4663, 5042]), // Robinhood Chain, Arc
  testnet: new Set([97, 11155420]), // BNB testnet, OP Sepolia
};
export const solanaCanSendTo = (net: HubNet, domain: number) => !SOLANA_IGP_MISSING[net].has(domain);
/** Why Solana can't join these EVM chains (null = it can): tokens on Solana must be able to leave to at least one. */
export function solanaRouteProblem(net: HubNet, evm: readonly number[]): string | null {
  if (evm.some((d) => solanaCanSendTo(net, d))) return null;
  return "Hyperlane's gas paymaster on Solana has no price for these chains yet, so tokens on Solana could not leave. Add another chain to the route (BNB Chain, Base, Ethereum, Arbitrum, OP, Polygon, Avalanche or Monad).";
}

export const isSolanaDomain = (d: number) => d === SOLANA_WARP.mainnet.domain || d === SOLANA_WARP.testnet.domain;
export const solanaNetOf = (d: number): SolanaWarpNet | null => Object.values(SOLANA_WARP).find((s) => s.domain === d) ?? null;

/** Gas an EVM member pays its IGP for a delivery to Solana (compute units; the value used in the hub fork tests). */
export const GAS_TO_SOLANA = 300_000n;
/** Gas the Solana program pays for deliveries to EVM members: the same as UniWarpHub.GAS_TO_HOME / GAS_TO_REMOTE. */
export const SOLANA_GAS_TO_HOME = 250_000n;
export const SOLANA_GAS_TO_REMOTE = 120_000n;
/** Lamports left in the program's ATA-payer PDA, which pays each first-time recipient's token account on arrival
 *  (≈0.00207 SOL each); anyone can top it up later. */
export const ATA_PAYER_FUNDING = 30_000_000n;
/** SPL amounts are u64, and Solana's maximum is 9 decimals in Hyperlane's programs. */
export const MAX_LOCAL_DECIMALS = 9;
export const U64_MAX = (1n << 64n) - 1n;

export const localDecimals = (evmDecimals: number) => Math.min(MAX_LOCAL_DECIMALS, evmDecimals);
/** One Solana base unit expressed in home (EVM) units: a move to Solana is rounded down to a multiple of this, or the
 *  remainder would stay locked on home forever (the program truncates). */
export const solanaStep = (evmDecimals: number) => 10n ** BigInt(evmDecimals - localDecimals(evmDecimals));
/** Largest amount (home units) one transfer can bring to Solana: the program converts it to a u64. */
export const maxToSolana = (evmDecimals: number) => U64_MAX * solanaStep(evmDecimals);

// ───────────────────────────── programs + PDAs ─────────────────────────────

export const SYSTEM = address("11111111111111111111111111111111");
export const LOADER_V3 = address("BPFLoaderUpgradeab1e11111111111111111111111");
export const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SPL_NOOP = address("noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV");
export const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
export const RENT_SYSVAR = address("SysvarRent111111111111111111111111111111111");
export const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");

const enc = getAddressEncoder();
const dec = getAddressDecoder();
const utf8 = new TextEncoder();
export const keyBytes = (a: Address | string) => new Uint8Array(enc.encode(address(a)));
export const keyFromBytes = (b: Uint8Array) => dec.decode(b);
const s = (t: string) => utf8.encode(t);
const pda = async (program: Address, seeds: Uint8Array[]) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];

export interface WarpPdas { token: Address; dispatchAuthority: Address; mint: Address; ataPayer: Address; programData: Address; processAuthority: Address }
export async function warpPdas(program: Address, mailbox: Address): Promise<WarpPdas> {
  const [token, dispatchAuthority, mint, ataPayer, programData, processAuthority] = await Promise.all([
    pda(program, [s("hyperlane_message_recipient"), s("-"), s("handle"), s("-"), s("account_metas")]),
    pda(program, [s("hyperlane_dispatcher"), s("-"), s("dispatch_authority")]),
    pda(program, [s("hyperlane_token"), s("-"), s("mint")]),
    pda(program, [s("hyperlane_token"), s("-"), s("ata_payer")]),
    pda(LOADER_V3, [keyBytes(program)]),
    pda(mailbox, [s("hyperlane"), s("-"), s("process_authority"), s("-"), keyBytes(program)]),
  ]);
  return { token, dispatchAuthority, mint, ataPayer, programData, processAuthority };
}
export const outboxPda = (mailbox: Address) => pda(mailbox, [s("hyperlane"), s("-"), s("outbox")]);
export const dispatchedMessagePda = (mailbox: Address, unique: Address) => pda(mailbox, [s("hyperlane"), s("-"), s("dispatched_message"), s("-"), keyBytes(unique)]);
export const processedMessagePda = (mailbox: Address, messageId: Uint8Array) => pda(mailbox, [s("hyperlane"), s("-"), s("processed_message"), s("-"), messageId]);
export const igpProgramDataPda = (igpProgram: Address) => pda(igpProgram, [s("hyperlane_igp"), s("-"), s("program_data")]);
export const igpGasPaymentPda = (igpProgram: Address, unique: Address) => pda(igpProgram, [s("hyperlane_igp"), s("-"), s("gas_payment"), s("-"), keyBytes(unique)]);
/** Token-2022 associated token account of `owner` for `mint`. */
export const ata2022 = (owner: Address, mint: Address) => pda(ATA_PROGRAM, [keyBytes(owner), keyBytes(TOKEN_2022), keyBytes(mint)]);

// ───────────────────────────── byte writer / reader ─────────────────────────────

function w() {
  const parts: number[] = [];
  const o = {
    u8: (n: number) => { parts.push(n & 0xff); return o; },
    u16: (n: number) => { parts.push(n & 0xff, (n >>> 8) & 0xff); return o; },
    u32: (n: number) => { for (let i = 0; i < 4; i++) parts.push((n >>> (8 * i)) & 0xff); return o; },
    u64: (v: bigint) => { if (v < 0n || v > U64_MAX) throw new Error("u64 out of range"); for (let i = 0n; i < 8n; i++) parts.push(Number((v >> (8n * i)) & 0xffn)); return o; },
    u256: (v: bigint) => { if (v < 0n || v >> 256n) throw new Error("u256 out of range"); for (let i = 0n; i < 32n; i++) parts.push(Number((v >> (8n * i)) & 0xffn)); return o; },
    bytes: (b: Uint8Array) => { for (const x of b) parts.push(x); return o; },
    key: (a: Address) => o.bytes(keyBytes(a)),
    str: (t: string) => { const b = utf8.encode(t); o.u32(b.length); return o.bytes(b); },
    done: () => new Uint8Array(parts),
  };
  return o;
}

function r(data: Uint8Array, start = 0) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = start;
  const need = (n: number) => { if (p + n > data.length) throw new Error("account data too short"); };
  const o = {
    get at() { return p; },
    u8: () => { need(1); return data[p++]; },
    u16: () => { need(2); const v = dv.getUint16(p, true); p += 2; return v; },
    u32: () => { need(4); const v = dv.getUint32(p, true); p += 4; return v; },
    u64: () => { need(8); const v = dv.getBigUint64(p, true); p += 8; return v; },
    bytes: (n: number) => { need(n); const v = data.subarray(p, p + n); p += n; return v; },
    key: () => keyFromBytes(o.bytes(32)),
    str: () => new TextDecoder().decode(o.bytes(o.u32())),
    opt: <T>(f: () => T): T | null => { const t = o.u8(); if (t > 1) throw new Error("bad option tag"); return t ? f() : null; },
  };
  return o;
}

export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function unhex(h: string): Uint8Array {
  const t = h.replace(/^0x/, "");
  if (t.length % 2 || /[^0-9a-f]/i.test(t)) throw new Error("bad hex");
  return Uint8Array.from(t.match(/../g) ?? [], (x) => parseInt(x, 16));
}

// ───────────────────────────── instructions ─────────────────────────────

const R = AccountRole;
const acc = (a: Address, role: AccountRole) => ({ address: a, role });
const ix = (programAddress: Address, accounts: { address: Address; role: AccountRole }[], data: Uint8Array): Instruction => ({ programAddress, accounts, data });

export const systemIx = {
  createAccount: (from: Address, to: Address, lamports: bigint, space: bigint, owner: Address) =>
    ix(SYSTEM, [acc(from, R.WRITABLE_SIGNER), acc(to, R.WRITABLE_SIGNER)], w().u32(0).u64(lamports).u64(space).key(owner).done()),
  transfer: (from: Address, to: Address, lamports: bigint) => ix(SYSTEM, [acc(from, R.WRITABLE_SIGNER), acc(to, R.WRITABLE)], w().u32(2).u64(lamports).done()),
};

export const computeIx = {
  limit: (units: number) => ix(COMPUTE_BUDGET, [], w().u8(2).u32(units).done()),
};

/** BPF upgradeable loader (bincode: u32 tag). */
export const loaderIx = {
  initializeBuffer: (buffer: Address, authority: Address) => ix(LOADER_V3, [acc(buffer, R.WRITABLE), acc(authority, R.READONLY)], w().u32(0).done()),
  write: (buffer: Address, authority: Address, offset: number, bytes: Uint8Array) =>
    ix(LOADER_V3, [acc(buffer, R.WRITABLE), acc(authority, R.READONLY_SIGNER)], w().u32(1).u32(offset).u64(BigInt(bytes.length)).bytes(bytes).done()),
  deploy: (payer: Address, programData: Address, program: Address, buffer: Address, authority: Address, maxLen: number) =>
    ix(LOADER_V3, [
      acc(payer, R.WRITABLE_SIGNER), acc(programData, R.WRITABLE), acc(program, R.WRITABLE), acc(buffer, R.WRITABLE),
      acc(RENT_SYSVAR, R.READONLY), acc(CLOCK_SYSVAR, R.READONLY), acc(SYSTEM, R.READONLY), acc(authority, R.READONLY_SIGNER),
    ], w().u32(2).u64(BigInt(maxLen)).done()),
  /** `next` null = no authority ever again (immutable program / frozen buffer). */
  setAuthority: (account: Address, current: Address, next: Address | null) =>
    ix(LOADER_V3, [acc(account, R.WRITABLE), acc(current, R.READONLY_SIGNER), ...(next ? [acc(next, R.READONLY)] : [])], w().u32(4).done()),
  /** Close a buffer, or a program (with `program`), refunding its rent to `recipient`. */
  close: (account: Address, recipient: Address, authority: Address, program?: Address) =>
    ix(LOADER_V3, [acc(account, R.WRITABLE), acc(recipient, R.WRITABLE), acc(authority, R.READONLY_SIGNER), ...(program ? [acc(program, R.WRITABLE)] : [])], w().u32(5).done()),
};

/** Buffer / programdata header sizes of the upgradeable loader. */
export const BUFFER_HEADER = 37;
export const PROGRAMDATA_HEADER = 45;
export const PROGRAM_ACCOUNT_SIZE = 36;
/** Bytes of program per buffer-write transaction: 1232 minus one signature, the message header, three keys, a
 *  blockhash and the instruction framing (the Solana CLI uses the same budget). */
export const WRITE_CHUNK = 1012;

const T22_METADATA_INIT = Uint8Array.from([210, 225, 30, 162, 88, 184, 77, 141]); // sha256("spl_token_metadata_interface:initialize_account")[..8]
const T22_METADATA_UPDATE_AUTHORITY = Uint8Array.from([215, 228, 166, 228, 84, 100, 86, 123]); // sha256("…:update_the_authority")[..8]
const ZERO_KEY = new Uint8Array(32);

export const t22Ix = {
  /** MetadataPointer extension, initialized with NO authority (zero key) and the mint itself as the metadata account. */
  initMetadataPointer: (mint: Address) => ix(TOKEN_2022, [acc(mint, R.WRITABLE)], w().u8(39).u8(0).bytes(ZERO_KEY).key(mint).done()),
  initMint2: (mint: Address, decimals: number, mintAuthority: Address) =>
    ix(TOKEN_2022, [acc(mint, R.WRITABLE)], w().u8(20).u8(decimals).key(mintAuthority).u8(0).done()),
  initMetadata: (mint: Address, updateAuthority: Address, mintAuthority: Address, name: string, symbol: string, uri: string) =>
    ix(TOKEN_2022, [acc(mint, R.WRITABLE), acc(updateAuthority, R.READONLY), acc(mint, R.READONLY), acc(mintAuthority, R.READONLY_SIGNER)],
      w().bytes(T22_METADATA_INIT).str(name).str(symbol).str(uri).done()),
  /** Metadata update authority → None (zero key): nobody can rename the copy. */
  dropMetadataAuthority: (mint: Address, current: Address) =>
    ix(TOKEN_2022, [acc(mint, R.WRITABLE), acc(current, R.READONLY_SIGNER)], w().bytes(T22_METADATA_UPDATE_AUTHORITY).bytes(ZERO_KEY).done()),
  /** SetAuthority(MintTokens) → `next`. */
  setMintAuthority: (mint: Address, current: Address, next: Address) =>
    ix(TOKEN_2022, [acc(mint, R.WRITABLE), acc(current, R.READONLY_SIGNER)], w().u8(6).u8(0).u8(1).key(next).done()),
};

const HL = Uint8Array.from([1, 1, 1, 1, 1, 1, 1, 1]); // Hyperlane's program-instruction discriminator

export interface IgpConfig { program: Address; kind: 0 | 1; account: Address }
export const igpOf = (n: SolanaWarpNet): IgpConfig => ({ program: n.igpProgram, kind: n.igp.kind, account: n.igp.account });

/** hyperlane-sealevel-token instructions (synthetic plugin). Layouts: libraries/hyperlane-sealevel-token. */
export const warpIx = {
  init: (program: Address, p: WarpPdas, payer: Address, a: { mailbox: Address; igp: IgpConfig; decimals: number; remoteDecimals: number }) =>
    ix(program, [acc(SYSTEM, R.READONLY), acc(p.token, R.WRITABLE), acc(p.dispatchAuthority, R.WRITABLE), acc(payer, R.WRITABLE_SIGNER), acc(p.mint, R.WRITABLE), acc(p.ataPayer, R.WRITABLE)],
      w().bytes(HL).u8(0).key(a.mailbox).u8(0) /* ISM: None = the Mailbox default */.u8(1).key(a.igp.program).u8(a.igp.kind).key(a.igp.account).u8(a.decimals).u8(a.remoteDecimals).done()),
  enrollRouters: (program: Address, p: WarpPdas, owner: Address, routers: { domain: number; router: Uint8Array }[]) => {
    const d = w().bytes(HL).u8(3).u32(routers.length);
    for (const x of routers) { if (x.router.length !== 32) throw new Error("router must be 32 bytes"); d.u32(x.domain).u8(1).bytes(x.router); }
    return ix(program, [acc(SYSTEM, R.READONLY), acc(p.token, R.WRITABLE), acc(owner, R.WRITABLE_SIGNER)], d.done());
  },
  setGas: (program: Address, p: WarpPdas, owner: Address, gas: { domain: number; gas: bigint }[]) => {
    const d = w().bytes(HL).u8(4).u32(gas.length);
    for (const x of gas) d.u32(x.domain).u8(1).u64(x.gas);
    return ix(program, [acc(SYSTEM, R.READONLY), acc(p.token, R.WRITABLE), acc(owner, R.WRITABLE_SIGNER)], d.done());
  },
  /** Owner → None: routers, gas, ISM and IGP are fixed for good. */
  renounce: (program: Address, p: WarpPdas, owner: Address) => ix(program, [acc(p.token, R.WRITABLE), acc(owner, R.READONLY_SIGNER)], w().bytes(HL).u8(7).u8(0).done()),
  /** Burn `amount` local units of the sender's copy and dispatch it to `recipient` (32 bytes) on `destination`. */
  transferRemote: async (program: Address, p: WarpPdas, n: { mailbox: Address; igp: IgpConfig & { inner?: Address } }, sender: Address, unique: Address, destination: number, recipient: Uint8Array, amount: bigint) => {
    if (recipient.length !== 32) throw new Error("recipient must be 32 bytes");
    const [outbox, dispatched, igpData, payment, senderAta] = await Promise.all([
      outboxPda(n.mailbox), dispatchedMessagePda(n.mailbox, unique), igpProgramDataPda(n.igp.program), igpGasPaymentPda(n.igp.program, unique), ata2022(sender, p.mint),
    ]);
    const igp = [acc(n.igp.program, R.READONLY), acc(igpData, R.WRITABLE), acc(payment, R.WRITABLE), acc(n.igp.account, R.WRITABLE)];
    if (n.igp.kind === 1) { if (!n.igp.inner) throw new Error("overhead IGP needs its inner IGP"); igp.push(acc(n.igp.inner, R.WRITABLE)); }
    return ix(program, [
      acc(SYSTEM, R.READONLY), acc(SPL_NOOP, R.READONLY), acc(p.token, R.READONLY), acc(n.mailbox, R.READONLY), acc(outbox, R.WRITABLE),
      acc(p.dispatchAuthority, R.READONLY), acc(sender, R.WRITABLE_SIGNER), acc(unique, R.READONLY_SIGNER), acc(dispatched, R.WRITABLE),
      ...igp,
      acc(TOKEN_2022, R.READONLY), acc(p.mint, R.WRITABLE), acc(senderAta, R.WRITABLE),
    ], w().bytes(HL).u8(1).u32(destination).bytes(recipient).u256(amount).done());
  },
};

/** What a move out of Solana sends: the TransferRemote with room to pay the IGP (≈279k compute units on mainnet's
 *  OverheadIgp path, measured; the 200k default fails there). */
export async function transferOutIxs(program: Address, n: SolanaWarpNet, sender: Address, unique: Address, destination: number, recipient: Uint8Array, amount: bigint): Promise<Instruction[]> {
  const p = await warpPdas(program, n.mailbox);
  return [computeIx.limit(400_000), await warpIx.transferRemote(program, p, { mailbox: n.mailbox, igp: { ...igpOf(n), inner: n.igp.inner } }, sender, unique, destination, recipient, amount)];
}

// ───────────────────────────── the setup plan ─────────────────────────────

/** Rent per byte of a rent-exempt account, as mainnet and devnet charge it (getMinimumBalanceForRentExemption, read
 *  2026-10-29: 650,240 lamports for 0 bytes = 5080 × 128; the older 6960 is what a stock solana-test-validator still
 *  uses). The chain charges its own rate whatever this says; this only sizes the estimate and the writer's funding. */
export const RENT_LAMPORTS_PER_BYTE = 5080n;
/** Rent-exempt minimum: (bytes + 128 bytes of account overhead) × the rate. */
export const rentExempt = (bytes: number | bigint, perByte: bigint = RENT_LAMPORTS_PER_BYTE) => (BigInt(bytes) + 128n) * perByte;
const MINT_BASE = 234; // Mint + MetadataPointer, as the program allocates it (SyntheticPlugin::MINT_ACCOUNT_SIZE)
/** Token-2022 metadata TLV appended by InitializeTokenMetadata: header 4 + authority 32 + mint 32 + 3 strings + empty map. */
export const metadataBytes = (name: string, symbol: string, uri: string) => 4 + 32 + 32 + 4 + utf8.encode(name).length + 4 + utf8.encode(symbol).length + 4 + utf8.encode(uri).length + 4;
/** HyperlaneToken<SyntheticPlugin> as the program sizes it, plus what each router + gas entry adds (measured: 387 bytes
 *  with 3 members on a validator running the pinned build). */
const TOKEN_PDA_BASE = 243;
export const tokenPdaBytes = (members: number) => TOKEN_PDA_BASE + members * (12 + 36);

export interface SolanaRouteMember { domain: number; router: Uint8Array; gas: bigint }

/** What a Solana member costs, in lamports. `kept` stays locked as rent for as long as the chain exists (the program
 *  is immutable, so its rent can never be reclaimed); `temporary` is held by the write buffer and refunded in the deploy. */
export function solanaSetupCost(p: { members: number; name: string; symbol: string; uri?: string; size?: number }) {
  const size = p.size ?? SYNTHETIC_SO.size;
  const writes = Math.ceil(size / WRITE_CHUNK);
  const program = rentExempt(PROGRAM_ACCOUNT_SIZE) + rentExempt(PROGRAMDATA_HEADER + size);
  // token PDA, dispatch authority (empty), mint with metadata, ATA payer (empty, rent-exempt itself + its funding)
  const accounts = rentExempt(tokenPdaBytes(p.members)) + rentExempt(0) + rentExempt(MINT_BASE + metadataBytes(p.name, p.symbol, p.uri ?? "")) + rentExempt(0);
  const fees = BigInt(writes + 8) * 5_000n + 10_000n * 3n; // one signature per write; deploy (3 signers), setup, finalize
  const kept = program + accounts + ATA_PAYER_FUNDING;
  return { writes, kept, fees, total: kept + fees, temporary: rentExempt(BUFFER_HEADER + size) };
}

/** The Solana side's view of the route: every EVM member's router (an address, left-padded to 32 bytes as Hyperlane
 *  enrolls it) with the delivery gas, home heavier like on the hub. */
export function solanaMembers(spec: { home: number; evm: readonly number[] }, routers: Record<number, string>): SolanaRouteMember[] {
  return spec.evm.map((d) => {
    const a = routers[d];
    if (!a || !/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`Chain ${d} has no router address.`);
    const router = new Uint8Array(32);
    router.set(unhex(a), 12);
    return { domain: d, router, gas: d === spec.home ? SOLANA_GAS_TO_HOME : SOLANA_GAS_TO_REMOTE };
  });
}

/** The program id as the bytes32 the EVM routers enroll (RouteSpec.ext[].router). */
export const programRouter = (program: Address) => `0x${hex(keyBytes(program))}` as `0x${string}`;

export interface SetupPlanInput {
  net: SolanaWarpNet;
  program: Address;
  creator: Address;
  /** The page's throwaway key: funds and authors the buffer, then hands it to the creator. */
  writer: Address;
  buffer: Address;
  name: string;
  symbol: string;
  evmDecimals: number;
  /** Every other member of the route: EVM routers (from the hub's CREATE2 math), with the gas the Solana side pays. */
  members: SolanaRouteMember[];
  size?: number;
}

/** What the page's writer key needs: the buffer's rent, one fee per write (+ slack for retries), and its own rent-exempt
 *  minimum, which it must keep until the deploy sweeps it to zero (Solana refuses a system account left in between). */
export const writerFunding = (size: number = SYNTHETIC_SO.size) => rentExempt(BUFFER_HEADER + size) + rentExempt(0) + BigInt(Math.ceil(size / WRITE_CHUNK) + 4) * 5_000n;

export interface PlannedTx { label: string; feePayer: Address; signers: ("creator" | "writer" | "buffer" | "program")[]; instructions: Instruction[] }

/** Up to this many routers (each with its gas entry) per setup transaction, inside the 1232-byte limit. */
export const ROUTERS_PER_TX = 8;

export async function solanaSetupPlan(p: SetupPlanInput) {
  const size = p.size ?? SYNTHETIC_SO.size;
  const pd = await warpPdas(p.program, p.net.mailbox);
  const dec = localDecimals(p.evmDecimals);
  if (p.members.length === 0) throw new Error("A Solana member needs at least one EVM member to talk to.");
  if (new Set(p.members.map((m) => m.domain)).size !== p.members.length) throw new Error("A chain is listed twice.");

  const fundWriter: PlannedTx = {
    label: "Fund the page's writer key", feePayer: p.creator, signers: ["creator"],
    instructions: [systemIx.transfer(p.creator, p.writer, writerFunding(size))],
  };
  const createBuffer: PlannedTx = {
    label: "Create the write buffer", feePayer: p.writer, signers: ["writer", "buffer"],
    instructions: [
      systemIx.createAccount(p.writer, p.buffer, rentExempt(BUFFER_HEADER + size), BigInt(BUFFER_HEADER + size), LOADER_V3),
      loaderIx.initializeBuffer(p.buffer, p.writer),
    ],
  };
  const write = (offset: number, bytes: Uint8Array) => loaderIx.write(p.buffer, p.writer, offset, bytes);
  /** `sweep` = the writer key's lamports left after the writes (read at send time), returned to the creator. */
  const deploy = (sweep: bigint): PlannedTx => ({
    label: "Deploy the program", feePayer: p.creator, signers: ["creator", "writer", "program"],
    instructions: [
      loaderIx.setAuthority(p.buffer, p.writer, p.creator),
      systemIx.createAccount(p.creator, p.program, rentExempt(PROGRAM_ACCOUNT_SIZE), BigInt(PROGRAM_ACCOUNT_SIZE), LOADER_V3),
      loaderIx.deploy(p.creator, pd.programData, p.program, p.buffer, p.creator, size),
      ...(sweep > 0n ? [systemIx.transfer(p.writer, p.creator, sweep)] : []),
    ],
  });

  // Init + the whole mint in ONE transaction: the creator is mint authority only inside it (it can mint nothing, since
  // the same transaction hands minting to the program's PDA), and the metadata is fixed with no authority.
  const meta = metadataBytes(p.name, p.symbol, "");
  const init: PlannedTx = {
    label: "Initialize the token", feePayer: p.creator, signers: ["creator"],
    instructions: [
      computeIx.limit(400_000),
      warpIx.init(p.program, pd, p.creator, { mailbox: p.net.mailbox, igp: igpOf(p.net), decimals: dec, remoteDecimals: p.evmDecimals }),
      t22Ix.initMetadataPointer(pd.mint),
      t22Ix.initMint2(pd.mint, dec, p.creator),
      systemIx.transfer(p.creator, pd.mint, rentExempt(MINT_BASE + meta) - rentExempt(MINT_BASE)),
      t22Ix.initMetadata(pd.mint, p.creator, p.creator, p.name, p.symbol, ""),
      t22Ix.dropMetadataAuthority(pd.mint, p.creator),
      t22Ix.setMintAuthority(pd.mint, p.creator, pd.mint),
      systemIx.transfer(p.creator, pd.ataPayer, ATA_PAYER_FUNDING),
    ],
  };
  const sorted = [...p.members].sort((a, b) => a.domain - b.domain);
  const enroll: PlannedTx[] = [];
  for (let i = 0; i < sorted.length; i += ROUTERS_PER_TX) {
    const b = sorted.slice(i, i + ROUTERS_PER_TX);
    enroll.push({
      label: `Enroll ${b.length} router${b.length > 1 ? "s" : ""}`, feePayer: p.creator, signers: ["creator"],
      instructions: [warpIx.enrollRouters(p.program, pd, p.creator, b), warpIx.setGas(p.program, pd, p.creator, b)],
    });
  }
  const finalize: PlannedTx = {
    label: "Give up control", feePayer: p.creator, signers: ["creator"],
    instructions: [warpIx.renounce(p.program, pd, p.creator), loaderIx.setAuthority(pd.programData, p.creator, null)],
  };
  return { pdas: pd, size, writes: Math.ceil(size / WRITE_CHUNK), fundWriter, createBuffer, write, deploy, setup: [init, ...enroll, finalize] };
}

// ───────────────────────────── reading + verifying ─────────────────────────────

export interface RawAccount { owner: Address; lamports: bigint; executable: boolean; data: Uint8Array }

export interface WarpToken {
  mailbox: Address; processAuthority: Address; decimals: number; remoteDecimals: number; owner: Address | null; ism: Address | null;
  igp: IgpConfig | null; gas: Map<number, bigint>; routers: Map<number, string>; mint: Address; feeConfig: boolean;
}

/** AccountData<HyperlaneToken<SyntheticPlugin>> (libraries/hyperlane-sealevel-token/src/accounts.rs). */
export function decodeWarpToken(data: Uint8Array): WarpToken {
  const d = r(data);
  if (d.u8() !== 1) throw new Error("token account not initialized");
  d.u8(); // bump
  const mailbox = d.key(), processAuthority = d.key();
  d.u8(); // dispatch authority bump
  const decimals = d.u8(), remoteDecimals = d.u8();
  const owner = d.opt(d.key), ism = d.opt(d.key);
  const igp = d.opt(() => { const program = d.key(); const kind = d.u8(); if (kind > 1) throw new Error("bad IGP kind"); return { program, kind: kind as 0 | 1, account: d.key() }; });
  const gas = new Map<number, bigint>();
  for (let i = 0, n = d.u32(); i < n; i++) gas.set(d.u32(), d.u64());
  const routers = new Map<number, string>();
  for (let i = 0, n = d.u32(); i < n; i++) routers.set(d.u32(), hex(d.bytes(32)));
  const mint = d.key();
  d.u8(); d.u8(); // mint bump, ata payer bump
  // fee_config: absent (or stale zero bytes) = None; "TOKFEEV1" + fee program + account = Some
  const rest = data.subarray(d.at, d.at + 8);
  const feeConfig = rest.length === 8 && new TextDecoder().decode(rest) === "TOKFEEV1";
  return { mailbox, processAuthority, decimals, remoteDecimals, owner, ism, igp, gas, routers, mint, feeConfig };
}

export interface MintInfo {
  mintAuthority: Address | null; supply: bigint; decimals: number; freezeAuthority: Address | null;
  extensions: number[]; pointer: { authority: Address | null; metadata: Address | null } | null;
  metadata: { updateAuthority: Address | null; mint: Address; name: string; symbol: string; uri: string } | null;
}

const zeroOrKey = (b: Uint8Array): Address | null => (b.every((x) => x === 0) ? null : keyFromBytes(b));

/** A Token-2022 mint with its TLV extensions (MetadataPointer = 18, TokenMetadata = 19). */
export function decodeMint2022(data: Uint8Array): MintInfo {
  const d = r(data);
  const coption = () => { const t = d.u32(); const k = d.bytes(32); return t === 1 ? keyFromBytes(k) : null; };
  const mintAuthority = coption();
  const supply = d.u64();
  const decimals = d.u8();
  if (d.u8() !== 1) throw new Error("mint not initialized");
  const freezeAuthority = coption();
  const out: MintInfo = { mintAuthority, supply, decimals, freezeAuthority, extensions: [], pointer: null, metadata: null };
  if (data.length <= 165) return out;
  if (data[165] !== 1) throw new Error("not a mint account");
  const t = r(data, 166);
  while (t.at + 4 <= data.length) {
    const type = t.u16(), len = t.u16();
    if (type === 0 && len === 0) break; // uninitialized tail
    const v = t.bytes(len);
    out.extensions.push(type);
    if (type === 18) out.pointer = { authority: zeroOrKey(v.subarray(0, 32)), metadata: zeroOrKey(v.subarray(32, 64)) };
    if (type === 19) {
      const m = r(v);
      const ua = zeroOrKey(m.bytes(32));
      out.metadata = { updateAuthority: ua, mint: m.key(), name: m.str(), symbol: m.str(), uri: m.str() };
    }
  }
  return out;
}

/** Upgradeable-loader programdata: header (slot, upgrade authority) and the program bytes. */
export function decodeProgramData(data: Uint8Array): { authority: Address | null; code: Uint8Array } {
  const d = r(data);
  if (d.u32() !== 3) throw new Error("not a programdata account");
  d.u64();
  const authority = d.opt(d.key);
  return { authority, code: data.subarray(PROGRAMDATA_HEADER) };
}

export interface MemberSnapshot {
  program: RawAccount | null; programData: RawAccount | null; token: RawAccount | null; mint: RawAccount | null;
  /** sha256 of the deployed bytes (programdata after the header, trimmed to the pinned size), computed by the reader. */
  codeSha256: string | null;
}

export interface ExpectedMember {
  net: SolanaWarpNet; program: Address; pdas: WarpPdas; name: string; symbol: string; evmDecimals: number; members: SolanaRouteMember[];
}

export interface CheckOptions {
  /** "final" (default): the finished member. "ready": the state just before giving up control, which the setup checks
   *  before its last prompt: the creator may still own the token and the upgrade, everything else must already hold. */
  stage?: "final" | "ready";
  /** The creator, who may hold token ownership / upgrade authority at stage "ready". */
  creator?: Address;
  /** Most copies that may exist on Solana, in Solana units: 0 before any EVM chain is on (anything minted then is
   *  unbacked: a front-runner's pre-mint), afterwards what is locked on home. Omitted = not checked. */
  supplyCap?: bigint;
  /** false = skip the routers + gas comparison (a resumed setup that has not enrolled them all yet). */
  routers?: boolean;
}

/** Everything that must hold before an EVM chain may enroll this program, as a list of plain-language problems
 *  (empty = safe). Each one, left unchecked, would let someone mint copies with nothing locked behind them. */
export function checkSolanaMember(s: MemberSnapshot, e: ExpectedMember, o: CheckOptions = {}): string[] {
  const ready = o.stage === "ready";
  const mayHold = (k: Address | null) => !k || (ready && !!o.creator && k === o.creator);
  const out: string[] = [];
  if (!s.program) return ["The Solana program is not deployed yet."];
  if (s.program.owner !== LOADER_V3 || !s.program.executable) return ["The Solana program id is not an upgradeable-loader program."];
  const pdata = r(s.program.data);
  if (pdata.u32() !== 2 || pdata.key() !== e.pdas.programData) return ["The Solana program points at the wrong program data."];
  if (!s.programData || s.programData.owner !== LOADER_V3) return ["The Solana program's code account is missing."];
  const pd = decodeProgramData(s.programData.data);
  if (pd.authority && !(ready && pd.authority === o.creator)) out.push(`The program can still be upgraded by ${pd.authority}.`);
  if (pd.code.length < SYNTHETIC_SO.size || pd.code.subarray(SYNTHETIC_SO.size).some((x) => x !== 0)) out.push("The program's code is not Hyperlane's pinned build (size differs).");
  if (s.codeSha256 !== SYNTHETIC_SO.sha256) out.push("The program's code is not Hyperlane's pinned build (hash differs).");

  if (!s.token || s.token.owner !== e.program) { out.push("The token is not initialized."); return out; }
  let t: WarpToken;
  try { t = decodeWarpToken(s.token.data); } catch (x) { out.push(`The token account can't be read (${(x as Error).message}).`); return out; }
  if (t.mailbox !== e.net.mailbox) out.push("The token talks to another Hyperlane mailbox.");
  if (t.processAuthority !== e.pdas.processAuthority) out.push("The token's mailbox process authority is wrong.");
  if (!mayHold(t.owner)) out.push(`The token still has an owner (${t.owner}) who could add chains or change its security.`);
  if (t.ism) out.push("The token uses its own security module instead of Hyperlane's default validators.");
  const igp = igpOf(e.net);
  if (!t.igp || t.igp.program !== igp.program || t.igp.kind !== igp.kind || t.igp.account !== igp.account) out.push("The token pays another gas paymaster, so transfers out of Solana may never be delivered.");
  if (t.feeConfig) out.push("The token charges a transfer fee.");
  if (t.decimals !== localDecimals(e.evmDecimals) || t.remoteDecimals !== e.evmDecimals) out.push("The token's decimals don't match the home token.");
  if (t.mint !== e.pdas.mint) out.push("The token's mint is not its own PDA.");
  const want = new Map(e.members.map((m) => [m.domain, m]));
  if (o.routers !== false) {
    if (t.routers.size !== want.size) out.push(`The token enrolls ${t.routers.size} chains; the route has ${want.size}.`);
    for (const [domain, router] of t.routers) {
      const m = want.get(domain);
      if (!m) out.push(`The token enrolls chain ${domain}, which is not in the route.`);
      else if (router !== hex(m.router)) out.push(`The token's router for chain ${domain} is not the route's.`);
    }
    for (const m of e.members) {
      if (!t.routers.has(m.domain)) out.push(`The token does not enroll chain ${m.domain}.`);
      if (t.gas.get(m.domain) !== m.gas) out.push(`Delivery gas to chain ${m.domain} is not set as planned.`);
    }
  }

  if (!s.mint || s.mint.owner !== TOKEN_2022) { out.push("The token's mint is missing."); return out; }
  let mi: MintInfo;
  try { mi = decodeMint2022(s.mint.data); } catch (x) { out.push(`The mint can't be read (${(x as Error).message}).`); return out; }
  if (mi.mintAuthority !== e.pdas.mint) out.push(`Someone other than the program can mint (${mi.mintAuthority ?? "nobody"}).`);
  if (o.supplyCap !== undefined && mi.supply > o.supplyCap) {
    out.push(o.supplyCap === 0n
      ? `${mi.supply} copies already exist on Solana with nothing locked behind them (someone minted before the program was handed over).`
      : "More copies exist on Solana than are locked on home.");
  }
  if (mi.freezeAuthority) out.push("Someone can freeze holders' tokens.");
  if (mi.decimals !== localDecimals(e.evmDecimals)) out.push("The mint's decimals are wrong.");
  const extra = mi.extensions.filter((x) => x !== 18 && x !== 19);
  if (extra.length) out.push(`The mint has extra Token-2022 extensions (${extra.join(", ")}).`);
  if (!mi.pointer || mi.pointer.authority || mi.pointer.metadata !== e.pdas.mint) out.push("The mint's metadata pointer can still be changed.");
  if (!mi.metadata || mi.metadata.updateAuthority) out.push("The token's name and symbol can still be changed.");
  else if (mi.metadata.name !== e.name || mi.metadata.symbol !== e.symbol) out.push("The token's name or symbol differ from home.");
  return out;
}

/** A Solana dispatch's Hyperlane message, from its DispatchedMessage account: "DISPATCH", nonce, slot, unique key, then
 *  the encoded message to the end of the account (no length prefix). Its id is keccak256(message). */
export function dispatchedMessage(data: Uint8Array): { nonce: number; message: Uint8Array } {
  const d = r(data);
  if (d.u8() !== 1) throw new Error("dispatched message not initialized");
  if (new TextDecoder().decode(d.bytes(8)) !== "DISPATCH") throw new Error("not a dispatched message");
  const nonce = d.u32();
  d.u64(); d.bytes(32);
  return { nonce, message: data.subarray(d.at) };
}
