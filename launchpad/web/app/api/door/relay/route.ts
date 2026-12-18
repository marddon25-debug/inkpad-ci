// POST /api/door/relay {srcDomain, txHash}: fill a buyer's cross-chain order on Arc (UniDoorArc.buy) from UniPad's
// relayer wallet, which the order pays (its relayerFee, in USDC on Arc). Off unless DOOR_RELAYER_KEY is set: the buyer
// then fills it from their own wallet. The relayer only ever calls the door with Circle's own attested bytes, after the
// checks in lib/multichain/door.ts relayProblem; it holds gas money, never anyone's order funds.
import { irisFetch } from "@/lib/server/iris";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { IRIS_API, ARC_PUBLIC_RPC, parseIrisMessage } from "@/lib/cctp";
import { DOOR_ARC, DOOR_ARC_ABI } from "@/lib/generated/uniWarpHub";
import { DEFAULT_RELAYER_FEE, relayProblem } from "@/lib/multichain/door";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimitShared } from "@/lib/server/sharedRateLimit";
import { kvClaim, kvClaimOwner, kvUnclaim } from "@/lib/server/kv";
import { safeArcBroadcastUrl } from "@/lib/server/arcBroadcast";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  const key = (process.env.DOOR_RELAYER_KEY ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return json({ error: "no relayer" }, 503);
  // Shared across both machines (the relayer pays gas for every fill).
  if (!(await rateLimitShared(`door-relay:${callerIp(req)}`, 20))) return json({ error: "slow down" }, 429);
  const b = (await readJsonCapped(req, 2_048).catch(() => null)) as { srcDomain?: unknown; txHash?: unknown } | null;
  const src = Number(b?.srcDomain);
  const tx = String(b?.txHash ?? "");
  if (!Number.isInteger(src) || src < 0 || src > 1000 || !/^0x[0-9a-fA-F]{64}$/.test(tx)) return json({ error: "bad request" }, 400);
  const r = await irisFetch(`${IRIS_API}/v2/messages/${src}?transactionHash=${tx}`, { cache: "no-store", signal: AbortSignal.timeout(8000) }).catch(() => null);
  const m = r && r.ok ? parseIrisMessage(await r.json().catch(() => null)) : null;
  if (!m || m.status !== "complete" || !m.message || !m.attestation) return json({ error: "not attested yet" }, 409);
  const problem = relayProblem(m.message, DOOR_ARC, DEFAULT_RELAYER_FEE);
  if (problem) return json({ error: problem }, 422);
  const rpc = process.env.ARC_READ_RPC_URL?.trim() || ARC_PUBLIC_RPC;
  // Sends go to a host that broadcasts (a dRPC read URL accepts sends and never broadcasts them).
  const sendRpc = safeArcBroadcastUrl(process.env.ARC_BROADCAST_RPC_URL) || ARC_PUBLIC_RPC;
  const account = privateKeyToAccount(key as Hex);
  const chain = { id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
  const pub = createPublicClient({ chain, transport: http(rpc) });
  // One fill per order (a retry or a second tab answers the first hash), and one send at a time from the relayer
  // key across both machines, with the nonce read under that lock (2 fills in one block collided before).
  const order = `door:${src}:${tx.toLowerCase()}`;
  const token = crypto.randomUUID();
  if (!(await kvClaim(order, token, 600).catch(() => false))) {
    const owner = await kvClaimOwner(order).catch(() => null);
    return owner?.startsWith("0x") ? json({ tx: owner }) : json({ error: "already being filled" }, 409);
  }
  let dispatched = false;
  try {
    const { request } = await pub.simulateContract({ account, address: DOOR_ARC, abi: DOOR_ARC_ABI, functionName: "buy", args: [m.message, m.attestation] });
    let hash: Hex | null = null;
    for (let i = 0; i < 30 && !hash; i++) {
      if (await kvClaim("door-relayer-send", token, 20).catch(() => false)) {
        try {
          const nonce = await pub.getTransactionCount({ address: account.address, blockTag: "pending" });
          dispatched = true;
          hash = await createWalletClient({ chain, account, transport: http(sendRpc) }).writeContract({ ...request, nonce });
        } finally { await kvUnclaim("door-relayer-send", token); }
      } else await new Promise((r) => setTimeout(r, 200));
    }
    if (!hash) { await kvUnclaim(order, token); return json({ error: "relayer busy, retry" }, 503); }
    await kvUnclaim(order, token);
    await kvClaim(order, hash, 600).catch(() => false);
    return json({ tx: hash });
  } catch (e) {
    // Only release when nothing can have gone out; after a dispatch the claim runs to its TTL.
    if (!dispatched) await kvUnclaim(order, token);
    return json({ error: (e as { shortMessage?: string }).shortMessage ?? "relay failed (already filled?)" }, 409);
  }
}
