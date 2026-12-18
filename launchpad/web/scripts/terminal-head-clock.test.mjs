// lib/server/terminal.ts blockClock: the header reads behind every head sweep (the trade lists' live
// polls). Up to 25 at once tripped the BNB RPC's burst limit on production (429 -32029, measured on
// the Fly machine 2026-10-16), the sweep failed after viem's retry ladder, and new BNB trades waited
// ~20 s for the indexer. Offline: the "chain" is a stub.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const T = await import("../lib/server/terminal.ts");

function stub() {
  let inFlight = 0, peak = 0, reads = 0;
  return {
    get peak() { return peak; }, get reads() { return reads; },
    async getBlock({ blockNumber }) {
      reads++; inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { timestamp: 1_792_000_000n + blockNumber * 3n };
    },
  };
}

test("a head sweep reads at most 4 headers at once, and each header once", async () => {
  const pub = stub();
  const head = 50_000_600n;
  const blocks = Array.from({ length: 40 }, (_, i) => 50_000_000n + BigInt(i) * 15n);
  const tsOf = await T.blockClock(pub, blocks, head, "test-chain-a");
  assert.ok(pub.peak <= 4, `peak ${pub.peak} header reads in flight`);
  for (const b of blocks.slice(-24)) assert.equal(tsOf(b), 1_792_000_000 + Number(b) * 3, "newest blocks: exact");
  assert.equal(tsOf(head), 1_792_000_000 + Number(head) * 3);
  const first = pub.reads;
  await T.blockClock(pub, blocks, head, "test-chain-a");
  assert.equal(pub.reads, first, "the next sweep reads no header it has seen");
});
