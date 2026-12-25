// The site's own server against Ink's real nodes for over an hour: one that runs on, and every ten minutes two that have just started, as on
// the real host, where a server lives for minutes and the next one begins with what the others kept. Reads only.
import { execFileSync, spawn } from "node:child_process";
import { openSync, readFileSync } from "node:fs";
const MIN = 60_000, LAST = Number(process.env.SOAK_MIN ?? 75) * MIN, T0 = Date.now(), LOGS = process.env.RUNNER_TEMP ?? "/tmp", BACK = 11;
const pause = (ms) => new Promise((r) => setTimeout(r, ms)), at = () => (Date.now() - T0) / MIN, say = (...x) => console.log(`${at().toFixed(1).padStart(5)} min `, ...x);
let passes = 0, fails = 0; const check = (ok, what) => { if (ok) passes++; else fails++; console.log(`${ok ? "PASS" : "FAIL"} ${what}`); };
const sorted = (l) => [...l].sort((a, b) => a - b), part = (l, p) => (l.length ? sorted(l)[Math.min(l.length - 1, Math.floor(l.length * p))] : NaN), sec = (ms) => (ms / 1000).toFixed(2);

async function start(port, name) {
  const log = openSync(`${LOGS}/soak-${name}.log`, "a");
  const p = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(port)], { env: { ...process.env, PORT: String(port), VERCEL: "1" }, stdio: ["ignore", log, log] });
  for (let i = 0; i < 240; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/launchpad/api/health`, { signal: AbortSignal.timeout(2_000) })).ok) return p; } catch { /* not up yet */ } await pause(250); }
  throw new Error(`${name} did not start`);
}
const stop = async (p) => { const gone = new Promise((r) => p.once("exit", r)); p.kill("SIGTERM"); await Promise.race([gone, pause(5_000)]); if (p.exitCode === null) p.kill("SIGKILL"); await pause(500); };
async function ask(port, path) {
  const t = Date.now();
  try { const r = await fetch(`http://127.0.0.1:${port}/launchpad/api/${path}`, { signal: AbortSignal.timeout(60_000) }), j = await r.json(); return { ms: Date.now() - t, status: r.status, j }; }
  catch (e) { return { ms: Date.now() - t, status: 0, error: String(e?.message ?? e) }; }
}
const ram = (pid) => { try { return execFileSync("ps", ["-o", "rss=", "--pid", String(pid), "--ppid", String(pid)]).toString().trim().split(/\s+/).reduce((n, x) => n + Number(x), 0) / 1024; } catch { return NaN; } };
const byVolume = (rows) => [...rows].sort((a, b) => (b[5] ?? -1) - (a[5] ?? -1)), marksOf = (rows) => new Map(rows.filter((r) => typeof r[BACK] === "number").map((r) => [r[0], r[BACK]])), short = (r) => `${r[1]} ${r[0].slice(0, 8)}`;

const A = await start(3112, "long"); say("the long one is up");
// (Ink's most traded coins, which others are paid with: bitcoin and two dollars)
const BIG = ["0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98", "0x2d270e6886d130d724215a266106e6832161eaed", "0x0200c29006150606b650577bbe7b6248f58470c1"], big = [];
const lists = [], tokens = [], memory = [], cold = [], since = new Map(), flips = new Map(), names = new Map(), apart = []; let now = null, turn = 0;
// (launches: when each was first and last on the list of the long one, and the longest time that it was away in between)
const fresh = [], BORN = 8, seen = new Map(), ever = new Map(), lacked = [], moved = [], young = (r, min) => r[BORN] && Date.now() / 1000 - r[BORN] < min * 60, before = (r) => (r[3] > 0 && typeof r[4] === "number" && r[4] > -99.9 ? r[3] / (1 + r[4] / 100) : null);
// (what the last of those had in trades that stand on the list because of them. The 200 newest and the 60 with the highest caps are there for another
// reason; a tenth from below, because a few coins that others are paid with stand there with hardly any)
const barOf = (rows) => {
  const newest = new Set([...rows].sort((a, b) => (b[BORN] ?? 0) - (a[BORN] ?? 0)).slice(0, 200)), caps = new Set(rows.filter((r) => (r[7] ?? 0) >= 5_000 && (r[5] ?? 0) >= 100).sort((a, b) => (b[6] ?? 0) - (a[6] ?? 0)).slice(0, 60));
  const v = rows.filter((r) => !newest.has(r) && !caps.has(r) && r[5] !== null).map((r) => r[5]).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 10)] : 0;
};
/** Every token: how long it was away from the list and then back again. `some`: it had some money in its pools or some trades when it was last seen
 *  (for launches, which stand there because they are new); `much`: clearly more trades than the last place (for all others). */
const noted = (rows, t, when) => {
  const bar = barOf(rows);
  for (const r of rows) {
    const s = ever.get(r[0]), some = (r[7] ?? 0) >= 600 || (r[5] ?? 0) >= 2_000, much = when > 5 && (r[5] === null ? (r[7] ?? 0) >= 50_000 : r[5] >= Math.max(50, 1.5 * bar)); // (in the first minutes few volumes are known, and the last place asks for next to nothing)
    if (!s) { ever.set(r[0], { who: short(r), last: t, some, much, had: r[5], away: 0, at: 0, lost: 0, lostAt: 0, lostHad: null }); continue; }
    if (s.some && t - s.last > s.away) { s.away = t - s.last; s.at = when; }
    if (s.much && t - s.last > s.lost) { s.lost = t - s.last; s.lostAt = when; s.lostHad = s.had; }
    s.last = t; s.some = some; s.much = much; s.had = r[5];
  }
  return bar;
};
const bars = [];
const list = async () => {
  const a = await ask(3112, "ink-market"), rows = a.j?.rows ?? []; lists.push({ at: at(), ms: a.ms, status: a.status, age: a.j ? Date.now() - a.j.at : NaN, rows: rows.length, part: !!a.j?.part });
  if (a.status !== 200) return say("LIST", a.status, a.error ?? "");
  for (const r of rows) names.set(r[0], short(r));
  const marks = marksOf(rows), there = new Set(rows.map((r) => r[0]));
  big.push({ at: at(), of: BIG.map((t) => { const r = rows.find((x) => x[0].toLowerCase() === t); return !r ? "gone" : r[5] === null ? "unknown" : "told"; }) });
  for (const [t, back] of marks) if (!since.has(t)) { since.set(t, at()); say(`marked: ${names.get(t)} sells for ${(back * 100).toFixed(1)}%${flips.has(t) ? " (AGAIN)" : ""}`); }
  for (const t of [...since.keys()]) if (!marks.has(t) && there.has(t)) { say(`no longer marked: ${names.get(t)}, after ${(at() - since.get(t)).toFixed(1)} min`); since.delete(t); flips.set(t, (flips.get(t) ?? 0) + 1); }
  for (const r of rows) if (r[BORN] && r[BORN] * 1000 > T0) { const s = seen.get(r[0]); if (!s) seen.set(r[0], { who: short(r), wait: Date.now() - r[BORN] * 1000 }); }
  bars.push(noted(rows, Date.now(), at()));
  now = { rows, at: Date.now() };
};
const token = async () => {
  if (!now) return; const r = byVolume(now.rows)[turn++ % 25], a = await ask(3112, `ink-market/${r[0]}`); tokens.push({ at: at(), ms: a.ms, status: a.status });
  if (a.status !== 200) return say("TOKEN", short(r), a.status, a.error ?? "");
  const own = a.j?.row?.[3], there = now.rows.find((x) => x[0] === r[0])?.[3]; if (own > 0 && there > 0) apart.push({ who: short(r), by: Math.abs(own / there - 1) });
};
const newcomers = async () => {
  const one = await start(3113, "new"), l = await ask(3113, "ink-market"), rows = l.j?.rows ?? [], marks = marksOf(rows), there = new Set(rows.map((r) => r[0]));
  const missing = [...since].filter(([t, s]) => at() - s > 35 && there.has(t) && !marks.has(t)).map(([t]) => names.get(t)); await stop(one);
  const honest = byVolume(now?.rows ?? rows).find((r) => typeof r[BACK] !== "number"), two = await start(3113, "new"), t = honest ? await ask(3113, `ink-market/${honest[0]}`) : { ms: NaN, status: 0 }; await stop(two);
  // (a launch of the last ten hours whose pools the long one knows: what does a server that has just started say of it? That it cannot tell yet is fine; that there is no pool is wrong)
  const late = (now?.rows ?? []).filter((r) => young(r, 600) && !young(r, 3) && (r[7] ?? 0) >= 2_000 && typeof r[BACK] !== "number"), one1 = late[(fresh.length * 7) % Math.max(1, late.length)], knows = one1 ? await ask(3112, `ink-market/${one1[0]}`) : null;
  if (knows?.j?.ways?.length) { const three = await start(3113, "new"), x = await ask(3113, `ink-market/${one1[0]}`); await stop(three); fresh.push({ who: short(one1), status: x.status, ways: x.j?.ways?.length ?? 0, ms: x.ms }); }
  if (now && rows.length) {
    const own = new Map(rows.map((r) => [r[0], r])), launches = now.rows.filter((r) => young(r, 60) && r[3] !== null), absent = launches.filter((r) => !own.has(r[0]));
    lacked.push({ of: launches.length, absent: absent.length }); if (absent.length) say(`the new one's first list lacks ${absent.length} of ${launches.length} launches of the last hour: ${absent.slice(0, 6).map((r) => `${short(r)} (${((Date.now() / 1000 - r[BORN]) / 60).toFixed(0)} min old, $${Math.round(r[7] ?? 0)} in its pools)`).join(", ")}`);
    for (const r of byVolume(now.rows).slice(0, 200)) { const x = own.get(r[0]), a = before(r), b = x && before(x); if (a && b) moved.push({ who: short(r), by: Math.abs(b / a - 1), long: r[4], new: x[4] }); }
  }
  cold.push({ at: at(), list: l.ms, token: t.ms, ok: l.status === 200 && t.status === 200, rows: rows.length, missing, volumes: rows.filter((r) => r[5] !== null).length });
  say(`new servers: first list ${sec(l.ms)} s (${rows.length} tokens, ${cold.at(-1).volumes} with a volume, ${marks.size} marked${missing.length ? `, NOT ${missing.join(", ")}` : ""}), first token ${sec(t.ms)} s`);
};
const every = async (ms, f, first = 0) => { await pause(first); for (let n = 0; Date.now() - T0 < LAST; n++) { await f(); const next = T0 + first + (n + 1) * ms - Date.now(); if (next > 0) await pause(next); } };
await Promise.all([every(25_000, list), every(20_000, token, 12_000), every(MIN, async () => { memory.push({ at: at(), mb: ram(A.pid) }); }, 30_000), every(10 * MIN, newcomers, 6 * MIN)]);
await stop(A);

const ran = lists.slice(1), late = lists.filter((l) => l.at > 1.5), mb = (from, to) => part(memory.filter((m) => m.at >= from && m.at < to).map((m) => m.mb), 0.5), end = at(), halves = ran.filter((l) => { const t = (T0 + l.at * MIN) % (30 * MIN); return t < 2 * MIN; });
console.log(`\nlists of the long one: ${lists.length}, first ${sec(lists[0].ms)} s, then half within ${sec(part(ran.map((l) => l.ms), 0.5))} s, 95% within ${sec(part(ran.map((l) => l.ms), 0.95))} s, longest ${sec(Math.max(...ran.map((l) => l.ms)))} s; in the two minutes after a half hour at most ${sec(Math.max(0, ...halves.map((l) => l.ms)))} s`);
console.log(`lists that said a part is missing: ${lists.filter((l) => l.at > 5 && l.part).length} of ${lists.filter((l) => l.at > 5).length} after the first five minutes`);
console.log(`tokens: ${tokens.length}, half within ${sec(part(tokens.map((t) => t.ms), 0.5))} s, longest ${sec(Math.max(...tokens.map((t) => t.ms)))} s; price on its page and in the list apart by ${(part(apart.map((x) => x.by), 0.5) * 100).toFixed(2)}% (half), ${(part(apart.map((x) => x.by), 0.95) * 100).toFixed(2)}% (95%), most: ${JSON.stringify([...apart].sort((x, y) => y.by - x.by).slice(0, 3))}`);
console.log(`new servers: first list ${cold.map((c) => sec(c.list)).join(", ")} s; first token ${cold.map((c) => sec(c.token)).join(", ")} s`);
console.log(`memory of the long one: ${memory.filter((_, i) => i % 6 === 0).map((m) => `${m.at.toFixed(0)} min ${m.mb.toFixed(0)}`).join(", ")} MB`);
const born = [...seen.values()], waits = born.map((s) => s.wait), gaps = [...ever].filter(([, s]) => s.away > 90_000).sort(([, x], [, y]) => y.away - x.away), away = gaps.filter(([t]) => seen.has(t)).map(([, s]) => s), near = gaps.filter(([t]) => !seen.has(t)).length, others = [...ever].filter(([t, s]) => !seen.has(t) && s.lost > 90_000).map(([, s]) => ({ ...s, who: `${s.who} ($${s.lostHad === null ? "-" : Math.round(s.lostHad)} of trades)`, away: s.lost, at: s.lostAt })).sort((x, y) => y.away - x.away), told = (l) => (l.length ? ` (${l.slice(0, 6).map((s) => `${s.who} away for ${(s.away / MIN).toFixed(1)} min, back at minute ${s.at.toFixed(1)}`).join(", ")})` : ""), all = lacked.reduce((n, x) => n + x.of, 0), none = lacked.reduce((n, x) => n + x.absent, 0);
console.log(`launches since the start: ${born.length}, on the list of the long one after ${sec(part(waits, 0.5))} s (half), ${sec(part(waits, 0.9))} s (90%), ${sec(Math.max(0, ...waits))} s (longest); away for more than 90 s and back again: ${away.length}${told(away)}; older tokens at the end of the list that came and went: ${near} of ${ever.size - seen.size} (its last place has about $${Math.round(part(bars, 0.5) ?? 0)} of trades); older tokens with clearly more: ${others.length}${told(others)}`);
console.log(`new servers' first lists lacked ${none} of ${all} launches of the last hour; the price of a day ago on their first list and on the long one's apart by ${(part(moved.map((x) => x.by), 0.5) * 100).toFixed(2)}% (half), ${(part(moved.map((x) => x.by), 0.95) * 100).toFixed(1)}% (95%), most: ${JSON.stringify([...moved].sort((x, y) => y.by - x.by).slice(0, 5))}`);
const settledBig = big.filter((b) => b.at > 5), goneBig = settledBig.filter((b) => b.of.includes("gone")).length, unknownBig = settledBig.filter((b) => b.of.includes("unknown")).length;
check(!goneBig, `bitcoin and the dollars stood on every list after the first five minutes (missing on ${goneBig} of ${settledBig.length})`);
check(unknownBig <= settledBig.length * 0.1, `and what is traded in them was known on nine of ten (unknown on ${unknownBig})`);
check(fresh.length > 0 && fresh.every((x) => x.status !== 200 || x.ways > 0), `no new server said of a launch of the last ten hours that it has no pool (${fresh.map((x) => `${x.who}: ${x.status === 200 ? `${x.ways} ways` : `answer ${x.status}`} in ${sec(x.ms)} s`).join(", ") || "none was asked about"})`);
check(born.length > 20 && part(waits, 0.9) < 4 * MIN, `nine of ten launches were on the list within 4 minutes (${sec(part(waits, 0.9))} s)`);
check(!away.length, `no launch left the list for more than 90 s and came back (${away.length ? `${away.length} of ${born.length}` : "none"})`);
check(others.length <= ever.size * 0.003, `nor did older tokens with clearly more trades than the last place (${others.length} of ${ever.size - seen.size}; 3 of 1,000 may)`);
check(none <= all * 0.05, `the first lists of new servers had at least 95% of the launches of the last hour that the long one had (lacked ${none} of ${all})`);
check(lists.every((l) => l.status === 200) && tokens.every((t) => t.status === 200) && cold.every((c) => c.ok), `every one of ${lists.length} lists, ${tokens.length} tokens and ${cold.length * 2} first questions was answered`);
check(late.every((l) => l.age < 90_000), `no list was older than 90 s (oldest ${sec(Math.max(...late.map((l) => l.age)))} s)`);
check(late.every((l) => l.rows >= 800), `never fewer than 800 tokens (fewest ${Math.min(...late.map((l) => l.rows))})`);
check(ran.every((l) => l.ms < 4_000), `a server that runs on never let a list wait for 4 s (longest ${sec(Math.max(...ran.map((l) => l.ms)))} s)`);
check([...flips].every(([t]) => !since.has(t)), `no mark came, went and came again (${[...flips.keys()].map((t) => names.get(t)).join(", ") || "none went"})`);
check(cold.every((c) => !c.missing.length), "the first list of every new server knew the marks that had stood for over half an hour");
// (the version without the shared readings has to be no slower than the live one, whose first answers took up to 7.8 s on 24 and 25 December)
const AIM = process.env.GITHUB_REF_NAME === "soak-before" ? 8 : 6;
check(cold.every((c) => c.list < 8_000 && c.token < AIM * 1_000), `a new server's first list came within 8 s and its first token within ${AIM} s (longest ${sec(Math.max(...cold.map((c) => c.list)))} and ${sec(Math.max(...cold.map((c) => c.token)))} s)`);
check(mb(end - 8, end + 1) < 1.6 * mb(12, 20), `memory does not grow without end (${mb(12, 20).toFixed(0)} MB after a quarter of an hour, ${mb(end - 8, end + 1).toFixed(0)} MB at the end)`);
check(part(apart.map((x) => x.by), 0.95) < 0.05, "a token's price on its page and in the list agree within 5% (95 of 100 times)");
for (const name of ["long", "new"]) {
  const said = new Map(); for (const l of readFileSync(`${LOGS}/soak-${name}.log`, "utf8").split("\n")) if (/\[ink\]|rror/.test(l)) { const k = l.replace(/0x[0-9a-f]+/gi, "0x…").replace(/\d+/g, "N").slice(0, 150); said.set(k, (said.get(k) ?? 0) + 1); }
  console.log(`\nwhat the ${name === "long" ? "long one" : "new ones"} complained about:`); for (const [k, n] of [...said].sort((x, y) => y[1] - x[1]).slice(0, 15)) console.log(`${String(n).padStart(5)}  ${k}`);
}
console.log(`\n${passes} passed, ${fails} failed`); process.exit(fails ? 1 : 0);
