import assert from "node:assert/strict";
import test from "node:test";
import { withReadDeadline } from "../lib/readDeadline.ts";

test("successful reads retain their exact response, including legitimate empty arrays", async () => {
  const rows = [{ symbol: "TEST" }];
  assert.equal(await withReadDeadline(Promise.resolve(rows)), rows);
  assert.deepEqual(await withReadDeadline(Promise.resolve([])), []);
});

test("upstream errors are preserved instead of converted into empty token lists", async () => {
  const original = Object.assign(new Error("provider failure"), { status: 502 });
  await assert.rejects(withReadDeadline(Promise.reject(original)), error => error === original);
});

test("an unanswered read returns a safe unavailable error at its deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = withReadDeadline(new Promise(() => {}));
  const rejected = assert.rejects(result, error => error.status === 503 && error.expose === true && /Please retry/.test(error.message));
  t.mock.timers.tick(12_000);
  await rejected;
});

test("late shared scan completion cannot replace a timed-out response", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish;
  const read = new Promise(resolve => { finish = resolve; });
  const response = withReadDeadline(read);
  const rejected = assert.rejects(response, { status: 503 });
  t.mock.timers.tick(12_000); await rejected;
  finish([{ symbol: "LATE" }]);
  assert.equal((await read)[0].symbol, "LATE");
  await assert.rejects(response, { status: 503 });
});
