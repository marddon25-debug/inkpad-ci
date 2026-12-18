/** THE QUOTE-SIDE ANTI-SNIPE TAX, AS THE PAD COMPUTES IT. Pure and isomorphic: the server seed, the token page,
 *  the buy box, the launch form and the tests all read the same numbers from here.
 *
 *  On the anti-snipe pad a CURVE launch's `launchTaxBps` is the TOTAL buy tax at second 0. The token's own base
 *  tax stays on the token side; everything above it is taken by the pad from the coin the buyer pays (ETH / BNB)
 *  before the rest buys tokens (Launchpad._buyTo). It steps down 5 points at a time over equal slices of the
 *  window and is gone when the window ends (Launchpad._effectiveTax). Buys only. It is written once at launch:
 *  no call can raise it, extend it or start it again.
 */
export interface AntiSnipeQuote {
  /** The pad that launched the token and charges the tax. */
  pad: string;
  /** Total buy tax at launch, bps (base tax included). */
  startBps: number;
  /** The token's normal tax, bps: where the schedule ends. */
  baseBps: number;
  durationSec: number;
  /** Unix seconds of the launch. */
  startedAt: number;
  endsAt: number;
  /** Wallets on the tax-free whitelist right now; null when that one read did not answer. */
  exemptCount: number | null;
  exemptCap: number;
  /** Whitelisted wallets this site knows of, each one re-checked on-chain before it is listed. */
  exemptKnown?: string[];
}

/** Launchpad._effectiveTax: the total buy tax `elapsedSec` after launch. */
export function curveTaxAt(startBps: number, baseBps: number, durationSec: number, elapsedSec: number): number {
  if (!(durationSec > 0) || startBps <= baseBps) return baseBps;
  if (elapsedSec >= durationSec) return baseBps;
  const e = Math.max(0, Math.floor(elapsedSec));
  const steps = Math.floor((startBps - baseBps + 499) / 500);
  const t = startBps - Math.floor((e * steps) / durationSec) * 500;
  return t > baseBps ? t : baseBps;
}

/** The part taken in the chain's coin right now, bps of what is left after the platform fee. 0 when exempt. */
export function premiumBpsAt(a: Pick<AntiSnipeQuote, "startBps" | "baseBps" | "durationSec" | "startedAt">, nowSec: number, exempt = false): number {
  if (exempt) return 0;
  return Math.max(0, curveTaxAt(a.startBps, a.baseBps, a.durationSec, nowSec - a.startedAt) - a.baseBps);
}

export interface TaxStep { fromSec: number; totalBps: number }
/** Every level the tax takes, with the second (after launch) it starts at. Ends with the base rate. */
export function taxSchedule(startBps: number, baseBps: number, durationSec: number): TaxStep[] {
  const out: TaxStep[] = [];
  if (!(durationSec > 0) || startBps <= baseBps) return [{ fromSec: 0, totalBps: baseBps }];
  const steps = Math.floor((startBps - baseBps + 499) / 500);
  for (let k = 0; k < steps; k++) {
    const totalBps = Math.max(baseBps, startBps - k * 500);
    // the first second at which floor(e * steps / duration) reaches k
    const fromSec = Math.ceil((k * durationSec) / steps);
    if (out.length && out[out.length - 1].totalBps === totalBps) continue;
    if (totalBps > baseBps) out.push({ fromSec, totalBps });
  }
  out.push({ fromSec: durationSec, totalBps: baseBps });
  return out;
}

/** What a buy of `payWei` turns into before it reaches the curve: the platform fee, then the anti-snipe part. */
export function buySplit(payWei: bigint, platformFeeBps: number, premiumBps: number): { fee: bigint; premium: bigint; buys: bigint } {
  const fee = (payWei * BigInt(platformFeeBps)) / 10000n;
  const premium = ((payWei - fee) * BigInt(premiumBps)) / 10000n;
  return { fee, premium, buys: payWei - fee - premium };
}

/** Why the launch form's values would be refused by the pad, or "". `capBps`/`capSec` are read off the pad. */
export function antiSnipeProblem(a: { startBps: number; baseBps: number; durationSec: number; capBps: number; capSec: number }): string {
  if (a.startBps === 0) return "";
  if (a.startBps > a.capBps) return `The anti-snipe tax is capped at ${a.capBps / 100}%.`;
  if (a.startBps <= a.baseBps) return "The anti-snipe tax must be above the token's normal tax.";
  if (!(a.durationSec > 0)) return "Set how long the anti-snipe tax lasts.";
  if (a.durationSec > a.capSec) return `The anti-snipe window is capped at ${Math.floor(a.capSec / 60)} minutes.`;
  return "";
}

/** THE ONE SWITCH every quote-side code path hangs on: is this a curve launch whose PAD recorded an elevated launch
 *  tax while the TOKEN itself carries none? True only for a launch from the anti-snipe pad. On every earlier pad the
 *  token carries the same launch tax the pad recorded (`antiSnipe()[2] > antiSnipe()[1]`), a V3LP launch is not a
 *  curve, and a token whose `antiSnipe()` was not read is never guessed at. When this is false the server summary,
 *  the buy box and the token page are exactly what they were before this feature existed.
 *  `tokenSnipe` is the token's `antiSnipe()` answer: [currentTax, baseTax, launchTax, timeLeft, volumeLeft]. */
export function isQuoteSideLaunch(
  st: { mode: number; graduated: boolean; launchTaxBps: number | bigint; baseTaxBps: number | bigint; launchTaxDuration: number | bigint },
  tokenSnipe: readonly (number | bigint)[] | null | undefined,
): boolean {
  return st.mode === 1 && !st.graduated && !!tokenSnipe && Number(st.launchTaxDuration) > 0
    && Number(st.launchTaxBps) > Number(st.baseTaxBps) && Number(tokenSnipe[2]) <= Number(tokenSnipe[1]);
}
