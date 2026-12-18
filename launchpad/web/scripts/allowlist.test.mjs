// lib/client/allowlist.ts: V3LP allowlist parsing, chunking, the pad calls built, retry. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const a = await import("../lib/client/allowlist.ts");
const { getAddress, encodeFunctionData } = await import("viem");
const addr = (n) => getAddress("0x" + n.toString(16).padStart(40, "0"));

test("parse: lines, commas, spaces, dedupe, bad lines, cap", () => {
  const t = `${addr(1)}\n${addr(2)}, ${addr(3)} ${addr(4)}\n${addr(1).toLowerCase()}\nnope\n0x123`;
  const p = a.parseAllowlist(t);
  assert.deepEqual(p.wallets, [addr(1), addr(2), addr(3), addr(4)]);
  assert.equal(p.badCount, 2);
  assert.deepEqual(p.bad, ["nope", "0x123"]);
  const big = a.parseAllowlist(Array.from({ length: 600 }, (_, i) => addr(i + 1)).join("\n"));
  assert.equal(big.wallets.length, a.ALLOWLIST_MAX);
  assert.equal(big.overMax, true);
});

test("chunking at 150", () => {
  const c = a.chunkWallets(Array.from({ length: 451 }, (_, i) => i));
  assert.deepEqual(c.map((x) => x.length), [150, 150, 150, 1]);
  assert.deepEqual(a.chunkWallets([]), []);
});

test("calls: setAllowlisted(token, who, v) and endAllowlist(token) on the pad", () => {
  const pad = addr(0xaa), token = addr(0xbb), who = [addr(1), addr(2)];
  const s = a.setAllowlistedCall(pad, token, who, true);
  assert.equal(s.address, pad); assert.equal(s.functionName, "setAllowlisted");
  assert.deepEqual(s.args, [token, who, true]);
  assert.ok(encodeFunctionData(s).startsWith("0x"));
  const e = a.endAllowlistCall(pad, token);
  assert.equal(e.functionName, "endAllowlist"); assert.deepEqual(e.args, [token]);
  assert.ok(encodeFunctionData(e).startsWith("0x"));
});

test("runAllowlistChunks: failed chunk retried, done chunks not resent", async () => {
  const chunks = [[addr(1)], [addr(2)], [addr(3)]];
  const sent = []; let fail = true;
  const send = async (w) => { sent.push(w[0]); if (w[0] === addr(2) && fail) { fail = false; throw new Error("x"); } };
  let s = await a.runAllowlistChunks(chunks, chunks.map(() => "pending"), send, () => {});
  assert.deepEqual(s, ["done", "failed", "done"]);
  s = await a.runAllowlistChunks(chunks, s, send, () => {});
  assert.deepEqual(s, ["done", "done", "done"]);
  assert.deepEqual(sent, [addr(1), addr(2), addr(3), addr(2)]);
});
