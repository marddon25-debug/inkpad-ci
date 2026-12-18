// The bundle desk's first read (is the token on its curve?) can neither hang nor end a run on one busy answer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readOnCurve } from "../lib/starknet/curveRead.ts";
const res = (status, body) => new Response(JSON.stringify(body), { status });
const noSleep = async () => {};
const seq = (...a) => { let n = 0; const f = async () => { const x = a[Math.min(n++, a.length - 1)]; if (x instanceof Error) throw x; return x(); }; f.calls = () => n; return f; };

test("a busy answer, a lost one and an unreadable one are asked again", async () => {
  const f = seq(() => res(503, {}), new Error("network"), () => res(200, {}), () => res(200, { curve: true }));
  assert.equal(await readOnCurve("/x", f, noSleep), true);
  assert.equal(f.calls(), 4);
});
test("false is an answer, not a failure", async () => {
  const f = seq(() => res(200, { curve: false }));
  assert.equal(await readOnCurve("/x", f, noSleep), false);
  assert.equal(f.calls(), 1);
});
test("a server that never answers ends in a plain message, not a hang", async () => {
  const hang = (_u, i) => new Promise((_, no) => i.signal.addEventListener("abort", () => no(i.signal.reason)));
  const alive = setInterval(() => {}, 5); // AbortSignal.timeout does not keep node alive by itself
  try { await assert.rejects(readOnCurve("/x", hang, noSleep, 10), /Nothing was sent/); } finally { clearInterval(alive); }
});
test("always busy: refused after 5 tries; a 400 is not retried", async () => {
  const b = seq(() => res(503, {}));
  await assert.rejects(readOnCurve("/x", b, noSleep), /503/);
  assert.equal(b.calls(), 5);
  const c = seq(() => res(400, {}));
  await assert.rejects(readOnCurve("/x", c, noSleep), /400/);
  assert.equal(c.calls(), 1);
});
test("the desk uses it", () => {
  const s = fs.readFileSync(new URL("../lib/client/bundle/starknetAdapter.ts", import.meta.url), "utf8");
  assert.match(s, /readOnCurve\(withBase\(`\/api\/starknet\/curve\?isCurve=/);
});
