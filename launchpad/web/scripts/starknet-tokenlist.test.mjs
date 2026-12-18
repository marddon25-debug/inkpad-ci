// STARKPad's public token list (GET /api/starknet/tokenlist, lib/server/starknet/tokenList.ts): every STARKPad launch +
// $STARKPAD in the Uniswap token-list layout, for AVNU and the wallets that read it. Each case runs the real modules in a
// child process (scripts/sn-server-register.mjs) with a fresh file store and a recorded-answer RPC (no network):
// the schema (lowercase 0x+64 addresses, 18 decimals native / 6 curve), no duplicates, never the word "Launchy", a
// stale list still served while the chain and the store are down, and the route's rate limit.
// Fixtures: mainnet records as the live registry holds them (CSVC, STONKS, JOB; read 2026-12-10) and KENDRICK's real
// Created event on curve pad v1 (block 19,119,382).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));

const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const PAD = "0x047736b80d5bc29516bb11bca8a473127510b960606597b2e04d15083ebacc89";
const PAD_CLASS = "0x458e381703732b66b31c8e979e36146e3c2a153dfa606ab81884513decc6725";
const STARKPAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const KENDRICK = "0x0748c404ea494cabf0542f38d601f67f3a6fc595e5ab6d2513e07e193f28a5ae";
const CSVC = "0x01bc896645d9b57c1f91d7d12d015b9a20e879ab6a3bd515e26520296fcde748";
const LAUNCHYCAT = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const LINKLOGO = "0x0222222222222222222222222222222222222222222222222222222222222222";
const HEAD = 19_290_903;
const TOKEN_CLASS = "0x4fc401667f3133aa818dd6c02890658042dbf700a3d29a8b8f468e8697d5824"; // StarkPadToken (v2.json tokenClass)
const CURVE_TOKEN_CLASS = "0x44f05a43991a32430ef1255ea1365cf7f7f8681063604ac8fb43821ab999590";
// a development store's fork launch (mainnet never had it) and a contract of some other class: never listed
const PHANTOM = "0x0333333333333333333333333333333333333333333333333333333333333333";
const OTHER_CLASS = "0x0444444444444444444444444444444444444444444444444444444444444444";

const rec = (r) => ({ initialTick: 0, supply: "1000000000000000000000000000", pooledPct: 99, startMcapUsd: 1000, nftId: "", ...r });
const RECORDS = [
  rec({ token: CSVC, name: "celebrity science voodoo", symbol: "CSVC", creator: "0x040d1159cddc5c3ee8a797b5c0f614dddf1cf0695f8df2a0d1cba347fc6b407f", quote: STRK, quoteSymbol: "STRK", pool: { token0: CSVC, token1: STRK, fee: "6805647338418769269267492148635364228", tickSpacing: 39221, extension: "0x007e64319cf296e0a4946d63e9060de28412cd174612d0a2e4c44aa4da27fda8" }, txHash: "0x01b3ff5e2e4e08111c408eb39bdfcbc4857335010f8766975ad48b73a71fe1bd", block: 19089535, createdAt: 1796574793968, version: 2, feeLocker: true, profile: { image: "kv", updatedAt: 1796574775216 } }),
  rec({ token: "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb", name: "stark stonks", symbol: "STONKS", creator: "0x06fb4312ef6de373cfd5959d5fa1d14afff26d9146150e99d9d04a69010bdb1b", quote: STRK, quoteSymbol: "STRK", pool: { token0: "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb", token1: STRK, fee: "10208471007628153903901238222953046343", tickSpacing: 58269, extension: "0x00d8456ececd1450b1c6dae82ece5adeb367ba3a04ced4bc13b650577f7e9eed" }, txHash: "0x02b5cb1c4631d29a1c42844a56da42b06d05589337f0b0192a0b83a5d149eae0", block: 16270324, createdAt: 1791804461000, version: 2 }),
  rec({ token: "0x008a3bfc03ed5d7d3e4f185b7e8b13ce518aadbffb5878444371f23dd576c9bc", name: "JOB", symbol: "JOB", creator: "0x0155a06db0b6ba5acec7780441936c84013ab5b47fb9c980b22810dee98655f1", quote: STRK, quoteSymbol: "STRK", pool: { token0: "0x008a3bfc03ed5d7d3e4f185b7e8b13ce518aadbffb5878444371f23dd576c9bc", token1: STRK, fee: "5104235503814076951950619111476523171", tickSpacing: 29559, extension: "0x0" }, txHash: "0x0435c1a184ae9c364bee655e1352d7055fa0ef719432e48dce25dd5929bb2c7c", block: 16235763, createdAt: 1791742044000, version: 2 }),
  // not real launches: a record that names another launchpad, and one whose logo link does (both must stay out)
  rec({ token: LAUNCHYCAT, name: "Launchy Cat", symbol: "LCAT", creator: "0x0155a06db0b6ba5acec7780441936c84013ab5b47fb9c980b22810dee98655f1", quote: STRK, quoteSymbol: "STRK", pool: { token0: LAUNCHYCAT, token1: STRK, fee: "5104235503814076951950619111476523171", tickSpacing: 29559, extension: "0x0" }, txHash: "0x01", block: 16235000, createdAt: 1791700000000, version: 2 }),
  rec({ token: PHANTOM, name: "Registration Test", symbol: "REGT", creator: "0x0155a06db0b6ba5acec7780441936c84013ab5b47fb9c980b22810dee98655f1", quote: STRK, quoteSymbol: "STRK", pool: { token0: PHANTOM, token1: STRK, fee: "5104235503814076951950619111476523171", tickSpacing: 29559, extension: "0x0" }, txHash: "0x03", block: 16190175, createdAt: 1791700002000, version: 2 }),
  rec({ token: OTHER_CLASS, name: "Other Class", symbol: "OTHER", creator: "0x0155a06db0b6ba5acec7780441936c84013ab5b47fb9c980b22810dee98655f1", quote: STRK, quoteSymbol: "STRK", pool: { token0: OTHER_CLASS, token1: STRK, fee: "5104235503814076951950619111476523171", tickSpacing: 29559, extension: "0x0" }, txHash: "0x04", block: 16190176, createdAt: 1791700003000, version: 2 }),
  rec({ token: LINKLOGO, name: "Link Logo", symbol: "LINK2", creator: "0x0155a06db0b6ba5acec7780441936c84013ab5b47fb9c980b22810dee98655f1", quote: STRK, quoteSymbol: "STRK", pool: { token0: LINKLOGO, token1: STRK, fee: "5104235503814076951950619111476523171", tickSpacing: 29559, extension: "0x0" }, txHash: "0x02", block: 16235001, createdAt: 1791700001000, version: 2, profile: { image: "https://raw.githubusercontent.com/launchy/logos/x.png", updatedAt: 1791700001000 } }),
];
// KENDRICK's Created event on curve pad v1 (mainnet, tx 0x6a96f171…4fc7)
const KENDRICK_CREATED = { keys: ["0x3d899d98fd273fdfb3ab9d667c9743f84081d8e2009d188f3ad6b0967260e8b", "0x748c404ea494cabf0542f38d601f67f3a6fc595e5ab6d2513e07e193f28a5ae", "0x581936e88355d48769b3816e2f264ab625851e2979159a4c8126df51011486c"], data: ["0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "0x0", "0x4b656e647269636b4441474f4154", "0xe", "0x0", "0x4b454e445249434b", "0x8", "0x0", "0x68747470733a2f2f737461726b7061642e66756e", "0x14", "0x3fd587610c0bb120000", "0x0", "0x3cfe347d81000", "0x0", "0x2d151fbc57800", "0x0", "0x38d7ea4c68000", "0x0", "0x64", "0x1e", "0x1f40", "0x9c4", "0x384", "0x0", "0x0", "0x0", "0x0", "0x0", "0x6b165455"], block_number: 19119382, transaction_hash: "0x6a96f1719dff29116226dbe9e2dc6c38e4a4af1ce771bb79537e269aa684fc7" };

/** A fresh file store holding the registry (index + records), the curve pad's scan state and KENDRICK's logo record. */
function seedStore(dir) {
  const data = path.join(dir, ".data");
  mkdirSync(data, { recursive: true });
  const put = (key, v) => writeFileSync(path.join(data, `${key}.json`), JSON.stringify(v));
  const sorted = [...RECORDS].sort((a, b) => b.createdAt - a.createdAt);
  put("starknet:launches:index:v2", sorted.map(({ token, symbol, name, createdAt }) => ({ token, symbol, name, createdAt })));
  for (const r of RECORDS) put(`starknet:launch:v2:${r.token}`, r);
  // the scan already reached the head: no getEvents needed (padCreated reads only new blocks)
  put(`starknet:launches:chainscan:v2`, { block: HEAD, txs: [] });
  put(`starknet:curve:created:v1:${PAD}`, { block: HEAD, events: [KENDRICK_CREATED] });
  put(`starknet:curve-profile:v1:${KENDRICK}`, { image: "kv", updatedAt: 1796625600000 });
}

// The probe's prelude: an RPC that answers like mainnet for what the list reads (the pad's class, the head, a curve that
// hasn't graduated), refuses the rest, and goes fully offline when globalThis.__off is set.
const PRELUDE = `
const { hash } = await import(${JSON.stringify(WEB + "node_modules/starknet/dist/index.mjs")});
const GET_CURVE = BigInt(hash.getSelectorFromName("get_curve"));
globalThis.__off = false;
const CLASSES = Object.fromEntries(Object.entries(${JSON.stringify({ [PAD]: PAD_CLASS, [KENDRICK]: CURVE_TOKEN_CLASS, [CSVC]: TOKEN_CLASS, "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb": TOKEN_CLASS, "0x008a3bfc03ed5d7d3e4f185b7e8b13ce518aadbffb5878444371f23dd576c9bc": TOKEN_CLASS, [LAUNCHYCAT]: TOKEN_CLASS, [LINKLOGO]: TOKEN_CLASS, [OTHER_CLASS]: "0x0555" })}).map(([a, c]) => [BigInt(a).toString(16), c]));
const answer = (q) => {
  const p = q.params ?? {};
  switch (q.method) {
    case "starknet_blockNumber": return { result: ${HEAD} };
    case "starknet_chainId": return { result: "0x534e5f4d41494e" };
    case "starknet_getClassHashAt": { const c = CLASSES[BigInt(p.contract_address).toString(16)]; return c ? { result: c } : { error: { code: 20, message: "Contract not found" } }; }
    case "starknet_getEvents": return { result: { events: [] } };
    case "starknet_call": return BigInt(p.request.entry_point_selector) === GET_CURVE ? { result: Array(12).fill("0x0") } : { error: { code: 21, message: "Invalid message selector" } };
    default: return { error: { code: 29, message: "Transaction hash not found" } };
  }
};
globalThis.fetch = async (url, init) => {
  if (globalThis.__off) throw new TypeError("fetch failed (offline)");
  const raw = String(init?.body ?? "").trim();
  if (!raw.startsWith("{") && !raw.startsWith("[")) return new Response("offline", { status: 503 });
  const one = (q) => ({ jsonrpc: "2.0", id: q.id, ...answer(q) });
  const b = JSON.parse(raw);
  return new Response(JSON.stringify(Array.isArray(b) ? b.map(one) : one(b)), { status: 200, headers: { "content-type": "application/json" } });
};
const T = await import(${JSON.stringify(WEB + "lib/server/starknet/tokenList.ts")});
const R = await import(${JSON.stringify(WEB + "app/api/starknet/tokenlist/route.ts")});
const get = (ip) => R.GET(new Request("https://starkpad.fun/launchpad/api/starknet/tokenlist", { headers: ip ? { "cf-connecting-ip": ip } : {} }));
const out = (v) => console.log("\\n" + JSON.stringify(v));
`;

function run(probe, { seed = true, env: extra = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "sn-tokenlist-"));
  try {
    if (seed) seedStore(dir);
    const env = { ...process.env, NODE_ENV: "production", LOCAL_KV: "1", CACHE_WARMER: "off", NEXT_PUBLIC_BASE_PATH: "/launchpad" };
    delete env.NEXT_PUBLIC_STARKNET_STOCKS_B; delete env.STOCK_ROUTE_B_STAGE; Object.assign(env, extra);
    delete env.KV_REST_API_URL; delete env.KV_REST_API_TOKEN; delete env.STARKNET_RPC_URL; delete env.FLY_APP_NAME; delete env.TRUSTED_PROXY_HEADERS;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PRELUDE + probe], { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 });
    return JSON.parse(raw.trim().split("\n").pop());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const HEX64 = /^0x[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
/** The Uniswap token-list layout with Starknet's three documented differences (chainId hex string, 64-hex addresses,
 *  extension strings past 42 characters). Returns the problems found (none = valid). */
function schemaProblems(list) {
  const bad = [];
  if (list.name !== "STARKPad") bad.push("name");
  if (!ISO.test(list.timestamp ?? "")) bad.push("timestamp");
  for (const k of ["major", "minor", "patch"]) if (!Number.isInteger(list.version?.[k]) || list.version[k] < 0) bad.push("version." + k);
  if (!Array.isArray(list.tokens) || !list.tokens.length) bad.push("tokens");
  for (const t of list.tokens ?? []) {
    const at = (w) => bad.push(`${t.symbol ?? t.address}: ${w}`);
    if (t.chainId !== "0x534e5f4d41494e") at("chainId");
    if (!HEX64.test(t.address)) at("address not lowercase 0x+64 hex");
    if (typeof t.name !== "string" || !t.name || t.name.length > 60) at("name");
    if (typeof t.symbol !== "string" || !/^\S{1,20}$/.test(t.symbol)) at("symbol");
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 255) at("decimals");
    if ("logoURI" in t && !/^https:\/\/starkpad\.fun\/launchpad\/|^https:\/\//.test(t.logoURI)) at("logoURI");
    const x = t.extensions ?? {};
    if (Object.keys(x).length > 10) at("too many extensions");
    if (x.launchpad !== "starkpad") at("launchpad");
    if (!["pool", "curve", "platform", "stock"].includes(x.type)) at("type");
    if (x.type === "curve" && t.decimals !== 6) at("curve decimals");
    // S- stocks (once public): S-USDG has USDG's 6 decimals, every S- stock 18 (both read on Starknet 2026-12-14)
    if (x.type === "stock" && t.decimals !== (t.symbol === "S-USDG" ? 6 : 18)) at("stock decimals");
    if (x.type !== "curve" && x.type !== "stock" && t.decimals !== 18) at("decimals 18");
    for (const k of ["creator", "txHash", "curvePad"]) if (k in x && !HEX64.test(x[k])) at(k);
    if ("createdAt" in x && !ISO.test(x.createdAt)) at("createdAt");
    if (x.type === "pool") {
      const p = x.pool ?? {};
      if (!HEX64.test(p.core) || !HEX64.test(p.extension) || !HEX64.test(p.quote) || !/^\d+$/.test(p.fee) || !Number.isInteger(p.tickSpacing)) at("pool key");
      for (const k of ["createdAt", "creator", "txHash"]) if (!(k in x)) at("missing " + k);
    }
  }
  return bad;
}

test("the list: every launch in the registry + the curve pad's + $STARKPAD, valid, logos, decimals, CORS and cache headers", () => {
  const o = run(`
const r = await get("198.51.100.7");
out({ status: r.status, headers: Object.fromEntries(r.headers), list: await r.json() });
process.exit(0);`);
  assert.equal(o.status, 200);
  assert.equal(o.headers["access-control-allow-origin"], "*");
  assert.match(o.headers["cache-control"], /^public, max-age=300/);
  assert.match(o.headers["content-type"], /application\/json/);
  const list = o.list;
  assert.deepEqual(schemaProblems(list), []);
  assert.deepEqual(list.version, { major: 1, minor: 0, patch: 0 });
  const by = Object.fromEntries(list.tokens.map((t) => [t.address, t]));
  // $STARKPAD first, as the platform token, with its logo
  assert.equal(list.tokens[0].address, STARKPAD);
  assert.deepEqual({ ...list.tokens[0] }, { chainId: "0x534e5f4d41494e", address: STARKPAD, name: "STARKPad", symbol: "STARKPAD", decimals: 18, logoURI: "https://starkpad.fun/launchpad/starkpad-512.png", extensions: { launchpad: "starkpad", type: "platform" } });
  // native launches: 18 decimals, their pool key, the uploaded logo (or none)
  const csvc = by[CSVC];
  assert.equal(csvc.decimals, 18);
  assert.equal(csvc.logoURI, `https://starkpad.fun/launchpad/api/starknet/launches?image=${CSVC}`);
  assert.deepEqual(csvc.extensions, { launchpad: "starkpad", type: "pool", pool: { core: "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b", fee: "6805647338418769269267492148635364228", tickSpacing: 39221, extension: "0x007e64319cf296e0a4946d63e9060de28412cd174612d0a2e4c44aa4da27fda8", quote: STRK }, createdAt: new Date(1796574793968).toISOString(), creator: "0x040d1159cddc5c3ee8a797b5c0f614dddf1cf0695f8df2a0d1cba347fc6b407f", txHash: "0x01b3ff5e2e4e08111c408eb39bdfcbc4857335010f8766975ad48b73a71fe1bd" });
  const job = by["0x008a3bfc03ed5d7d3e4f185b7e8b13ce518aadbffb5878444371f23dd576c9bc"];
  assert.ok(job && !("logoURI" in job), "no logo uploaded: logoURI omitted");
  assert.equal(job.extensions.pool.extension, "0x" + "0".repeat(64), "no pool extension: the zero address, padded");
  // the curve launch: 6 decimals, its pad, its uploaded logo (versioned: that route caches a year), still on the curve
  const k = by[KENDRICK];
  assert.equal(k.decimals, 6);
  assert.equal(k.name, "KendrickDAGOAT");
  assert.equal(k.symbol, "KENDRICK");
  assert.equal(k.extensions.type, "curve");
  assert.equal(k.extensions.curvePad, PAD);
  assert.equal(k.extensions.txHash, "0x06a96f1719dff29116226dbe9e2dc6c38e4a4af1ce771bb79537e269aa684fc7");
  assert.equal(k.extensions.createdAt, new Date(0x6b165455 * 1000).toISOString(), "the Created event's time (seconds) as a date");
  assert.ok(!("pool" in k.extensions), "not graduated: no pool yet");
  assert.equal(k.logoURI, `https://starkpad.fun/launchpad/api/starknet/curve?profileImg=${KENDRICK}&v=1796625600000`);
  // 1 platform + 3 launches + 1 curve; the link-logo record stays (its logo dropped), the Launchy-named one does not
  assert.equal(list.tokens.length, 6);
  assert.ok(!by[PHANTOM], "a registry record mainnet doesn't have (a fork launch) is never listed");
  assert.ok(!by[OTHER_CLASS], "a contract that isn't a STARKPad token class is never listed");
  assert.ok(by[LINKLOGO] && !("logoURI" in by[LINKLOGO]), "a logo link naming another launchpad is dropped");
  // newest first after $STARKPAD
  const dates = list.tokens.slice(1).map((t) => t.extensions.createdAt);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

test("no duplicates: one entry per address whatever its spelling, and the platform token wins over a copy", () => {
  const o = run(`
const L = { name: "celebrity science voodoo", symbol: "CSVC", creator: "0x1", quote: ${JSON.stringify(STRK)}, pool: { fee: "1", tickSpacing: 1, extension: "0x0" }, txHash: "0x2", createdAt: 1 };
const tokens = T.assembleTokens([T.platformEntry(), T.launchEntry({ ...L, token: ${JSON.stringify(CSVC)} }), T.launchEntry({ ...L, token: "0x1BC896645D9B57C1F91D7D12D015B9A20E879AB6A3BD515E26520296FCDE748" }), T.launchEntry({ ...L, token: ${JSON.stringify(STARKPAD)} }), T.curveEntry({ token: ${JSON.stringify(CSVC)}, name: "x", symbol: "X", creator: "0x1", createdAt: 1, pad: ${JSON.stringify(PAD)} })]);
const r = await get("198.51.100.8");
const list = await r.json();
out({ tokens: tokens.map((t) => [t.address, t.extensions.type]), listAddrs: list.tokens.map((t) => t.address) });
process.exit(0);`);
  assert.deepEqual(o.tokens, [[STARKPAD, "platform"], [CSVC, "pool"]]);
  assert.equal(new Set(o.listAddrs).size, o.listAddrs.length, "the served list has no duplicate address");
});

test('never the word "Launchy": names, symbols and logo links that carry it stay out of the output', () => {
  const o = run(`
const r = await get("198.51.100.9");
const body = await r.text();
const L = { creator: "0x1", quote: ${JSON.stringify(STRK)}, pool: { fee: "1", tickSpacing: 1, extension: "0x0" }, txHash: "0x2", createdAt: 1 };
const pure = T.assembleTokens([T.launchEntry({ ...L, token: "0x11", name: "my LAUNCHY coin", symbol: "MLC" }), T.launchEntry({ ...L, token: "0x12", name: "ok", symbol: "launchy" }), T.launchEntry({ ...L, token: "0x13", name: "fine", symbol: "FINE", profile: { image: "https://raw.githubusercontent.com/x/launchy.png", updatedAt: 1 } }), T.curveEntry({ token: "0x14", name: "c", symbol: "C", creator: "0x1", createdAt: 1, pad: ${JSON.stringify(PAD)} }, "https://raw.githubusercontent.com/Launchy/a.png")]);
out({ status: r.status, hit: /launchy/i.test(body), lcat: body.includes(${JSON.stringify(LAUNCHYCAT)}), pure: JSON.stringify(pure) });
process.exit(0);`);
  assert.equal(o.status, 200);
  assert.equal(o.hit, false, "the served body never says Launchy");
  assert.equal(o.lcat, false, "a launch named after another launchpad is not listed");
  assert.doesNotMatch(o.pure, /launchy/i);
  const pure = JSON.parse(o.pure);
  assert.deepEqual(pure.map((t) => t.symbol).sort(), ["C", "FINE"]);
  assert.ok(pure.every((t) => !("logoURI" in t)));
});

test("a stale list is still served: from memory while the chain and the store are down, and from the store after a restart", () => {
  const o = run(`
const { chmodSync } = await import("node:fs");
const first = await (await get("198.51.100.10")).text();
// everything goes down: no RPC, an unreadable store; the list is past its 5 min
globalThis.__off = true;
chmodSync(".data", 0o000);
T.backdateTokenListForTests(T.REFRESH_MS + 1);
const t0 = Date.now();
const r = await get("198.51.100.10");
const again = await r.text();
const ms = Date.now() - t0;
// a restart (memory gone): the list kept in the store is served at once, the chain still down
chmodSync(".data", 0o755);
T.resetTokenListForTests();
const r2 = await get("198.51.100.11");
const seeded = await r2.text();
out({ same: again === first, status: r.status, ms, status2: r2.status, seededSame: JSON.parse(seeded).tokens.length === JSON.parse(first).tokens.length && JSON.parse(seeded).version.major === 1 });
process.exit(0);`);
  assert.equal(o.status, 200);
  assert.ok(o.same, "the stale copy, unchanged");
  assert.ok(o.ms < 2_000, `served without waiting on the refresh (${o.ms} ms)`);
  assert.equal(o.status2, 200);
  assert.ok(o.seededSame, "the stored copy after a restart");
});

test("nothing built and nothing reachable: 503 with Retry-After, never an empty list", () => {
  const o = run(`
globalThis.__off = true;
const r = await get("198.51.100.12");
out({ status: r.status, retry: r.headers.get("retry-after"), cors: r.headers.get("access-control-allow-origin"), body: await r.text() });
process.exit(0);`, { seed: false });
  // (an empty store + no chain: $STARKPAD alone is never passed off as STARKPad's list)
  assert.equal(o.status, 503);
  assert.equal(o.retry, "30");
  assert.equal(o.cors, "*");
  assert.match(o.body, /being built/);
});

test("the route's rate limit: 60 a minute per caller, then 429 with CORS and Retry-After; other callers unaffected", () => {
  const o = run(`
const codes = [];
for (let i = 0; i < 61; i++) codes.push((await get("203.0.113.5")).status);
const last = await get("203.0.113.5");
const other = await get("203.0.113.6");
const pre = await R.OPTIONS();
out({ ok: codes.slice(0, 60).every((c) => c === 200), c61: codes[60], lastStatus: last.status, retry: last.headers.get("retry-after"), cors: last.headers.get("access-control-allow-origin"), store: last.headers.get("cache-control"), other: other.status, pre: pre.status, preMethods: pre.headers.get("access-control-allow-methods") });
process.exit(0);`);
  assert.ok(o.ok, "the first 60 are served");
  assert.equal(o.c61, 429);
  assert.equal(o.lastStatus, 429);
  assert.equal(o.retry, "60");
  assert.equal(o.cors, "*");
  assert.equal(o.store, "no-store");
  assert.equal(o.other, 200);
  assert.equal(o.pre, 204);
  assert.match(o.preMethods, /GET/);
});

test("versioning: adding is minor, removing is major, other changes patch", () => {
  const o = run(`
const a = { address: "0x" + "1".padStart(64, "0") }, b = { address: "0x" + "2".padStart(64, "0") };
const v = { major: 1, minor: 2, patch: 3 };
out({ first: T.nextVersion(null, [a]), add: T.nextVersion({ version: v, tokens: [a] }, [a, b]), drop: T.nextVersion({ version: v, tokens: [a, b] }, [a]), same: T.nextVersion({ version: v, tokens: [a] }, [a]) });
process.exit(0);`, { seed: false });
  assert.deepEqual(o.first, { major: 1, minor: 0, patch: 0 });
  assert.deepEqual(o.add, { major: 1, minor: 3, patch: 0 });
  assert.deepEqual(o.drop, { major: 2, minor: 0, patch: 0 });
  assert.deepEqual(o.same, { major: 1, minor: 2, patch: 4 });
});

test("route B stocks: each deployed S- token is listed with its logo on STARKPad's domain; none before the route is deployed", () => {
  const A = (n) => "0x" + n.toString(16).padStart(40, "0");
  const cfg = { route: A(0xfa), buyImpl: A(0xb1), sellImpl: A(0xb2), homeImpl: A(0xb3), ism: A(0x15a0), lsDepository: "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f",
    usdg: { router: A(0x2222), sToken: "0x0bbb" }, zeroFeeHook: "0x0def", snIsmValidators: [A(1), A(2), A(3), A(4)], keeperFee: { buy: "250000", sell: "100000" }, feeBps: 50, venues: { kyber: 1 },
    keeperRelay: null, keeperRelayOperator: null,
    stocks: { NVDA: { token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", router: A(0x1111), sToken: "0x0abc", name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18 } } };
  const o = run(`
const none = T.stockEntries({ route: null }, true);
const dark = T.stockEntries(${JSON.stringify(cfg)});
const s = T.stockEntries(${JSON.stringify(cfg)}, true);
const list = T.assembleTokens([T.platformEntry(), ...s]);
out({ none, dark, s, types: list.map((t) => t.extensions.type) });
process.exit(0);`);
  assert.deepEqual(o.none, [], "route not deployed: no stock entries");
  assert.deepEqual(o.dark, [], "deployed but not public (no flag in this environment): no stock entries");
  const nvda = o.s.find((t) => t.symbol === "S-NVDA"), usdg = o.s.find((t) => t.symbol === "S-USDG");
  assert.ok(nvda && usdg, JSON.stringify(o.s));
  assert.match(nvda.address, HEX64);
  assert.equal(nvda.logoURI, "https://starkpad.fun/launchpad/logos/stocks/NVDA.png");
  assert.match(nvda.extensions.description, /^S-NVDA: NVIDIA \(NVDA\) on Starknet\. Backed 1:1 by the NVDA token on Robinhood Chain/);
  assert.ok(nvda.extensions.description.length <= 280);
  assert.equal(nvda.extensions.website, "https://starkpad.fun/launchpad/starknet");
  assert.equal(nvda.extensions.type, "stock");
  assert.equal(nvda.extensions.underlying, "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC");
  assert.equal(usdg.decimals, 6);
  assert.match(usdg.logoURI, /^https:\/\/starkpad\.fun\/launchpad\/logos\/tokens\/usdg\.svg$/);
  assert.ok(!JSON.stringify(o.s).match(/unipad/i), "STARKPad brand only");
  assert.deepEqual(o.types, ["platform", "stock", "stock"]);
});

test("route B stock logos: a 512x512 PNG (and its SVG) on STARKPad's domain for every v1 ticker", async () => {
  const { readFileSync } = await import("node:fs");
  const { V1 } = await import("../lib/stockDeploy/snPlan.mjs");
  for (const [t] of V1) {
    if (t === "USDG") continue;
    const png = readFileSync(new URL(`../public/logos/stocks/${t}.png`, import.meta.url));
    assert.equal(png.subarray(1, 4).toString(), "PNG", t);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512], t);
    assert.match(readFileSync(new URL(`../public/logos/stocks/${t}.svg`, import.meta.url), "utf8"), /<svg/, t);
  }
});

test("phase A (2026-12-14): the deployed json ships, but until the flag AND stage public no S- token is in the public list or GET /config", async () => {
  const { readFileSync } = await import("node:fs");
  const shipped = JSON.parse(readFileSync(new URL("../lib/starknet/stockRouteB.json", import.meta.url), "utf8"));
  const sTokens = new Set([shipped.usdg.sToken, ...Object.values(shipped.stocks).map((s) => s.sToken)].map((a) => "0x" + BigInt(a).toString(16).padStart(64, "0")));
  assert.equal(sTokens.size, 17, "the shipped json is the deployed route (16 stocks + S-USDG)");
  const probe = `
const r = await get("198.51.100.9");
const list = await r.json();
out({ status: r.status, list, entries: T.stockEntries().length });
process.exit(0);`;
  const phases = [["no flags", {}], ["server owner stage, build flag off", { STOCK_ROUTE_B_STAGE: "owner" }], ["build flag on, stage owner", { NEXT_PUBLIC_STARKNET_STOCKS_B: "1" }],
    ["stage public, build flag off", { STOCK_ROUTE_B_STAGE: "public" }], ["holders stage", { NEXT_PUBLIC_STARKNET_STOCKS_B: "1", STOCK_ROUTE_B_STAGE: "holders" }]];
  for (const [name, env] of phases) {
    const o = run(probe, { env });
    assert.equal(o.status, 200, name);
    assert.equal(o.entries, 0, name);
    assert.deepEqual(o.list.tokens.filter((t) => t.extensions.type === "stock" || sTokens.has(t.address)).map((t) => t.symbol), [], `${name}: no S- token in the public list`);
    assert.deepEqual(schemaProblems(o.list), [], name);
  }
  // public: all 17 listed, valid, with the chain's decimals
  const pub = run(probe, { env: { NEXT_PUBLIC_STARKNET_STOCKS_B: "1", STOCK_ROUTE_B_STAGE: "public" } });
  const listed = pub.list.tokens.filter((t) => t.extensions.type === "stock");
  assert.equal(listed.length, 17);
  assert.ok(listed.every((t) => sTokens.has(t.address)));
  assert.equal(listed.find((t) => t.symbol === "S-USDG").decimals, 6);
  assert.ok(listed.filter((t) => t.symbol !== "S-USDG").every((t) => t.decimals === 18));
  assert.deepEqual(schemaProblems(pub.list), []);
  // GET /config lists every S- token: 404 until public (the page falls back to ?health=1)
  const cfg = readFileSync(new URL("../app/api/starknet/stock-route-b/config/route.ts", import.meta.url), "utf8");
  assert.match(cfg, /if \(!stocksPublic\(process\.env\.NEXT_PUBLIC_STARKNET_STOCKS_B, process\.env\.STOCK_ROUTE_B_STAGE\)\) return NextResponse\.json\(\{ error: "Not found\." \}, \{ status: 404 \}\);/);
  assert.match(readFileSync(new URL("../lib/client/stocksApi.ts", import.meta.url), "utf8"), /e\.status !== 404\) throw e;\n\s+return call<StocksHealth>\(`\$\{STOCKS_B_API\}\?health=1`\);/);
  const { stocksPublic } = await import("../lib/starknet/stockRouteBSafety.ts");
  assert.deepEqual([[undefined, undefined], ["1", undefined], ["1", "owner"], ["1", "holders"], [undefined, "public"], ["true", "public"], ["1", "public"], [" 1 ", "Public"]].map(([f, s]) => stocksPublic(f, s)),
    [false, false, false, false, false, false, true, true]);
});
