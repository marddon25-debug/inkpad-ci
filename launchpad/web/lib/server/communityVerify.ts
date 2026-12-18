import "server-only";
import crypto from "node:crypto";
import { getBase58Encoder } from "@solana/kit";
import { verifyPersonalMessageSignature } from "@mysten/sui/verify";
import { SuiGraphQLClient } from "@mysten/sui/graphql";
import { hash as starkHash, typedData as starkTypedData } from "starknet";
import {
  AnyPublicKey, AnySignature, AnyPublicKeyVariant, AptosConfig, Deserializer, Ed25519PublicKey, Ed25519Signature, KeylessSignature, Network, Secp256k1Signature,
} from "@aptos-labs/ts-sdk";
import { verifySignature } from "./verify";
import { isRateLimit, starknetNodes } from "./starknet/rpc";
import { aptosMessageOk, memberDisplay, parseMemberId, starknetTypedData, type CommunityAction } from "../community";

/**
 * Proof that a member id's wallet signed `text` (the community message). Every path fails
 * CLOSED: anything malformed or an unexpected answer is `false`; "unreachable" when the chain
 * that must vouch for the account (Aptos auth key, Starknet account) did not answer at all,
 * so the caller says "try again" instead of blaming the signature.
 *
 *  - EVM: personal_sign, EOA or smart account (lib/server/verify.ts).
 *  - Solana: ed25519 over the UTF-8 bytes (Wallet Standard `solana:signMessage`), the address
 *    IS the public key.
 *  - Sui: a personal-message signature (`sui:signPersonalMessage`, serialized: flag || sig ||
 *    public key), checked by Mysten's verifier against the address; zkLogin signatures are
 *    checked through Sui's GraphQL service.
 *  - Aptos: an AIP-62 `aptos:signMessage` signature over the wallet's full message (which must
 *    wrap our text, aptosMessageOk), by Ed25519, SingleKey (Ed25519 / secp256k1) or keyless
 *    keys, AND that key must be the account's CURRENT authentication key on chain: keys rotate,
 *    so the address alone does not say which key owns it (an account never used on chain
 *    reports its own address as its key, which is exactly the unrotated derivation).
 *  - Starknet: accounts are contracts, so the ACCOUNT says whether a signature is its own:
 *    SNIP-12 typed data (starknetTypedData) hashed for that account, then the account's
 *    `is_valid_signature(hash, signature)` called on chain (SRC-6 answers 'VALID'; older
 *    accounts `isValidSignature` -> 1). An undeployed account cannot answer, so it cannot join.
 */
export async function verifyMember(memberId: string, text: string, signature: unknown, ctx: { action: CommunityAction; chain: string; at: number }): Promise<boolean | "unreachable"> {
  const who = parseMemberId(memberId);
  if (!who) return false;
  try {
    if (who.kind === "evm") return await verifySignature(memberDisplay(memberId), text, signature, null);
    if (who.kind === "solana") return verifySolana(who.address, text, signature);
    if (who.kind === "sui") return await verifySui(who.address, text, signature);
    if (who.kind === "aptos") return await verifyAptos(who.address, text, signature, ctx.at);
    return await verifyStarknet(who.address, text, signature, ctx);
  } catch {
    return false;
  }
}

// DER prefix of an Ed25519 SubjectPublicKeyInfo: wraps a raw 32-byte key for node:crypto.
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

export function verifySolana(address: string, text: string, signature: unknown): boolean {
  if (typeof signature !== "string" || signature.length > 200) return false;
  const pk = Buffer.from(getBase58Encoder().encode(address));
  const sig = Buffer.from(signature, "base64");
  if (pk.length !== 32 || sig.length !== 64) return false;
  const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI, pk]), format: "der", type: "spki" });
  return crypto.verify(null, Buffer.from(text, "utf8"), key, sig);
}

let suiClient: SuiGraphQLClient | null = null;
async function verifySui(address: string, text: string, signature: unknown): Promise<boolean> {
  if (typeof signature !== "string" || signature.length > 20_000) return false;
  suiClient ??= new SuiGraphQLClient({ url: "https://graphql.mainnet.sui.io/graphql", network: "mainnet" });
  // Throws unless the signature verifies AND its public key derives `address`.
  await verifyPersonalMessageSignature(new TextEncoder().encode(text), signature, { address, client: suiClient });
  return true;
}

const APTOS_NODES = ["https://api.mainnet.aptoslabs.com/v1", "https://aptos-rest.publicnode.com/v1"];
const aptosConfig = new AptosConfig({ network: Network.MAINNET });
const unhex = (v: unknown, max: number): Uint8Array | null =>
  typeof v === "string" && /^(0x)?([0-9a-fA-F]{2})+$/.test(v) && v.length <= max * 2 + 2 ? Uint8Array.from(Buffer.from(v.replace(/^0x/, ""), "hex")) : null;

async function verifyAptos(address: string, text: string, signature: unknown, at: number): Promise<boolean | "unreachable"> {
  const p = signature as { publicKey?: unknown; signature?: unknown; fullMessage?: unknown } | null;
  if (!p || typeof p !== "object" || !aptosMessageOk(p.fullMessage, text, String(at))) return false;
  const pkb = unhex(p.publicKey, 4096);
  let sgb = unhex(p.signature, 8192);
  if (!pkb || !sgb) return false;
  // An Ed25519 signature serialized as BCS bytes carries a 1-byte length (64) in front.
  if (sgb.length === 65 && sgb[0] === 64) sgb = sgb.slice(1);
  const message = new TextEncoder().encode(p.fullMessage as string);

  let ok = false;
  let authKeys: string[];
  if (pkb.length === 32) {
    // A bare Ed25519 key: legacy accounts and SingleKey accounts derive different auth keys.
    const ed = new Ed25519PublicKey(pkb);
    if (sgb.length !== 64) return false;
    ok = ed.verifySignature({ message, signature: new Ed25519Signature(sgb) });
    authKeys = [ed.authKey().toString(), new AnyPublicKey(ed).authKey().toString()];
  } else {
    const any = parseWhole(pkb, (d) => AnyPublicKey.deserialize(d));
    if (!any) return false;
    let sig: AnySignature;
    if (sgb.length === 64) {
      // Some wallets hand over the inner signature of a SingleKey account: wrap it by the key's type.
      if (any.variant === AnyPublicKeyVariant.Ed25519) sig = new AnySignature(new Ed25519Signature(sgb));
      else if (any.variant === AnyPublicKeyVariant.Secp256k1) sig = new AnySignature(new Secp256k1Signature(sgb));
      else return false;
    } else {
      const wrapped = parseWhole(sgb, (d) => AnySignature.deserialize(d));
      const keyless = any.variant === AnyPublicKeyVariant.Keyless || any.variant === AnyPublicKeyVariant.FederatedKeyless;
      const bare = !wrapped && keyless ? parseWhole(sgb, (d) => KeylessSignature.deserialize(d)) : null;
      if (wrapped) sig = wrapped;
      else if (bare) sig = new AnySignature(bare);
      else return false;
    }
    // Async: keyless signatures are checked against the chain's current keyless configuration.
    ok = await any.verifySignatureAsync({ aptosConfig, message, signature: sig });
    authKeys = [any.authKey().toString()];
  }
  if (!ok) return false;
  const onChain = await aptosAuthKey(address);
  if (!onChain) return "unreachable";
  return authKeys.some((k) => BigInt(k) === BigInt(onChain));
}

/** Deserialize ALL of `b` as one value, or null (trailing bytes are a malformed encoding). */
function parseWhole<T>(b: Uint8Array, f: (d: Deserializer) => T): T | null {
  try {
    const d = new Deserializer(b);
    const v = f(d);
    return d.remaining() === 0 ? v : null;
  } catch {
    return null;
  }
}

/** The account's current authentication key (an unused address reports itself), or null. */
async function aptosAuthKey(address: string): Promise<string | null> {
  for (const base of APTOS_NODES) {
    try {
      const r = await fetch(`${base}/accounts/${address}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const k = (await r.json())?.authentication_key;
      if (typeof k === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(k)) return k;
    } catch {
      /* next node */
    }
  }
  return null;
}

/** The same node choice as the whole Starknet section (lib/server/starknet/rpc.ts: keyed node or
 *  local fork via STARKNET_RPC_URL). COMMUNITY_STARKNET_RPC still overrides it for local tests;
 *  neither local URL is ever honoured in production. */
const starknetRpcs = () => {
  const dev = process.env.NODE_ENV !== "production" ? process.env.COMMUNITY_STARKNET_RPC?.trim() : "";
  return dev && /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/[\w-]*)?$/.test(dev) ? [dev] : starknetNodes();
};
const VALID = BigInt("0x56414c4944"); // 'VALID' as a short string (SRC-6)

async function verifyStarknet(address: string, text: string, signature: unknown, ctx: { action: CommunityAction; chain: string }): Promise<boolean | "unreachable"> {
  return verifyStarknetTyped(address, starknetTypedData(text, ctx.action, ctx.chain), signature);
}

/** Whether `address`'s own account contract accepts `signature` over SNIP-12 `typed` data
 *  (is_valid_signature, then the older isValidSignature). Used by community joins and STARKPad
 *  token profiles. Fails closed; "unreachable" when no Starknet node answered. */
export async function verifyStarknetTyped(address: string, typed: unknown, signature: unknown): Promise<boolean | "unreachable"> {
  if (!Array.isArray(signature) || signature.length === 0 || signature.length > 64) return false;
  const sig = signature.map((x) => String(x));
  if (!sig.every((x) => /^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(x))) return false;
  let msgHash: string;
  try {
    msgHash = starkTypedData.getMessageHash(typed as never, address);
  } catch {
    return false;
  }
  for (const fn of ["is_valid_signature", "isValidSignature"]) {
    // JSON-RPC felts must be canonical hex (0x, no leading zeros): wallets may answer decimal.
    const calldata = [msgHash, sig.length, ...sig].map((x) => "0x" + BigInt(x).toString(16));
    const result = await starknetCall(address, starkHash.getSelectorFromName(fn), calldata);
    if (result === "unreachable") return "unreachable"; // never falls back to a weaker path
    if (Array.isArray(result) && result.length) {
      const v = BigInt(result[0]);
      return v === VALID || v === 1n;
    }
    // null: the account lacks this entry point (or rejected the call) - try the older name.
  }
  return false;
}

async function starknetCall(contract: string, selector: string, calldata: string[]): Promise<string[] | null | "unreachable"> {
  let reached = false;
  for (const url of starknetRpcs()) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_call", params: { request: { contract_address: "0x" + BigInt(contract).toString(16), entry_point_selector: selector, calldata }, block_id: "latest" } }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      // A busy public node answers HTTP 200 with a JSON-RPC rate-limit error (-32005): that is
      // not the account's answer. Read as one, a valid signature was refused ("only the
      // creator's wallet...") whenever the node was busy. Next node; none left = unreachable.
      if (j?.error && isRateLimit(j.error)) continue;
      reached = true;
      if (Array.isArray(j?.result)) return j.result.map(String);
      return null; // a contract error: wrong signature, missing entry point, undeployed account
    } catch {
      /* next node */
    }
  }
  return reached ? null : "unreachable";
}
