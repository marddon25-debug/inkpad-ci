import "server-only";

// STARKPad DEX: one shared per-minute budget per outside service. Every read the DEX makes (its pool
// loader, its event follower, its quotes) takes from these, server-wide, so the DEX can never spend
// the providers' rate limits that live quotes depend on (incidents 2026-12-12 and 2026-12-13: a
// background reader exhausted every Starknet node and quotes failed). A read with no budget left is
// refused at once and the engine answers from what it already holds, or from the floors.

export class MinuteBudget {
  private stamps: number[] = [];
  refused = 0;
  readonly name: string;
  readonly perMinute: number;
  constructor(name: string, perMinute: number) {
    this.name = name;
    this.perMinute = perMinute;
  }
  private prune(now: number) {
    while (this.stamps.length && now - this.stamps[0] >= 60_000) this.stamps.shift();
  }
  /** Take `n` units if they fit in the last minute's allowance. */
  take(n = 1): boolean {
    const now = Date.now();
    this.prune(now);
    if (this.stamps.length + n > this.perMinute) {
      this.refused++;
      return false;
    }
    for (let i = 0; i < n; i++) this.stamps.push(now);
    return true;
  }
  /** Waits (up to `maxMs`) until `n` units fit while `reserve` more stay free, then takes them.
   *  For background work (pool loads): it queues behind the budget instead of failing, and leaves
   *  `reserve` for quotes and the event follower. */
  async takeWhenFree(n: number, reserve: number, maxMs: number): Promise<boolean> {
    const end = Date.now() + maxMs;
    for (;;) {
      if (dexPaused()) {
        if (Date.now() > end) return false;
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }
      this.prune(Date.now());
      if (this.stamps.length + n + reserve <= this.perMinute) return this.take(n);
      const wait = this.stamps.length ? this.stamps[0] + 60_000 - Date.now() + 50 : 1_000;
      if (Date.now() + wait > end) return false;
      await new Promise((r) => setTimeout(r, Math.max(50, wait)));
    }
  }
  left(): number {
    this.prune(Date.now());
    return Math.max(0, this.perMinute - this.stamps.length);
  }
  stats() {
    return { name: this.name, perMinute: this.perMinute, used: this.perMinute - this.left(), refused: this.refused };
  }
}

const num = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d);
const G = globalThis as unknown as { __starkpadDexBudgets?: { rpc: MinuteBudget; avnu: MinuteBudget; ekuboQuoter: MinuteBudget; ekuboApi: MinuteBudget } };

/** Created once per server process (module copies share them through globalThis). */
export const budgets = (G.__starkpadDexBudgets ??= {
  /** starknet_call / getEvents / blockNumber: pool loads, the event follower, reserve refreshes. */
  rpc: new MinuteBudget("dex-rpc", num(process.env.STARKPAD_DEX_RPC_PER_MIN, 180)),
  /** AVNU quotes for the DEX's floor (behind the DEX's own breaker in ./avnu, not the live swap's gate). */
  avnu: new MinuteBudget("dex-avnu", num(process.env.STARKPAD_DEX_AVNU_PER_MIN, 60)),
  /** Ekubo's quoter API for the DEX's floor. */
  ekuboQuoter: new MinuteBudget("dex-ekubo-quoter", num(process.env.STARKPAD_DEX_EKUBO_QUOTER_PER_MIN, 60)),
  /** Ekubo's index API (pool lists). Small: this host's IP was blocked by it on 2026-12-13. */
  ekuboApi: new MinuteBudget("dex-ekubo-api", num(process.env.STARKPAD_DEX_EKUBO_API_PER_MIN, 4)),
});

/** A pause for every DEX background read (pool loads, the event follower): set by a script while a
 *  release is staging, so the DEX reads nothing while the release's own checks quote. */
const P = globalThis as unknown as { __starkpadDexPaused?: boolean };
export const dexPaused = () => P.__starkpadDexPaused === true;
export const setDexPaused = (v: boolean) => {
  P.__starkpadDexPaused = v;
};

export class BudgetSpent extends Error {
  constructor(name: string) {
    super(`${name} budget spent for this minute`);
  }
}
