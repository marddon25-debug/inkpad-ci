// THE EPOCH MATH for the UniPad DAO's EpochDistributor - pure, deterministic, no network.
//
// Anyone can re-run this from public logs and get the same root, which is what lets the
// guardian (or any holder) check a posted epoch inside its 24-hour challenge window before it
// becomes claimable. Everything is integer (bigint) arithmetic; nothing here rounds UP, so the
// sum of an epoch's leaves can never exceed the money the contract drew for it.
//
// Weighting is by TOKEN-BLOCKS (balance x blocks held inside the epoch), not seconds: it needs
// no block timestamps (one RPC call per block otherwise), it is exact, and Arc's block cadence
// is regular enough that the two differ by noise.
import { encodeAbiParameters, keccak256, concatHex, type Hex, type Address, getAddress } from "viem";

export type Transfer = { from: Address; to: Address; value: bigint; block: bigint; logIndex: number };

const ZERO = "0x0000000000000000000000000000000000000000";

/** Holder weight = sum over the window of (balance x blocks held). Excluded addresses (pool,
 *  pad, locker, router, FeeRouter, burn...) neither earn nor dilute. `transfers` must cover the
 *  token's whole history up to `end` so balances at `start` are right. */
export function tokenBlockWeights(
  transfers: Transfer[],
  start: bigint,
  end: bigint,
  excluded: Set<string>,
): Map<string, bigint> {
  if (end <= start) throw new Error("empty window");
  const sorted = [...transfers].sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
  const bal = new Map<string, bigint>();
  const since = new Map<string, bigint>(); // block from which the current balance has been held
  const weight = new Map<string, bigint>();
  const isEx = (a: string) => a === ZERO || excluded.has(a.toLowerCase());

  const accrue = (who: string, upTo: bigint) => {
    const b = bal.get(who) ?? 0n;
    const from = since.get(who) ?? start;
    const lo = from > start ? from : start;
    const hi = upTo < end ? upTo : end;
    if (b > 0n && hi > lo) weight.set(who, (weight.get(who) ?? 0n) + b * (hi - lo));
    since.set(who, upTo);
  };

  for (const t of sorted) {
    if (t.block > end) break;
    // a transfer in block N changes the balance FROM block N on
    for (const [who, delta] of [
      [t.from.toLowerCase(), -t.value],
      [t.to.toLowerCase(), t.value],
    ] as const) {
      if (isEx(who)) continue;
      accrue(who, t.block);
      const nb = (bal.get(who) ?? 0n) + delta;
      if (nb < 0n) throw new Error(`negative balance for ${who} at block ${t.block} - incomplete history?`);
      bal.set(who, nb);
    }
  }
  for (const who of bal.keys()) accrue(who, end);
  for (const [k, v] of weight) if (v === 0n) weight.delete(k);
  return weight;
}

/** Floor pro-rata split of `total` by `weights`. Never over-allocates; the dust stays in the
 *  epoch and is recycled to the FeeRouter at expiry. */
export function allocate(total: bigint, weights: Map<string, bigint>): Map<string, bigint> {
  let sum = 0n;
  for (const w of weights.values()) sum += w;
  const out = new Map<string, bigint>();
  if (sum === 0n || total === 0n) return out;
  for (const [k, w] of weights) {
    const amt = (total * w) / sum;
    if (amt > 0n) out.set(k, amt);
  }
  return out;
}

export function addInto(target: Map<string, bigint>, src: Map<string, bigint>) {
  for (const [k, v] of src) target.set(k, (target.get(k) ?? 0n) + v);
}

// ── Merkle (OpenZeppelin StandardMerkleTree-compatible: double-hashed leaves, sorted pairs) ──

export function leafHash(account: Address, amount: bigint): Hex {
  return keccak256(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account, amount])));
}

function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concatHex([a, b])) : keccak256(concatHex([b, a]));
}

export type EpochTree = { root: Hex; total: bigint; claims: Record<string, { amount: string; proof: Hex[] }> };

export function buildTree(amounts: Map<string, bigint>): EpochTree {
  const entries = [...amounts.entries()]
    .filter(([, v]) => v > 0n)
    .map(([a, v]) => ({ account: getAddress(a), amount: v, leaf: leafHash(getAddress(a), v) }))
    .sort((x, y) => (BigInt(x.leaf) < BigInt(y.leaf) ? -1 : 1));
  if (entries.length === 0) throw new Error("no claims");
  const layers: Hex[][] = [entries.map((e) => e.leaf)];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
    layers.push(next);
  }
  const claims: EpochTree["claims"] = {};
  let total = 0n;
  entries.forEach((e, idx) => {
    const proof: Hex[] = [];
    let i = idx;
    for (let l = 0; l < layers.length - 1; l++) {
      const sib = i ^ 1;
      if (sib < layers[l].length) proof.push(layers[l][sib]);
      i = Math.floor(i / 2);
    }
    claims[e.account] = { amount: e.amount.toString(), proof };
    total += e.amount;
  });
  return { root: layers[layers.length - 1][0], total, claims };
}

export function verifyProof(root: Hex, account: Address, amount: bigint, proof: Hex[]): boolean {
  let h = leafHash(account, amount);
  for (const p of proof) h = hashPair(h, p);
  return h === root;
}
