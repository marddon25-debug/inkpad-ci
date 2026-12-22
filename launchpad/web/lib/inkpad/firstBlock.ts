// The first block a contract exists in, found by asking for its code at past blocks. The shared search halves the range
// one read at a time (19 reads in a row for Ink's pad after four days, 1.5 s before a cold chart could even start); this one
// asks for several blocks at once, so it takes six short rounds. Same contract as lib/server/logSweep.ts
// searchDeployBlock: `hi` must have code, and a block that could not be read makes the answer null, never a guess.
// Pure; tested in scripts/inkpad-holders.test.mjs.
const PROBES = 8n;

export async function searchFirstBlock(
  lo: bigint,
  hi: bigint,
  hasCode: (block: bigint) => Promise<boolean>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<bigint | null> {
  const ask = async (b: bigint): Promise<boolean | null> => {
    for (let n = 0; n < 3; n++) {
      try { return await hasCode(b); } catch { if (n < 2) await sleep(300 * 2 ** n); }
    }
    return null;
  };
  while (lo < hi) {
    const span = hi - lo, n = span < PROBES ? span : PROBES;
    // n blocks inside [lo, hi), evenly spread, rising
    const at = Array.from({ length: Number(n) }, (_, i) => lo + (span * BigInt(i + 1)) / (n + 1n)).filter((b, i, l) => i === 0 || b !== l[i - 1]);
    const has = await Promise.all(at.map(ask));
    if (has.includes(null)) return null;
    const first = has.indexOf(true);
    if (first === -1) lo = at[at.length - 1] + 1n;
    else { hi = at[first]; if (first > 0) lo = at[first - 1] + 1n; }
  }
  return lo;
}
