import { ContractFunctionRevertedError, ContractFunctionZeroDataError, HttpRequestError, InternalRpcError, LimitExceededRpcError, TimeoutError } from "viem";

type Walk = (fn: (x: unknown) => boolean) => unknown;

/** Whether the CHAIN said no: the call reverted, or nothing is at that address. False when a node could not answer (a
 *  timeout, a 429), and for a node's own "-32603 internal error", which viem also files under "reverted". Only the first is
 *  a fact about a contract that may be remembered. */
export function chainSaidNo(e: unknown): boolean {
  const walk = (e as { walk?: Walk } | null | undefined)?.walk;
  if (typeof walk !== "function") return false;
  const find = (is: (x: unknown) => boolean) => walk.call(e, is);
  if (find((x) => x instanceof ContractFunctionZeroDataError)) return true;
  if (!find((x) => x instanceof ContractFunctionRevertedError)) return false;
  const node = find((x) => x instanceof InternalRpcError) as { details?: string } | null | undefined;
  return !node || /revert/i.test(String(node.details ?? ""));
}

/** Whether a chain node was away (unreachable, too slow, over its quota, its own "internal error"): the question is still
 *  open, and asking again in a moment is the thing to do. */
export function nodeAway(e: unknown): boolean {
  const walk = (e as { walk?: Walk } | null | undefined)?.walk;
  if (typeof walk !== "function" || chainSaidNo(e)) return false;
  return !!walk.call(e, (x) => x instanceof HttpRequestError || x instanceof TimeoutError || x instanceof LimitExceededRpcError || x instanceof InternalRpcError);
}
