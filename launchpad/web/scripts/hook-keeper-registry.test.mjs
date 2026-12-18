// hook-keeper's registry mode (contracts/script/hook-keeper.mjs marketsToInstances): which markets the server-side
// registry (GET /api/multichain/markets) hands THIS keeper, grouped per home token, and the heartbeat under max_age.
import test from "node:test";
import assert from "node:assert/strict";

const { marketsToInstances } = await import("../../contracts/script/hook-keeper.mjs");
const K = "0x933D77b88F5Ecb0deaA289EC7f43CEFDDf6CD4E7";
const homes = { 5042: { rpc: ["https://arc.example"], venue: "0x5acC37E70b1eBbc567260470d3762960703323a5", stateView: "0xsv", ur: "0xur", poolManager: "0xpm", starknetRpc: ["https://sn.example"] } };
const m = (o) => ({ kind: "starknet", chainId: 358974494, pool: "0xAA", copy: "0xc", home: 5042, homeToken: "0xT1", native: "STRK", fromBlock: 10, testnet: false, keeper: K, status: "live", limits: { maxAgeS: 600 }, ...o });

test("only this keeper's Starknet markets on this net that ask for pushes; one instance per home token", () => {
  const reg = { markets: [
    m({}), m({ pool: "0xBB", status: "awaiting-push" }), m({ pool: "0xCC", homeToken: "0xT2" }),
    m({ pool: "0xDD", status: "paused" }), m({ pool: "0xEE", keeper: "0x0000000000000000000000000000000000000001" }),
    m({ pool: "0xFF", chainId: 23448591 }), m({ pool: "0x11", kind: "hook" }), m({ pool: "0x22", home: 1 }),
  ] };
  const out = marketsToInstances(reg, { keeper: K.toLowerCase(), net: "mainnet", homes, pragma: { maxAgeS: 1800 } });
  assert.deepEqual(out.map((x) => [x.id, x.pools.map((p) => p.hook)]), [["5042:0xt1", ["0xaa", "0xbb"]], ["5042:0xt2", ["0xcc"]]]);
  assert.equal(out[0].heartbeatS, 540, "just under the 600 s max_age");
  assert.deepEqual(out[0].pools[0].pragma, { maxAgeS: 1800 }, "mainnet: the rate from Pragma");
  assert.equal(out[0].home.venue, homes[5042].venue);
  assert.equal(out[0].pools[0].syncA, false);
});

test("a registry home pool key wins over the venue; a short max_age keeps a 10 s floor", () => {
  const key = { currency0: "0x1", currency1: "0x2", fee: 0, tickSpacing: 60, hooks: "0x3" };
  const out = marketsToInstances({ markets: [m({ homeKey: key, limits: { maxAgeS: 30 } })] }, { keeper: K, net: "mainnet", homes });
  assert.deepEqual(out[0].home.key, key);
  assert.equal(out[0].heartbeatS, 10);
  assert.deepEqual(marketsToInstances(null, { keeper: K, net: "mainnet", homes }), []);
});
