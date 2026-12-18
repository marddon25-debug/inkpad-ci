// Two Fly machines (2026-11-12): only the leader (lib/server/leader.ts) runs the jobs that ACT. instrumentation.ts is run
// for real here with every boot module stubbed to record that it started.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";

const BOOTS = {
  "./lib/server/net": "installServerNet",
  "./lib/server/tradeBoot": "bootTradeIndexer",
  "./lib/server/live/conditionsBoot": "bootConditionWatcher",
  "./lib/server/starknet/conditionsBoot": "bootSnConditionWatcher",
  "./lib/server/sui/conditionsBoot": "bootSuiConditionWatcher",
  "./lib/server/dividendKeeperBoot": "bootDividendKeeper",
  "./lib/server/copytrade/leaderboard": "bootPumpLeaderboard",
  "./lib/server/opsWalletsBoot": "bootOpsWalletsWatch",
  "./lib/server/warmBoot": "bootWarmer",
  "./lib/server/starknet/quoteWarm": "bootQuoteWarm",
  "./lib/server/starknet/swapWatchdog": "bootSwapWatchdog",
};
registerHooks({ resolve(specifier, context, nextResolve) {
  const fn = BOOTS[specifier];
  if (fn && context.parentURL?.includes("/instrumentation.ts")) {
    return { url: `data:text/javascript,export function ${fn}(){(globalThis.__boots??=[]).push(${JSON.stringify(fn)})}`, shortCircuit: true };
  }
  if (specifier === "./lib/server/leader" && context.parentURL?.includes("/instrumentation.ts")) return nextResolve("./lib/server/leader.ts", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { isLeader, leaderReplay } = await import("../lib/server/leader.ts");

const ACTING = ["bootConditionWatcher", "bootSnConditionWatcher", "bootSuiConditionWatcher", "bootDividendKeeper", "bootPumpLeaderboard", "bootOpsWalletsWatch"];
// (the swap watchdog is read-only and its bench state is per process: every machine routes by its own probes)
const EVERYWHERE = ["installServerNet", "bootTradeIndexer", "bootWarmer", "bootQuoteWarm", "bootSwapWatchdog"];

async function boots(env) {
  const saved = { ...process.env };
  Object.assign(process.env, { NEXT_RUNTIME: "nodejs" }, env);
  for (const k of ["FLY_MACHINE_ID", "KEEPER_MACHINE_ID"]) if (!(k in env)) delete process.env[k];
  globalThis.__boots = [];
  try {
    const mod = await import(`../instrumentation.ts?run=${Math.random()}`);
    await mod.register();
    return [...globalThis.__boots];
  } finally { process.env = saved; }
}

test("leader = this Fly machine is KEEPER_MACHINE_ID; unset or off Fly = leader (one machine behaves as today)", () => {
  assert.equal(isLeader({}), true, "local dev / tests");
  assert.equal(isLeader({ FLY_MACHINE_ID: "822040f7705258" }), true, "the single machine before the secret is set");
  assert.equal(isLeader({ FLY_MACHINE_ID: "822040f7705258", KEEPER_MACHINE_ID: "822040f7705258" }), true);
  assert.equal(isLeader({ FLY_MACHINE_ID: "91857ee2b14d38", KEEPER_MACHINE_ID: "822040f7705258" }), false, "the second machine");
  assert.equal(isLeader({ KEEPER_MACHINE_ID: "822040f7705258" }), true, "not on Fly");
});

test("a NON-leader starts none of the acting jobs, only the indexer, the net agent and the warmer", async () => {
  const started = await boots({ FLY_MACHINE_ID: "91857ee2b14d38", KEEPER_MACHINE_ID: "822040f7705258" });
  for (const b of ACTING) assert.ok(!started.includes(b), `${b} started on a non-leader`);
  for (const b of EVERYWHERE) assert.ok(started.includes(b), `${b} must run on every machine`);
});

test("the leader (and a single machine with no secret) starts everything, as before", async () => {
  for (const env of [{ FLY_MACHINE_ID: "822040f7705258", KEEPER_MACHINE_ID: "822040f7705258" }, { FLY_MACHINE_ID: "822040f7705258" }]) {
    const started = await boots(env);
    for (const b of [...ACTING, ...EVERYWHERE]) assert.ok(started.includes(b), `${b} missing on the leader`);
  }
});

test("on a non-leader, the leader-only endpoints answer with a fly-replay to the leader machine; on the leader, null", () => {
  const r = leaderReplay({ FLY_MACHINE_ID: "91857ee2b14d38", KEEPER_MACHINE_ID: "822040f7705258" });
  assert.ok(r);
  assert.equal(r.headers.get("fly-replay"), "instance=822040f7705258");
  assert.equal(leaderReplay({ FLY_MACHINE_ID: "822040f7705258", KEEPER_MACHINE_ID: "822040f7705258" }), null);
  assert.equal(leaderReplay({}), null);
  assert.equal(leaderReplay({ FLY_MACHINE_ID: "91857ee2b14d38", KEEPER_MACHINE_ID: "bad id;x" }), null, "a malformed secret is never put in a header");
});

test("the copytrade leaderboard / history endpoints and the live order stream replay to the leader before doing anything", () => {
  for (const f of ["app/api/copytrade/traders/route.ts", "app/api/copytrade/stream/route.ts", "app/api/live/stream/route.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const handlers = [...src.matchAll(/export async function (GET|POST)\(req: Request\) \{\n([\s\S]{0,400})/g)];
    assert.ok(handlers.length, `${f}: no handler found`);
    for (const [, verb, body] of handlers) {
      const first = body.split("\n").filter((l) => !/^\s*\/\//.test(l))[0];
      assert.match(first, /const replay = leaderReplay\(\); if \(replay\) return replay;/, `${f} ${verb}: must replay to the leader first`);
    }
  }
});
