// What the wallet holds, chain by chain, kept apart for every wallet: another account never sees the last one's figures. A
// chain that did not answer keeps its last figure (the first time: "not read", never 0) and is asked again soon.
import type { Addr } from "./chains";

/** Read this long ago is good enough; a read that failed is tried again after the second. */
const GOOD_MS = 30_000, AGAIN_MS = 4_000;
type Read = (chainId: number, owner: Addr) => Promise<ReadonlyMap<string, bigint>>;
interface Pocket { held: ReadonlyMap<string, bigint>; at: number; tried: number; asking: boolean }

export class Purse {
  private pockets = new Map<string, Pocket>();
  private subs = new Set<() => void>();
  private read: Read;
  private now: () => number;
  private beat = 0;
  constructor(read: Read, now: () => number) { this.read = read; this.now = now; }
  subscribe = (f: () => void): (() => void) => { this.subs.add(f); return () => { this.subs.delete(f); }; };
  /** changes with every figure that came in */
  version = (): number => this.beat;
  private pocket(owner: string, chainId: number): Pocket | undefined { return this.pockets.get(`${chainId}:${owner.toLowerCase()}`); }

  /** `key` as wallet.ts makes it (chain and coin); null = not read. */
  of(owner: string | null, chainId: number, key: string): bigint | null { return owner ? this.pocket(owner, chainId)?.held.get(key) ?? null : null; }
  /** The chain has answered for this wallet at least once. */
  knows(owner: string | null, chainId: number): boolean { return !!owner && (this.pocket(owner, chainId)?.held.size ?? 0) > 0; }
  /** Something moved there: the next look reads it again. */
  stale(chainId: number): void { for (const [k, p] of this.pockets) if (k.startsWith(`${chainId}:`)) { p.at = -Infinity; p.tried = -Infinity; } }

  /** Reads those of the chains that are due. */
  look(owner: Addr, chainIds: readonly number[]): Promise<void> {
    return Promise.all(chainIds.map((id) => this.one(owner, id))).then(() => {});
  }
  private async one(owner: Addr, chainId: number): Promise<void> {
    const key = `${chainId}:${owner.toLowerCase()}`, was = this.pockets.get(key), t = this.now();
    if (was && (was.asking || t - was.at < GOOD_MS || t - was.tried < AGAIN_MS)) return;
    const p: Pocket = was ?? { held: new Map(), at: -Infinity, tried: -Infinity, asking: false };
    p.asking = true; p.tried = t; this.pockets.set(key, p);
    const got = await this.read(chainId, owner).catch(() => new Map<string, bigint>());
    p.asking = false;
    if (!got.size) return; // (nothing read: what was known stays)
    p.held = new Map([...p.held, ...got]); p.at = this.now();
    this.beat++;
    for (const f of [...this.subs]) f();
  }
}
