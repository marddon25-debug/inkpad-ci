import "server-only";
import { evmRpcs } from "../../starknet/bridgeFallback";

/**
 * JSON-RPC reads for the bridge's status checks, over SEVERAL endpoints per chain. One public node
 * rate-limiting (Arc's rpc.mainnet.arc.io answers -32005 under load, measured 2026-12-08) must not
 * turn a delivered transfer into "still pending" or a live CCTP lane into "no route".
 */
export { evmRpcs };

/** The first endpoint that ANSWERS (a JSON-RPC result, even null) wins; an error or a refusal tries the next.
 *  `undefined` when none answered: the caller must treat that as "unknown", never as "no". */
export async function evmRead<T>(rpcs: string[], method: string, params: unknown[], timeoutMs = 6_000): Promise<T | null | undefined> {
  for (const url of rpcs) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
      const j = (await r.json().catch(() => null)) as { result?: T | null; error?: unknown } | null;
      if (!j || j.error || !("result" in j)) continue;
      return j.result ?? null;
    } catch {
      /* next endpoint */
    }
  }
  return undefined;
}

/** An EVM transaction's receipt: true = landed (status 1), false = reverted, null = not mined yet or unknown. */
export async function evmReceiptOk(rpcs: string[], hash: string): Promise<boolean | null> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return null;
  const rc = await evmRead<{ status?: string }>(rpcs, "eth_getTransactionReceipt", [hash]);
  if (!rc) return null;
  return rc.status === "0x1" ? true : rc.status === "0x0" ? false : null;
}
