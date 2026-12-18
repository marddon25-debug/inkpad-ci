// A STARKPad token's profile (logo, description, links): shown on the board and the token page,
// set by the token's CREATOR only. The creator's Starknet account signs SNIP-12 typed data over
// a digest of the exact profile; the server checks it with the account's own is_valid_signature.
// Shared by the browser (what to sign) and the server (what to verify).
import { sha256, stringToBytes } from "viem";

export interface TokenProfile {
  image?: string; // data:image/(webp|png|jpeg);base64,... (small) or https URL
  description?: string;
  website?: string;
  x?: string;
  telegram?: string;
}

export const PROFILE_LIMITS = { imageBytes: 90_000, description: 280, url: 200 };
export const PROFILE_CLOCK_SKEW = 10 * 60_000;

const httpsUrl = (v: unknown) => {
  const s = String(v ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s.startsWith("http") ? s : `https://${s}`);
    return u.protocol === "https:" && s.length <= PROFILE_LIMITS.url ? u.toString() : "";
  } catch {
    return "";
  }
};

/** The canonical profile (what is signed and stored); throws on anything malformed. */
export function cleanProfile(p: unknown): TokenProfile {
  const o = (p ?? {}) as Record<string, unknown>;
  const out: TokenProfile = {};
  const img = String(o.image ?? "").trim();
  if (img) {
    if (/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(img)) {
      if ((img.length * 3) / 4 > PROFILE_LIMITS.imageBytes) throw new Error("logo: keep it under 90 KB");
      out.image = img;
    } else if (httpsUrl(img)) out.image = httpsUrl(img);
    else throw new Error("logo: an image file or an https link");
  }
  const d = String(o.description ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f<>]/g, "").trim();
  if (d) out.description = d.slice(0, PROFILE_LIMITS.description);
  for (const k of ["website", "x", "telegram"] as const) {
    const raw = String(o[k] ?? "").trim();
    if (!raw) continue;
    const handle = raw.replace(/^@/, "");
    const url = k === "x" && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? `https://x.com/${handle}` : k === "telegram" && /^[A-Za-z0-9_]{4,32}$/.test(handle) ? `https://t.me/${handle}` : httpsUrl(raw);
    if (!url) throw new Error(`${k}: not a valid link`);
    out[k] = url;
  }
  return out;
}

const stable = (p: TokenProfile) => JSON.stringify({ image: p.image ?? "", description: p.description ?? "", website: p.website ?? "", x: p.x ?? "", telegram: p.telegram ?? "" });

/** SNIP-12 rev 1 typed data the creator signs for a profile. */
export function profileTypedData(token: string, p: TokenProfile, at: number) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      TokenProfile: [
        { name: "token", type: "ContractAddress" },
        { name: "digest", type: "felt" },
        { name: "at", type: "u128" },
      ],
    },
    primaryType: "TokenProfile",
    domain: { name: "STARKPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { token, digest: "0x" + sha256(stringToBytes(stable(p))).slice(2, 64), at: String(at) },
  } as const;
}

/** SNIP-12 typed data STARKPad's owner signs to mark a token KYC-verified (or to remove it). */
export function kycTypedData(token: string, verified: boolean, at: number) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      KycMark: [
        { name: "token", type: "ContractAddress" },
        { name: "verified", type: "bool" },
        { name: "at", type: "u128" },
      ],
    },
    primaryType: "KycMark",
    domain: { name: "STARKPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { token, verified, at: String(at) },
  } as const;
}
