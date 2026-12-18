// Owner 2026-12-13: "alerts to be sounded even if I'm not in that tab, and even if I'm not in the browser,
// notifications pushed in my macbook". The alert feeds keep reading in a hidden tab (worker timer), and alerts go out as
// OS notifications through the service worker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("alert feeds keep polling while the tab is hidden, only when an alert is on", () => {
  const poll = read("lib/client/poll.ts");
  assert.match(poll, /if \(hidden && !wantsBackground\(rec\)\) return;/);
  assert.match(poll, /rec\.bgCancel = bgTimeout\(/);
  assert.match(poll, /new Worker\(url\)/);
  const live = read("lib/client/liveTrades.ts");
  assert.match(live, /if \(document\.hidden && bgRef\.current\)/);
  const chart = read("components/bundle/DeskChart.tsx");
  assert.match(chart, /const bg = alertRules\.some\(\(r\) => r\.on\) \|\| strkAlerts\.some\(\(a\) => a\.on && !a\.done\);/);
  assert.match(chart, /stamp: \(x: TerminalData\) => x\?\.at \?\? 0, background: bg \}/);
  assert.match(chart, /every: 1_500, background: bg,/);
  assert.match(read("components/bundle/DeskAlerts.tsx"), /\{ every: 60_000, background: active \}/);
});

test("alerts reach the OS notification centre through the service worker", () => {
  assert.match(read("components/bundle/DeskAlerts.tsx"), /osNotify\("STARKPad holder alert", text, tx, /);
  assert.match(read("components/bundle/StrkAlerts.tsx"), /osNotify\("STARKPad STRK alert", text, a\.id, /);
  const n = read("lib/client/osNotify.ts");
  assert.match(n, /localNotify\(title, body, url, tag\)/);
  assert.doesNotMatch(read("components/bundle/DeskAlerts.tsx"), /new Notification\(/);
});
