// STRK / USD on the bundle desk (owner 2026-12-12: "STRK / USD-- it shows nothing and we need to have alerts there for
// zones and 1m time frame up to 1d"): the chart route's retry + last-good fallback, the six timeframes on both views,
// and the price alerts (zone enter / leave, level cross direction, % move window, cooldown, unknown never fires).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { readStrkChart, strkAnswer, strkLastGood, STRK_CACHE_MS, STRK_POLL_MS, STRK_TF_LIST, STRK_TV_INTERVAL, STRK_TIMEOUT_MS } from "../lib/strkKlines.ts";
import { armed, crossed, newStrkAlert, parseStrkAlerts, pushPrice, stepStrkAlerts } from "../lib/starknet/strkAlerts.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const kl = [[60_000, "0.10", "0.11", "0.09", "0.105"], [120_000, "0.105", "0.12", "0.1", "0.11"]];

test("a read retries once; a failed refresh serves the last good read, stale with its age; nothing ever = no answer", async () => {
  let calls = 0;
  const get = async (path) => {
    if (path.startsWith("/ticker")) return { lastPrice: "0.111", priceChangePercent: "1.5" };
    if (++calls === 1) throw new Error("TimeoutError");
    return kl;
  };
  const c = await readStrkChart("1m", get, () => 1_000);
  assert.equal(calls, 2);
  assert.equal(c.price, 0.111);
  const lg = strkLastGood();
  assert.equal(lg.fallback("1m", 5_000), null);
  lg.keep(c);
  const f = lg.fallback("1m", 31_000);
  assert.equal(f.stale, true);
  assert.equal(f.ageSec, 30);
  assert.equal(f.price, 0.111);
  assert.equal(lg.fallback("1h", 31_000), null, "per timeframe");
  await assert.rejects(readStrkChart("1h", async () => { throw new Error("down"); }));
});

test("six timeframes, 1m cached 15 s, TradingView interval per timeframe, 8 s timeout; the route serves the fallback", () => {
  assert.deepEqual(STRK_TF_LIST, ["1m", "5m", "15m", "1h", "4h", "1d"]);
  // live (owner 2026-12-12): the shared cache is at most 5 s on 1m / 5m, 15 s otherwise; the desk polls as often
  assert.equal(STRK_CACHE_MS["1m"], 5_000);
  assert.equal(STRK_CACHE_MS["5m"], 5_000);
  assert.equal(STRK_CACHE_MS["1h"], 15_000);
  assert.deepEqual(STRK_POLL_MS, STRK_CACHE_MS);
  assert.deepEqual(STRK_TV_INTERVAL, { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D" });
  assert.equal(STRK_TIMEOUT_MS, 8_000);
  const route = read("app/api/starknet/strk-chart/route.ts");
  assert.match(route, /coalesced\(`strkchart:\$\{tf\}`, ttl, /);
  assert.match(route, /const r = await strkAnswer\(tf, async \(\) => JSON\.parse\(await coalesced\(`strkchart:\$\{tf\}`, ttl, \(\) => readStrkChart\(tf, get\)\)\) as StrkChart, lastGood\);/);
  const ui = read("components/bundle/DeskStrkChart.tsx");
  assert.match(ui, /STRK price unavailable, retrying/);
  assert.match(ui, /src=\{tvStrkSrc\(STRK_TV_INTERVAL\[tf\]\)\}/);
});

const Z = (kind, p = {}) => newStrkAlert("a", { kind, ...p });

test("zone enter / leave (either order typed, edges inside)", () => {
  const enter = Z("enter", { lo: 0.12, hi: 0.1 });
  assert.equal(crossed(enter, 0.09, 0.1, [], 0), true);
  assert.equal(crossed(enter, 0.1, 0.11, [], 0), false, "already inside");
  assert.equal(crossed(enter, 0.13, 0.12, [], 0), true, "from above");
  const exit = Z("exit", { lo: 0.1, hi: 0.12 });
  assert.equal(crossed(exit, 0.11, 0.125, [], 0), true);
  assert.equal(crossed(exit, 0.11, 0.12, [], 0), false);
  assert.equal(crossed(exit, 0.13, 0.14, [], 0), false);
});

test("level cross by direction; touching the level counts", () => {
  assert.equal(crossed(Z("crossUp", { lo: 0.1 }), 0.099, 0.1, [], 0), true);
  assert.equal(crossed(Z("crossUp", { lo: 0.1 }), 0.101, 0.099, [], 0), false);
  assert.equal(crossed(Z("crossDown", { lo: 0.1 }), 0.101, 0.1, [], 0), true);
  assert.equal(crossed(Z("crossDown", { lo: 0.1 }), 0.099, 0.12, [], 0), false);
});

test("an unknown price (or no earlier price) never fires", () => {
  for (const a of [Z("crossUp", { lo: 0.1 }), Z("enter", { lo: 0.1, hi: 0.2 }), Z("move", { pct: 1, mins: 5 })]) {
    assert.equal(crossed(a, 0.05, null, [{ t: 0, p: 0.05 }], 60_000), false);
    assert.equal(crossed(a, 0.05, NaN, [{ t: 0, p: 0.05 }], 60_000), false);
  }
  assert.equal(crossed(Z("crossUp", { lo: 0.1 }), null, 0.2, [], 0), false);
  assert.equal(crossed(Z("crossUp", { lo: null }), 0.05, 0.2, [], 0), false);
});

test("% move within N minutes: against the oldest price inside the window", () => {
  const a = Z("move", { pct: 5, mins: 10 });
  const hist = [{ t: 0, p: 0.1 }, { t: 6 * 60_000, p: 0.1 }];
  assert.equal(crossed(a, 0.1, 0.105, hist, 10 * 60_000), true);
  assert.equal(crossed(a, 0.1, 0.104, hist, 10 * 60_000), false);
  assert.equal(crossed(a, 0.1, 0.095, hist, 10 * 60_000), true, "either way");
  assert.equal(crossed(a, 0.1, 0.2, [], 10 * 60_000), false, "no history");
  assert.equal(pushPrice([{ t: 0, p: 1 }], null, 25 * 3600_000).length, 0);
});

test("one-shot spends itself; repeating waits out its cooldown", () => {
  const once = Z("crossUp", { lo: 0.1 });
  let r = stepStrkAlerts([once], 0.09, 0.11, [], 1000);
  assert.equal(r.fired.length, 1);
  assert.equal(r.alerts[0].done, true);
  assert.equal(stepStrkAlerts(r.alerts, 0.09, 0.11, [], 10 ** 9).fired.length, 0);
  const rep = Z("crossUp", { lo: 0.1, repeat: true, cooldownMin: 5 });
  r = stepStrkAlerts([rep], 0.09, 0.11, [], 0);
  assert.equal(r.fired.length, 1);
  assert.equal(armed(r.alerts[0], 4 * 60_000), false);
  assert.equal(stepStrkAlerts(r.alerts, 0.09, 0.11, [], 4 * 60_000).fired.length, 0);
  assert.equal(stepStrkAlerts(r.alerts, 0.09, 0.11, [], 5 * 60_000).fired.length, 1);
  assert.equal(stepStrkAlerts([{ ...rep, on: false }], 0.09, 0.11, [], 0).fired.length, 0);
});

test("stored alerts read back safely; the runner uses the shared feed, stale never fires", () => {
  assert.deepEqual(parseStrkAlerts("{"), []);
  const [a] = parseStrkAlerts(JSON.stringify([{ id: "x", kind: "enter", lo: 0.1, hi: "x", cooldownMin: 99999 }, { id: "y", kind: "bogus" }]));
  assert.equal(a.hi, null);
  assert.equal(a.cooldownMin, 1440);
  const ui = read("components/bundle/StrkAlerts.tsx");
  assert.match(ui, /usePoll<StrkChart>\(active \? withBase\("\/api\/starknet\/strk-chart\?tf=1m"\) : null, \{ every: STRK_ALERT_POLL_MS, background: active \}\)/);
  assert.match(ui, /export const STRK_ALERT_POLL_MS = 15_000;/);
  assert.match(ui, /const price = d\.stale \? null : d\.price;/);
  assert.doesNotMatch(ui, /fetch\(|binance\.vision/i);
  assert.match(read("components/bundle/DeskChart.tsx"), /useStrkAlertRunner\(\);/);
});

test("the route's logic with a mocked fetch: a timeout (nothing yet = 503), a good read, a timeout served stale, then recovery", async () => {
  const lg = strkLastGood();
  let mode = "timeout", clock = 1_000_000;
  const fetchJson = async (path) => {
    if (mode === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    if (path.startsWith("/ticker")) return { lastPrice: mode === "ok" ? "0.111" : "0.120", priceChangePercent: "2" };
    return kl;
  };
  const answer = () => strkAnswer("5m", () => readStrkChart("5m", fetchJson, () => clock), lg, () => clock);
  let r = await answer();
  assert.equal(r.status, 503);
  assert.match(r.body.error, /STRK price unavailable, retrying/);
  mode = "ok";
  r = await answer();
  assert.equal(r.status, 200); assert.equal(r.fresh, true); assert.equal(r.body.price, 0.111); assert.equal(r.body.stale, undefined);
  mode = "timeout"; clock += 12_000;
  r = await answer();
  assert.equal(r.status, 200); assert.equal(r.fresh, false); assert.equal(r.body.stale, true); assert.equal(r.body.ageSec, 12); assert.equal(r.body.price, 0.111);
  mode = "recovered"; clock += 5_000;
  r = await answer();
  assert.equal(r.fresh, true); assert.equal(r.body.price, 0.12); assert.equal(r.body.stale, undefined);
  // and the stale one is the newest good read now
  mode = "timeout"; clock += 1_000;
  assert.equal((await answer()).body.price, 0.12);
});

test("STRK inside the chart card, live dot, bell, above / below", () => {
  const chart = read("components/bundle/DeskChart.tsx");
  assert.match(chart, /\{mixBtn\("token", "Token"\)\}\{mixBtn\("strk", "STRK\/USD"\)\}\{mixBtn\("both", "Both"\)\}/);
  assert.match(read("lib/starknet/deskLayout.ts"), /export const resolveMix = \(m: ChartMix, wide: boolean\): Exclude<ChartMix, "auto"> => \(m === "auto" \? \(wide \? "both" : "token"\) : m\);/);
  const ui = read("components/bundle/DeskStrkChart.tsx");
  assert.match(ui, /usePoll<StrkChart>\(withBase\(`\/api\/starknet\/strk-chart\?tf=\$\{tf\}`\), \{ every: STRK_POLL_MS\[tf\] \}\)/);
  assert.match(ui, /\{live \? "Live" : q\.data\?\.stale \? "Stale" : "Waiting"\}/);
  assert.match(ui, /Alert at price…/);
  assert.match(read("lib/starknet/strkAlerts.ts"), /crossUp: "Price goes above",\n  crossDown: "Price goes below",/);
});
