// Capacity pass 2026-12-07 (scratchpad capacity-1000.md): shared answers for the hot polls + a quote concurrency cap.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const L = await import("../lib/server/loadShed.ts");

test("coalesced: 1,000 concurrent identical polls run ONE computation and get the same body", async () => {
  let runs = 0;
  const produce = async () => { runs++; await new Promise((r) => setTimeout(r, 20)); return { trades: [1, 2], n: runs }; };
  const bodies = await Promise.all(Array.from({ length: 1000 }, () => L.coalesced("t:one", 1_000, produce)));
  assert.equal(runs, 1);
  assert.ok(bodies.every((b) => b === bodies[0]));
  assert.deepEqual(JSON.parse(bodies[0]), { trades: [1, 2], n: 1 });
  // inside the window: still shared; different key: its own computation
  await L.coalesced("t:one", 1_000, produce);
  assert.equal(runs, 1);
  await L.coalesced("t:two", 1_000, produce);
  assert.equal(runs, 2);
});

test("coalesced: the window expires, and a failure is never shared afterwards", async () => {
  let runs = 0;
  await L.coalesced("t:exp", 30, () => ++runs);
  await new Promise((r) => setTimeout(r, 45));
  await L.coalesced("t:exp", 30, () => ++runs);
  assert.equal(runs, 2);
  let n = 0;
  await assert.rejects(L.coalesced("t:fail", 1_000, () => { n++; throw new Error("upstream 429"); }));
  assert.equal(await L.coalesced("t:fail", 1_000, () => { n++; return { ok: true }; }), '{"ok":true}');
  assert.equal(n, 2);
});

test("gate: at most max at once, refused past it, a slot frees on release (once)", () => {
  const a = L.gate("t:g", 2), b = L.gate("t:g", 2);
  assert.ok(a && b);
  assert.equal(L.gate("t:g", 2), null);
  a(); a(); // a double release frees one slot, not two
  const c = L.gate("t:g", 2);
  assert.ok(c);
  assert.equal(L.gate("t:g", 2), null);
  const s = L.gateStats().find((g) => g.name === "t:g");
  assert.equal(s.busy, 2);
  assert.equal(s.refused, 2);
  b(); c();
});

test("envInt: positive integers only", () => {
  process.env.X_LS_A = "12"; process.env.X_LS_B = "-3"; process.env.X_LS_C = "abc";
  assert.equal(L.envInt("X_LS_A", 5), 12);
  assert.equal(L.envInt("X_LS_B", 5), 5);
  assert.equal(L.envInt("X_LS_C", 5), 5);
  assert.equal(L.envInt("X_LS_UNSET", 5), 5);
});

test("routes: the terminal live poll is shared + edge-cacheable, but ?fresh=1 never is", () => {
  const src = read("app/api/terminal/[address]/route.ts");
  const fresh = src.indexOf('sp.get("fresh") === "1"');
  const shared = src.indexOf("coalesced(`termlive:");
  assert.ok(fresh > 0 && shared > fresh, "fresh is answered before the shared copy");
  assert.match(src.slice(fresh, shared), /no-store/);
  assert.match(src, /s-maxage=1, stale-while-revalidate=2/);
  // a partial (cold) answer is never shared
  assert.match(src, /if \(d\.partial\) \{ partialSeen = true; throw/);
});

test("routes: quotes coalesce per identical request and are capped; signable plans are not", () => {
  const src = read("app/api/starknet/swap/route.ts");
  const q = src.indexOf("if (r.quoteOnly === true)");
  // (the signable plan is now planned through planWithRetry - one more try after a transient failure,
  // lib/server/starknet/swapRescue.ts - so it is found by its own planSwap call, after the quote branch closes)
  // (2026-12-14: through planRouted, which remembers pairs that route: a later "no route" for them is the network)
  const plain = src.lastIndexOf("planRouted((body ?? {}) as");
  assert.ok(q > 0 && plain > q);
  const signable = src.slice(plain, src.indexOf("} catch (e0)", plain));
  assert.ok(signable.length > 0 && !/coalesced\(|gateOrWait\(|gate\(/.test(signable), "a plan to sign is never shared and never queued");
  assert.equal((src.match(/coalesced\(/g) || []).length, 1, "one shared path: the quote");
  assert.match(src.slice(q, plain), /coalesced\(`snquote:/);
  assert.match(src.slice(q, plain), /gateOrWait\("starknet-quote"/);
  // audit 2026-12-07 A1: a quote is never refused (no 503 shared by every joined viewer)
  assert.doesNotMatch(src.slice(q, plain), /status: 503/);
  // the key carries the taker (plans hold the taker's calls) and every input that changes the answer
  assert.match(src, /JSON\.stringify\(\[r\.taker, r\.sell, r\.buy, r\.amount, r\.slippageBps \?\? null, bridgeFee\]\)/);
  const cond = read("app/api/starknet/conditions/route.ts");
  assert.match(cond, /coalesced\(`snq:/);
  assert.match(cond, /public, max-age=0, s-maxage=1, stale-while-revalidate=5/);
});

test("gateOrWait (audit 2026-12-07 A1): waits for a slot, then runs past the cap instead of failing", async () => {
  const hold = L.gate("t:w", 1);
  const t0 = Date.now();
  const late = await L.gateOrWait("t:w", 1, 120);
  assert.ok(Date.now() - t0 >= 100, "it waited");
  assert.equal(typeof late, "function", "and still runs");
  assert.equal(L.gateStats().find((g) => g.name === "t:w").overflow, 1);
  late(); hold();
  const free = await L.gateOrWait("t:w", 1, 120);
  assert.equal(L.gateStats().find((g) => g.name === "t:w").busy, 1, "a real slot when one is free");
  free();
});
