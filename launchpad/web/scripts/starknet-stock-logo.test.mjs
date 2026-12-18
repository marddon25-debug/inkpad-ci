// GET /api/starknet/token-logo/{address}.png for a route B stock (S-*): its own ticker logo
// (public/logos/stocks/{TICKER}.png), never STARKPad's starkpad-512.png; a stock whose logoURI is not our own
// /logos/stocks/{TICKER}.png gets no file at all. Runs the real route in a child process on a seeded file store, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
const SITE = "https://starkpad.fun/launchpad";
const NVDA = "0x00" + "a".repeat(62);
const ODD = "0x00" + "b".repeat(62);
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const entry = (address, symbol, logoURI) => ({ chainId: "0x534e5f4d41494e", address, name: symbol, symbol, decimals: 18, logoURI, extensions: { launchpad: "starkpad", type: "stock", underlying: USDG } });

test("token-logo: a stock serves its own ticker PNG, not STARKPad's; a stock logo off our site gets no file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sn-stock-logo-"));
  try {
    mkdirSync(path.join(dir, ".data"), { recursive: true });
    mkdirSync(path.join(dir, "public/logos/stocks"), { recursive: true });
    copyFileSync(path.join(WEB, "public/starkpad-512.png"), path.join(dir, "public/starkpad-512.png"));
    copyFileSync(path.join(WEB, "public/logos/stocks/NVDA.png"), path.join(dir, "public/logos/stocks/NVDA.png"));
    const tokens = [entry(NVDA, "S-NVDA", `${SITE}/logos/stocks/NVDA.png`), entry(ODD, "S-ODD", "https://elsewhere.example/logos/stocks/NVDA.png")];
    writeFileSync(path.join(dir, ".data/starknet:tokenlist:v1.json"), JSON.stringify({ hash: "x", version: { major: 1, minor: 0, patch: 0 }, timestamp: "2026-12-13T00:00:00.000Z", tokens }));
    const env = { ...process.env, NODE_ENV: "production", LOCAL_KV: "1", CACHE_WARMER: "off", NEXT_PUBLIC_BASE_PATH: "/launchpad" };
    delete env.KV_REST_API_URL; delete env.KV_REST_API_TOKEN; delete env.STARKNET_RPC_URL; delete env.FLY_APP_NAME; delete env.TRUSTED_PROXY_HEADERS;
    const probe = `
// the background rebuild never finishes (no network): the stored list is what is served
globalThis.fetch = () => new Promise(() => {});
const G = await import(${JSON.stringify(WEB + "app/api/starknet/token-logo/[file]/route.ts")});
const get = async (a) => { const r = await G.GET(new Request("${SITE}/api/starknet/token-logo/x", { headers: { "cf-connecting-ip": "198.51.100.7" } }), { params: Promise.resolve({ file: a + ".png" }) }); return { status: r.status, type: r.headers.get("content-type"), b64: Buffer.from(await r.arrayBuffer()).toString("base64") }; };
console.log("\\n" + JSON.stringify({ nvda: await get(${JSON.stringify(NVDA)}), odd: await get(${JSON.stringify(ODD)}) }));
process.exit(0);`;
    const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 90_000, maxBuffer: 16 * 1024 * 1024 });
    const o = JSON.parse(raw.trim().split("\n").pop());
    const own = readFileSync(path.join(WEB, "public/logos/stocks/NVDA.png")), starkpad = readFileSync(path.join(WEB, "public/starkpad-512.png"));
    assert.equal(o.nvda.status, 200, JSON.stringify({ ...o.nvda, b64: undefined }));
    assert.equal(o.nvda.type, "image/png");
    const got = Buffer.from(o.nvda.b64, "base64");
    assert.ok(got.equals(own), "serves public/logos/stocks/NVDA.png");
    assert.ok(!got.equals(starkpad), "never STARKPad's own logo");
    assert.notEqual(o.odd.status, 200, "a stock logo off our site: no file");
    assert.ok(!Buffer.from(o.odd.b64, "base64").equals(starkpad));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
