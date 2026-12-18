import "server-only";
import { CHAINS } from "../../chains";
import { aptosResetVerdict } from "../../aptos/resetState";

// Asked only after an Aptos read failed: is our module gone because the test network was reset? Two cheap REST
// calls, cached 30 s so a page full of failing reads costs one check.
const cache = new Map<string, { at: number; notice: string | null }>();
const status = (url: string) => fetch(url, { cache: "no-store", signal: AbortSignal.timeout(5_000) }).then((r) => r.status, () => 0);

export async function aptosResetState(chainKey: string): Promise<string | null> {
  const m = CHAINS.find((c) => c.key === chainKey)?.move;
  if (!m || m.vm !== "aptos" || m.network === "mainnet" || !m.moduleAddress) return null;
  const hit = cache.get(chainKey);
  if (hit && Date.now() - hit.at < 30_000) return hit.notice;
  const [node, mod] = await Promise.all([status(m.rpcUrl), status(`${m.rpcUrl}/accounts/${m.moduleAddress}/module/${m.module}`)]);
  const notice = aptosResetVerdict(m.network, node, mod);
  cache.set(chainKey, { at: Date.now(), notice });
  return notice;
}
