import test from "node:test";
import assert from "node:assert/strict";
import { marketFeeProblem, marketFeeWords, NO_EXTRA_FEE } from "../lib/multichain/marketFee.ts";

test("no extra is the floor: the home fee only", () => assert.equal(marketFeeProblem(NO_EXTRA_FEE, 100), null));
test("negative extra (below the home fee) is refused", () => assert.match(marketFeeProblem({ buyBps: -1, sellBps: 0, creatorShareBps: 0 }, 100), /below/));
test("home + extra may reach 10% a side, not pass it", () => {
  assert.equal(marketFeeProblem({ buyBps: 900, sellBps: 900, creatorShareBps: 0 }, 100), null);
  assert.match(marketFeeProblem({ buyBps: 901, sellBps: 0, creatorShareBps: 0 }, 100), /10%/);
});
test("share is 0-100%", () => assert.match(marketFeeProblem({ buyBps: 0, sellBps: 0, creatorShareBps: 10_001 }, 100), /share/));
test("constructor words in order", () => assert.deepEqual(marketFeeWords({ buyBps: 50, sellBps: 30, creatorShareBps: 4000 }), [50n, 30n, 4000n]));
