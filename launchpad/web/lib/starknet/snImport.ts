/**
 * Desk wallet import: existing Starknet accounts (OpenZeppelin, Argent / Ready, Braavos) brought into the desk by
 * private key. Keys never leave the browser: the chain is asked only about ADDRESSES (class hash, public key /
 * owner / guardian reads), and the stored copy is AES-256-GCM under a key derived from the desk seed (the owner's
 * wallet signature), so localStorage alone opens nothing.
 */
import { ec, hash } from "starknet";
/** = walletGen SN_OZ_ACCOUNT_CLASS (the desk's generated wallets); repeated so this module imports nothing local. */
const SN_OZ_ACCOUNT_CLASS = "0x0540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688";

/** Argent X / Ready account v0.4 (Starknet signer, no guardian): address = f(pub, class, [0, pub, 1], salt pub). */
export const SN_ARGENT_ACCOUNT_CLASS = "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f";
/** Braavos account classes (the address comes from a base class plus signed deploy data: it can't be derived
 *  from the key alone, so a Braavos import needs its address). */
const BRAAVOS_CLASSES = new Set([
  "0x00816dd0297efc55dc1e7559020a3a825e81ef734b558f03c83325d4da7e6253",
  "0x013bfe114fb1cf405bfc3a7f8dbe2d91db146c17521d40dcf57e16d6b59fa8e6",
  "0x03131fa018d520a037686ce3efddeab8f28895662f019ca3ca18a626650f7d1e",
].map((h) => felt(h)));

export type ImportKind = "oz" | "argent" | "braavos" | "unknown";
export interface ImportRow { secret: string; address?: string; line: number }
export interface ImportedWallet {
  address: string; secret: string; kind: ImportKind;
  /** on chain now (an undeployed OZ account is deployed by the desk on its first action, like generated ones) */
  deployed: boolean;
  /** the account's own public key / owner read back equal to this key's */
  verified: boolean;
  /** usable for fund / buy / sell / transfer / collect from the desk */
  usable: boolean;
  note?: string;
}
/** Reads about an ADDRESS only (never a key): the desk passes the site's Starknet RPC; tests pass a fake. */
export interface ChainProbe {
  classHashAt(address: string): Promise<string | null>;
  call(address: string, entrypoint: string, calldata?: string[]): Promise<string[] | null>;
}

export function felt(x: string | bigint): string { return "0x" + BigInt(x).toString(16).padStart(64, "0"); }
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
const N = ec.starkCurve.CURVE.n;
const validKey = (k: string) => HEX.test(k) && BigInt(k) > 0n && BigInt(k) < N;

export const ozAddress = (pub: string) => felt(hash.calculateContractAddressFromHash(pub, SN_OZ_ACCOUNT_CLASS, [pub], 0));
export const argentAddress = (pub: string) => felt(hash.calculateContractAddressFromHash(pub, SN_ARGENT_ACCOUNT_CLASS, ["0", pub, "1"], 0));

/** Pasted text or a CSV → rows. A line holds a key, or an address and a key ("address,key", the desk CSV's order;
 *  a header naming the columns wins: address / private_key / key / secret). Comments (#) and blanks are skipped. */
export function parseImport(text: string): { rows: ImportRow[]; errors: string[] } {
  const rows: ImportRow[] = [], errors: string[] = [];
  let col: { a: number; k: number } | null = null;
  const seen = new Set<string>();
  String(text).split(/\r?\n/).forEach((raw, i) => {
    const cells = raw.replace(/#.*/, "").trim().split(/[\s,;\t]+/).filter(Boolean);
    if (!cells.length) return;
    if (!cells.some((c) => HEX.test(c))) {
      const low = cells.map((c) => c.toLowerCase().replace(/["']/g, ""));
      const k = low.findIndex((c) => /^(private_?key|privkey|key|secret)$/.test(c));
      if (k >= 0) col = { a: low.findIndex((c) => /^(address|account|wallet)$/.test(c)), k };
      return;
    }
    let secret: string | undefined, address: string | undefined;
    if (col) { secret = cells[col.k]; address = col.a >= 0 ? cells[col.a] : undefined; }
    else {
      const hex = cells.filter((c) => HEX.test(c));
      secret = hex[hex.length - 1];
      address = hex.length > 1 ? hex[hex.length - 2] : undefined;
    }
    if (!secret || !validKey(secret)) return void errors.push(`Line ${i + 1}: no valid private key.`);
    if (address !== undefined && !HEX.test(address)) return void errors.push(`Line ${i + 1}: the address isn't a Starknet address.`);
    const k = felt(secret);
    if (seen.has(k + (address ? felt(address) : ""))) return;
    seen.add(k + (address ? felt(address) : ""));
    rows.push({ secret: k, address: address ? felt(address) : undefined, line: i + 1 });
  });
  return { rows, errors };
}

const firstOk = async (p: ChainProbe, addr: string, eps: string[]) => {
  for (const ep of eps) { const r = await p.call(addr, ep).catch(() => null); if (r && r.length) return { ep, r }; }
  return null;
};

/** One row → the account it controls, read from chain by address. With no address given, the key's OZ and Argent
 *  addresses are tried (whichever is deployed; neither: the OZ one, which the desk can deploy). */
export async function resolveRow(row: ImportRow, p: ChainProbe): Promise<ImportedWallet> {
  const pub = felt(ec.starkCurve.getStarkKey(row.secret));
  const oz = ozAddress(pub), ar = argentAddress(pub);
  const candidates = row.address ? [row.address] : [oz, ar];
  for (const address of candidates) {
    const cls = await p.classHashAt(address).catch(() => null);
    if (!cls) continue;
    const owner = await firstOk(p, address, ["get_owner"]);
    const pk = owner ?? (await firstOk(p, address, ["get_public_key", "getPublicKey", "get_signers"]));
    const verified = !!pk?.r.some((x) => { try { return BigInt(x) === BigInt(pub); } catch { return false; } });
    const kind: ImportKind = owner ? "argent" : BRAAVOS_CLASSES.has(felt(cls)) ? "braavos" : pk ? "oz" : "unknown";
    if (kind === "argent") {
      const g = await p.call(address, "get_guardian").catch(() => null);
      if (g?.[0] && BigInt(g[0]) !== 0n) return { address, secret: row.secret, kind, deployed: true, verified, usable: false, note: "has a guardian: it can't sign alone, turn the guardian off in the wallet first" };
    }
    if (!verified) return { address, secret: row.secret, kind, deployed: true, verified, usable: false, note: "this key doesn't control that account" };
    return { address, secret: row.secret, kind, deployed: true, verified, usable: true };
  }
  const address = row.address ?? oz;
  if (address === oz) return { address, secret: row.secret, kind: "oz", deployed: false, verified: true, usable: true, note: "not deployed yet: the desk deploys it on its first action" };
  if (address === ar) return { address, secret: row.secret, kind: "argent", deployed: false, verified: true, usable: false, note: "not deployed yet: open it once in Argent / Ready to deploy it" };
  return { address, secret: row.secret, kind: "unknown", deployed: false, verified: false, usable: false, note: "not deployed, or not this key's account: deploy it from its wallet first (Braavos: paste the address too)" };
}

export async function resolveImport(rows: readonly ImportRow[], p: ChainProbe, conc = 4): Promise<ImportedWallet[]> {
  const out = new Array<ImportedWallet>(rows.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(conc, rows.length) }, async () => { while (next < rows.length) { const i = next++; out[i] = await resolveRow(rows[i], p); } }));
  return out;
}

/** Imported first-come wins per address; a re-import refreshes the row. */
export function mergeImported(cur: readonly ImportedWallet[], add: readonly ImportedWallet[]): ImportedWallet[] {
  const m = new Map(cur.map((w) => [felt(w.address), w]));
  for (const w of add) m.set(felt(w.address), w);
  return [...m.values()];
}

// ── browser storage: AES-256-GCM, key = SHA-256(tag ‖ desk seed) ───────────────────────────────────────────────
const TAG = "unipad-sn-desk-import-v1";
export const importStoreKey = (owner: string) => `unipad.sn-desk-import.v1:${felt(owner)}`;
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function seedKey(seed: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${TAG}|${seed.toLowerCase()}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export interface ImportBlob { v: 1; iv: string; ct: string }
export async function sealImported(list: readonly ImportedWallet[], seed: string): Promise<ImportBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await seedKey(seed), new TextEncoder().encode(JSON.stringify(list))));
  return { v: 1, iv: b64(iv), ct: b64(ct) };
}
export async function openImported(blob: ImportBlob | null | undefined, seed: string): Promise<ImportedWallet[]> {
  if (!blob || blob.v !== 1) return [];
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(blob.iv) as BufferSource }, await seedKey(seed), unb64(blob.ct) as BufferSource);
    const l = JSON.parse(new TextDecoder().decode(plain)) as ImportedWallet[];
    return Array.isArray(l) ? l.filter((w) => w && HEX.test(w.address) && validKey(w.secret)) : [];
  } catch { return []; }
}

export const KIND_LABEL: Record<ImportKind, string> = { oz: "OpenZeppelin", argent: "Argent / Ready", braavos: "Braavos", unknown: "Account" };
