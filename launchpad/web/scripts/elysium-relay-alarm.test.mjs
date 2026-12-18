import assert from "node:assert/strict";
import { test } from "node:test";
import { relayAlarm, relayHype } from "../lib/elysium/relayAlarm.ts";

const base = { balance: 0.2, low: false, floor: 0.002, spentHour: 0, spentDay: 0, postsHour: 0, postsDay: 0, costPerPost: 0.0001, postsLeft: 1980, capHourly: 0.05, capDaily: 0.3, capHit: null };

test("relay alarm: silent when funded and under the caps", () => {
  assert.equal(relayAlarm({ relay: "relayer", relayStats: base }), null);
  assert.equal(relayAlarm(null), null);
});
test("relay alarm: out of gas is an error and says what happens to sends", () => {
  const a = relayAlarm({ relay: "wallet-posts", relayStats: { ...base, balance: 0.0018, low: true } });
  assert.equal(a.level, "err");
  assert.match(a.text, /out of HyperEVM gas \(0\.0018 HYPE, needs 0\.002\)/);
  assert.match(a.text, /public node/);
});
test("relay alarm: a reached spend cap names which one", () => {
  const a = relayAlarm({ relay: "wallet-posts", relayStats: { ...base, capHit: "day" } });
  assert.equal(a.level, "warn");
  assert.match(a.text, /daily spend cap is reached \(0\.3000 HYPE\)/);
});
test("relay alarm: low balance says how many posts are left", () => {
  const a = relayAlarm({ relay: "relayer", relayStats: { ...base, balance: 0.03, low: true, postsLeft: 280 } });
  assert.match(a.text, /0\.0300 HYPE, about 280 posts left/);
});
test("relayHype: unknown is '-', tiny values keep 2 significant digits, never an em dash", () => {
  assert.equal(relayHype(null), "-");
  assert.equal(relayHype(0.000024), "0.000024 HYPE");
  assert.equal(relayHype(1.5), "1.50 HYPE");
  for (const t of [relayAlarm({ relayStats: { ...base, balance: 0.001 } }).text]) assert.ok(!/[–—]/.test(t));
});

// 2026-11-08: the hourly cap tripped mid-run and the owner's sells landed one by one with nothing on the bundle page saying why
const { relayNotice } = await import("../lib/elysium/relayAlarm.ts");
test("bundle relay notice: silent while bundles land together", () => {
  assert.equal(relayNotice({ relay: "relayer", relayStats: base }), null);
  assert.equal(relayNotice(null), null);
});
test("bundle relay notice: a spend cap or an empty relayer says trades go one wallet at a time", () => {
  const cap = relayNotice({ relay: "wallet-posts", relayStats: { ...base, capHit: "hour", capHourly: 0.5 } });
  assert.equal(cap.level, "warn");
  assert.match(cap.text, /hourly spend cap \(0\.5000 HYPE\)/);
  assert.match(cap.text, /one wallet at a time/);
  const dry = relayNotice({ relay: "wallet-posts", relayStats: { ...base, balance: 0.001 } });
  assert.equal(dry.level, "err");
  assert.match(dry.text, /out of HyperEVM gas/);
  assert.match(relayNotice({ relay: "wallet-posts", relayStats: base }).text, /Fast relay paused/);
  const low = relayNotice({ relay: "relayer", relayStats: { ...base, balance: 0.03, low: true, postsLeft: 12 } });
  assert.match(low.text, /about 12 posts left/);
  for (const n of [cap, dry, low]) assert.ok(!/[–—]/.test(n.text));
});

test("bundle notice: silent while sends go straight to the sequencer, even with the relayer's gas low (2026-11-09)", async () => {
  const s = { balance: 0.001, low: true, floor: 0.002, spentHour: 0, spentDay: 0, postsHour: 0, postsDay: 0, costPerPost: null, postsLeft: null, capHourly: 0.5, capDaily: 2, capHit: null, sequencer: true };
  assert.equal(relayNotice({ relay: "relayer", relayStats: s }), null);
  assert.ok(relayNotice({ relay: "relayer", relayStats: { ...s, sequencer: false } }), "without the sequencer the gas notice still shows");
});
