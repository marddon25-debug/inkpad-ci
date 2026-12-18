// Circle CCTP V2 on Solana, built with @solana/kit for the BROWSER (the public Solana ⇄ Arc tool at
// /tools). A port of pump-launcher's audited web3.js builder (pump-launcher/lib/crosschain/solana.ts):
// the same program ids, PDAs, account order and instruction bytes - scripts/solarc.test.mjs pins them
// byte-for-byte against fixtures that builder produced.
//
//   Solana → Arc   deposit_for_burn_with_hook on TokenMessengerMinterV2, signed by the user's wallet
//                  (owner + fee payer) and a FRESH event keypair (the MessageSent account), with the
//                  forwarding hook so Circle mints on Arc and the Arc wallet needs no gas.
//   Arc → Solana   the recipient on Solana is its USDC token account (ATA), not the wallet; when that
//                  account does not exist yet, the hook asks Circle to create it (and Circle's quote
//                  for that, `includeRecipientSetup=true`, is higher).
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction } from "@solana/kit";
import { concatHex, stringToHex, toHex, type Hex } from "viem";

const addrEnc = getAddressEncoder();
const addressBytes = (a: Address | string): Uint8Array => new Uint8Array(addrEnc.encode(address(a)));

export const SOLANA_CCTP_DOMAIN = 5;
export const ARC_CCTP_DOMAIN = 26;
export const SOLANA_CCTP_V2 = {
  messageTransmitter: address("CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC"),
  tokenMessengerMinter: address("CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe"),
} as const;
export const SOLANA_USDC_MINT = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");
/** sha256("global:deposit_for_burn_with_hook")[0..8], as the IDL lists it. */
export const DEPOSIT_FOR_BURN_WITH_HOOK = Uint8Array.from([111, 245, 62, 131, 204, 108, 223, 155]);
export const FINALITY = { fast: 1000, standard: 2000 } as const;
/** Circle's per-message ceiling: 10,000,000 USDC. */
export const CCTP_MAX_BURN = 10_000_000_000_000n;
/** MessageSent account: 8 + 32 + 8 + 4 + 148 header + 228 burn body + 32 hook. Its rent is the
 *  user's until reclaimed (Circle allows reclaim_event_account after five days). */
export const MESSAGE_SENT_SPACE = 8 + 32 + 8 + 4 + 148 + 228 + 32;
export const SOL_BURN_CU = 80_000;

const enc = new TextEncoder();
const pda = async (program: Address, seeds: (string | Uint8Array)[]) => (await getProgramDerivedAddress({ programAddress: program, seeds: seeds.map((s) => (typeof s === "string" ? enc.encode(s) : s)) }))[0];

export interface CctpAccounts {
  messageTransmitter: Address; tokenMessenger: Address; tokenMinter: Address; senderAuthority: Address; tmmEventAuthority: Address; localToken: Address;
}
let cached: Promise<CctpAccounts> | null = null;
/** The fixed accounts every burn touches. */
export function cctpAccounts(): Promise<CctpAccounts> {
  const MT = SOLANA_CCTP_V2.messageTransmitter, TMM = SOLANA_CCTP_V2.tokenMessengerMinter;
  cached ??= (async () => {
    const [messageTransmitter, tokenMessenger, tokenMinter, senderAuthority, tmmEventAuthority, localToken] = await Promise.all([
      pda(MT, ["message_transmitter"]), pda(TMM, ["token_messenger"]), pda(TMM, ["token_minter"]), pda(TMM, ["sender_authority"]),
      pda(TMM, ["__event_authority"]), pda(TMM, ["local_token", addressBytes(SOLANA_USDC_MINT)]),
    ]);
    return { messageTransmitter, tokenMessenger, tokenMinter, senderAuthority, tmmEventAuthority, localToken };
  })();
  return cached;
}
export const remoteTokenMessengerPda = (domain: number) => pda(SOLANA_CCTP_V2.tokenMessengerMinter, ["remote_token_messenger", String(domain)]);
export const denylistPda = (owner: Address) => pda(SOLANA_CCTP_V2.tokenMessengerMinter, ["denylist_account", addressBytes(owner)]);
/** The owner's classic-Token USDC account (USDC is not a Token-2022 mint). */
export const usdcAta = (owner: Address) => pda(ATA_PROGRAM, [addressBytes(owner), addressBytes(TOKEN_PROGRAM), addressBytes(SOLANA_USDC_MINT)]);

const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const u32le = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
const concat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const hexToBytes = (h: string) => Uint8Array.from((h.replace(/^0x/, "").match(/../g) ?? []).map((b) => parseInt(b, 16)));
export const bytesToHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;

/** An EVM address as the 32 bytes a CCTP message carries (left-padded). */
export function evmRecipient32(evm: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{40}$/.test(evm)) throw new Error(`not an EVM address: ${evm}`);
  return concat(new Uint8Array(12), hexToBytes(evm));
}

/** Circle's v0 forwarding hook: "cctp-forward" in 24 bytes, version 0, then the payload length. With a
 *  Solana owner it carries the 33-byte "create the recipient's USDC account" request: 0x01 ‖ owner. */
export function forwardHookData(solanaAtaOwner?: Uint8Array): Hex {
  const magic = stringToHex("cctp-forward", { size: 24 });
  if (!solanaAtaOwner) return concatHex([magic, toHex(0, { size: 4 }), toHex(0, { size: 4 })]);
  if (solanaAtaOwner.length !== 32) throw new Error("A Solana owner is 32 bytes.");
  return concatHex([magic, toHex(0, { size: 4 }), toHex(33, { size: 4 }), "0x01", bytesToHex(solanaAtaOwner)]);
}

/** ceil(amount × bps / 10,000) + one unit of headroom (bps may be fractional: Solana's fast fee is 0.25). */
export function protocolFeeCeil(amount: bigint, bps: number): bigint {
  if (!(bps > 0)) return 0n;
  const scaled = BigInt(Math.round(bps * 1_000_000));
  return (amount * scaled + 10_000_000_000n - 1n) / 10_000_000_000n + 1n;
}

export interface SolBurnParams {
  owner: Address;
  /** A FRESH keypair's address; that keypair signs the transaction too. */
  eventAccount: Address;
  amount: bigint;
  destinationDomain: number;
  mintRecipient: Uint8Array;
  maxFee: bigint;
  minFinalityThreshold: number;
  hookData: Hex;
}

/** deposit_for_burn_with_hook, refusing what the program would refuse and what it should not accept. */
export async function solDepositForBurnWithHookIx(p: SolBurnParams): Promise<Instruction> {
  if (p.amount <= 0n || p.amount > CCTP_MAX_BURN) throw new Error("The burn amount must be above 0 and at most 10,000,000 USDC.");
  if (p.maxFee < 0n || p.maxFee >= p.amount) throw new Error("Circle's fee must be below the amount it is taken from.");
  if (p.destinationDomain === SOLANA_CCTP_DOMAIN) throw new Error("A burn on Solana cannot be bound for Solana.");
  if (p.mintRecipient.length !== 32 || p.mintRecipient.every((b) => b === 0)) throw new Error("The recipient must be a non-zero 32-byte value.");
  if (p.minFinalityThreshold !== FINALITY.fast && p.minFinalityThreshold !== FINALITY.standard) throw new Error("Finality is 1000 (fast) or 2000 (standard).");
  const hook = hexToBytes(p.hookData);
  if (!hook.length) throw new Error("A hook is required (the forwarding hook).");
  const a = await cctpAccounts();
  const TMM = SOLANA_CCTP_V2.tokenMessengerMinter;
  const [ata, deny, remote] = await Promise.all([usdcAta(p.owner), denylistPda(p.owner), remoteTokenMessengerPda(p.destinationDomain)]);
  const data = concat(DEPOSIT_FOR_BURN_WITH_HOOK, u64le(p.amount), u32le(p.destinationDomain), p.mintRecipient, new Uint8Array(32), u64le(p.maxFee), u32le(p.minFinalityThreshold), u32le(hook.length), hook);
  const R = AccountRole;
  return {
    programAddress: TMM,
    accounts: [
      { address: p.owner, role: R.READONLY_SIGNER },
      { address: p.owner, role: R.WRITABLE_SIGNER },
      { address: a.senderAuthority, role: R.READONLY },
      { address: ata, role: R.WRITABLE },
      { address: deny, role: R.READONLY },
      { address: a.messageTransmitter, role: R.WRITABLE },
      { address: a.tokenMessenger, role: R.READONLY },
      { address: remote, role: R.READONLY },
      { address: a.tokenMinter, role: R.READONLY },
      { address: a.localToken, role: R.WRITABLE },
      { address: SOLANA_USDC_MINT, role: R.WRITABLE },
      { address: p.eventAccount, role: R.WRITABLE_SIGNER },
      { address: SOLANA_CCTP_V2.messageTransmitter, role: R.READONLY },
      { address: TMM, role: R.READONLY },
      { address: TOKEN_PROGRAM, role: R.READONLY },
      { address: SYSTEM_PROGRAM, role: R.READONLY },
      { address: a.tmmEventAuthority, role: R.READONLY },
      { address: TMM, role: R.READONLY },
    ],
    data,
  };
}

/** ComputeBudget: set the unit limit (ix 2) and the price in micro-lamports per unit (ix 3). */
export function computeBudgetIxs(units: number, microLamports: bigint): Instruction[] {
  return [
    { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat(Uint8Array.from([2]), u32le(units)) },
    { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat(Uint8Array.from([3]), u64le(microLamports)) },
  ];
}

// ── funding middle Solana wallets (the "Solana → many Solana → many Arc" route) ─────────────
const ASSOCIATED_TOKEN_PROGRAM = ATA_PROGRAM;
/** System transfer (ix 2): `from` signs and pays. */
export function systemTransferIx(from: Address, to: Address, lamports: bigint): Instruction {
  return { programAddress: SYSTEM_PROGRAM, accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }], data: concat(u32le(2), u64le(lamports)) };
}
/** CreateIdempotent (ix 1) of `owner`'s USDC account, rent paid by `payer`; a no-op when it exists. */
export async function createUsdcAtaIdempotentIx(payer: Address, owner: Address): Promise<Instruction> {
  const R = AccountRole;
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      { address: payer, role: R.WRITABLE_SIGNER }, { address: await usdcAta(owner), role: R.WRITABLE }, { address: owner, role: R.READONLY },
      { address: SOLANA_USDC_MINT, role: R.READONLY }, { address: SYSTEM_PROGRAM, role: R.READONLY }, { address: TOKEN_PROGRAM, role: R.READONLY },
    ],
    data: Uint8Array.from([1]),
  };
}
/** TransferChecked (ix 12) of USDC (6 dp) from `from`'s account to `to`'s, signed by `from`. */
export async function usdcTransferIx(from: Address, to: Address, amount: bigint): Promise<Instruction> {
  const R = AccountRole;
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [{ address: await usdcAta(from), role: R.WRITABLE }, { address: SOLANA_USDC_MINT, role: R.READONLY }, { address: await usdcAta(to), role: R.WRITABLE }, { address: from, role: R.READONLY_SIGNER }],
    data: concat(Uint8Array.from([12]), u64le(amount), Uint8Array.from([6])),
  };
}
/** Everything one middle wallet gets from the source: SOL, its USDC account, USDC. */
export async function fundMiddleIxs(source: Address, to: Address, usdc: bigint, lamports: bigint): Promise<Instruction[]> {
  const out: Instruction[] = [];
  if (lamports > 0n) out.push(systemTransferIx(source, to, lamports));
  if (usdc > 0n) out.push(await createUsdcAtaIdempotentIx(source, to), await usdcTransferIx(source, to, usdc));
  return out;
}
