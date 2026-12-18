"use client";
// React binding of the swap box's fast balance read. The logic (and its tests) is lib/client/snFastCore.ts; the
// entry lives in the page's one balance store (lib/client/liveBalance.ts), so every panel asking for the same wallet
// shares one read and afterTx(snKey(address)) re-reads it.
import { useMemo } from "react";
import { LIVE_EVERY, useBalanceEntry, type Live } from "./liveBalance";
import { fastEntry, type SnFast } from "./snFastCore";

export type { SnFast } from "./snFastCore";

/** One wallet's pay-with balances (the core tokens, $STARKPAD and `tokens`): the last known numbers at once
 *  (`cached`), a read made now behind them, a re-read after every swap, a poll while the tab is visible. */
export function useSnFastBalances(owner: string | null | undefined, tokens: (string | null | undefined)[] = [], every: number = LIVE_EVERY.starknet): Live<SnFast> {
  const tokenKey = tokens.map((t) => t ?? "").join(",");
  const e = useMemo(() => fastEntry(owner, tokenKey.split(","), every), [owner, tokenKey, every]);
  return useBalanceEntry<SnFast>(e.key, e.opts);
}
