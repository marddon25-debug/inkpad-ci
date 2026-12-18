import { NextResponse } from "next/server";
import { snRpc, StarknetRpcError } from "@/lib/server/starknet/rpc";
import { received, type ReceiptEvent } from "@/lib/starknet/fills";
import { callerIp, apiFail, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?hash=0x…[&token=0x…&owner=0x…] -> { state: "pending" | "succeeded" | "reverted", reason?, received?, preconfirmed? }
// (POST: many at once, below)
// PRE_CONFIRMED counts as landed: the sequencer has executed it into the block it is building and its
// execution status is known. Measured 2026-10-27 on mainnet: ACCEPTED_ON_L2 comes a median 4.4 s later
// (p90 5.3 s, 28 txs), so waiting for it made every trade feel ~5 s slower than the chain is.
const HASH = /^0x[0-9a-fA-F]{1,64}$/;
type TxState = { state: "pending" | "succeeded" | "reverted"; reason?: string; received?: string; preconfirmed?: boolean };

/** One transaction's state (and, with token + owner, what reached the owner). Throws on a node error other than
 *  "not seen yet". */
async function txState(hash: string, token: string, owner: string): Promise<TxState> {
  try {
    const s = await snRpc<{ finality_status?: string; execution_status?: string; failure_reason?: string }>("starknet_getTransactionStatus", { transaction_hash: hash });
    const preconfirmed = s.finality_status === "PRE_CONFIRMED" && !!s.execution_status;
    const landed = preconfirmed || s.finality_status === "ACCEPTED_ON_L2" || s.finality_status === "ACCEPTED_ON_L1";
    if (!landed) return { state: "pending" };
    const pc = preconfirmed ? { preconfirmed: true } : {};
    if (s.execution_status === "REVERTED") return { state: "reverted", reason: String(s.failure_reason ?? "").slice(0, 200), ...pc };
    // token + owner: also what actually reached the account (the real fill, not the quote).
    if (HASH.test(token) && HASH.test(owner)) {
      const rc = await snRpc<{ events?: ReceiptEvent[] }>("starknet_getTransactionReceipt", { transaction_hash: hash }).catch(() => null);
      const got = rc?.events ? received(rc.events, token, owner) : null;
      return { state: "succeeded", ...(got !== null ? { received: got.toString() } : {}), ...pc };
    }
    return { state: "succeeded", ...pc };
  } catch (e) {
    // 29 = not seen yet (still travelling to the sequencer)
    if (e instanceof StarknetRpcError && e.code === 29) return { state: "pending" };
    throw e;
  }
}

export async function GET(req: Request) {
  if (!rateLimit(`sn:tx:${callerIp(req)}`, 1_500, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const u = new URL(req.url);
  const hash = u.searchParams.get("hash") ?? "";
  if (!HASH.test(hash)) return NextResponse.json({ error: "not a transaction hash" }, { status: 400 });
  try {
    return NextResponse.json(await txState(hash, u.searchParams.get("token") ?? "", u.searchParams.get("owner") ?? ""));
  } catch (e) {
    return apiFail("starknet tx", e);
  }
}

/** Transactions per POST. */
const BATCH_MAX = 200;
/** Node reads at once per POST. */
const BATCH_LANES = 16;

// POST { txs: [{ hash, token?, owner? }] } -> { states: [TxState | { state: "error" }] }, in order: a whole run's
// transactions in ONE poll (the bundle desk asks once a second for every wallet still pending, instead of one request per
// wallet every 250 ms). Same rules as GET: a transaction counts as landed only from its own success status.
export async function POST(req: Request) {
  const ip = callerIp(req);
  if (!rateLimit(`sn:txb:${ip}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "2" } });
  let txs: { hash: string; token: string; owner: string }[];
  try {
    const j = (await readJsonCapped(req, 64_000)) as { txs?: unknown };
    if (!Array.isArray(j.txs) || !j.txs.length || j.txs.length > BATCH_MAX) throw new Error(`txs: 1..${BATCH_MAX}`);
    txs = (j.txs as { hash?: unknown; token?: unknown; owner?: unknown }[]).map((t) => {
      if (!t || typeof t.hash !== "string" || !HASH.test(t.hash)) throw new Error("not a transaction hash");
      return { hash: t.hash, token: typeof t.token === "string" ? t.token : "", owner: typeof t.owner === "string" ? t.owner : "" };
    });
  } catch (e) {
    return NextResponse.json({ error: String((e as Error)?.message ?? "bad request").slice(0, 200) }, { status: 400 });
  }
  const states: (TxState | { state: "error" })[] = new Array(txs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(BATCH_LANES, txs.length) }, async () => {
    for (let i = next++; i < txs.length; i = next++) states[i] = await txState(txs[i].hash, txs[i].token, txs[i].owner).catch(() => ({ state: "error" as const }));
  }));
  return NextResponse.json({ states }, { headers: { "cache-control": "no-store" } });
}
