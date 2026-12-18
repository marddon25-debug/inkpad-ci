// Chain and token logos, offline: every chain key the app ships resolves to a REAL mark (never the
// lettered fallback), provider networks only borrow one of our marks on an exact chainId / name,
// and the /api/logo image proxy is not an open proxy (host allowlist on every redirect hop, real
// image bytes only, size cap, sandboxed response).
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;

const F = await import("../lib/chainFamily.ts");
const L = await import("../lib/logoSrc.ts");
const { INDEXED_CHAINS } = await import("../lib/terminalChains.ts");
const C = await import("../lib/chains.ts");
const { STARKNET_CHAINS } = await import("../lib/starknet/deployments.ts");

test("every chain key the app ships has a real mark", () => {
  const keys = new Set([
    ...C.venueChainCatalog().map((c) => c.key),
    ...C.ANNOUNCED.map((c) => c.key),
    ...Object.keys(C.BRIDGE_CHAINS),
    ...C.SOLANA_CHAINS.map((c) => c.key),
    ...C.STELLAR_CHAINS.map((c) => c.key),
    ...INDEXED_CHAINS.map((c) => c.key),
    "starknet", "starknet-sepolia", "sui-mainnet", "aptos-mainnet", "tron-nile", "tron-mainnet", "near-mainnet", "near-testnet",
    ...STARKNET_CHAINS.map((d) => d.key),
  ]);
  const missing = [...keys].filter((k) => F.familyOf(k) === "generic");
  assert.deepEqual(missing, [], `no mark for: ${missing.join(", ")}`);
});

test("family resolution: the traps (prefix collisions, testnets, renamed keys)", () => {
  const cases = {
    "bsc-mainnet": "bnb", "bnb-testnet": "bnb", "op-sepolia": "optimism", "base-sepolia": "base", "arc-testnet": "arc",
    "ethereum-sepolia": "ethereum", "ink-mainnet": "ink", "sei-mainnet": "sei", sei: "sei", ton: "ton", tron: "tron",
    "worldchain-mainnet": "world", sonic: "sonic", celo: "celo", abstract: "abstract", apechain: "apechain", soneium: "soneium",
    gnosis: "gnosis", "hyperevm-mainnet": "hyperliquid", "zksync-mainnet": "zksync", "starknet-sepolia": "starknet",
    "robinhood-testnet": "robinhood", "sui-testnet": "sui", "aptos-devnet": "aptos", "avalanche-fuji": "avalanche",
    "elysium-mainnet": "elysium", elysium: "elysium",
  };
  for (const [k, fam] of Object.entries(cases)) assert.equal(F.familyOf(k), fam, k);
  assert.equal(F.familyOf("unknownchain"), "generic");
});

test("provider networks: exact chainId / Layerswap name only, no substring guesses", () => {
  assert.equal(F.providerFamily("lifi:56"), "bnb");
  assert.equal(F.providerFamily("relay:8453"), "base");
  assert.equal(F.providerFamily("ZKSYNCERA_MAINNET"), "zksync");
  assert.equal(F.providerFamily("AVAX_MAINNET"), "avalanche");
  assert.equal(F.providerFamily("STARKNET"), "starknet");
  assert.equal(F.providerFamily("anything", 42161), "arbitrum");
  assert.equal(F.providerFamily("anything", 99901), "elysium"); // Elysium (Kinetiq's Hyperliquid L2)
  assert.equal(F.providerFamily("sol", 1151111081099710), "solana");
  // "Arcadia" must not borrow Arc's mark, nor "Coinbase-ish" Base's: unknown stays generic (provider logo, then a letter).
  assert.equal(F.providerFamily("lifi:999999"), "generic");
  assert.equal(F.providerFamily("ARCADIA_MAINNET"), "generic");
  assert.equal(F.providerFamily("BASECAMP_MAINNET"), "generic");
});

test("every family has a full #rrggbb brand color (chip tints append alpha)", () => {
  for (const [fam, c] of Object.entries(F.FAMILY_COLOR)) assert.match(c, /^#[0-9a-f]{6}$/i, fam);
});

test("logoSrc: allowlisted CDNs go through the same-origin proxy; http and odd schemes are refused", () => {
  const ls = "https://cdn.layerswap.io/layerswap/networks/starknet_mainnet.png";
  assert.equal(L.logoSrc(ls), `/api/logo?u=${encodeURIComponent(ls)}`);
  assert.ok(L.logoSrc("https://raw.githubusercontent.com/lifinance/types/main/src/assets/icons/chains/ethereum.svg").startsWith("/api/logo?u="));
  assert.equal(L.logoSrc("https://example.org/a.png"), "https://example.org/a.png"); // direct, with the <img> fallback
  assert.equal(L.logoSrc("http://cdn.layerswap.io/x.png"), "");
  assert.equal(L.logoSrc("ipfs://bafy/x.png"), "");
  assert.equal(L.logoSrc("javascript:alert(1)"), "");
  assert.equal(L.logoSrc("//evil.example/x.png"), "");
  assert.equal(L.logoSrc("https://cdn.layerswap.io:8443/x.png"), "https://cdn.layerswap.io:8443/x.png"); // not proxied (port)
  assert.equal(L.logoSrc("https://user:pw@cdn.layerswap.io/x.png"), ""); // credentials in a URL: never loaded
  assert.equal(L.proxyable("https://user:pw@cdn.layerswap.io/x.png"), false);
  assert.equal(L.logoSrc("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(L.logoSrc("data:text/html,<script>"), "");
  assert.equal(L.logoSrc("/api/token-image/abc"), "/api/token-image/abc");
  assert.equal(L.logoSrc(undefined), "");
});

// ── the proxy route ─────────────────────────────────────────────────────────────────────────
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
const HTML = new TextEncoder().encode("<html><script>alert(1)</script></html>");
const realFetch = globalThis.fetch;
let calls = [];
function mockFetch(routes) {
  calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    const r = routes[u];
    if (!r) return new Response("nope", { status: 404 });
    if (r.redirect) return new Response(null, { status: 302, headers: { location: r.redirect } });
    return new Response(r.body, { status: 200, headers: { "content-type": r.type ?? "image/png", ...(r.len ? { "content-length": String(r.len) } : {}) } });
  };
}
const R = await import("../app/api/logo/route.ts");
const get = (u, ip = "203.0.113.9") => R.GET(new Request(`http://localhost/api/logo?u=${encodeURIComponent(u)}`, { headers: { "x-real-ip": ip } }));

test("proxy: serves an allowlisted image with a sandboxing CSP and nosniff", async () => {
  const u = "https://cdn.layerswap.io/t/ok.png";
  mockFetch({ [u]: { body: PNG } });
  const r = await get(u);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.match(r.headers.get("content-security-policy"), /sandbox/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), PNG);
  // second read is cached: no upstream call
  calls = [];
  assert.equal((await get(u)).status, 200);
  assert.equal(calls.length, 0);
  globalThis.fetch = realFetch;
});

test("proxy: SVG passes on its bytes, HTML posing as an image does not", async () => {
  const s = "https://raw.githubusercontent.com/lifinance/types/main/x.svg";
  const h = "https://raw.githubusercontent.com/someone/repo/main/evil.png";
  mockFetch({ [s]: { body: SVG, type: "image/svg+xml" }, [h]: { body: HTML, type: "image/png" } });
  const a = await get(s);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get("content-type"), "image/svg+xml");
  // next.config's site CSP replaces the route's sandbox CSP, so a direct visit must download, not render
  assert.match(a.headers.get("content-disposition") ?? "", /^attachment/);
  assert.equal((await get(h)).status, 404);
  globalThis.fetch = realFetch;
});

test("proxy: an SVG with any active content is refused (it would run on our origin)", async () => {
  const evil = [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><iframe src="x"/></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/pixel.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><use xlink:href="javascript:alert(1)"/></svg>',
    '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"/>',
  ];
  for (const e of evil) assert.equal(R.svgIsInert(e), false, e);
  assert.equal(R.svgIsInert('<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><use href="#g"/><use xlink:href=\'#g\'/></svg>'), true);
  const u = "https://raw.githubusercontent.com/someone/repo/main/x.svg";
  mockFetch({ [u]: { body: new TextEncoder().encode(evil[0]), type: "image/svg+xml" } });
  assert.equal((await get(u)).status, 404);
  globalThis.fetch = realFetch;
});

test("proxy: refuses other hosts, http, and a redirect off the allowlist (no open proxy)", async () => {
  mockFetch({
    "https://cdn.layerswap.io/t/hop.png": { redirect: "https://evil.example/steal.png" },
    "https://evil.example/steal.png": { body: PNG },
  });
  assert.equal((await get("https://evil.example/steal.png")).status, 404);
  assert.equal((await get("http://cdn.layerswap.io/t/ok.png")).status, 404);
  assert.equal((await get("https://169.254.169.254/latest/meta-data")).status, 404);
  assert.equal((await get("https://cdn.layerswap.io/t/hop.png")).status, 404);
  assert.ok(!calls.includes("https://evil.example/steal.png"), "never fetched the off-list redirect target");
  globalThis.fetch = realFetch;
});

test("proxy: an oversized image is dropped", async () => {
  const u = "https://assets.relay.link/icons/big.png";
  const big = new Uint8Array(600 * 1024); big.set(PNG);
  mockFetch({ [u]: { body: big } });
  assert.equal((await get(u)).status, 404);
  globalThis.fetch = realFetch;
});
