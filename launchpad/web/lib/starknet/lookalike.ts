// The "Look-alike" rule for a Starknet token row or page (launch-flow audit 2026-12-07 #1): its ticker or name reads
// like $STARKPAD / a core token (boardRowLookalike) and it is not that token. The real tokens (the core tokens, the
// launch quotes, $STARKPAD) never carry it. Pure: components/starknet/LookalikePill.tsx renders it; tests load it.
import { boardRowLookalike, OFFICIAL_FAMILY } from "./tokenSearch";
import { CORE_TOKENS, LAUNCH_QUOTES } from "./constants";
import { STARKPAD_TOKEN } from "./featuredScrub";

function norm(a: string): string {
  try { return BigInt(a).toString(16); } catch { return ""; }
}
// (+ the official STARKPerps: tokenSearch.ts OFFICIAL_FAMILY)
const REAL = new Set([...CORE_TOKENS, ...LAUNCH_QUOTES].map((t) => t.address).concat(STARKPAD_TOKEN, ...Object.values(OFFICIAL_FAMILY)).map(norm));

/** The protected ticker `r` imitates, or "" (official / featured rows and the real tokens: never). */
export function lookalikeOf(r: { token?: string; symbol: string; name?: string; official?: boolean; source?: string }): string {
  if (r.token && REAL.has(norm(r.token))) return "";
  return boardRowLookalike(r);
}

/** A saved CURVE logo as an <img> src (launch-flow audit #4): the stored upload (data / same-origin path) as is, a
 *  link only from a host the same-origin logo proxy serves (through it); any other link (saved before the host rule)
 *  is not loaded at all, so a visitor's browser never calls the creator's own host. */
export function curveLogoSrc(image: string, logoSrc: (u: string) => string, proxyable: (u: string) => boolean): string {
  const s = String(image ?? "").trim();
  if (s.startsWith("data:image/") || (s.startsWith("/") && !s.startsWith("//"))) return logoSrc(s);
  return proxyable(s) ? logoSrc(s) : "";
}
