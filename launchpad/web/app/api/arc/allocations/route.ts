import { swr } from "@/lib/server/swr";
import { getAddress, isAddress, parseAbi } from "viem";
import { arcLaunchersFor, requireChain } from "@/lib/chains";
import { clientsFor } from "@/lib/server/client";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// PUBLIC, ungated disclosure of the supply a launch kept aside (ArcAllocationVault.statusOf):
// every wallet, its share, its lock and what it has claimed. Read-only; the request names a
// token and nothing else (launcher, vault and RPC come from server config).
const ABI = parseAbi([
  "function allocVault() view returns (address)",
  "function allocSigner() view returns (address)",
  "function allocCapBps() view returns (uint16)",
  // poolOf, not getLaunch: the same getter on ArcV4Launcher and the superseded ArcV3Launcher.
  "function poolOf(address) view returns (address)",
  "function statusOf(address) view returns ((address beneficiary,uint8 lock,uint16 bps,uint64 start,uint64 duration,uint128 amount,uint128 claimed)[] grants,uint256[] vestedNow)",
]);
const HEADERS = { "Cache-Control": "public, s-maxage=20, stale-while-revalidate=60", "X-Content-Type-Options": "nosniff" };

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!isAddress(token)) return Response.json({ error: "token must be a 0x address" }, { status: 400, headers: HEADERS });
  let launchers: string[] = [];
  try { launchers = arcLaunchersFor(requireChain("arc-mainnet")); } catch { launchers = []; }
  if (!launchers.length) return Response.json({ configured: false, grants: [] }, { headers: HEADERS });
  try {
    // Memoized per token (fresh 30 s, stale up to 10 min while one refresh runs): 7+ chain reads, ~3 s cold.
    const out = await swr(`alloc:${token.toLowerCase()}`, 30_000, 600_000, async () => {
      const client = clientsFor("arc-mainnet").publicClient;
      const block = await client.getBlock({ blockTag: "latest" });
      const at = { blockNumber: block.number };
      // The token's OWN launcher (AS or Dyn): each has its own allocation vault. None launched it = the first.
      // every launcher asked AT ONCE (one round trip, not one per launcher: 2-8 s cold, audit R5UI-2); the first in
      // priority order that knows the token wins, exactly as the serial walk did
      const pools = await Promise.all(launchers.map((l) => client.readContract({ ...at, address: getAddress(l), abi: ABI, functionName: "poolOf", args: [getAddress(token)] }).catch(() => "0x0000000000000000000000000000000000000000")));
      const hit = pools.findIndex((p) => p !== "0x0000000000000000000000000000000000000000");
      const launcher = getAddress(launchers[hit >= 0 ? hit : 0]);
      const [vault, signer, capBps, pool] = await Promise.all([
        client.readContract({ ...at, address: launcher, abi: ABI, functionName: "allocVault" }),
        client.readContract({ ...at, address: launcher, abi: ABI, functionName: "allocSigner" }),
        client.readContract({ ...at, address: launcher, abi: ABI, functionName: "allocCapBps" }),
        client.readContract({ ...at, address: launcher, abi: ABI, functionName: "poolOf", args: [getAddress(token)] }),
      ]);
      const ours = pool !== "0x0000000000000000000000000000000000000000";
      const [grants, vested] = ours
        ? await client.readContract({ ...at, address: vault, abi: ABI, functionName: "statusOf", args: [getAddress(token)] })
        : [[], []];
      return {
        configured: true,
        launcher, vault, allocSigner: signer, allocCapBps: capBps,
        token: getAddress(token), launched: ours, totalBps: grants.reduce((s, g) => s + g.bps, 0),
        asOf: { block: block.number.toString(), timestamp: block.timestamp.toString() },
        grants: grants.map((g, i) => ({
          beneficiary: g.beneficiary, lock: g.lock, bps: g.bps, start: g.start.toString(), duration: g.duration.toString(),
          amount: g.amount.toString(), claimed: g.claimed.toString(), vested: (vested[i] ?? 0n).toString(),
        })),
      };
    });
    return Response.json(out, { headers: HEADERS });
  } catch {
    // Unread is not "no allocations": say so, never an empty list.
    return Response.json({ configured: true, unread: true, grants: [] }, { status: 502, headers: { ...HEADERS, "Cache-Control": "no-store" } });
  }
}
