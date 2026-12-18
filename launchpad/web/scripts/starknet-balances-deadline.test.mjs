// 2026-12-07 audit M1: /api/starknet/balances took 40-75 s on some calls (no deadline, no cache), so the curve trade
// box sat on "Reading balance…" with no Max. Now: one read per owner at a time, kept 5 s, answered within the deadline;
// what missed it carries no usd ("-"), late balances answer the last copy (`stale`) or a 504 the box retries, and a
// balance that could not be read is listed `unknown` (shown "-", never 0).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const WEB = new URL("../", import.meta.url).pathname;
const CWD = mkdtempSync(path.join(tmpdir(), "sn-bal-"));
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: CWD, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://127.0.0.1:9/rpc" }, timeout: 60_000 }).trim().split("\n").at(-1));

const STUB = `
const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const MULTICALL = BigInt("0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225");
globalThis.__mode = { multicallMs: 0 };
globalThis.__aggregates = 0;
const never = () => new Promise(() => {});
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("http://127.0.0.1:9/")) return never(); // prices, logos, other pads' lists: never answer
  const b = JSON.parse(init.body);
  const one = async (m, p) => {
    if (m === "starknet_call" && BigInt(p.request.contract_address) === MULTICALL) {
      globalThis.__aggregates++;
      if (globalThis.__mode.multicallMs) await new Promise((r) => setTimeout(r, globalThis.__mode.multicallMs));
      const cd = p.request.calldata, n = Number(BigInt(cd[0])), out = ["0x64", "0x" + n.toString(16)];
      for (let i = 0; i < n; i++) out.push("0x2", BigInt(cd[1 + i * 4]) === BigInt(STRK) ? "0x4563918244f40000" : "0x0", "0x0");
      return out;
    }
    if (m === "starknet_blockNumber") return 100;
    if (m === "starknet_getEvents") return { events: [] };
    return never();
  };
  const body = Array.isArray(b) ? await Promise.all(b.map(async (x) => ({ jsonrpc: "2.0", id: x.id, result: await one(x.method, x.params) }))) : { jsonrpc: "2.0", id: b.id, result: await one(b.method, b.params) };
  return new Response(JSON.stringify(body), { status: 200 });
};
const T = await import(${JSON.stringify(WEB + "lib/server/starknet/tokens.ts")});
// modules a server already holds (a cold import in this child costs seconds that are not the read's)
for (const m of ["curve", "external", "tape", "market", "launches"]) await import(${JSON.stringify(WEB + "lib/server/starknet/")} + m + ".ts");
const timed = async (f) => { const t0 = Date.now(); try { const v = await f(); return { ms: Date.now() - t0, v }; } catch (e) { return { ms: Date.now() - t0, err: e.status, msg: e.message }; } };
`;

test("balances answer within the deadline: raw bigint balances in, usd left unknown when prices hang", () => {
  const r = run(STUB + `
const many = await Promise.all(Array.from({ length: 5 }, () => T.balancesCached("0x0abc", [], 3000)));
const shared = globalThis.__aggregates;
const a = await timed(() => T.balancesCached("0x0abc", [], 3000));
const strk = a.v?.holdings.find((h) => BigInt(h.address) === BigInt(STRK));
const b = await timed(() => T.balancesCached("0x0abc", [], 3000));
console.log(JSON.stringify({ shared, manyOk: many.every((m) => m.holdings.length > 0), ms: a.ms, raw: strk?.raw, usd: strk?.usd ?? null, cachedMs: b.ms, aggregates: globalThis.__aggregates }));
process.exit(0);
`);
  assert.equal(r.shared, 1, "five concurrent asks for one owner share one read");
  assert.ok(r.manyOk);
  assert.ok(r.ms < 4_500, `answered in ${r.ms} ms (deadline 3 s), never 40-75 s`);
  assert.equal(r.raw, "5000000000000000000", "the balance is the raw bigint string");
  assert.equal(r.usd, null, "a price that missed the deadline is unknown, not 0");
  assert.ok(r.cachedMs < 50, "the next ask within 5 s is the kept answer");
});

test("late balances: a 504 the box retries (never a zero balance); the read lands in the cache for the next ask", () => {
  const r = run(STUB + `
globalThis.__mode.multicallMs = 1500;
const a = await timed(() => T.balancesCached("0x0def", [], 600));
await new Promise((ok) => setTimeout(ok, 1500));
const b = await timed(() => T.balancesCached("0x0def", [], 600));
console.log(JSON.stringify({ aMs: a.ms, aErr: a.err ?? null, bMs: b.ms, bHoldings: b.v?.holdings.length ?? 0, aggregates: globalThis.__aggregates }));
process.exit(0);
`);
  assert.equal(r.aErr, 504);
  assert.ok(r.aMs < 1_200, `the late read answered in ${r.aMs} ms`);
  assert.ok(r.bHoldings > 0 && r.bMs < 700, `the background read finished and was kept (${r.bMs} ms)`);
  assert.ok(r.aggregates <= 2, "one read per owner at a time (the late one, then at most one more)");
});

test("the route uses the time-boxed, cached read; the curve box shows an unknown balance as '-' with no Max", () => {
  assert.match(readFileSync(WEB + "app/api/starknet/balances/route.ts", "utf8"), /await balancesCached\(/);
  const C = readFileSync(WEB + "components/starknet/curve/CurveTrade.tsx", "utf8");
  assert.match(C, /bal\.data && inUnknown\s*\n\s*\? <span>Balance -<\/span>/);
  assert.match(C, /address && !inUnknown && max > 0n/);
});
