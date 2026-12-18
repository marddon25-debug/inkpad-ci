// The curve trade box's landing rule (owner rule: the chart and the tape show a trade only after its success receipt;
// "sent" is a status, never a row). 2026-12-07 audit H2: the row was posted at broadcast and, on a timeout, stayed up
// until its 30 s expiry. Pure (its effects are passed in), so scripts/starknet-curve-trade-landed.test.mjs runs it.

export type TxState = { state: "succeeded" | "reverted" | "timeout"; reason?: string };

export interface LandDeps<Row> {
  wait: (tx: string, timeoutMs?: number) => Promise<TxState>;
  /** puts the landed trade on the chart and the tape */
  post: (row: Row) => void;
  /** asks the chart / tape to re-read (the indexed trade replaces the posted row) */
  kick: () => void;
  /** a trade that timed out here and landed later (keeps watching in the background) */
  onLateLanding?: (r: TxState) => void;
}

/** How long a timed-out trade is still watched in the background. */
export const LATE_WATCH_MS = 600_000;

/**
 * Waits for `tx`'s receipt. Only a success posts `row()` (built at that moment) and kicks the tape. A revert posts
 * nothing. A timeout posts nothing now and keeps watching: if it lands later, the row is posted then.
 */
export async function landCurveTrade<Row>(tx: string, row: () => Row, deps: LandDeps<Row>): Promise<TxState> {
  const r = await deps.wait(tx);
  if (r.state === "succeeded") {
    deps.post(row());
    deps.kick();
  } else if (r.state === "timeout") {
    deps.kick();
    void deps.wait(tx, LATE_WATCH_MS).then((late) => {
      if (late.state !== "succeeded") return;
      deps.post(row());
      deps.kick();
      deps.onLateLanding?.(late);
    }, () => {});
  }
  return r;
}
