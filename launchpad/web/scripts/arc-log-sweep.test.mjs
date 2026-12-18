import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { isRateLimitError, logSweepConcurrency, rateLimitBackoffMs, searchDeployBlock, sharedLimiter, logGate } from "../lib/server/logSweep.ts";

// Arc log-sweep pacing (lib/server/logSweep.ts + the arc-mainnet chain entry). Offline: no RPC.
register(new URL("./ts-esm-hook.mjs", import.meta.url));
process.env.NEXT_PUBLIC_CHAINS = "arc-mainnet,base-mainnet";
const { getChain } = await import("../lib/chains.ts");
const { ARC_EXPLORER } = await import("../lib/cctp.ts");

test("Arc log sweeps: 9,001-block windows (cap is 10,000 inclusive), one paced slot, official explorer", () => {
  const arc = getChain("arc-mainnet");
  assert.equal(arc.logRpcUrl, "https://rpc.mainnet.arc.io");
  // A window is [lo, lo+logStep] = logStep+1 blocks; the RPC refuses 10,001.
  assert.ok(arc.logStep + 1 <= 10_000, `window ${arc.logStep + 1} exceeds rpc.mainnet.arc.io's 10,000`);
  assert.equal(logSweepConcurrency(arc, 8), 1);
  assert.equal(logSweepConcurrency(arc, 12), 1);
  // arc-scan.org serves a Cloudflare challenge to every client; Circle's Blockscout serves pages.
  assert.equal(arc.explorer, "https://arc.etherscan.io");
  assert.equal(ARC_EXPLORER, "https://arc.etherscan.io");
});

test("other chains keep the default sweep width", () => {
  assert.equal(logSweepConcurrency({}, 8), 8);
  assert.equal(logSweepConcurrency({}, 12), 12);
  assert.equal(logSweepConcurrency({ logConcurrency: 0 }, 8), 8);
  assert.equal(logSweepConcurrency({ logConcurrency: 50 }, 8), 8, "never wider than the caller's default");
  for (const key of ["base-mainnet", "bsc-mainnet"]) {
    const c = getChain(key);
    if (c?.key === key) assert.equal(logSweepConcurrency(c, 8), 8, key);
  }
});

test("rate limits are recognised through viem's cause chain, other errors are not", () => {
  // The shape Arc's endpoint returns: JSON-RPC -32005 inside HTTP 200, wrapped by viem.
  assert.equal(isRateLimitError({ shortMessage: "Request exceeds defined limit.", cause: { code: -32005, message: "rate limit exceeded" } }), true);
  assert.equal(isRateLimitError({ name: "HttpRequestError", status: 429 }), true);
  assert.equal(isRateLimitError(new Error("Too Many Requests")), true);
  assert.equal(isRateLimitError({ code: -32012, message: "requested range too large" }), false);
  assert.equal(isRateLimitError(new Error("execution reverted")), false);
  assert.equal(isRateLimitError(undefined), false);
});

test("backoff grows and stays bounded", () => {
  assert.equal(rateLimitBackoffMs(0, () => 0), 400);
  assert.equal(rateLimitBackoffMs(1, () => 0), 800);
  assert.ok(rateLimitBackoffMs(9, () => 0.999) <= 400 * 8 + 200);
});

test("deploy-block search: a throttled probe is retried, never read as 'no code yet'", async () => {
  const deployed = 21_940_053n;
  let calls = 0;
  // Every third probe is refused (as Arc's public RPC does under load), then answers on retry.
  const probe = async (b) => {
    calls++;
    if (calls % 3 === 0) throw Object.assign(new Error("rate limit exceeded"), { code: -32005 });
    return b >= deployed;
  };
  const found = await searchDeployBlock(21_157_597n, 26_325_456n, probe, async () => {});
  assert.equal(found, deployed);
});

test("deploy-block search: a probe that keeps failing yields unknown (null), not a later block", async () => {
  let n = 0;
  const probe = async (b) => {
    n++;
    if (n > 4) throw new Error("rate limit exceeded");
    return b >= 22_000_000n;
  };
  assert.equal(await searchDeployBlock(21_000_000n, 26_000_000n, probe, async () => {}), null);
});

test("shared limiter: never more than its slots in flight across callers, every call completes in order", async () => {
  const run = sharedLimiter("test:arc", 2);
  assert.equal(sharedLimiter("test:arc", 2), run, "one limiter per key, process-wide");
  let inFlight = 0, peak = 0;
  const done = [];
  const job = (i) => run(async () => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--; done.push(i);
    if (i === 3) throw new Error("window refused");
    return i;
  });
  const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => job(i)));
  assert.equal(peak, 2);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 8, "a failed call releases its slot");
  assert.deepEqual([...done].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test("log gate: Arc sweeps share one process-wide limiter, other chains pass straight through", async () => {
  const arc = getChain("arc-mainnet");
  assert.equal(logGate(arc), logGate(arc), "trade tapes, launch-time and fee-model scans share Arc's slots");
  assert.equal(logGate(arc), sharedLimiter("logs:arc-mainnet", 1));
  const plain = logGate({ key: "base-mainnet" });
  assert.notEqual(plain, logGate(arc));
  assert.equal(await plain(async () => 7), 7);
});

test("shared limiter paces starts by its minimum gap", async () => {
  const run = sharedLimiter("test:paced", 1, 40);
  const starts = [];
  await Promise.all(Array.from({ length: 4 }, () => run(async () => { starts.push(Date.now()); })));
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 35, `gap ${starts[i] - starts[i - 1]}ms`);
});

// 2026-11-11: paced from the PLAN, a timer that fired late (a loaded event loop: a full test run, a busy server) shrank
// the next wait by its lateness, and starts landed 0-25 ms apart on a 40 ms gap (a burst at rpc.mainnet.arc.io, and
// this file's flake). Each start is now a full gap after the previous REAL start, whatever the loop is doing.
test("shared limiter keeps the full gap when the event loop is blocked (late timers never bunch starts)", async () => {
  const run = sharedLimiter("test:paced-blocked", 1, 40);
  const starts = [];
  const block = setInterval(() => { const t = Date.now(); while (Date.now() - t < 25) { /* a busy loop */ } }, 5);
  try {
    await Promise.all(Array.from({ length: 6 }, () => run(async () => { starts.push(Date.now()); })));
  } finally { clearInterval(block); }
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 40, `gap ${starts[i] - starts[i - 1]}ms`);
});
