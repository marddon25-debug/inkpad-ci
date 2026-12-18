"use client";
// Token metadata for Solana launches. The mint stores one `uri` (<= 200 bytes, https/ipfs/ar);
// wallets and explorers read it as a JSON document { name, symbol, description, image }. The
// creator either lets the site host that JSON (/api/token-meta, next to the existing image
// upload /api/token-image) or pastes a link they host themselves.
import { withBase } from "@/lib/basePath";

export interface SolTokenMeta { name: string; symbol: string; description: string; image: string }

/** Host the metadata JSON; returns the URL to store as the mint's `uri`. */
export async function uploadSolTokenMeta(meta: SolTokenMeta): Promise<string> {
  const r = await fetch(withBase("/api/token-meta"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(meta) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || typeof j?.url !== "string") throw new Error(j?.error || "The metadata could not be saved.");
  return j.url as string;
}

export const gatewayUrl = (u: string) => u.replace(/^ipfs:\/\//i, "https://ipfs.io/ipfs/").replace(/^ar:\/\//i, "https://arweave.net/");

/** What a mint's `uri` points at: a metadata JSON (image + description) or the picture itself.
 *  Best effort with a short timeout; an unreadable link shows no image rather than failing. */
export async function resolveSolTokenUri(uri: string): Promise<{ image: string; description: string }> {
  if (!uri) return { image: "", description: "" };
  const url = gatewayUrl(uri);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    const type = r.headers.get("content-type") ?? "";
    if (r.ok && /json/i.test(type)) {
      const j = await r.json() as { image?: unknown; description?: unknown };
      const image = typeof j.image === "string" && /^(https|ipfs|ar):\/\//i.test(j.image) ? gatewayUrl(j.image) : "";
      return { image, description: typeof j.description === "string" ? j.description.slice(0, 1000) : "" };
    }
    if (r.ok && /^image\//i.test(type)) return { image: url, description: "" };
  } catch { /* CORS, timeout, offline: fall through */ } finally {
    clearTimeout(t);
  }
  // Unknown content type (or unreadable cross-origin): an image-looking link is still shown.
  return { image: /\.(png|jpe?g|gif|webp)(\?|$)/i.test(url) || /\/api\/token-image\//.test(url) ? url : "", description: "" };
}
