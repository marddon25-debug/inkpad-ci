"use client";
import { getAddress } from "viem";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import type { ChainCount, ProfileIdentity, ProfileToken, PublicActivity, PublicPnl, PublicTradedToken } from "@/lib/server/profiles";

// Types only (erased at build) - the module itself is `server-only`.
export type { ChainCount, ProfileIdentity, ProfileToken, PublicActivity, PublicPnl, PublicTradedToken };

/**
 * Client side of wallet profiles. The wallet signs; the server verifies. Nothing here is
 * trusted, so a user can only ever change their OWN name, bio and PnL visibility.
 */

export const NAME_MAX = 24;
export const BIO_MAX = 160;

// Hand-copied mirrors of lib/server/profiles.ts. They cannot be imported (that module is
// `server-only` and pulls in the RPC clients), so they have to stay byte-identical by
// hand: one character of drift and every save comes back 403.
//
// The trailing .trim() is what makes this IDEMPOTENT, and it matters: the server cleans
// the body and then cleans again inside its message builder, so a name whose 24-char
// truncation lands on a space would otherwise differ between the bytes signed here and
// the bytes verified there.
const clean = (v: unknown, n: number) =>
  String(v ?? "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n)
    .trim();
export const cleanName = (v: unknown) => clean(v, NAME_MAX);
export const cleanBio = (v: unknown) => clean(v, BIO_MAX);

/** Must mirror lib/server/profiles.ts profileMessage EXACTLY. */
export function profileMessage(f: { address: string; name: string; bio: string; sharePnl: boolean; at: number }): string {
  return [
    "0xvault.fun profile",
    `address: ${getAddress(f.address)}`,
    `name: ${cleanName(f.name) || "-"}`,
    `bio: ${cleanBio(f.bio) || "-"}`,
    `pnl: ${f.sharePnl ? "public" : "private"}`,
    `at: ${f.at}`,
  ].join("\n");
}

export interface SavedPrefs {
  name: string;
  bio: string;
  sharePnl: boolean;
  updatedAt: number;
}

/**
 * Sign and store the wallet's full profile preferences.
 *
 * ALWAYS sends all three fields together: the edit form and the PnL toggle both call this,
 * and a partial write would let whichever saved last silently revert the other.
 */
export async function saveProfile(input: { address: string; chain: string; name: string; bio: string; sharePnl: boolean }): Promise<SavedPrefs> {
  const at = Date.now();
  const message = profileMessage({ ...input, at });
  const signature = await signMessage(wagmiConfig, { message });
  const r = await fetch(withBase("/api/profile"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      address: input.address,
      chain: input.chain,
      name: cleanName(input.name),
      bio: cleanBio(input.bio),
      sharePnl: input.sharePnl,
      at,
      signature,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `save failed (${r.status})`);
  return j.prefs as SavedPrefs;
}

/** Profile link for any address. Lowercase so one wallet has exactly one URL. */
export const profileHref = (address: string): string => `/u/${(address || "").toLowerCase()}`;
