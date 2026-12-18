import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { CHAINS } from "@/lib/chains";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { kvRead } from "@/lib/server/kv";
import { communityFileSegments, communityKvKey, communityProofBody, parseCommunityProofFile, parseCommunityQuery, proofFileMatchesChain } from "@/lib/move/communityProof";
import { aptosCommunityEpoch, moveCommunityFeature, suiCommunityEpoch, suiMarketRef } from "@/lib/move/communityRewards";
import { suiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import type { CommunityProofFile } from "@/lib/move/communityMerkle";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /api/move/community-proof?chain=<key>&market=<id>&epoch=<n>[&holder=<addr>]
 *
 * The holders' snapshot of a community epoch (a market's creator rewards reassigned by the platform
 * to "the holders at that time"), with each holder's merkle proof for `claim_community`.
 * Published by the platform's ops tool (contracts/ops/move-mainnet-2026-10-12/community.ts
 * `set-community --execute`), which writes public/community/<chain>/<market>/<epoch>.json and then
 * commits its root on chain; a KV copy under `community:v1:<chain>:<market>:<epoch>` is read first
 * when present. Nothing is served unless every proof folds to the root AND that root is the one the
 * chain holds for the epoch. With `holder`, only that holder's entry (null = not in the snapshot). */
const cache = new Map<string, { at: number; file: CommunityProofFile }>();

export async function GET(req: Request) {
  const url = new URL(req.url);
  if (!rateLimit(`move-community:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const q = parseCommunityQuery(
    { chain: url.searchParams.get("chain"), market: url.searchParams.get("market"), epoch: url.searchParams.get("epoch"), holder: url.searchParams.get("holder") },
    (key) => moveCommunityFeature(CHAINS.find((c) => c.key === key && c.kind === "move")?.move),
  );
  if (!q.ok) return NextResponse.json({ error: q.error }, { status: 400 });
  const key = communityKvKey(q.chain, q.market, q.epoch);
  try {
    let file = cache.get(key)?.file ?? null;
    if (!file) {
      let raw: unknown = null;
      const kv = await kvRead<unknown>(key, null).catch(() => null);
      if (kv?.read && kv.v) raw = kv.v;
      if (!raw) {
        try {
          raw = JSON.parse(await readFile(path.join(process.cwd(), "public", ...communityFileSegments(q.chain, q.market, q.epoch)), "utf8"));
        } catch {
          return NextResponse.json({ error: "no snapshot published for that epoch" }, { status: 404 });
        }
      }
      const parsed = parseCommunityProofFile(raw, { chain: q.chain, market: q.market, epoch: q.epoch });
      if (!parsed.ok) return NextResponse.json({ error: `the published snapshot is invalid: ${parsed.error}` }, { status: 502 });
      const onchain = await epochOnChain(q.chain, q.market, BigInt(q.epoch));
      if (!onchain) return NextResponse.json({ error: "that market has no such community epoch on chain" }, { status: 404 });
      const mismatch = proofFileMatchesChain(parsed.file, onchain);
      if (mismatch) return NextResponse.json({ error: mismatch }, { status: 409 });
      file = parsed.file;
      cache.set(key, { at: Date.now(), file });
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
    }
    return NextResponse.json(communityProofBody(file, q.holder), { headers: { "cache-control": "public, max-age=0, s-maxage=60" } });
  } catch (e: any) {
    return apiFail("move-community-proof", e, { status: "unavailable" });
  }
}

async function epochOnChain(chain: string, market: string, epoch: bigint) {
  const c = CHAINS.find((x) => x.key === chain);
  const m = c?.move;
  if (!m) return null;
  if (m.vm === "sui") {
    const cfg = suiLaunchpadConfig(m);
    if (!cfg) return null;
    const ref = await suiMarketRef(cfg, market);
    return suiCommunityEpoch(cfg, ref.market, ref.coinType, epoch);
  }
  if (!m.moduleAddress) return null;
  return aptosCommunityEpoch({
    rpcUrl: m.readRpcUrls?.[0] ?? m.rpcUrl, moduleAddress: m.moduleAddress, module: m.module, decimals: m.decimals, nativeDecimals: m.nativeDecimals, abi: m.aptosAbi,
  }, market, epoch);
}
