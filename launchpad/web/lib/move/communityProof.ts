/** COMMUNITY PROOF FILES: the shape check, the on-chain root check and the per-holder answer the
 *  proof route (app/api/move/community-proof) serves. Pure (no Next, no network) so node tests and
 *  the ops script can import it. The file format is `CommunityProofFile` (lib/move/communityMerkle.ts).
 */
import { moveAddr, verifyCommunityProof, type CommunityProofEntry, type CommunityProofFile } from "./communityMerkle";

const U64_MAX = (1n << 64n) - 1n;
const HASH = /^0x[0-9a-f]{64}$/;
const MAX_HOLDERS = 200_000;
const MAX_PROOF = 64;

/** KV key a published file may live under (read before the static file). */
export const communityKvKey = (chain: string, market: string, epoch: number) => `community:v1:${chain}:${moveAddr(market)}:${epoch}`;
/** Path segments under public/: community/<chain>/<market>/<epoch>.json (market = 0x + 64 lowercase hex). */
export const communityFileSegments = (chain: string, market: string, epoch: number) => ["community", chain, moveAddr(market), `${epoch}.json`];

/** The query a request names, or the reason it is refused. `chainOk` says whether the key is a
 *  chain this app serves (the route checks CHAINS), so the key is safe to use in a path. */
export function parseCommunityQuery(q: { chain?: string | null; market?: string | null; epoch?: string | null; holder?: string | null }, chainOk: (key: string) => boolean):
  { ok: true; chain: string; market: string; epoch: number; holder: string | null } | { ok: false; error: string } {
  const chain = String(q.chain ?? "");
  if (!/^[a-z0-9-]{1,40}$/.test(chain) || !chainOk(chain)) return { ok: false, error: "not a Move launchpad with community rewards" };
  const m = String(q.market ?? "");
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(m)) return { ok: false, error: "bad market" };
  const e = String(q.epoch ?? "");
  if (!/^[1-9]\d{0,8}$/.test(e)) return { ok: false, error: "bad epoch" };
  const h = q.holder == null || q.holder === "" ? null : String(q.holder);
  if (h !== null && !/^0x[0-9a-fA-F]{1,64}$/.test(h)) return { ok: false, error: "bad holder" };
  return { ok: true, chain, market: moveAddr(m), epoch: Number(e), holder: h === null ? null : moveAddr(h) };
}

const u64Text = (v: unknown): bigint | null => (typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= U64_MAX ? BigInt(v) : null);
const addr = (v: unknown): string | null => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? moveAddr(v) : null);

/** Validates a proof file for exactly (chain, market, epoch): every field, unique holders, weights
 *  summing to `totalWeight`, and (with `verify`, the default) every proof folding to `root`.
 *  Returns the file normalised (addresses 0x + 64 lowercase hex, hashes lowercase). */
export function parseCommunityProofFile(raw: unknown, expect: { chain: string; market: string; epoch: number }, opts: { verify?: boolean } = {}):
  { ok: true; file: CommunityProofFile } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("not a JSON object");
  const r = raw as Record<string, unknown>;
  if (r.chain !== expect.chain) return bad("chain does not match");
  if (addr(r.market) !== moveAddr(expect.market)) return bad("market does not match");
  if (r.epoch !== expect.epoch) return bad("epoch does not match");
  const root = typeof r.root === "string" ? r.root.toLowerCase() : "";
  if (!HASH.test(root)) return bad("bad root");
  const totalWeight = u64Text(r.totalWeight);
  if (totalWeight === null || totalWeight <= 0n) return bad("bad totalWeight");
  if (typeof r.snapshotRef !== "string" || new TextEncoder().encode(r.snapshotRef).length > 256) return bad("bad snapshotRef");
  if (typeof r.takenAt !== "string") return bad("bad takenAt");
  if (!Array.isArray(r.excluded) || r.excluded.some((x) => addr(x) === null)) return bad("bad excluded list");
  if (!Array.isArray(r.holders) || r.holders.length === 0 || r.holders.length > MAX_HOLDERS) return bad("bad holders list");
  const seen = new Set<string>();
  const holders: CommunityProofEntry[] = [];
  let sum = 0n;
  for (const h of r.holders as unknown[]) {
    if (!h || typeof h !== "object") return bad("bad holder entry");
    const e = h as Record<string, unknown>;
    const holder = addr(e.holder);
    const weight = u64Text(e.weight);
    if (!holder || weight === null || weight <= 0n) return bad("bad holder entry");
    if (seen.has(holder)) return bad(`duplicate holder ${holder}`);
    seen.add(holder);
    if (!Array.isArray(e.proof) || e.proof.length > MAX_PROOF || e.proof.some((p) => typeof p !== "string" || !HASH.test(p.toLowerCase()))) return bad("bad proof");
    const proof = (e.proof as string[]).map((p) => p.toLowerCase());
    if (opts.verify !== false && !verifyCommunityProof(root, holder, weight, proof)) return bad(`proof of ${holder} does not lead to the root`);
    sum += weight;
    holders.push({ holder, weight: weight.toString(), proof });
  }
  if (sum !== totalWeight) return bad("weights do not add up to totalWeight");
  return {
    ok: true,
    file: {
      chain: expect.chain, market: moveAddr(expect.market), epoch: expect.epoch, root, totalWeight: totalWeight.toString(),
      snapshotRef: r.snapshotRef, takenAt: r.takenAt, excluded: (r.excluded as string[]).map((x) => moveAddr(x)), holders,
    },
  };
}

/** Refusal text when the file is not the snapshot the chain committed for that epoch, else null. */
export function proofFileMatchesChain(file: Pick<CommunityProofFile, "root" | "totalWeight">, onchain: { root: string; totalWeight: bigint }): string | null {
  if (file.root.toLowerCase() !== onchain.root.toLowerCase()) return "the file's root is not the root on chain for this epoch";
  if (BigInt(file.totalWeight) !== onchain.totalWeight) return "the file's total weight is not the one on chain for this epoch";
  return null;
}

/** The route's body: the whole file, or with `holder` only that holder's entry (null when absent). */
export function communityProofBody(file: CommunityProofFile, holder: string | null) {
  if (holder === null) return file;
  const want = moveAddr(holder);
  const { holders: _all, ...head } = file;
  void _all;
  return { ...head, holderCount: file.holders.length, entry: file.holders.find((h) => h.holder === want) ?? null };
}
