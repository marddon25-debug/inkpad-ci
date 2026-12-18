import "server-only";
import { CORE_TOKENS } from "../../starknet/constants";
import { fromU256, hexFelt, snAddress } from "../../starknet/encode";
import { STARKPAD_TOKEN } from "../../starknet/featuredScrub";
import { balanceRpc } from "./balanceRpc";
import { selector, StarknetRpcError } from "./rpc";

// The swap box's balances, and nothing else (2026-12-09, owner: "the balance needs to be shown fast and directly ..
// when swapping"). The whole-wallet read (tokens.ts balancesOf) answers with every launch, logos and USD values and
// holds the balances back until the prices are in (measured 0.44-2.6 s for a 4-token wallet, 6 s for a large one,
// a 504 past that). This read is ONE multicall for every pay-with token (the core tokens, $STARKPAD and up to
// FAST_MAX_EXTRA tokens the box names), on its own RPC lane (balanceRpc.ts), raw integers only:
// no index, no metadata, no price, no logo. Balances stay bigint -> decimal string end to end, never a JS number.

/** Cairo 1 multicall on mainnet: aggregate(calls) -> [block, n, (len, ...ret)*] (the contract tokens.ts reads through). */
const MULTICALL = "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225";
/** Read for every owner: checked ERC-20s (an aggregate of these alone cannot be reverted by a bad token). */
const ALWAYS: string[] = [...new Set([...CORE_TOKENS.map((t) => snAddress(t.address)), snAddress(STARKPAD_TOKEN)])];
export const FAST_MAX_EXTRA = 16;
/** A routine poll's answer is shared this long per owner (+ extras): two panels, two tabs. `fresh` skips it. */
export const FAST_CACHE_MS = 1_000;
/** A poll asks one node and adds the second after this long (balanceRpc hedge); a `fresh` read asks both at once. */
const POLL_HEDGE_MS = 200;

/**
 * "pre_confirmed": the state the sequencer has already executed, the same state /api/starknet/tx calls landed. A read
 * at "latest" does not hold a swap whose receipt the page already has (measured 2026-12-09: a node's "latest" was
 * 3 blocks behind its own pre_confirmed block; 2026-10-27: ACCEPTED_ON_L2 a median 4.4 s after PRE_CONFIRMED), and it
 * is the state the next transaction runs against, so it is also the right one for Max. A node that does not know the
 * tag: "latest" for the next minute.
 */
export type BlockTag = "pre_confirmed" | "latest";
let tagOffUntil = 0;
const tagUnknown = (e: unknown) => e instanceof StarknetRpcError && (e.code === 24 || e.code === -32602);

export type FastBalances = {
  owner: string;
  /** the block the read ran in (for "pre_confirmed": the block being built) */
  block: number;
  tag: BlockTag;
  /** when the read was sent, ms epoch: the answer is at least this new */
  at: number;
  /** raw base units as decimal strings by canonical token address; null = unknown (shown "-", never 0) */
  raws: Record<string, string | null>;
};

async function aggregate(owner: string, tokens: string[], tag: BlockTag, hedgeMs: number): Promise<{ block: number; raws: (bigint | null)[] }> {
  const sel = selector("balance_of");
  const calldata = [hexFelt(tokens.length), ...tokens.flatMap((t) => [hexFelt(BigInt(t)), sel, "0x1", hexFelt(BigInt(owner))])];
  const r = await balanceRpc<string[]>("starknet_call", { request: { contract_address: hexFelt(BigInt(MULTICALL)), entry_point_selector: selector("aggregate"), calldata }, block_id: tag }, { hedgeMs });
  if (!Array.isArray(r) || r.length < 2 || Number(BigInt(r[1])) !== tokens.length) throw Object.assign(new Error("couldn't read the balance right now"), { status: 502, expose: true });
  const raws: (bigint | null)[] = [];
  let i = 2;
  for (let k = 0; k < tokens.length; k++) {
    const len = Number(BigInt(r[i] ?? "0x0"));
    const ret = r.slice(i + 1, i + 1 + len);
    i += 1 + len;
    // u256 (low, high); an old token's single felt; nothing returned = unknown, never 0
    raws.push(ret.length >= 2 ? fromU256(ret[0], ret[1]) : ret.length === 1 ? BigInt(ret[0]) : null);
  }
  return { block: Number(BigInt(r[0])), raws };
}

async function read(o: string, extras: string[], hedgeMs: number): Promise<FastBalances> {
  const at = Date.now();
  const list = [...ALWAYS, ...extras];
  let tag: BlockTag = Date.now() < tagOffUntil ? "latest" : "pre_confirmed";
  const all = async (): Promise<{ block: number; raws: (bigint | null)[] }> => {
    try {
      return await aggregate(o, list, tag, hedgeMs);
    } catch (e) {
      if (!(e instanceof StarknetRpcError)) throw e;
      if (tag === "pre_confirmed" && tagUnknown(e)) {
        tagOffUntil = Date.now() + 60_000;
        tag = "latest";
        return all();
      }
      if (!extras.length) throw Object.assign(new Error("couldn't read the balance right now"), { status: 502, expose: true, cause: e });
      // One token that reverts fails the whole aggregate, and only an extra can: the checked tokens in one aggregate
      // again, each extra alone beside it. The one that fails is unknown; the others keep their numbers.
      const [base, rest] = await Promise.all([
        aggregate(o, ALWAYS, tag, hedgeMs),
        Promise.all(extras.map((t) => aggregate(o, [t], tag, hedgeMs).then((x) => x.raws[0] ?? null, () => null))),
      ]);
      return { block: base.block, raws: [...base.raws, ...rest] };
    }
  };
  const got = await all();
  const raws: Record<string, string | null> = {};
  list.forEach((t, i) => {
    const v = got.raws[i];
    raws[t] = v === null || v === undefined ? null : v.toString();
  });
  return { owner: o, block: got.block, tag, at, raws };
}

const cache = new Map<string, { at: number; v: FastBalances }>();
const flights = new Map<string, Promise<FastBalances>>();
function keep(k: string, v: FastBalances) {
  const cur = cache.get(k);
  // A read that saw an older block, or was sent earlier within the same block (a poll still on its way when a fresh
  // read answered), never replaces the newer answer.
  if (cur && (cur.v.block > v.block || (cur.v.block === v.block && cur.v.at > v.at))) return;
  cache.delete(k);
  cache.set(k, { at: Date.now(), v });
  if (cache.size > 2_000) cache.delete(cache.keys().next().value!);
}

/**
 * The owner's balances of the core tokens, $STARKPAD and `tokens`, in one read. A poll shares one read per owner
 * (+ tokens) and its answer for FAST_CACHE_MS. `fresh` (a swap's receipt just arrived, Max, the first paint): a read
 * made now, never an earlier answer and never a read that was already on its way.
 */
export async function fastBalances(owner: string, tokens: string[] = [], opts: { fresh?: boolean } = {}): Promise<FastBalances> {
  const o = snAddress(owner);
  if (!o) throw Object.assign(new Error("not a Starknet address"), { status: 400 });
  const extras = [...new Set(tokens.map((t) => snAddress(t)).filter((t) => t && !ALWAYS.includes(t)))].sort().slice(0, FAST_MAX_EXTRA);
  const k = `${o}|${extras.join(",")}`;
  if (opts.fresh) return read(o, extras, 0).then((v) => (keep(k, v), v));
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < FAST_CACHE_MS) return hit.v;
  let f = flights.get(k);
  if (!f) {
    const p: Promise<FastBalances> = read(o, extras, POLL_HEDGE_MS).then((v) => (keep(k, v), v)).finally(() => { if (flights.get(k) === p) flights.delete(k); });
    flights.set(k, (f = p));
  }
  return f;
}
