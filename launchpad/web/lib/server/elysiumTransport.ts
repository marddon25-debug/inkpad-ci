import "server-only";
// The server's own Elysium reads (feeds, token pages) through the same lagging-node guard as the browser's door
// (lib/elysium/rpcProxy.ts withFreshHead): boxa's endpoint balances onto a node that answers from far behind, where
// pad.allTokens(0) reverts and the Elysium feed came back EMPTY with a live launch on chain (2026-11-03). State reads are
// pinned to the highest head this process has seen and a stale answer is asked again. Reads only: the server never sends.
import { custom } from "viem";
import { withFreshHead, type HeadState, type RpcAnswer } from "@/lib/elysium/rpcProxy";

async function post(url: string, body: unknown): Promise<unknown> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(15_000) });
  const text = await r.text();
  try { return JSON.parse(text); } catch { throw new Error(`Elysium RPC HTTP ${r.status}`); }
}

// one head per process, shared with /api/elysium/rpc (the same globalThis slot)
const G = globalThis as { __elysiumHead?: HeadState };
const HEAD = (G.__elysiumHead ??= { head: 0, at: 0 });
const fresh = withFreshHead(post, HEAD);
let id = 0;

/** A viem transport for `url` whose answers never come from the lagging node when a fresh one can be had. */
export function elysiumReadTransport(url: string) {
  return custom({
    async request({ method, params }) {
      const ans = (await fresh(url, { jsonrpc: "2.0", id: ++id, method, params: params ?? [] })) as RpcAnswer;
      // an EIP-1193 error object: viem decodes a revert's `data` from it as from any node
      if (ans?.error) throw Object.assign(new Error(ans.error.message), { code: ans.error.code, data: ans.error.data });
      return ans?.result;
    },
  }, { retryCount: 2, retryDelay: 300 });
}
