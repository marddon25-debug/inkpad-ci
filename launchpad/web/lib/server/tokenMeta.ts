import "server-only";
import { createHash } from "node:crypto";
import { kvLoad, kvSave } from "./kv";

/** TOKEN METADATA JSON FOR THE SOLANA LAUNCHPAD.
 *
 * A Solana launch stores one `uri` in its Token-2022 mint (at most 200 bytes, https/ipfs/ar).
 * Wallets and explorers (Phantom, Solflare, Solscan) read that link as a metadata JSON document
 * with `image` and `description`, not as a picture. This hosts that small document:
 *   • exactly four string fields - name, symbol, description, image - checked against the
 *     program's own name/symbol rules, and the image must be an https/ipfs/ar link;
 *   • stored under the SHA-256 of its canonical JSON, so an id names one document forever;
 *   • served as application/json with nosniff and a CSP that allows nothing.
 */
export const TOKEN_META_MAX_DESCRIPTION = 1000;

export interface TokenMeta { name: string; symbol: string; description: string; image: string }

const urlOk = (s: string) =>
  s.length > 0 && s.length <= 512 && /^[\x21-\x7e]+$/.test(s) && !/[@\\"'<>^`{|}]/.test(s)
  && ["https://", "ipfs://", "ar://"].some((p) => s.length > p.length && s.startsWith(p));

/** Validate an uploaded metadata object. Throws a message fit for the creator. */
export function parseTokenMeta(body: unknown): { meta: TokenMeta; json: string; id: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
  const name = str("name");
  const symbol = str("symbol");
  const description = str("description").replace(/\r\n/g, "\n").trim();
  const image = str("image").trim();
  if (!name || name.length > 32 || !/^[\x20-\x7e]+$/.test(name) || name !== name.trim() || name.includes("  ")) throw new Error("The name must be 1 to 32 plain characters.");
  if (!/^[A-Za-z0-9]{1,10}$/.test(symbol)) throw new Error("The ticker must be 1 to 10 letters or digits.");
  if (description.length > TOKEN_META_MAX_DESCRIPTION) throw new Error(`The description is at most ${TOKEN_META_MAX_DESCRIPTION} characters.`);
  if (!urlOk(image)) throw new Error("The image must be an https://, ipfs:// or ar:// link.");
  const meta = { name, symbol, description, image };
  const json = JSON.stringify(meta);
  return { meta, json, id: createHash("sha256").update(json).digest("hex") };
}

const key = (id: string) => `tmeta:v1:${id}`;

export async function saveTokenMeta(json: string, id: string): Promise<void> {
  await kvSave(key(id), { json });
}

// Content-addressed (the id is the sha256 of the JSON): a verified document never changes, so keep it in memory.
const metaMemo = new Map<string, string>();
export async function loadTokenMeta(id: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const hit = metaMemo.get(id);
  if (hit !== undefined) return hit;
  const got = await readTokenMeta(id);
  if (got !== null) { metaMemo.set(id, got); if (metaMemo.size > 20_000) metaMemo.delete(metaMemo.keys().next().value!); }
  return got;
}
async function readTokenMeta(id: string): Promise<string | null> {
  const rec = await kvLoad<{ json?: string } | null>(key(id), null);
  if (typeof rec?.json !== "string") return null;
  // What is served must be the document the id names, and still a valid one.
  if (createHash("sha256").update(rec.json).digest("hex") !== id) return null;
  try { parseTokenMeta(JSON.parse(rec.json)); } catch { return null; }
  return rec.json;
}
