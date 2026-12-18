// proxy.ts: a token link without ?chain= is redirected on the server to the feed entry's href (what the page's own
// client lookup used to router.replace to after hydration); anything it can't resolve falls through untouched.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { NextRequest } from "next/server.js";

const TOKEN = "0x593541Efe931CB95A1a0DAE42B166bBBe972Bac1";
const feedBody = { tokens: [{ address: TOKEN, chain: "arc-mainnet", href: `/token/${TOKEN}?chain=arc-mainnet` }] };
let calls = 0;
// Not on the feed: /api/token-info (every launch, hidden ones included) and the Elysium indexer answer instead.
const HIDDEN = "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C"; // the owner's Arc UNIPAD: hidden from the feed
const VOLTA = "0x7f89cc7bc518ea8fa54c09d0de8d2722d957bc26"; // another Elysium launchpad's token
const SLOW = "0x00000000000000000000000000000000000005a0";
const resolverCalls = [];
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (/\/launchpad\/api\/discover$/.test(u)) { calls++; return json(feedBody); }
  resolverCalls.push(u);
  const a = (u.match(/0x[0-9a-fA-F]{40}/) ?? [""])[0].toLowerCase();
  if (a === SLOW) return new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new Error("aborted"))));
  if (/\/launchpad\/api\/token-info\?address=/.test(u)) return a === HIDDEN.toLowerCase() ? json({ token: { chain: "arc-mainnet" } }) : json({ error: "not found" }, 404);
  if (/\/launchpad\/api\/elysium\/market\/token\//.test(u)) return a === VOLTA ? json({ pool: { key: "x" } }) : json({ error: "not found" }, 404);
  throw new Error(`unexpected fetch ${u}`);
};
// Next's bundler resolves "next/server"; plain Node needs the file, so load the stripped source with that one import pinned.
const nextServer = new URL("../node_modules/next/server.js", import.meta.url).href;
const lookup = `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(readFileSync(new URL("../lib/client/tokenChainLookup.ts", import.meta.url), "utf8")))}`;
const src = stripTypeScriptTypes(readFileSync(new URL("../proxy.ts", import.meta.url), "utf8"))
  .replace(/from "next\/server"/, `from ${JSON.stringify(nextServer)}`)
  .replace(/from "@\/lib\/client\/tokenChainLookup"/, `from ${JSON.stringify(lookup)}`);
const { proxy, config } = await import(`data:text/javascript,${encodeURIComponent(src)}`);
const req = (path, headers = {}) => new NextRequest(new URL(`https://unipad.club/launchpad${path}`), { headers, nextConfig: { basePath: "/launchpad" } });

test("every token page reaches the proxy", () => {
  assert.deepEqual(config.matcher, ["/token/:address"]);
});

// NextResponse.next({ request: { headers } }) hands the upstream headers over as x-middleware-request-* entries.
const upstream = (r, name) => r.headers.get(`x-middleware-request-${name}`);

test("a token page with ?chain= passes it upstream as x-token-chain (the layout preloads the trade boxes off it)", async () => {
  const before = calls;
  const r = await proxy(req(`/token/${TOKEN}?chain=arc-mainnet`));
  assert.equal(r.headers.get("x-middleware-next"), "1");
  assert.equal(upstream(r, "x-token-chain"), "arc-mainnet");
  assert.equal(calls, before, "no feed read when the chain is already known");
  assert.equal(upstream(await proxy(req(`/token/${TOKEN}?chain=elysium-mainnet`)), "x-token-chain"), "elysium-mainnet");
});

test("x-token-chain is only ever what the proxy set: a client copy is dropped, a malformed chain is not passed", async () => {
  const spoof = await proxy(req("/token/0x0000000000000000000000000000000000000001", { "x-token-chain": "elysium-mainnet" }));
  assert.equal(upstream(spoof, "x-token-chain"), null);
  assert.equal(upstream(await proxy(req(`/token/${TOKEN}?chain=${encodeURIComponent("<x>")}`)), "x-token-chain"), null);
});

test("a chainless token link redirects to the token's own network, keeping its other query", async () => {
  const r = await proxy(req(`/token/${TOKEN.toLowerCase()}?ref=abc`, { "x-forwarded-proto": "https" }));
  assert.equal(r.status, 307);
  const to = new URL(r.headers.get("location"));
  assert.equal(to.origin, "https://unipad.club");
  assert.equal(to.pathname, `/launchpad/token/${TOKEN}`);
  assert.equal(to.searchParams.get("chain"), "arc-mainnet");
  assert.equal(to.searchParams.get("ref"), "abc");
});

test("the feed is read once and reused", async () => {
  const before = calls;
  await proxy(req(`/token/${TOKEN}`));
  await proxy(req(`/token/${TOKEN}`));
  assert.equal(calls, before, "served from the 30 s memo");
});

test("not on the feed: the page handles it as before", async () => {
  assert.equal((await proxy(req("/token/0x0000000000000000000000000000000000000001"))).headers.get("x-middleware-next"), "1");
});

test("not on the feed: the owner's hidden launch still redirects to its own network (token-info)", async () => {
  const r = await proxy(req(`/token/${HIDDEN}`, { "x-forwarded-proto": "https" }));
  assert.equal(r.status, 307);
  const to = new URL(r.headers.get("location"));
  assert.equal(to.pathname, `/launchpad/token/${HIDDEN}`);
  assert.equal(to.searchParams.get("chain"), "arc-mainnet");
  // remembered: a second open asks nothing
  const n = resolverCalls.length;
  assert.equal((await proxy(req(`/token/${HIDDEN}`))).status, 307);
  assert.equal(resolverCalls.length, n);
});

test("not on the feed: another Elysium launchpad's token redirects to Elysium (the indexer)", async () => {
  const r = await proxy(req(`/token/${VOLTA}`));
  assert.equal(r.status, 307);
  assert.equal(new URL(r.headers.get("location")).searchParams.get("chain"), "elysium-mainnet");
});

test("found nowhere, or too slow: the page is served as before (a slow answer is not remembered as a miss)", async () => {
  const none = await proxy(req("/token/0x00000000000000000000000000000000000000aa"));
  assert.equal(none.headers.get("x-middleware-next"), "1");
  const t0 = Date.now();
  const hold = setTimeout(() => {}, 5_000); // AbortSignal.timeout's timer is unref'd: keep the test's event loop alive
  const slow = await proxy(req(`/token/${SLOW}`));
  assert.equal(slow.headers.get("x-middleware-next"), "1");
  assert.ok(Date.now() - t0 < 2_500, "held the page past the 1.5 s budget");
  const n = resolverCalls.length;
  await proxy(req(`/token/${SLOW}`));
  clearTimeout(hold);
  assert.ok(resolverCalls.length > n, "a timed-out lookup was remembered");
});
