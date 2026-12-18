// v6 instant buys (MirrorQueueRouter + MirrorBatchCourier): the off-chain signers hash what the contract checks, the
// /owner plan adds two contracts without moving any live address, and the app file lists them only once QUEUE_LIVE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const src = (p) => readFileSync(path.join(web, p), "utf8");

test("batch voucher digest = MirrorBatchCourier.digest (pinned in MirrorQueueRoute.t.sol)", async () => {
  const { batchInner } = await import("../lib/server/mirrorFast.ts");
  const { hashMessage } = await import("viem");
  const inner = batchInner(5042, "0x000000000000000000000000000000000000c0c0", "0x19927097ae160a8689604d847f8316fA5778Cd5D", 42n, 251n * 10n ** 15n, [
    { buyId: 7n, to: "0x00000000000000000000000000000000000a11ce", ref: "0x0000000000000000000000000000000000000000", amount: 25n * 10n ** 16n },
    { buyId: 9n, to: "0x0000000000000000000000000000000000000b0b", ref: "0x0000000000000000000000000000000000000fef", amount: 10n ** 15n },
  ]);
  assert.equal(hashMessage({ raw: inner }), "0x91fc944b9750c813bdffa5c068b63600cbabf96c3cc4cf6046f5a0b095e5d643");
  // the cosigner hashes the same fields in the same order
  const co = readFileSync(path.join(web, "../cosigner/server.mjs"), "utf8");
  assert.match(co, /\["UniPad batch courier v1", BigInt\(ARC\), BATCH, token, id, total,/);
});

test("the v6 plan moves no live address and is listed only once live", async () => {
  const { mirrorsPlan, mirrorsAppFile, QUEUE_LIVE, FILL_OPERATOR } = await import("../lib/mirrorsDeploy.ts");
  // the v1 (hub v5) plan is checked against the v1 lane: the `legacy` block once the app runs Uni stock v2
  const file = JSON.parse(src("lib/generated/mirrors-mainnet.json"));
  const live = file.legacy ? { ...file, ...file.legacy } : file;
  const plan = mirrorsPlan();
  const app = mirrorsAppFile(plan, false);
  for (const k of ["courier", "buyRouter", "sellRouter", "oracle", "desk"]) assert.equal(app[k], live[k], k);
  assert.deepEqual(app.quorum, live.quorum);
  assert.deepEqual(app.hubs, live.hubs);
  assert.equal(app.reserves.robinhood.vault, live.reserves.robinhood.vault);
  // the router is built on the live vault, delivers to the planned batch courier, and the relayer executes
  assert.equal(plan.queueRouter.args[2], live.reserves.robinhood.vault);
  assert.equal(plan.queueRouter.args[3], plan.batchCourier.address);
  assert.equal(plan.queueRouter.args[4], FILL_OPERATOR);
  assert.equal(plan.batchCourier.args[0], live.hubs.robinhood);
  assert.equal(plan.batchCourier.args[1], live.quorum.arc);
  if (!QUEUE_LIVE) assert.equal(app.queueRouter, undefined);
});

test("the queue router has no owner and no path for USDG but a swap or a refund", () => {
  const sol = readFileSync(path.join(web, "../contracts/src/mirror/MirrorQueueRouter.sol"), "utf8");
  assert.doesNotMatch(sol, /\bowner\b\s*[;=]/);
  assert.doesNotMatch(sol, /function sweep|function withdraw|function rescue/);
  const transfers = sol.match(/usdg\.safeTransfer\(/g) ?? [];
  assert.equal(transfers.length, 2); // the executor's capped costs, and refunds to the committed refundTo
});
