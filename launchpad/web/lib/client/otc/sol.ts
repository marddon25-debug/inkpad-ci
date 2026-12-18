"use client";
// OTC desk transactions on Solana (uni_otc): builds each instruction here with @solana/kit, has the
// connected Wallet Standard wallet sign and send it, and waits for confirmation.
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage,
  getAddressEncoder, getBase58Decoder, getProgramDerivedAddress, getTransactionEncoder, pipe,
  setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Instruction,
} from "@solana/kit";
import { getWallets } from "@wallet-standard/app";
import type { WalletAccount } from "@wallet-standard/base";
import { keccak256, concat, type Hex } from "viem";
import { getHub } from "@/lib/client/wallets/hub";
import type { OtcSolChain } from "@/lib/otc/config";
import { OTC_FEE_WALLET_SOL } from "@/lib/otc/config";
import {
  ATA_PROGRAM, SYSTEM, SOL_PAY, SPL_TOKEN, TOKEN_2022, decodeListing, encodeCancel, encodeCreateVest, encodeFill, encodeList,
  encodeRelease, encodeReleasePartial, encodeTransferVest, termsBytes, listingVestN, type ListArgs, type SolListing,
} from "@/lib/otc/solLayout";

export type Stage = (s: string) => void;
type Meta = { a: string; w?: boolean; s?: boolean };
const enc = getAddressEncoder();

async function rpc<T>(c: OtcSolChain, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(c.rpcUrls[0], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || "Solana RPC error");
  return j.result as T;
}

export async function ata(owner: string, mint: string, tokenProgram: string): Promise<string> {
  const [a] = await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [enc.encode(address(owner)), enc.encode(address(tokenProgram)), enc.encode(address(mint))] });
  return a;
}

const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, n), true); return b; };

export async function listingPda(c: OtcSolChain, seller: string, nonce: bigint): Promise<string> {
  const [a] = await getProgramDerivedAddress({ programAddress: address(c.otc!.programId), seeds: ["listing", enc.encode(address(seller)), u64le(nonce)] });
  return a;
}

export async function buyerPda(c: OtcSolChain, listing: string, buyer: string): Promise<string> {
  const [a] = await getProgramDerivedAddress({ programAddress: address(c.otc!.programId), seeds: ["buyer", enc.encode(address(listing)), enc.encode(address(buyer))] });
  return a;
}

export async function vestPda(c: OtcSolChain, seedKey: string, n: bigint): Promise<string> {
  const [a] = await getProgramDerivedAddress({ programAddress: address(c.otc!.programId), seeds: ["vest", enc.encode(address(seedKey)), u64le(n)] });
  return a;
}

function ix(c: OtcSolChain, accounts: Meta[], data: Uint8Array): Instruction {
  return {
    programAddress: address(c.otc!.programId),
    accounts: accounts.map((m) => ({ address: address(m.a), role: m.s ? (m.w ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.w ? AccountRole.WRITABLE : AccountRole.READONLY })),
    data,
  };
}

/** The connected wallet's token program for a mint (the mint account's owner). */
export async function mintInfo(c: OtcSolChain, mint: string): Promise<{ tokenProgram: string; decimals: number }> {
  const r = await rpc<{ value: { owner: string; data: [string, string] } | null }>(c, "getAccountInfo", [mint, { encoding: "base64", dataSlice: { offset: 44, length: 1 } }]);
  if (!r.value) throw new Error("That mint does not exist on this network.");
  return { tokenProgram: r.value.owner, decimals: Uint8Array.from(atob(r.value.data[0]), (x) => x.charCodeAt(0))[0] };
}

/** The most a Token-2022 TransferFeeConfig (extension 1) can withhold from moving `amount` (the older
 *  and newer fee both considered, so an epoch change can't surprise a buy). 0 for plain SPL. */
export async function transferFeeOn(c: OtcSolChain, mint: string, amount: bigint): Promise<bigint> {
  const r = await rpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [mint, { encoding: "base64" }]);
  const b = r.value ? Uint8Array.from(atob(r.value.data[0]), (x) => x.charCodeAt(0)) : null;
  if (!b || b.length <= 166) return 0n;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let o = 166; o + 4 <= b.length;) {
    const t = v.getUint16(o, true), len = v.getUint16(o + 2, true);
    if (t === 1 && len >= 108) {
      let worst = 0n;
      for (const at of [o + 4 + 72, o + 4 + 90]) { // older / newer TransferFee { epoch u64, maximum_fee u64, bps u16 }
        const max = v.getBigUint64(at + 8, true), bps = BigInt(v.getUint16(at + 16, true));
        const fee = (amount * bps + 9_999n) / 10_000n;
        const f = fee < max ? fee : max;
        if (f > worst) worst = f;
      }
      return worst;
    }
    o += 4 + len;
  }
  return 0n;
}

/** `fallback`: the same transaction without optional extras, used when `ixs` won't fit 1,232 bytes. */
async function sendTx(c: OtcSolChain, ixs: Instruction[], onStage: Stage, fallback?: Instruction[]): Promise<string> {
  const conn = getHub().conns.solana;
  if (!conn) throw new Error("Connect a Solana wallet first.");
  const w = getWallets().get().find((x) => x.name === conn.name && "solana:signAndSendTransaction" in x.features);
  if (!w) throw new Error(`${conn.name} can't send Solana transactions from this page.`);
  const account = w.accounts.find((a) => a.address === conn.address) as WalletAccount | undefined;
  if (!account) throw new Error(`${conn.name} isn't on the connected account any more. Reconnect it.`);
  const bh = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>(c, "getLatestBlockhash", [{ commitment: "confirmed" }]);
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(conn.address), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.value.blockhash as never, lastValidBlockHeight: BigInt(bh.value.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  let bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
  if (bytes.length > 1232 && fallback) {
    const m2 = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(conn.address), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.value.blockhash as never, lastValidBlockHeight: BigInt(bh.value.lastValidBlockHeight) }, m),
      (m) => appendTransactionMessageInstructions(fallback, m),
    );
    bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(m2)));
  }
  onStage("Confirm in your wallet…");
  type F = { signAndSendTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signature: Uint8Array }[]> };
  const [out] = await (w.features["solana:signAndSendTransaction"] as F).signAndSendTransaction({ account, transaction: bytes, chain: c.walletChain });
  const sig = getBase58Decoder().decode(out.signature);
  onStage("Waiting for Solana…");
  for (let i = 0; i < 40; i++) {
    const s = await rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>(c, "getSignatureStatuses", [[sig], { searchTransactionHistory: true }]).catch(() => null);
    const v = s?.value?.[0];
    if (v?.err) throw new Error(`Transaction ${sig.slice(0, 8)}… failed on chain. Nothing moved.`);
    if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return sig;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return sig;
}

/** ATA create-idempotent, paid by `payer` (so a recipient account always exists). */
async function createAtaIx(payer: string, owner: string, mint: string, tokenProgram: string): Promise<Instruction> {
  const a = await ata(owner, mint, tokenProgram);
  return {
    programAddress: address(ATA_PROGRAM),
    accounts: [
      { address: address(payer), role: AccountRole.WRITABLE_SIGNER }, { address: address(a), role: AccountRole.WRITABLE },
      { address: address(owner), role: AccountRole.READONLY }, { address: address(mint), role: AccountRole.READONLY },
      { address: address(SYSTEM), role: AccountRole.READONLY }, { address: address(tokenProgram), role: AccountRole.READONLY },
    ],
    data: Uint8Array.of(1),
  };
}

export async function solList(c: OtcSolChain, seller: string, x: Omit<ListArgs, "nonce"> & { mint: string; vest?: string }, onStage: Stage): Promise<string> {
  const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const listing = await listingPda(c, seller, nonce);
  const args: ListArgs = { ...x, nonce };
  if (x.kind === 1) {
    return sendTx(c, [ix(c, [{ a: seller, w: true, s: true }, { a: listing, w: true }, { a: SYSTEM }, { a: x.vest!, w: true }], encodeList(args))], onStage);
  }
  const { tokenProgram } = await mintInfo(c, x.mint);
  const vault = await ata(listing, x.mint, tokenProgram);
  const st = await ata(seller, x.mint, tokenProgram);
  return sendTx(c, [ix(c, [
    { a: seller, w: true, s: true }, { a: listing, w: true }, { a: SYSTEM }, { a: vault, w: true }, { a: x.mint },
    { a: st, w: true }, { a: tokenProgram }, { a: ATA_PROGRAM },
  ], encodeList(args))], onStage);
}

/** Reads the listing account itself, checks it still says what the buyer saw, and hashes its terms. */
async function freshListing(c: OtcSolChain, addr: string, expect: { price: string; expiry: number; vestDuration: number; terms?: string }): Promise<{ l: SolListing; terms: Hex }> {
  const r = await rpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [addr, { encoding: "base64" }]);
  if (!r.value) throw new Error("This listing is gone (sold out or cancelled).");
  const b = Uint8Array.from(atob(r.value.data[0]), (x) => x.charCodeAt(0));
  const l = decodeListing(addr, b);
  if (!l) throw new Error("Not a desk listing.");
  if (l.price.toString() !== expect.price || l.expiry !== expect.expiry || l.vestDuration !== expect.vestDuration) throw new Error("The listing's terms changed since you opened it. Reload and check again.");
  const terms = keccak256(concat(termsBytes(b)));
  // the program checks the hash it is sent, so send (and compare against) the terms the buyer was shown
  if (expect.terms && expect.terms.toLowerCase() !== terms.toLowerCase()) throw new Error("The listing's terms changed since you opened it. Reload and check again.");
  return { l, terms: (expect.terms as Hex | undefined) ?? terms };
}

export async function solFill(
  c: OtcSolChain, buyer: string, listingAddr: string, amount: bigint, expect: { price: string; expiry: number; vestDuration: number; terms?: string },
  proof: Hex[], minOut: bigint, maxPay: bigint, onStage: Stage, referrer?: string,
): Promise<string> {
  const { l, terms } = await freshListing(c, listingAddr, expect);
  const t22 = l.tokenProgram === TOKEN_2022;
  // the program checks what ARRIVED (after a Token-2022 transfer fee): take the fee out of the floor
  if (minOut > 0n && l.kind === 0 && l.tokenProgram === TOKEN_2022) {
    const fee = await transferFeeOn(c, l.mint, amount);
    minOut = minOut > fee ? minOut - fee : 0n;
  }
  // Paid in SOL, or in any SPL / Token-2022 mint: its token program is the mint account's owner.
  const token = l.payMint !== SOL_PAY;
  const payTp = token ? (await mintInfo(c, l.payMint)).tokenProgram : SPL_TOKEN;
  const pay: Meta[] = token
    ? [{ a: await ata(buyer, l.payMint, payTp), w: true }, { a: await ata(l.seller, l.payMint, payTp), w: true }, { a: await ata(OTC_FEE_WALLET_SOL, l.payMint, payTp), w: true }, { a: l.payMint }, { a: payTp }]
    : [{ a: SYSTEM }, { a: SYSTEM }, { a: SYSTEM }, { a: SYSTEM }, { a: SYSTEM }];
  const head: Meta[] = [{ a: buyer, w: true, s: true }, { a: listingAddr, w: true }, { a: l.seller, w: true }, { a: OTC_FEE_WALLET_SOL, w: true }, { a: SYSTEM }, { a: ATA_PROGRAM }, ...pay];
  let tail: Meta[];
  if (l.kind === 1) tail = [{ a: l.vest, w: true }];
  else {
    tail = [{ a: await ata(listingAddr, l.mint, l.tokenProgram), w: true }, { a: l.mint, w: t22 && amount === l.remaining }, { a: await ata(buyer, l.mint, l.tokenProgram), w: true }, { a: l.tokenProgram }];
    if (l.vestDuration > 0) {
      const v = await vestPda(c, listingAddr, listingVestN(l.anchor, l.fills + 1));
      tail.push({ a: v, w: true }, { a: await ata(v, l.mint, l.tokenProgram), w: true });
    }
  }
  // a listing with per-wallet caps keeps this buyer's counters in PDA ["buyer", listing, buyer]: last account
  if (l.maxPerBuyer > 0n || l.maxPerBuyerWindow > 0n) tail.push({ a: await buyerPda(c, listingAddr, buyer), w: true });
  const plain = [ix(c, [...head, ...tail], encodeFill(amount, maxPay, minOut, terms, proof))];
  // the referrer's wallet and pay account go last (uni_otc Fill); never the buyer or the seller
  const r = referrer && referrer !== buyer && referrer !== l.seller && referrer !== OTC_FEE_WALLET_SOL ? referrer : null;
  if (!r) return sendTx(c, plain, onStage);
  const refTail: Meta[] = [{ a: r, w: true }, token ? { a: await ata(r, l.payMint, payTp), w: true } : { a: SYSTEM }];
  // the heaviest fills are near the size limit: then the referral is dropped, not the buy
  return sendTx(c, [ix(c, [...head, ...tail, ...refTail], encodeFill(amount, maxPay, minOut, terms, proof, r))], onStage, plain);
}

export async function solCancel(c: OtcSolChain, seller: string, listingAddr: string, onStage: Stage): Promise<string> {
  const r = await rpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [listingAddr, { encoding: "base64" }]);
  const l = r.value ? decodeListing(listingAddr, Uint8Array.from(atob(r.value.data[0]), (x) => x.charCodeAt(0))) : null;
  if (!l) throw new Error("This listing is gone.");
  if (l.kind === 1) return sendTx(c, [ix(c, [{ a: seller, w: true, s: true }, { a: listingAddr, w: true }, { a: l.vest, w: true }], encodeCancel())], onStage);
  const st = await ata(seller, l.mint, l.tokenProgram);
  return sendTx(c, [
    await createAtaIx(seller, seller, l.mint, l.tokenProgram),
    ix(c, [{ a: seller, w: true, s: true }, { a: listingAddr, w: true }, { a: await ata(listingAddr, l.mint, l.tokenProgram), w: true }, { a: l.mint, w: l.tokenProgram === TOKEN_2022 }, { a: st, w: true }, { a: l.tokenProgram }], encodeCancel()),
  ], onStage);
}

export async function solCreateVest(c: OtcSolChain, creator: string, mint: string, amount: bigint, beneficiary: string, start: number, cliff: number, duration: number, onStage: Stage): Promise<string> {
  const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const { tokenProgram } = await mintInfo(c, mint);
  const v = await vestPda(c, creator, nonce);
  return sendTx(c, [ix(c, [
    { a: creator, w: true, s: true }, { a: v, w: true }, { a: SYSTEM }, { a: await ata(v, mint, tokenProgram), w: true }, { a: mint },
    { a: await ata(creator, mint, tokenProgram), w: true }, { a: tokenProgram }, { a: ATA_PROGRAM },
  ], encodeCreateVest(nonce, amount, beneficiary, start, cliff, duration))], onStage);
}

export async function solRelease(c: OtcSolChain, payer: string, vest: { id: string; token: string; tokenProgram: string; beneficiary: string; rentPayer: string }, onStage: Stage): Promise<string> {
  const bt = await ata(vest.beneficiary, vest.token, vest.tokenProgram);
  return sendTx(c, [
    await createAtaIx(payer, vest.beneficiary, vest.token, vest.tokenProgram),
    ix(c, [{ a: vest.id, w: true }, { a: await ata(vest.id, vest.token, vest.tokenProgram), w: true }, { a: vest.token, w: vest.tokenProgram === TOKEN_2022 }, { a: bt, w: true }, { a: vest.tokenProgram }, { a: vest.rentPayer, w: true }], encodeRelease()),
  ], onStage);
}

/** The beneficiary claims `amount` base units of what has vested. */
export async function solReleasePartial(c: OtcSolChain, owner: string, vest: { id: string; token: string; tokenProgram: string; rentPayer: string }, amount: bigint, onStage: Stage): Promise<string> {
  const bt = await ata(owner, vest.token, vest.tokenProgram);
  return sendTx(c, [
    await createAtaIx(owner, owner, vest.token, vest.tokenProgram),
    ix(c, [{ a: owner, s: true }, { a: vest.id, w: true }, { a: await ata(vest.id, vest.token, vest.tokenProgram), w: true }, { a: vest.token, w: vest.tokenProgram === TOKEN_2022 }, { a: bt, w: true }, { a: vest.tokenProgram }, { a: vest.rentPayer, w: true }], encodeReleasePartial(amount)),
  ], onStage);
}

export async function solTransferVest(c: OtcSolChain, owner: string, vestId: string, to: string, onStage: Stage): Promise<string> {
  return sendTx(c, [ix(c, [{ a: owner, s: true }, { a: vestId, w: true }], encodeTransferVest(to))], onStage);
}
