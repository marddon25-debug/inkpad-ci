// STARKPad stocks u107: the keeper logs the relayer's status once it leads; balances never go back to an older block.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
const WK = await import("../lib/server/starknet/stockRouteBWorker.ts");
const API = await import("../lib/client/stocksApi.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function deps(o = {}) {
  const ac = new AbortController(), lines = [];
  let t = 0;
  const d = {
    now: () => t, sleep: async (ms) => { t += ms; if (t > 3_000) ac.abort(); }, owner: "k1",
    lease: { take: async () => true, drop: async () => {} }, killed: async () => null,
    loop: (s) => new Promise((r) => s.addEventListener("abort", () => r())),
    stats: async () => ({ pending: 0, ethWei: null, strkRaw: null, lanes: { rhsn: null, snrh: null }, rhKeeper: null, snRelayer: null }),
    beat: async () => {}, setHalt: () => {}, log: (l) => lines.push(l), passMs: 1_000, ...o,
  };
  return { d, ac, lines };
}
test("the keeper calls onLeader once when it leads, and a throwing hook never stops it", async () => {
  let n = 0;
  const a = deps({ onLeader: () => { n++; } });
  assert.equal(await WK.runKeeper(a.d, a.ac.signal), "stopped");
  assert.equal(n, 1);
  const b = deps({ onLeader: () => { throw new Error("boom"); } });
  assert.equal(await WK.runKeeper(b.d, b.ac.signal), "stopped");
  const c = deps({ onLeader: () => { n++; }, lease: { take: async () => false, drop: async () => {} } });
  assert.equal(await WK.runKeeper(c.d, c.ac.signal), "not_leader");
  assert.equal(n, 1, "a keeper that never leads logs nothing");
  assert.match(src("lib/server/starknet/stockRouteBWorker.ts"), /onLeader: \(\) => \{ void logRelayerStatus\(\)\.catch\(\(\) => \{\}\); \},/);
});
test("balances: every poller passes the block stamp, so an older block never replaces a newer one", () => {
  assert.equal(API.stockBalancesStamp({ block: 1234, holdings: [] }), 1234);
  assert.equal(API.stockBalancesStamp({ holdings: [] }), 0);
  assert.equal(API.stockBalancesStamp(null), 0);
  for (const f of ["components/starknet/stocks/Positions.tsx", "components/starknet/stocks/TradeBox.tsx", "components/starknet/stocks/StocksB.tsx", "components/starknet/stockLiquidity/LiquidityPage.tsx"])
    assert.match(src(f), /stocksBalancesUrl\(address\) : null, \{ every: STOCK_BALANCES_EVERY_MS, enabled: !!address, stamp: stockBalancesStamp \}/, f);
  // the shared poll drops an answer whose stamp is lower than the one shown
  assert.match(src("lib/client/poll.ts"), /const older = !!rec\.stamp && rec\.data != null && !rec\.stale && \(rec\.stamp\(body\) \|\| 0\) < \(rec\.stamp\(rec\.data\) \|\| 0\);/);
  assert.match(src("lib/server/starknet/stockBalances.ts"), /return \{ block: Number\(BigInt\(r\[0\] \?\? "0"\)\), holdings/);
});

test("balances read the block being built first, the closed block only as a fallback", () => {
  const s = src("lib/server/starknet/stockBalances.ts");
  assert.match(s, /export const BAL_BLOCK = "pre_confirmed";/);
  assert.match(s, /snRpc<string\[\]>\("starknet_call", \{ request, block_id: BAL_BLOCK \}\)\.catch\(\(\) => snRpc<string\[\]>\("starknet_call", \{ request, block_id: "latest" \}\)\)/);
});
