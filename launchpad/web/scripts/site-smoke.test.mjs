import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSiteBase, parseArgs, runSmoke, siteUrl } from "./site-smoke.mjs";

test("site base keeps a deployment prefix and normalizes trailing slashes", () => {
  assert.equal(normalizeSiteBase("https://example.com/launchpad/"), "https://example.com/launchpad");
  assert.equal(normalizeSiteBase("http://localhost:3194/"), "http://localhost:3194");
  assert.equal(siteUrl("https://example.com/launchpad/", "/api/fee-model?chain=all").href,
    "https://example.com/launchpad/api/fee-model?chain=all");
});

test("CLI and environment URLs preserve the deployment prefix", () => {
  assert.equal(parseArgs([], { SITE_ORIGIN: "https://example.com/launchpad" }), "https://example.com/launchpad");
  assert.equal(parseArgs(["--origin", "https://example.com/nested/app/"], {}), "https://example.com/nested/app");
  assert.throws(() => parseArgs(["--origin"], {}), /requires a URL/);
  assert.throws(() => parseArgs(["--typo"], {}), /Unknown option/);
});

test("ambiguous or credential-bearing site URLs are rejected", () => {
  for (const value of ["file:///tmp/app", "https://user:secret@example.com", "https://example.com?x=1", "https://example.com/#swap"]) {
    assert.throws(() => normalizeSiteBase(value), /HTTP\(S\)/);
  }
});

test("transport failures identify the failing route without echoing provider details", async () => {
  await assert.rejects(runSmoke("https://example.com/launchpad", {
    fetcher: async () => { throw Error("private-provider-secret"); },
  }), error => error.message === "/ could not be reached within the request deadline");
});

function mockSite(base, calls, { badPage = false, emptyChains = false, status = 200, wrongType = false } = {}) {
  return async (url, options) => {
    calls.push({ url: url.href, options });
    assert.ok(url.href.startsWith(`${base}/`));
    const path = url.href.slice(base.length).split("?")[0];
    const payloads = {
      "/api/chains": { chains: emptyChains ? [] : [{ key: "arc-mainnet" }] },
      "/api/venues": { chains: [], upcomingMainnets: [] },
      "/api/preflight": { targets: [] },
      "/api/fee-model": { models: [] },
      "/api/tokens": { tokens: [] },
    };
    return new Response(path.startsWith("/api/") ? JSON.stringify(payloads[path]) : badPage ? "Other app" : "<html>Pad</html>", {
      status,
      headers: { "content-type": wrongType ? "text/plain" : path.startsWith("/api/") ? "application/json" : "text/html" },
    });
  };
}

for (const base of ["http://localhost:3194", "https://example.com/launchpad", "https://example.com/apps/arc"]) {
  test(`all smoke requests stay within ${base}`, async () => {
    const calls = [];
    const logs = [];
    await runSmoke(`${base}/`, { fetcher: mockSite(base, calls), log: (line) => logs.push(line) });
    assert.equal(calls.length, 33);
    assert.equal(calls[0].url, `${base}/`);
    assert.equal(calls.at(-1).url, `${base}/api/tokens?chain=arc-mainnet`);
    assert.ok(calls.some(({ url }) => url === `${base}/api/fee-model?chain=all`));
    assert.ok(calls.every(({ options }) => options.method === undefined && options.body === undefined));
    assert.match(logs[0], /28 pages and 5 critical API contracts passed/);
  });
}

for (const [options, message] of [
  [{ badPage: true }, /missing the Pad product shell/],
  [{ emptyChains: true }, /no configured networks/],
  [{ status: 503 }, /HTTP 503/],
  [{ wrongType: true }, /returned text\/plain/],
]) {
  test(`smoke does not report success for ${JSON.stringify(options)}`, async () => {
    const base = "https://example.com/launchpad";
    await assert.rejects(runSmoke(base, { fetcher: mockSite(base, [], options), log: () => assert.fail("must not report success") }), message);
  });
}
