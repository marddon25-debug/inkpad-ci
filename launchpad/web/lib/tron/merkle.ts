// Community-rewards snapshots: OpenZeppelin StandardMerkleTree over (address holder, uint256
// weight), exactly as CommunityVault.claim checks it:
//   leaf = keccak256(bytes.concat(keccak256(abi.encode(holder, weight))))
//   parent = keccak256(sorted(a, b))            (MerkleProof's commutative pair hash)
// plus the static proof files the ops script (contracts/tron/script/community-snapshot.mjs)
// writes to public/tron-community/<network>/<token>/<epoch>.json, parsed and checked here.
import { concat, encodeAbiParameters, keccak256, type Hex } from "viem";
import { isTronAddress, tronToEvm } from "./address";
import { withBase } from "../basePath";

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

/** The leaf for `holder` (T-address or 0x hex) with `weight`. */
export function leafHash(holder: string, weight: bigint): Hex {
  const h = (holder.startsWith("0x") ? holder.toLowerCase() : tronToEvm(holder)) as Hex;
  return keccak256(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [h, weight])));
}

/** MerkleProof's commutative pair hash: the smaller word first. */
export function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

export function processProof(proof: readonly Hex[], leaf: Hex): Hex {
  return proof.reduce<Hex>((acc, p) => hashPair(acc, p), leaf);
}

export function verifyProof(proof: readonly Hex[], root: Hex, leaf: Hex): boolean {
  return processProof(proof, leaf).toLowerCase() === root.toLowerCase();
}

export interface MerkleTree {
  root: Hex;
  /** Proof per holder, keyed by the holder as given (T-address or lower-case 0x hex). */
  proofs: Map<string, Hex[]>;
}

/** Port of contracts/tron/script/lib/merkle.mjs (the builder that writes the snapshot files):
 *  leaves sorted by hash, adjacent pairs hashed level by level, an odd node promoted unchanged.
 *  Only proofs matter on chain (MerkleProof is layout-agnostic); this exists for parity tests. */
export function buildTree(entries: readonly { holder: string; weight: bigint }[]): MerkleTree {
  if (entries.length === 0) throw new Error("An empty snapshot has no tree.");
  const key = (h: string) => (h.startsWith("0x") ? h.toLowerCase() : h);
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(key(e.holder))) throw new Error(`Duplicate holder ${e.holder}.`);
    if (e.weight <= 0n) throw new Error(`Non-positive weight for ${e.holder}.`);
    seen.add(key(e.holder));
  }
  let level = entries
    .map((e) => ({ hash: leafHash(e.holder, e.weight), members: [key(e.holder)] }))
    .sort((a, b) => (BigInt(a.hash) < BigInt(b.hash) ? -1 : 1));
  const proofs = new Map<string, Hex[]>(level.map((n) => [n.members[0], [] as Hex[]]));
  while (level.length > 1) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i];
      const b = level[i + 1];
      if (!b) { next.push(a); continue; }
      for (const m of a.members) proofs.get(m)!.push(b.hash);
      for (const m of b.members) proofs.get(m)!.push(a.hash);
      next.push({ hash: hashPair(a.hash, b.hash), members: a.members.concat(b.members) });
    }
    level = next;
  }
  return { root: level[0].hash, proofs };
}

// ── Proof files ─────────────────────────────────────────────────────────────────────────────

export interface ProofFile {
  network: string;
  token: string;
  vault: string;
  epoch: number;
  root: Hex;
  totalWeight: bigint;
  snapshotRef: Hex;
  block: number;
  holders: Map<string, { weight: bigint; proof: Hex[] }>;
}

/** Validate a proof file's shape and that it is the snapshot we expect (network, token, epoch
 *  and the root the vault holds on chain). Throws a sentence on anything off. */
export function parseProofFile(json: unknown, expect: { network: string; token: string; epoch: number; root?: string; vault?: string }): ProofFile {
  const bad = (why: string): never => { throw new Error(`The snapshot file is not valid (${why}).`); };
  if (!json || typeof json !== "object") bad("not an object");
  const j = json as Record<string, unknown>;
  if (j.network !== expect.network) bad("other network");
  if (j.token !== expect.token) bad("other token");
  if (Number(j.epoch) !== expect.epoch || !Number.isInteger(Number(j.epoch))) bad("other epoch");
  if (typeof j.root !== "string" || !HEX32.test(j.root)) bad("root");
  if (expect.root && (j.root as string).toLowerCase() !== expect.root.toLowerCase()) bad("its root is not the one on chain");
  // `vault` is null in an epoch-0 file: it is written BEFORE setCommunity creates the vault. The
  // root (checked against the chain by the caller), token, network and epoch bind the file anyway.
  if (j.vault !== null && j.vault !== undefined) {
    if (typeof j.vault !== "string" || !isTronAddress(j.vault)) bad("vault");
    if (expect.vault && j.vault !== expect.vault) bad("other vault");
  }
  if (typeof j.snapshotRef !== "string" || !HEX32.test(j.snapshotRef)) bad("snapshotRef");
  if (typeof j.totalWeight !== "string" || !/^\d{1,78}$/.test(j.totalWeight)) bad("totalWeight");
  if (!j.holders || typeof j.holders !== "object" || Array.isArray(j.holders)) bad("holders");
  const holders = new Map<string, { weight: bigint; proof: Hex[] }>();
  for (const [addr, v] of Object.entries(j.holders as Record<string, unknown>)) {
    if (!isTronAddress(addr)) bad(`holder ${String(addr).slice(0, 40)}`);
    const e = v as { weight?: unknown; proof?: unknown };
    if (typeof e?.weight !== "string" || !/^\d{1,78}$/.test(e.weight)) bad(`weight of ${addr}`);
    if (!Array.isArray(e.proof) || e.proof.length > 64 || !e.proof.every((p) => typeof p === "string" && HEX32.test(p))) bad(`proof of ${addr}`);
    holders.set(addr, { weight: BigInt(e.weight as string), proof: e.proof as Hex[] });
  }
  return {
    network: j.network as string, token: j.token as string, vault: (j.vault ?? expect.vault ?? "") as string, epoch: Number(j.epoch), root: j.root as Hex,
    totalWeight: BigInt(j.totalWeight as string), snapshotRef: j.snapshotRef as Hex, block: Number(j.block ?? 0), holders,
  };
}

/** One holder's entry, VERIFIED against the file's root (which parseProofFile tied to the chain's). */
export function entryFor(file: ProofFile, holder: string): { weight: bigint; proof: Hex[] } | null {
  const e = file.holders.get(holder);
  if (!e) return null;
  if (!verifyProof(e.proof, file.root, leafHash(holder, e.weight))) throw new Error("The snapshot's proof for this wallet does not verify against its root.");
  return e;
}

/** Static path of a proof file (served by Next from public/, under the app's basePath). */
export const proofFilePath = (network: string, token: string, epoch: number) => withBase(`/tron-community/${network}/${token}/${epoch}.json`);

/** Fetch + parse; null when the file does not exist (no snapshot published for that epoch). */
export async function fetchProofFile(network: string, token: string, epoch: number, root: string, vault: string, f: typeof fetch = fetch): Promise<ProofFile | null> {
  if (!isTronAddress(token) || !/^(nile|mainnet)$/.test(network) || !Number.isInteger(epoch) || epoch < 0) throw new Error("Bad snapshot lookup.");
  const r = await f(proofFilePath(network, token, epoch), { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`The snapshot file could not be read (HTTP ${r.status}).`);
  return parseProofFile(await r.json(), { network, token, epoch, root, vault });
}
