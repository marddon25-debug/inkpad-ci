// The copytrade relay's 10k-tab paths (lib/server/copytradeRelay.ts): an event reaches only the tabs following
// that wallet, the leaderboard's program-wide tap feeds followed wallets (once per signature), "any" swaps reach
// only the tabs that asked, and tabs past the old 400 cap are accepted. No upstream sockets (SOLANA_WS_PUBLIC=off).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

process.env.SOLANA_WS_PUBLIC = "off";
delete process.env.SOLANA_WS_URL;
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { copytradeRelay } = await import("../lib/server/copytradeRelay.ts");
const { PUMP_PROGRAM } = await import("../lib/copytrade/pumpEvents.ts");

// base58 only (no 0): the relay drops anything that isn't a Solana address
const W = (i) => ("So1" + [...String(i).padStart(10, "0")].map((d) => "123456789A"[d]).join("") + "1".repeat(40)).slice(0, 44);
const pumpLogs = [`Program ${PUMP_PROGRAM} invoke [1]`, "Program data: AAAA", `Program ${PUMP_PROGRAM} success`];
const tap = (...a) => globalThis.__copytradeTap(...a);

test("8,000 tabs per machine (16k on two): a trade reaches only its followers, once per signature", () => {
  const relay = copytradeRelay();
  const got = new Array(8_000).fill(0);
  const detach = [];
  for (let i = 0; i < 8_000; i++) detach.push(relay.attach([W(i % 500), W(500 + (i % 7))], () => { got[i]++; }));
  assert.equal(relay.stats().clients, 8_000, "no 400-tab cap");
  assert.throws(() => relay.attach([W(1)], () => {}), /relay full/, "the per-machine cap holds");
  const t0 = performance.now();
  tap(W(3), "sigA", 1, pumpLogs);
  tap(W(3), "sigA", 1, pumpLogs); // the second socket / backstop copy
  const ms = performance.now() - t0;
  const reached = got.reduce((n, g) => n + (g ? 1 : 0), 0);
  assert.equal(reached, 16, "only the 16 tabs following W(3)");
  assert.ok(got.every((g) => g <= 1), "each tab once");
  assert.ok(ms < 50, `fan-out ${ms.toFixed(1)} ms`);
  tap(W(9_999), "sigB", 2, pumpLogs); // not followed: nothing
  assert.equal(got.reduce((a, b) => a + b, 0), 16);
  for (const d of detach) d();
  assert.equal(relay.stats().clients, 0);
  assert.equal(relay.stats().wallets, 0);
});

test("a non-pump swap goes only to tabs that asked any= for that wallet", () => {
  const relay = copytradeRelay();
  const events = { a: [], b: [] };
  const da = relay.attach([W(1)], (e) => events.a.push(e), [W(1)]);
  const db = relay.attach([W(1)], (e) => events.b.push(e));
  // Not pump, but swap-like (a Raydium-style log): forwarded without logs, only to the any= tab.
  tap(W(1), "sigC", 3, ["Program 675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8 invoke [1]", "Program log: ray_log: swap", "Program 675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8 success"]);
  tap(W(1), "sigD", 4, pumpLogs);
  assert.ok(events.b.every((e) => !e.any), "the plain tab never gets any-swaps");
  assert.equal(events.b.filter((e) => e.sig === "sigD").length, 1);
  assert.equal(events.a.filter((e) => e.sig === "sigD").length, 1);
  da(); db();
});
