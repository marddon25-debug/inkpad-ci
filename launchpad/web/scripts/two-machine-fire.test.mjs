// Two Fly machines, one order store (2026-11-12): an order placed through the NON-leader already past its trigger fires
// in the place write on that machine (lib/server/live/conditions.ts), and the leader's watcher loads it within ~1 s and
// re-evaluates it (lib/server/live/watcher.ts write()). Both go through kvMutate's compare-and-set on the same wallet key
// with the same tickWallet rule, which only fires ARMED orders; so it fires exactly once, whichever lands first. Here
// two separate imports of lib/server/kv.ts stand for the two machines (each with its own in-process caches and
// serialisation, as on two machines), sharing one store, and race the two paths.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export{}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const here = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "two-machine-fire-"));
process.chdir(tmp); // kv.ts keeps its local store under <cwd>/.data: one directory, shared by both "machines"
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
const machineA = await import(`${new URL("../lib/server/kv.ts", import.meta.url).href}?machine=a`);
const machineB = await import(`${new URL("../lib/server/kv.ts", import.meta.url).href}?machine=b`);
process.chdir(here);
const { tickWallet } = await import("../lib/live/conditionWatch.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");

const MAKER = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const at = (price) => () => ({ price, mcap: price * 1e9 });

// The same mutation both machines run: tickWallet on the stored list, write only when something changed.
const fireOn = (kv, key, price, now) => kv.kvMutate(key, () => [], (cur) => {
  const r = tickWallet(cur, at(price), now);
  return r.changed ? { next: cur, result: r.fired } : { result: r.fired };
});

test("an order fired at place time on one machine is never fired again by the other machine's watcher", async () => {
  const now = 1_000_000;
  const key = `cond:test:${MAKER}:once`;
  const order = newCondition({ maker: MAKER, chain: "arc-mainnet", token: TOKEN, symbol: "FOO", amount: "100", slippageBps: 300, side: "sell", kind: "stop", limitPrice: 0.9 }, now);
  process.chdir(tmp);
  try {
    await machineA.kvSave(key, [order]);
    // both machines see the price at/below the stop at the same moment and race
    const [a, b] = await Promise.all([fireOn(machineA, key, 0.85, now + 10), fireOn(machineB, key, 0.85, now + 11)]);
    assert.equal(a.length + b.length, 1, `fired ${a.length} on A and ${b.length} on B: must be exactly once in total`);
    const stored = await machineB.kvLoad(key, []);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, "triggered");
    // and a later pass on either machine (the leader's watcher re-sync) fires nothing
    assert.equal((await fireOn(machineA, key, 0.5, now + 2000)).length, 0);
    assert.equal((await fireOn(machineB, key, 0.5, now + 2000)).length, 0);
  } finally { process.chdir(here); }
});

test("100 races between the two machines: never a double fire", async () => {
  process.chdir(tmp);
  try {
    let total = 0;
    for (let i = 0; i < 100; i++) {
      const key = `cond:test:${MAKER}:race${i}`;
      const o = newCondition({ maker: MAKER, chain: "arc-mainnet", token: TOKEN, symbol: "FOO", amount: "1", slippageBps: 300, side: "sell", kind: "stop", limitPrice: 0.9 }, 1_000);
      await machineA.kvSave(key, [o]);
      const [a, b] = await Promise.all([fireOn(machineA, key, 0.5, 2_000), fireOn(machineB, key, 0.5, 2_001)]);
      assert.equal(a.length + b.length, 1, `race ${i}: fired ${a.length + b.length} times`);
      total++;
    }
    assert.equal(total, 100);
  } finally { process.chdir(here); }
});
