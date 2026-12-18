// Pure verification of the conditional-order wallet-ownership capability — no "server-only", no I/O,
// so it can be unit-tested (scripts/condition-auth.test.mjs). lib/server/live/conditionAuth.ts is the
// server-only re-export the routes use. The capability is a base64 JSON {maker, exp, signature} where
// `signature` is an EIP-191 personal_sign of conditionAuthMessage(maker, exp). We recover the signer
// and require it to equal the maker the request acts on, and bound the expiry so a leaked signature
// cannot be reused forever. Fails closed on anything malformed.
import { recoverMessageAddress, type Hex } from "viem";
import { conditionAuthMessage, CONDITION_AUTH_MAX_TTL_MS } from "./conditionTypes";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const b64decode = (s: string): string => (typeof Buffer !== "undefined" ? Buffer.from(s, "base64").toString("utf8") : atob(s));

export async function verifyConditionAuth(header: string | null | undefined, maker: string, now = Date.now()): Promise<boolean> {
  if (!header || !ADDR.test(String(maker || ""))) return false;
  let parsed: { maker?: unknown; exp?: unknown; signature?: unknown };
  try {
    parsed = JSON.parse(b64decode(header));
  } catch {
    return false;
  }
  const m = typeof parsed.maker === "string" ? parsed.maker : "";
  const exp = Number(parsed.exp);
  const signature = typeof parsed.signature === "string" ? parsed.signature : "";
  if (!ADDR.test(m) || m.toLowerCase() !== maker.toLowerCase()) return false;
  if (!Number.isFinite(exp) || exp <= now || exp - now > CONDITION_AUTH_MAX_TTL_MS) return false;
  if (!/^0x[0-9a-fA-F]{130,}$/.test(signature)) return false;
  try {
    const who = await recoverMessageAddress({ message: conditionAuthMessage(m, exp), signature: signature as Hex });
    return who.toLowerCase() === maker.toLowerCase();
  } catch {
    return false;
  }
}
