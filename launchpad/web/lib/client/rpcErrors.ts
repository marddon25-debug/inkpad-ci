/** Did the node answer "this call reverts" (a real answer), as opposed to not answering?
 *
 *  viem nests the node's verdict a few causes deep, and a revert and a timeout both surface as
 *  "The contract function ... reverted" at the top. They mean opposite things - a revert is an
 *  answer (no such pool, no such getter), a timeout or a 429 is the absence of one - and every
 *  reader that folded them together ended up reporting an outage as a fact about the chain. */
export function isRevert(e: unknown): boolean {
  for (let cur: any = e, i = 0; cur && i < 8; cur = cur.cause, i++) {
    const name = String(cur?.name ?? "");
    if (name === "ContractFunctionRevertedError" || name === "ContractFunctionZeroDataError" || name === "ExecutionRevertedError") return true;
    const msg = String(cur?.details ?? cur?.shortMessage ?? "").toLowerCase();
    if (msg.includes("execution reverted") || msg.includes("returned no data")) return true;
  }
  return false;
}
