// STARKPad speed pass 2026-12-08, item 3, the build WITHOUT sharp (a standalone copy that ships no native binary):
// /api/logo?u=...&w=96 must answer the original bytes exactly as without &w=, never an error. Its own file (its own
// process): here the "sharp" module cannot be resolved at all. With sharp: scripts/starkpad-speed-logo.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "sharp") throw Object.assign(new Error("Cannot find package 'sharp'"), { code: "ERR_MODULE_NOT_FOUND" });
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;

// a real 1x1 PNG padded to a logo's size (the proxy checks the magic number only; nothing here can decode it anyway)
const PNG = new Uint8Array(20_000);
PNG.set(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
const realFetch = globalThis.fetch;
let calls = 0;
const R = await import("../app/api/logo/route.ts");
const get = (u, w) => R.GET(new Request(`http://localhost/api/logo?u=${encodeURIComponent(u)}${w === undefined ? "" : `&w=${w}`}`, { headers: { "x-real-ip": "203.0.113.77" } }));

test("no sharp in this build: the module is really missing here", async () => {
  await assert.rejects(import("sharp"));
  const { resizeLogo } = await import("../lib/server/logoResize.ts");
  assert.equal(await resizeLogo(PNG, "image/png", 96), "keep");
  assert.equal(await resizeLogo(PNG, "image/png", 96), "keep", "asked once, still an answer");
});

test("no sharp in this build: &w= answers the original bytes with the usual headers, and keeps doing so", async () => {
  const u = "https://starklaunchy.fun/api/assets/token-logos/nosharp";
  globalThis.fetch = async () => { calls++; return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }); };
  try {
    const plain = await get(u);
    for (const w of [96, 48, 96, 192]) {
      const r = await get(u, w);
      assert.equal(r.status, 200);
      for (const h of ["content-type", "cache-control", "content-security-policy", "x-content-type-options", "cross-origin-resource-policy"]) assert.equal(r.headers.get(h), plain.headers.get(h), h);
      assert.equal(r.headers.get("content-type"), "image/png");
      assert.deepEqual(new Uint8Array(await r.arrayBuffer()), PNG);
    }
    assert.equal(calls, 1, "one upstream fetch for all of them");
    // an image the proxy refuses is still refused
    assert.equal((await get("https://evil.example/x.png", 96)).status, 404);
  } finally {
    globalThis.fetch = realFetch;
  }
});
