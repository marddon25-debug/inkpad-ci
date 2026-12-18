import "server-only";
// Logo, description and links for a STARKPad CURVE launch (the direct launches keep theirs on their launch record,
// lib/server/starknet/launches.ts setProfile). Same signed message (lib/starknet/profile.ts profileTypedData), checked
// against the curve's creator as the pad records it, by that account's own is_valid_signature. The logo is stored
// apart and served as an image, so the page's data stays small.
import { cleanProfile, profileTypedData, PROFILE_CLOCK_SKEW, type TokenProfile } from "@/lib/starknet/profile";
import { snAddress } from "@/lib/starknet/encode";
import { kvMutate, kvRead, kvSave } from "../kv";
import { verifyStarknetTyped } from "../communityVerify";
import { assertLogoLink, imageKind } from "./launches";
import { readCurve } from "./curve";

export type CurveProfile = TokenProfile & { updatedAt: number };
const recKey = (t: string) => `starknet:curve-profile:v1:${t}`;
const imgKey = (t: string) => `starknet:curve-profile-img:v1:${t}`;
const IMG_MARK = "kv";
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** The profile as the page shows it: a stored logo becomes its image URL (versioned by the save time). */
export async function getCurveProfile(tokenIn: string, imageUrl: (token: string, v: number) => string): Promise<CurveProfile | null> {
  const t = snAddress(tokenIn);
  if (!t) return null;
  const p = (await kvRead<CurveProfile | null>(recKey(t), null)).v;
  if (!p) return null;
  return p.image === IMG_MARK ? { ...p, image: imageUrl(t, p.updatedAt) } : p;
}

export async function getCurveProfileImage(tokenIn: string): Promise<{ type: string; bytes: Buffer } | null> {
  const t = snAddress(tokenIn);
  if (!t) return null;
  const data = (await kvRead<string | null>(imgKey(t), null)).v;
  const m = /^data:(image\/(?:webp|png|jpeg));base64,(.+)$/.exec(data ?? "");
  if (!m) return null;
  const bytes = Buffer.from(m[2], "base64");
  return imageKind(bytes) === m[1] ? { type: m[1], bytes } : null;
}

/** Saves a profile the curve's creator signed; refuses anyone else, a stale clock, or an older profile. */
export async function setCurveProfile(r: { token: unknown; profile: unknown; at: unknown; signature: unknown }): Promise<{ ok: true; updatedAt: number }> {
  const token = snAddress(r.token);
  if (!token) throw bad("bad token");
  const c = await readCurve(token);
  if (!c) throw bad("not a STARKPad bonding-curve token", 404);
  let profile: TokenProfile;
  try { profile = cleanProfile(r.profile); } catch (e) { throw bad((e as Error).message); }
  const dm = /^data:(image\/(?:webp|png|jpeg));base64,(.+)$/.exec(profile.image ?? "");
  if (dm && imageKind(Buffer.from(dm[2], "base64")) !== dm[1]) throw bad("logo: not a valid PNG, JPEG or WebP image");
  // A logo LINK: only a host the same-origin logo proxy serves, as for direct launches (setProfile, audit L4; launch-flow
  // audit #4): a visitor's browser never calls the creator's own host. Anything else: upload the image instead.
  if (profile.image && !dm) { try { assertLogoLink(profile.image); } catch (e) { throw bad((e as Error).message); } }
  const at = Number(r.at);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > PROFILE_CLOCK_SKEW) throw bad("your clock is out of sync - try again");
  const ok = await verifyStarknetTyped(c.launch.creator, profileTypedData(token, profile, at), r.signature);
  if (ok === "unreachable") throw bad("couldn't reach Starknet to check your signature - try again", 503);
  if (!ok) throw bad("only the creator's wallet can set this token's profile", 403);
  const dataImg = profile.image?.startsWith("data:") ? profile.image : null;
  const saved = await kvMutate<CurveProfile | null, boolean>(recKey(token), () => null, (cur) => {
    if (cur && at <= cur.updatedAt) return { result: at === cur.updatedAt }; // a retry of the same save is a success
    return { next: { ...profile, image: dataImg ? IMG_MARK : profile.image, updatedAt: at }, result: true };
  });
  if (!saved) throw bad("that profile is older than the current one");
  if (dataImg) await kvSave(imgKey(token), dataImg);
  return { ok: true, updatedAt: at };
}
