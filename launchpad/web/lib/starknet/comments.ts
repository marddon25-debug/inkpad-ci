// Token comments from a STARKNET wallet (the EVM path is lib/comments.ts): the wallet signs SNIP-12 typed data that
// binds itself, the token, the time and the exact text (as a hash: wallets show typed fields, and a comment can be
// longer than a short string), and the server checks it with the account's own is_valid_signature. Pure: shared by
// the compose box and /api/comments.
import { keccak256, toBytes } from "viem";

/** Canonical Starknet felt address (0x + 64 lowercase hex), or "" when it isn't one. */
export function snFelt(a: unknown): string {
  const s = String(a ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const v = BigInt(s);
  return v === 0n || v >= 1n << 251n ? "" : "0x" + v.toString(16).padStart(64, "0");
}

/** The comment text as one felt: keccak-256 of its UTF-8, kept to 250 bits. */
export const commentTextHash = (text: string): string => "0x" + (BigInt(keccak256(toBytes(text))) & ((1n << 250n) - 1n)).toString(16);

/** The name in the wallet's signature prompt: STARKPad's own. The server also accepts the pre-2026-12-08 name. */
export const SN_COMMENTS_DOMAIN = "STARKPad comments";
export const SN_COMMENTS_DOMAIN_LEGACY = "UniPad comments";
export function snCommentTypedData(f: { token: string; text: string; at: number; wallet: string }, domainName: string = SN_COMMENTS_DOMAIN) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      Comment: [
        { name: "wallet", type: "ContractAddress" },
        { name: "token", type: "ContractAddress" },
        { name: "action", type: "shortstring" },
        { name: "at", type: "u128" },
        { name: "text_hash", type: "felt" },
      ],
    },
    primaryType: "Comment",
    domain: { name: domainName, version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { wallet: snFelt(f.wallet), token: snFelt(f.token), action: "post a comment", at: String(Math.floor(f.at)), text_hash: commentTextHash(f.text) },
  } as const;
}
