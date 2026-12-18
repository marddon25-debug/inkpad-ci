// STARKPad launch metadata for listing sites (docs/STARKPAD_PUMPFUN_METADATA_PLAN.md steps 1-3): the token list's new
// optional extensions (existing fields unchanged), GET /api/starknet/token-meta/{address} (shape, ready/missing, 404 for
// a non-STARKPad token, hostile addresses), GET /api/starknet/token-logo/{address}.png (stored images only, PNG,
// refusals), and the pure quality gate and submission pack (lib/starknet/listingMeta.ts). The routes run in a child
// process (scripts/sn-server-register.mjs) with a fresh file store and a recorded-answer RPC, as
// scripts/starknet-tokenlist.test.mjs does: no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
const L = await import("../lib/starknet/listingMeta.ts");

const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const PAD = "0x047736b80d5bc29516bb11bca8a473127510b960606597b2e04d15083ebacc89";
const PAD_CLASS = "0x458e381703732b66b31c8e979e36146e3c2a153dfa606ab81884513decc6725";
const STARKPAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const KENDRICK = "0x0748c404ea494cabf0542f38d601f67f3a6fc595e5ab6d2513e07e193f28a5ae";
const CSVC = "0x01bc896645d9b57c1f91d7d12d015b9a20e879ab6a3bd515e26520296fcde748";
const STONKS = "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb";
const SVGFAKE = "0x0555555555555555555555555555555555555555555555555555555555555555";
const LINKLOGO = "0x0222222222222222222222222222222222222222222222222222222222222222";
const TINY = "0x0666666666666666666666666666666666666666666666666666666666666666";
const NOTOURS = "0x0777777777777777777777777777777777777777777777777777777777777777";
const HEAD = 19_290_903;
const TOKEN_CLASS = "0x4fc401667f3133aa818dd6c02890658042dbf700a3d29a8b8f468e8697d5824";
const CURVE_TOKEN_CLASS = "0x44f05a43991a32430ef1255ea1365cf7f7f8681063604ac8fb43821ab999590";

/** A real, decodable RGBA PNG of w x h (one opaque colour). */
function makePng(w, h) {
  const chunk = (type, data) => { const t = Buffer.from(type, "latin1"); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 4, Buffer.from([200, 80, 40, 255]))]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}
const PNG_1024 = makePng(1024, 1024);
const PNG_16 = makePng(16, 16);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');
let JPEG_300 = null;
try { const sharp = (await import("sharp")).default; JPEG_300 = await sharp({ create: { width: 300, height: 300, channels: 3, background: "#3355aa" } }).jpeg().toBuffer(); } catch { /* no sharp here */ }

const POOL = (t, ext = "0x0") => ({ token0: t, token1: STRK, fee: "5104235503814076951950619111476523171", tickSpacing: 29559, extension: ext });
const rec = (r) => ({ initialTick: 0, supply: "1000000000000000000000000000", pooledPct: 99, startMcapUsd: 1000, nftId: "", quote: STRK, quoteSymbol: "STRK", creator: "0x0155a06db0b6ba5acec7780441936c84013ab5b47fb9c980b22810dee98655f1", block: 16235000, version: 2, ...r });
const CSVC_DESC = "  Celebrity science voodoo:\n a community token\tabout   weird science.  ";
const RECORDS = [
  // as the live registry holds it, plus a signed profile with a description and links
  rec({ token: CSVC, name: "celebrity science voodoo", symbol: "CSVC", creator: "0x040d1159cddc5c3ee8a797b5c0f614dddf1cf0695f8df2a0d1cba347fc6b407f", pool: { token0: CSVC, token1: STRK, fee: "6805647338418769269267492148635364228", tickSpacing: 39221, extension: "0x007e64319cf296e0a4946d63e9060de28412cd174612d0a2e4c44aa4da27fda8" }, txHash: "0x01b3ff5e2e4e08111c408eb39bdfcbc4857335010f8766975ad48b73a71fe1bd", block: 19089535, createdAt: 1796574793968, feeLocker: true, profile: { image: "kv", description: CSVC_DESC, website: "https://csvc.example/", x: "https://x.com/csvc", telegram: "https://t.me/csvc_chat", updatedAt: 1796574775216 } }),
  rec({ token: STONKS, name: "stark stonks", symbol: "STONKS", pool: POOL(STONKS), txHash: "0x02b5cb1c4631d29a1c42844a56da42b06d05589337f0b0192a0b83a5d149eae0", createdAt: 1791804461000 }),
  // stored "PNG" that is really an SVG with script; a description naming another launchpad; a placeholder description
  rec({ token: SVGFAKE, name: "Svg Fake", symbol: "SVGF", pool: POOL(SVGFAKE), txHash: "0x05", createdAt: 1791700005000, profile: { image: "kv", description: "the best coin, launched first on Launchy then here", website: "https://launchy.example/x", x: "https://x.com/svgf", updatedAt: 1791700005000 } }),
  rec({ token: LINKLOGO, name: "Link Logo", symbol: "LINK2", pool: POOL(LINKLOGO), txHash: "0x02", createdAt: 1791700001000, profile: { image: "https://raw.githubusercontent.com/someone/logos/x.png", description: "test", updatedAt: 1791700001000 } }),
  rec({ token: TINY, name: "Tiny Logo", symbol: "TINY", pool: POOL(TINY), txHash: "0x06", createdAt: 1791700006000, profile: { image: "kv", description: "A token with a logo far too small for any listing site.", telegram: "https://t.me/tinylogo", updatedAt: 1791700006000 } }),
];
const KENDRICK_CREATED = { keys: ["0x3d899d98fd273fdfb3ab9d667c9743f84081d8e2009d188f3ad6b0967260e8b", "0x748c404ea494cabf0542f38d601f67f3a6fc595e5ab6d2513e07e193f28a5ae", "0x581936e88355d48769b3816e2f264ab625851e2979159a4c8126df51011486c"], data: ["0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "0x0", "0x4b656e647269636b4441474f4154", "0xe", "0x0", "0x4b454e445249434b", "0x8", "0x0", "0x68747470733a2f2f737461726b7061642e66756e", "0x14", "0x3fd587610c0bb120000", "0x0", "0x3cfe347d81000", "0x0", "0x2d151fbc57800", "0x0", "0x38d7ea4c68000", "0x0", "0x64", "0x1e", "0x1f40", "0x9c4", "0x384", "0x0", "0x0", "0x0", "0x0", "0x0", "0x6b165455"], block_number: 19119382, transaction_hash: "0x6a96f1719dff29116226dbe9e2dc6c38e4a4af1ce771bb79537e269aa684fc7" };

function seedStore(dir) {
  const data = path.join(dir, ".data");
  mkdirSync(data, { recursive: true });
  mkdirSync(path.join(dir, "public"), { recursive: true });
  copyFileSync(path.join(WEB, "public/starkpad-512.png"), path.join(dir, "public/starkpad-512.png"));
  const put = (key, v) => writeFileSync(path.join(data, `${key}.json`), JSON.stringify(v));
  const sorted = [...RECORDS].sort((a, b) => b.createdAt - a.createdAt);
  put("starknet:launches:index:v2", sorted.map(({ token, symbol, name, createdAt }) => ({ token, symbol, name, createdAt })));
  for (const r of RECORDS) put(`starknet:launch:v2:${r.token}`, r);
  put(`starknet:launch-img:v2:${CSVC}`, "data:image/png;base64," + PNG_1024.toString("base64"));
  put(`starknet:launch-img:v2:${SVGFAKE}`, "data:image/png;base64," + SVG.toString("base64"));
  put(`starknet:launch-img:v2:${TINY}`, "data:image/png;base64," + PNG_16.toString("base64"));
  put(`starknet:launches:chainscan:v2`, { block: HEAD, txs: [] });
  put(`starknet:curve:created:v1:${PAD}`, { block: HEAD, events: [KENDRICK_CREATED] });
  put(`starknet:curve-profile:v1:${KENDRICK}`, { image: JPEG_300 ? "kv" : undefined, description: "Kendrick is the greatest of all time, on a bonding curve.", website: "https://starkpad.fun/", x: "https://x.com/kendrick", updatedAt: 1796625600000 });
  if (JPEG_300) put(`starknet:curve-profile-img:v1:${KENDRICK}`, "data:image/jpeg;base64," + JPEG_300.toString("base64"));
}

const CLASSES = { [PAD]: PAD_CLASS, [KENDRICK]: CURVE_TOKEN_CLASS, ...Object.fromEntries(RECORDS.map((r) => [r.token, TOKEN_CLASS])), [NOTOURS]: TOKEN_CLASS };
const PRELUDE = `
const { hash } = await import(${JSON.stringify(WEB + "node_modules/starknet/dist/index.mjs")});
const GET_CURVE = BigInt(hash.getSelectorFromName("get_curve"));
const CLASSES = Object.fromEntries(Object.entries(${JSON.stringify(CLASSES)}).map(([a, c]) => [BigInt(a).toString(16), c]));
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
  const raw = String(init?.body ?? "").trim();
  if (!raw.startsWith("{") && !raw.startsWith("[")) throw new TypeError("no network in this test: " + String(url).slice(0, 80));
  const one = (q) => ({ jsonrpc: "2.0", id: q.id, ...answer(q) });
  const b = JSON.parse(raw);
  return new Response(JSON.stringify(Array.isArray(b) ? b.map(one) : one(b)), { status: 200, headers: { "content-type": "application/json" } });
};
const TL = await import(${JSON.stringify(WEB + "app/api/starknet/tokenlist/route.ts")});
const M = await import(${JSON.stringify(WEB + "app/api/starknet/token-meta/[address]/route.ts")});
const G = await import(${JSON.stringify(WEB + "app/api/starknet/token-logo/[file]/route.ts")});
let ipN = 0;
const req = (p, h = {}) => new Request("https://starkpad.fun/launchpad" + p, { headers: { "cf-connecting-ip": "198.51.100." + (++ipN % 250), ...h } });
const list = async () => (await TL.GET(req("/api/starknet/tokenlist"))).json();
const meta = async (a) => { const r = await M.GET(req("/api/starknet/token-meta/x"), { params: Promise.resolve({ address: a }) }); return { status: r.status, headers: Object.fromEntries(r.headers), body: await r.json() }; };
const logo = async (f, h) => { const r = await G.GET(req("/api/starknet/token-logo/x", h), { params: Promise.resolve({ file: f }) }); const b = Buffer.from(await r.arrayBuffer()); return { status: r.status, headers: Object.fromEntries(r.headers), size: b.length, head: b.subarray(0, 32).toString("base64"), b64: b.toString("base64") }; };
const out = (v) => console.log("\\n" + JSON.stringify(v));
`;

function run(probe) {
  const dir = mkdtempSync(path.join(tmpdir(), "sn-listing-"));
  try {
    seedStore(dir);
    const env = { ...process.env, NODE_ENV: "production", LOCAL_KV: "1", CACHE_WARMER: "off", NEXT_PUBLIC_BASE_PATH: "/launchpad" };
    delete env.KV_REST_API_URL; delete env.KV_REST_API_TOKEN; delete env.STARKNET_RPC_URL; delete env.FLY_APP_NAME; delete env.TRUSTED_PROXY_HEADERS;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PRELUDE + probe + "\nprocess.exit(0);"], { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 90_000, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(raw.trim().split("\n").pop());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const SITE = "https://starkpad.fun/launchpad";
const HEX64 = /^0x[0-9a-f]{64}$/;

test("token list: new optional extensions only; existing fields and the schema's 10-key cap unchanged; no forbidden name", () => {
  const o = run(`out({ list: await list() });`);
  const by = Object.fromEntries(o.list.tokens.map((t) => [t.address, t]));
  assert.equal(o.list.name, "STARKPad");
  assert.equal(o.list.logoURI, `${SITE}/starkpad-512.png`);
  assert.deepEqual(o.list.version, { major: 1, minor: 0, patch: 0 });
  // $STARKPAD exactly as before
  assert.deepEqual(by[STARKPAD], { chainId: "0x534e5f4d41494e", address: STARKPAD, name: "STARKPad", symbol: "STARKPAD", decimals: 18, logoURI: `${SITE}/starkpad-512.png`, extensions: { launchpad: "starkpad", type: "platform" } });
  // CSVC: every existing field and value as before, in the same order, then the profile's keys
  const c = by[CSVC];
  assert.deepEqual(Object.keys(c), ["chainId", "address", "name", "symbol", "decimals", "logoURI", "extensions"]);
  assert.equal(c.logoURI, `${SITE}/api/starknet/launches?image=${CSVC}`);
  assert.deepEqual(Object.keys(c.extensions), ["launchpad", "type", "pool", "createdAt", "creator", "txHash", "website", "twitter", "telegram", "description"]);
  assert.deepEqual({ ...c.extensions, website: undefined, twitter: undefined, telegram: undefined, description: undefined }, { launchpad: "starkpad", type: "pool", pool: { core: "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b", fee: "6805647338418769269267492148635364228", tickSpacing: 39221, extension: "0x007e64319cf296e0a4946d63e9060de28412cd174612d0a2e4c44aa4da27fda8", quote: STRK }, createdAt: new Date(1796574793968).toISOString(), creator: "0x040d1159cddc5c3ee8a797b5c0f614dddf1cf0695f8df2a0d1cba347fc6b407f", txHash: "0x01b3ff5e2e4e08111c408eb39bdfcbc4857335010f8766975ad48b73a71fe1bd", website: undefined, twitter: undefined, telegram: undefined, description: undefined });
  assert.equal(c.extensions.description, "Celebrity science voodoo: a community token about weird science.", "trimmed and collapsed");
  assert.equal(c.extensions.twitter, "https://x.com/csvc");
  // no profile: the entry carries no new key at all
  assert.deepEqual(Object.keys(by[STONKS].extensions), ["launchpad", "type", "pool", "createdAt", "creator", "txHash"]);
  // the curve launch: its profile from the curve store
  assert.equal(by[KENDRICK].extensions.website, "https://starkpad.fun/");
  assert.equal(by[KENDRICK].decimals, 6);
  for (const t of o.list.tokens) assert.ok(Object.keys(t.extensions).length <= 10, `${t.symbol}: at most 10 extension keys`);
  // a description / link naming another launchpad is dropped, and the list is still served
  assert.ok(by[SVGFAKE], "the token stays listed");
  assert.ok(!("description" in by[SVGFAKE].extensions) && !("website" in by[SVGFAKE].extensions));
  assert.equal(by[SVGFAKE].extensions.twitter, "https://x.com/svgf");
  assert.doesNotMatch(JSON.stringify(o.list), /launchy/i);
});

test("token-meta: shape, ready / missing, CORS GET-only, cache; 404 for a non-STARKPad token; hostile addresses", () => {
  const hostile = ["", "0x", "0xZZ", "../../etc/passwd", "0x" + "f".repeat(65), "0x" + "8".repeat(64), "%00", "<script>", "0x" + "1".repeat(5000), " 0x1 ", "1e3", "0x-1"];
  const o = run(`
const r = {};
r.csvc = await meta(${JSON.stringify(CSVC)});
r.upper = await meta(${JSON.stringify(CSVC.toUpperCase().replace("0X", "0x"))});
r.short = await meta("0x1bc896645d9b57c1f91d7d12d015b9a20e879ab6a3bd515e26520296fcde748");
r.stonks = await meta(${JSON.stringify(STONKS)});
r.svg = await meta(${JSON.stringify(SVGFAKE)});
r.link = await meta(${JSON.stringify(LINKLOGO)});
r.tiny = await meta(${JSON.stringify(TINY)});
r.kendrick = await meta(${JSON.stringify(KENDRICK)});
r.platform = await meta(${JSON.stringify(STARKPAD)});
r.notours = await meta(${JSON.stringify(NOTOURS)});
r.strk = await meta(${JSON.stringify(STRK)});
r.hostile = [];
for (const h of ${JSON.stringify(hostile)}) r.hostile.push(await meta(h));
r.options = (await M.OPTIONS()).headers.get("access-control-allow-methods");
out(r);`);
  const m = o.csvc.body;
  assert.equal(o.csvc.status, 200);
  assert.equal(o.csvc.headers["access-control-allow-origin"], "*");
  assert.equal(o.options, "GET, OPTIONS");
  assert.match(o.csvc.headers["cache-control"], /^public, max-age=300/);
  assert.deepEqual(Object.keys(m), ["schema", "chain", "chainId", "address", "name", "symbol", "decimals", "launchpad", "launchType", "logo", "logoSource", "logoImage", "description", "links", "launchedAt", "creator", "txHash", "pool", "pad", "urls", "ready", "missing"]);
  assert.equal(m.address, CSVC);
  assert.equal(m.decimals, 18);
  assert.equal(m.launchType, "pool");
  assert.equal(m.launchpad, "STARKPad");
  assert.equal(m.logo, `${SITE}/api/starknet/token-logo/${CSVC}.png`);
  assert.deepEqual(m.logoImage, { type: "image/png", width: 1024, height: 1024, bytes: PNG_1024.length });
  assert.deepEqual(m.links, { website: "https://csvc.example/", x: "https://x.com/csvc", telegram: "https://t.me/csvc_chat" });
  assert.equal(m.launchedAt, new Date(1796574793968).toISOString());
  assert.equal(m.pool.tickSpacing, 39221);
  assert.equal(m.pad, null);
  assert.equal(m.urls.explorer, `https://voyager.online/token/${CSVC}`);
  assert.equal(m.urls.page, `${SITE}/terminal/${CSVC}?chain=starknet`);
  assert.equal(m.ready, true);
  assert.deepEqual(m.missing, []);
  assert.equal(o.upper.status, 200, "any spelling of the address is the same token");
  assert.equal(o.short.body.address, CSVC);
  // nothing set: not ready, with reasons; unknowns are null
  const s = o.stonks.body;
  assert.equal(s.ready, false);
  assert.deepEqual(s.missing, ["logo: none uploaded", "description: none", "links: add a website, X or Telegram link"]);
  assert.equal(s.logo, null);
  assert.equal(s.description, null);
  assert.deepEqual(s.links, { website: null, x: null, telegram: null });
  // a stored file that is not the image it claims: no logo URL check passes
  assert.ok(o.svg.body.missing.includes("logo: the stored file is not a readable PNG, JPEG or WebP image"));
  assert.equal(o.svg.body.description, null);
  assert.ok(o.link.body.missing[0].startsWith("logo: a link to another site"));
  assert.equal(o.link.body.logo, null);
  assert.ok(o.link.body.missing.includes("description: placeholder text"));
  assert.ok(o.tiny.body.missing.some((x) => /^logo: (16x16 is too small|only \d+ bytes, not a real logo)/.test(x)));
  assert.equal(o.kendrick.body.launchType, "curve");
  assert.equal(o.kendrick.body.pad, PAD);
  assert.equal(o.kendrick.body.urls.page, `${SITE}/starknet/curve/${KENDRICK}`);
  if (JPEG_300) { assert.equal(o.kendrick.body.ready, true, o.kendrick.body.missing.join("; ")); assert.equal(o.kendrick.body.logoImage.type, "image/jpeg"); }
  assert.equal(o.platform.body.logoSource, "platform");
  assert.deepEqual(o.platform.body.logoImage, { type: "image/png", width: 512, height: 512, bytes: o.platform.body.logoImage.bytes });
  // not STARKPad's: 404 (a real token, and a contract of a STARKPad class that isn't on the list)
  for (const k of ["notours", "strk"]) { assert.equal(o[k].status, 404, k); assert.deepEqual(o[k].body, { error: "Not a STARKPad token." }); }
  for (const [i, h] of o.hostile.entries()) {
    assert.ok([400, 404].includes(h.status), `hostile #${i}: ${h.status}`);
    assert.ok(!/script|passwd|ZZ/.test(JSON.stringify(h.body)), "the input is never echoed");
    assert.equal(h.headers["content-type"], "application/json; charset=utf-8");
  }
  assert.doesNotMatch(JSON.stringify(o), /launchy/i);
});

test("token-logo: stored images only, as PNG <= 512 px, correct type and long cache; SVG, links, other tokens and odd paths refused", () => {
  const o = run(`
const r = {};
r.csvc = await logo(${JSON.stringify(CSVC + ".png")});
r.again = await logo(${JSON.stringify(CSVC + ".png")}, { "if-none-match": r.csvc.headers.etag });
r.kendrick = await logo(${JSON.stringify(KENDRICK + ".png")});
r.platform = await logo(${JSON.stringify(STARKPAD + ".png")});
r.svg = await logo(${JSON.stringify(SVGFAKE + ".png")});
r.link = await logo(${JSON.stringify(LINKLOGO + ".png")});
r.none = await logo(${JSON.stringify(STONKS + ".png")});
r.notours = await logo(${JSON.stringify(NOTOURS + ".png")});
r.odd = [];
for (const f of [${JSON.stringify(CSVC)}, ${JSON.stringify(CSVC + ".svg")}, ${JSON.stringify(CSVC.toUpperCase().replace("0X", "0x") + ".png")}, "0x1bc896645d9b57c1f91d7d12d015b9a20e879ab6a3bd515e26520296fcde748.png", "..%2f..%2f.env", "${CSVC}.png.html", ""]) r.odd.push((await logo(f)).status);
for (const k of Object.keys(r)) if (r[k] && r[k].b64) { r[k].body = r[k].b64; delete r[k].b64; }
out(r);`);
  const png = (x) => Buffer.from(x.body, "base64");
  const dims = (b) => [b.readUInt32BE(16), b.readUInt32BE(20)];
  assert.equal(o.csvc.status, 200);
  assert.equal(o.csvc.headers["content-type"], "image/png");
  assert.equal(o.csvc.headers["x-content-type-options"], "nosniff");
  assert.equal(o.csvc.headers["access-control-allow-origin"], "*");
  assert.match(o.csvc.headers["cache-control"], /^public, max-age=86400/);
  assert.match(o.csvc.headers["content-security-policy"], /sandbox/);
  assert.ok(png(o.csvc).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  assert.deepEqual(dims(png(o.csvc)), [512, 512], "1024 px stored: 512 px served");
  assert.equal(o.again.status, 304);
  if (JPEG_300) {
    assert.equal(o.kendrick.status, 200);
    assert.equal(o.kendrick.headers["content-type"], "image/png", "a stored JPEG converted to PNG");
    assert.deepEqual(dims(png(o.kendrick)), [300, 300], "never enlarged");
  }
  assert.equal(o.platform.status, 200);
  assert.deepEqual(dims(png(o.platform)), [512, 512]);
  for (const k of ["svg", "link", "none", "notours"]) {
    assert.equal(o[k].status, 404, k);
    assert.equal(o[k].headers["content-type"], "text/plain; charset=utf-8");
    assert.doesNotMatch(Buffer.from(o[k].body ?? "", "base64").toString(), /<svg|<script/);
  }
  assert.deepEqual(o.odd, [404, 404, 404, 404, 404, 404, 404], "only the one stable spelling: lowercase 0x + 64 hex + .png");
});

test("quality gate and image header reader (pure)", () => {
  assert.deepEqual(L.imageInfo(PNG_16), { type: "image/png", width: 16, height: 16, bytes: PNG_16.length });
  if (JPEG_300) assert.deepEqual(L.imageInfo(JPEG_300), { type: "image/jpeg", width: 300, height: 300, bytes: JPEG_300.length });
  // WebP: lossy VP8 and extended VP8X headers
  const vp8x = Buffer.alloc(40); vp8x.write("RIFF", 0, "latin1"); vp8x.write("WEBP", 8, "latin1"); vp8x.write("VP8X", 12, "latin1"); vp8x.writeUIntLE(511, 24, 3); vp8x.writeUIntLE(255, 27, 3);
  assert.deepEqual(L.imageInfo(vp8x), { type: "image/webp", width: 512, height: 256, bytes: 40 });
  for (const b of [SVG, Buffer.from("<!doctype html><html><body>hi</body></html>"), Buffer.from("GIF89a" + "\0".repeat(40)), PNG_1024.subarray(0, 12), Buffer.alloc(0), null]) assert.equal(L.imageInfo(b), null);
  const ok = { type: "image/png", width: 512, height: 512, bytes: 9000 };
  assert.equal(L.logoImageProblem(ok), null);
  assert.match(L.logoImageProblem({ ...ok, width: 1024 }), /not square/);
  assert.match(L.logoImageProblem({ ...ok, width: 5000, height: 5000 }), /too large/);
  assert.match(L.logoImageProblem({ ...ok, bytes: 50 }), /not a real logo/);
  assert.match(L.logoImageProblem({ ...ok, type: "image/svg+xml" }), /not a PNG/);
  for (const d of ["", "   ", "TBD", "test", "Lorem ipsum dolor sit amet, consectetur", "coming soon", "xxxxxxxxxxxxxxxxxxxxxxxx", "....", "aaaa bbbb aaaa bbbb aaaa"]) assert.ok(L.descriptionProblem(d, "Coin", "CN"), `placeholder: ${JSON.stringify(d)}`);
  assert.match(L.descriptionProblem("Fund Pad", "Fund Pad", "FUNDPAD"), /repeats the name/);
  assert.match(L.descriptionProblem("A fine coin", "X", "X"), /too short/);
  assert.equal(L.descriptionProblem("A community token for Starknet builders.", "X", "X"), null);
  const base = { name: "A", symbol: "A", logoSource: "upload", description: "A community token for Starknet builders.", links: { website: null, x: "https://x.com/a", telegram: null } };
  assert.deepEqual(L.readiness(base, { status: "ok", image: ok }), { ready: true, missing: [] });
  assert.deepEqual(L.readiness(base, { status: "unchecked" }), { ready: false, missing: ["logo: could not be checked right now (try again)"] }, "an unchecked logo is never counted as fine");
  assert.deepEqual(L.readiness(base, null).ready, false);
  assert.equal(L.cleanLink("http://x.com/a"), null);
  assert.equal(L.cleanLink("https://user:pw@x.com/a"), null);
  assert.equal(L.cleanLink("javascript:alert(1)"), null);
});

test("submission pack (pure): every destination's fields, '-' for unknowns, no tags, no other launchpad's name, no emojis", () => {
  const entry = { address: STONKS, name: "stark stonks", symbol: "STONKS", decimals: 18, extensions: { type: "pool", pool: { core: "0x" + "5".padStart(64, "0"), fee: "1", tickSpacing: 1, extension: "0x" + "0".repeat(64), quote: STRK }, createdAt: "2026-10-01T00:00:00.000Z", txHash: "0x" + "2".padStart(64, "0") } };
  const m = L.buildTokenMeta(entry, { description: "See launchy.fun for more", twitter: "https://x.com/stonks" }, null, SITE);
  assert.equal(m.description, null, "a description naming another launchpad is never passed on");
  const text = L.formatPack(m);
  for (const t of ["GeckoTerminal token info", "DexScreener token info", "AVNU community verification", "Ekubo token list request", "Explorer and STARKPad links"]) assert.ok(text.includes(`== ${t} ==`), t);
  assert.match(text, /Ready to submit: no/);
  assert.match(text, /missing: logo: none uploaded/);
  assert.match(text, new RegExp(`Contract address\\s+${STONKS}`));
  assert.match(text, /Logo URL \(PNG\)\s+-\n/);
  assert.match(text, /X\s+https:\/\/x\.com\/stonks/);
  assert.match(text, /Nothing here is sent anywhere/);
  assert.doesNotMatch(text, /launchy|undefined|NaN/i);
  assert.doesNotMatch(text.replace(/\n\{[\s\S]*?\n\}/g, ""), /\bnull\b/, "human text says - for unknowns (null only inside the JSON block)");
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
  const ekubo = L.submissionPack(m).find((s) => s.title === "Ekubo token list request");
  const j = JSON.parse(ekubo.block);
  assert.deepEqual(Object.keys(j), ["name", "symbol", "decimals", "l2_token_address", "logo_url", "website", "twitter", "telegram"]);
  assert.equal(j.logo_url, null, "JSON says null for unknown");
  assert.ok(!("tags" in j));
});

test("the pack script prints from a saved token-meta answer, with no network", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sn-pack-"));
  try {
    const entry = { address: CSVC, name: "celebrity science voodoo", symbol: "CSVC", decimals: 18, logoURI: `${SITE}/api/starknet/launches?image=${CSVC}`, extensions: { type: "pool", createdAt: "2026-12-01T00:00:00.000Z" } };
    const m = L.buildTokenMeta(entry, { description: "A community token about weird science.", website: "https://csvc.example/" }, { status: "ok", image: { type: "image/png", width: 512, height: 512, bytes: 9000 } }, SITE);
    const f = path.join(dir, "meta.json");
    writeFileSync(f, JSON.stringify(m));
    const txt = execFileSync(process.execPath, [WEB + "scripts/starknet-listing-pack.mjs", "--file", f], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
    assert.match(txt, /STARKPad listing pack: celebrity science voodoo \(CSVC\)/);
    assert.match(txt, /Ready to submit: yes/);
    assert.ok(txt.includes(`${SITE}/api/starknet/token-logo/${CSVC}.png`));
    const js = JSON.parse(execFileSync(process.execPath, [WEB + "scripts/starknet-listing-pack.mjs", "--file", f, "--json"], { encoding: "utf8" }));
    assert.equal(js.ready, true);
    assert.equal(js.sections.length, 5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
