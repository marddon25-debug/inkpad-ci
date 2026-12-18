// STARKPAD ACCOUNT FOR EVM AND SOLANA WALLETS (pure: runs in the browser and in node tests).
//
// The dYdX v3 / Paradex pattern: the user's own EVM or Solana wallet signs ONE fixed, domain-bound message, and the
// Stark private key is ground from that signature. The same wallet signing the same message always gives the same
// key, so the user's "backup" is the wallet they already have. Nothing is stored by the platform and nothing here
// touches the network.
//
//   message      SIWE (EIP-4361) text for EVM, SIWS text for Solana, naming starkpad.fun. Wallets that parse these
//                formats (MetaMask, Rabby, Coinbase Wallet, Phantom, Solflare) warn when another site asks for it.
//                Every field is fixed (chain id, nonce, issued-at) so the signature, and so the key, never changes.
//                ONE ACCOUNT PER WALLET (owner 2026-12-10): EVM opens with its one text; Solana with generation 2, the
//                SIWS text without "Issued At" (Phantom reads a sign-in request dated more than ten minutes away as
//                invalid, so the first text, which carried a fixed date, alerted on every unlock). Generation 1 stays
//                here byte for byte ONLY so funds left in an account opened before 9 Dec 2026 can be recovered once
//                (lib/client/virtualRecover.ts): it is never offered as an account. Changing any text here would move
//                every user to a new address: the texts are pinned by scripts/starknet-one-account.test.mjs.
//   verify       EVM: the signature must be a plain 65-byte ECDSA signature that recovers to the wallet's address
//                (smart-contract wallets answer ERC-1271 / ERC-6492 blobs: refused). Solana: an ed25519 signature
//                that verifies against the wallet's public key.
//   one prompt   unlockVirtualAccount signs ONCE. The address this browser remembered for the wallet (public, in
//                localStorage) must come out again, else the open is refused (UnstableSignatureError: the funds stay
//                at the remembered address). Before the first deposit into an account no open has reproduced yet,
//                confirmVirtualSignature asks for one more signature that must give the same account: a wallet whose
//                signatures change (MPC, some hardware setups) is stopped before any funds arrive.
//   key          grindKey(keccak256(tag ‖ domain ‖ kind ‖ address ‖ keccak256(message) ‖ signature)): the Stark-curve
//                key grinding dYdX and Paradex use, over input bound to this domain, this message and this wallet.
//   account      the counterfactual address of Ready's (Argent X) v0.4 account class with that key as owner, no
//                guardian: the class every Ready wallet deploys, so the exported key opens the same account there.
//                It deploys itself on its first transaction, paying from its own STRK. No new contract.
import { concatHex, keccak256, recoverMessageAddress, toHex, type Hex } from "viem";
import { ec, hash } from "starknet";
import { ed25519 } from "@noble/curves/ed25519";

export type SourceKind = "evm" | "solana";

/** The one domain the message names. Fixed forever: changing it would change every user's account. */
export const VIRTUAL_DOMAIN = "starkpad.fun";
export const VIRTUAL_URI = "https://starkpad.fun";
/** Fixed SIWE/SIWS fields (a real sign-in uses fresh ones; a key derivation must not). */
const NONCE = "starkpadsnaccountv1";
const ISSUED_AT = "2026-12-07T00:00:00.000Z";
/** Solana generation 2: its own nonce, and no Issued At at all. */
const NONCE_V2 = "starkpadsnaccountv2";
/** Which fixed text opens the account. 1: the first text (EVM's one text; for Solana only the recovery of accounts
 *  opened before 2026-12-09). 2: Solana's one text, without "Issued At". */
export type MessageGen = 1 | 2;
/** The one text a wallet kind opens its account with. */
export const defaultGen = (kind: SourceKind): MessageGen => (kind === "solana" ? 2 : 1);
/** EVM has one generation: anything else asked for it is the first. */
const genOf = (kind: SourceKind, gen: MessageGen | undefined): MessageGen => (kind === "solana" && gen === 2 ? 2 : 1);
const TAG = toHex("starkpad-sn-account-v1");

/** Ready (Argent X) account v0.4, Starknet owner signer, no guardian: constructor [0 (Signer::Starknet), owner, 1 (None)]. */
export const VIRTUAL_ACCOUNT_CLASS = "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f";
export const virtualCtorCalldata = (pub: string): string[] => ["0", pub, "1"];

const STATEMENT =
  "Create or open your STARKPad Starknet account. This signature is the key to that account and the funds in it: sign it only on starkpad.fun. Signing is free and sends no transaction.";

export { isVirtualHost } from "@/lib/starknet/virtualHost";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 → bytes (a Solana address is its 32-byte ed25519 public key). */
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("not base58");
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}

/** The wallet address as it goes into the message and the key (EVM lower-cased, Solana as given). Throws when it
 *  isn't an address of that kind. */
export function normalizeSource(kind: SourceKind, address: string): string {
  const a = String(address).trim();
  if (kind === "evm") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error("not an EVM address");
    return a.toLowerCase();
  }
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) || base58Decode(a).length !== 32) throw new Error("not a Solana address");
  return a;
}

/** EIP-55 checksum (SIWE wants the address in checksum form). */
function checksum(addr: string): string {
  const a = addr.toLowerCase().slice(2);
  const h = keccak256(toHex(a)).slice(2);
  return "0x" + [...a].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
}

/** The exact text the wallet signs. `domain` is a parameter only so tests can show another domain gives another key;
 *  the app always uses VIRTUAL_DOMAIN. `gen` picks Solana's text (see MessageGen); with none given it is the FIRST text,
 *  so every account derived before generations existed derives the same. */
export function virtualMessage(kind: SourceKind, address: string, domain: string = VIRTUAL_DOMAIN, gen: MessageGen = 1): string {
  const a = normalizeSource(kind, address);
  const uri = domain === VIRTUAL_DOMAIN ? VIRTUAL_URI : `https://${domain}`;
  if (genOf(kind, gen) === 2) {
    return `${domain} wants you to sign in with your Solana account:\n${a}\n\n${STATEMENT}\n\nURI: ${uri}\nVersion: 1\nChain ID: mainnet\nNonce: ${NONCE_V2}\nResources:\n- ${uri}/starknet`;
  }
  if (kind === "evm") {
    return `${domain} wants you to sign in with your Ethereum account:\n${checksum(a)}\n\n${STATEMENT}\n\nURI: ${uri}\nVersion: 1\nChain ID: 1\nNonce: ${NONCE}\nIssued At: ${ISSUED_AT}\nResources:\n- ${uri}/starknet`;
  }
  return `${domain} wants you to sign in with your Solana account:\n${a}\n\n${STATEMENT}\n\nURI: ${uri}\nVersion: 1\nChain ID: mainnet\nNonce: ${NONCE}\nIssued At: ${ISSUED_AT}\nResources:\n- ${uri}/starknet`;
}

const hexOf = (u: Uint8Array): Hex => toHex(u);
const isHex = (s: string) => /^0x([0-9a-fA-F]{2})+$/.test(s);

/** Throws unless `signature` is a deterministic-capable plain signature by `address` over the message:
 *  EVM 65-byte ECDSA recovering to the address (an ERC-1271 / ERC-6492 smart-wallet signature is refused), Solana
 *  64-byte ed25519 verifying against the address's public key. */
export async function verifySourceSignature(kind: SourceKind, address: string, message: string, signature: Hex): Promise<void> {
  const a = normalizeSource(kind, address);
  if (!isHex(signature)) throw new Error("The wallet returned no signature.");
  if (kind === "evm") {
    if (signature.length !== 132) throw new Error("This looks like a smart-contract wallet (its signature isn't a plain key signature). Use a regular wallet such as MetaMask, Rabby or Coinbase Wallet's browser extension.");
    let who = "";
    try { who = (await recoverMessageAddress({ message, signature })).toLowerCase(); } catch { /* bad v / s */ }
    if (who !== a) throw new Error("This wallet's signature doesn't come from its own address (a smart-contract or delegated wallet). Use a regular wallet.");
    return;
  }
  const sig = Uint8Array.from(signature.slice(2).match(/../g) ?? [], (b) => parseInt(b, 16));
  if (sig.length !== 64) throw new Error("The wallet returned a signature of the wrong size.");
  let ok = false;
  try { ok = ed25519.verify(sig, new TextEncoder().encode(message), base58Decode(a)); } catch { ok = false; }
  if (!ok) throw new Error("This wallet's signature doesn't verify against its address.");
}

/** Two signatures of the same message must be byte-identical: a wallet that signs differently each time would give a
 *  different account every visit (and lose its funds). */
export function assertDeterministic(a: Hex, b: Hex): void {
  if (!isHex(a) || !isHex(b) || a.toLowerCase() !== b.toLowerCase())
    throw new Error("Your wallet signs the same message differently each time, so it can't hold a stable STARKPad account. Use another wallet, or Ready or Braavos.");
}

export interface VirtualAccount {
  kind: SourceKind;
  /** the EVM / Solana wallet it belongs to (normalized) */
  source: string;
  /** Starknet account address (64-hex felt) */
  address: string;
  publicKey: string;
  /** 64-hex Stark private key: memory only, never sent, never logged */
  privateKey: string;
  classHash: string;
}

const felt = (x: string | bigint) => "0x" + BigInt(x).toString(16).padStart(64, "0");

/** The account a verified signature opens. Pure and deterministic: same (kind, address, domain, signature) → same key. */
export function deriveVirtualAccount(kind: SourceKind, address: string, signature: Hex, domain: string = VIRTUAL_DOMAIN, gen: MessageGen = 1): VirtualAccount {
  const a = normalizeSource(kind, address);
  if (!isHex(signature)) throw new Error("bad signature");
  // The signature EXACTLY as the wallet returned it (no v / s canonicalization): the key every existing account was
  // derived from. Rewriting v 0/1 or high s moved those users to a new address (audit 2026-12-07, reverted).
  const msgHash = keccak256(toHex(virtualMessage(kind, a, domain, gen)));
  const seed = keccak256(concatHex([TAG, toHex(domain), toHex(kind), toHex(a), msgHash, signature]));
  const privateKey = felt("0x" + ec.starkCurve.grindKey(seed));
  return { kind, source: a, ...accountForKey(privateKey) };
}

/** Address + public key of the Ready account a Stark key owns. */
export function accountForKey(privateKey: string): { address: string; publicKey: string; privateKey: string; classHash: string } {
  const k = BigInt(privateKey);
  if (k <= 0n || k >= ec.starkCurve.CURVE.n) throw new Error("bad key");
  const pk = felt(k);
  const publicKey = felt(ec.starkCurve.getStarkKey(pk));
  const address = felt(hash.calculateContractAddressFromHash(publicKey, VIRTUAL_ACCOUNT_CLASS, virtualCtorCalldata(publicKey), 0));
  return { address, publicKey, privateKey: pk, classHash: VIRTUAL_ACCOUNT_CLASS };
}

const sameFelt = (a: string, b: string): boolean => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
const shortFelt = (a: string): string => (a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a);

/** The wallet signed and the account it opens isn't the one this browser remembered for it: its signatures aren't
 *  stable (or the record was edited). Nothing is opened; the funds stay at the remembered address. */
export class UnstableSignatureError extends Error {
  remembered: string;
  derived: string;
  constructor(remembered: string, derived: string) {
    super(`Your wallet signed differently than last time, so STARKPad won't use the account it gave now. Your funds stay at your account ${shortFelt(remembered)}: it opens again only when this wallet signs the way it did before. A wallet whose signatures change (some MPC, smart or hardware setups) can't hold a STARKPad account.`);
    this.name = "UnstableSignatureError";
    this.remembered = remembered;
    this.derived = derived;
  }
}
export const NOT_STABLE = "Your wallet signs the same message differently each time, so it can't hold a stable STARKPad account. Nothing was sent. Use another wallet, or Ready or Braavos.";

/** The whole unlock, with the wallet's signer injected (tests pass fakes): ONE signature, verified, derived.
 *  `gen`: the wallet kind's one text (Solana 2, EVM 1); 1 for Solana only to recover funds from before 9 Dec 2026.
 *  `known`: the account address this browser remembered for this wallet and text (public, localStorage). The new
 *  signature must derive exactly that address, else UnstableSignatureError and nothing opens. `matched` says it did:
 *  two signatures made at different times agreed, so the wallet is proven to sign the same way. */
export async function unlockVirtualAccount(kind: SourceKind, address: string, sign: (message: string) => Promise<Hex>, gen: MessageGen = defaultGen(kind), known?: string | null): Promise<VirtualAccount & { matched: boolean }> {
  const g = genOf(kind, gen);
  const message = virtualMessage(kind, address, VIRTUAL_DOMAIN, g);
  const sig = await sign(message);
  await verifySourceSignature(kind, address, message, sig);
  const v = deriveVirtualAccount(kind, address, sig, VIRTUAL_DOMAIN, g);
  if (known && /^0x[0-9a-fA-F]{1,64}$/.test(known)) {
    if (!sameFelt(v.address, known)) throw new UnstableSignatureError(known, v.address);
    return { ...v, matched: true };
  }
  return { ...v, matched: false };
}

/** Before the FIRST deposit into an account no open has reproduced yet: one more signature of the same text must open
 *  the same account. Funds are only at risk if the key changes, so checking before any arrive is enough. */
export async function confirmVirtualSignature(kind: SourceKind, address: string, sign: (message: string) => Promise<Hex>, expected: string, gen: MessageGen = defaultGen(kind)): Promise<void> {
  const g = genOf(kind, gen);
  const message = virtualMessage(kind, address, VIRTUAL_DOMAIN, g);
  const sig = await sign(message);
  await verifySourceSignature(kind, address, message, sig);
  if (!sameFelt(deriveVirtualAccount(kind, address, sig, VIRTUAL_DOMAIN, g).address, expected)) throw new Error(NOT_STABLE);
}

/** The wallet is set to another account than the one connected here: signing now would put one address in the text
 *  and sign with another (Phantom calls that request invalid). Nothing is signed; the connection is refreshed. */
export class AccountSwitchedError extends Error {
  current: string | null;
  connected: string;
  constructor(current: string | null, connected: string) {
    super(current
      ? `Your wallet is set to another account (${shortFelt(current)}) than the one connected here (${shortFelt(connected)}). Switch back in your wallet, or connect that account, then try again. Nothing was signed.`
      : "Your wallet isn't sharing an account with this site right now. Reconnect it, then try again. Nothing was signed.");
    this.name = "AccountSwitchedError";
    this.current = current;
    this.connected = connected;
  }
}

/** The account a Solana wallet signs with NOW (the first one on a Solana chain, as the wallet store reads it), which
 *  must be the connected one: the unlock text names exactly this address. */
export function currentSolanaAccount<T extends { address: string; chains?: readonly string[] }>(accounts: readonly T[] | null | undefined, connected: string): T {
  const list = accounts ?? [];
  const cur = list.find((a) => (a.chains ?? []).some((c) => c.startsWith("solana:"))) ?? list[0];
  if (!cur) throw new AccountSwitchedError(null, connected);
  if (cur.address !== connected) throw new AccountSwitchedError(cur.address, connected);
  return cur;
}
/** Same for EVM (hex, case-blind). */
export function assertCurrentEvm(current: string | null | undefined, connected: string): void {
  if (!current) throw new AccountSwitchedError(null, connected);
  if (current.toLowerCase() !== connected.toLowerCase()) throw new AccountSwitchedError(current, connected);
}

/** Bytes → 0x hex (Solana wallets answer a Uint8Array). */
export const sigHex = (u: Uint8Array | string): Hex => (typeof u === "string" ? (u.startsWith("0x") ? (u as Hex) : (`0x${u}` as Hex)) : hexOf(u));

/** The export text (the user asked for it, behind the warning): what Ready / Braavos and any Starknet tool need. */
export function exportText(v: Pick<VirtualAccount, "address" | "privateKey" | "classHash">): string {
  return [
    "STARKPad Starknet account (Ready / Argent X v0.4 account class)",
    `Address: ${v.address}`,
    `Private key: ${v.privateKey}`,
    `Account class: ${v.classHash}`,
    "Anyone with this private key controls the account and its funds. Never share it.",
  ].join("\n");
}
