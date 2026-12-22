// The quick search for a contract's first block (lib/inkpad/firstBlock.ts), used when a token's trades are read one token at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { searchFirstBlock } from "../lib/inkpad/firstBlock.ts";

test("first block: exact for every place in the range, in few rounds, and null rather than a guess", async () => {
  for (const [lo, hi] of [[1n, 1n], [1n, 2n], [5n, 14n], [100n, 173n]]) for (let born = lo; born <= hi; born++) assert.equal(await searchFirstBlock(lo, hi, async (b) => b >= born), born);
  let rounds = 0, open = 0;
  const born = 64_181_003n;
  assert.equal(await searchFirstBlock(64_125_670n, 64_441_111n, async (b) => { if (open++ === 0) rounds++; await new Promise((r) => setTimeout(r, 1)); open--; return b >= born; }), born);
  assert.ok(rounds <= 7, `${rounds} rounds`);
  let n = 0;
  assert.equal(await searchFirstBlock(1n, 1000n, async (b) => { if (n++ % 5 === 0) throw new Error("busy"); return b >= 777n; }, async () => {}), 777n);
  assert.equal(await searchFirstBlock(1n, 1000n, async (b) => { if (b > 500n && b < 700n) throw new Error("gone"); return b >= 777n; }, async () => {}), null);
});
