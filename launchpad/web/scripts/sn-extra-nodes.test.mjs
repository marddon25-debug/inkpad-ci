// More free-tier nodes beside the main one (owner 2026-12-15: no paid node plan): STARKNET_RPC_URLS. lib/server/starknet/rpc.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../lib/server/starknet/rpc.ts", import.meta.url), "utf8");
// the parser, lifted from the source (the module itself needs the server runtime)
const body = /export function parseExtraNodes\(raw: string \| undefined \| null\): string\[\] \{([\s\S]*?)\n\}/.exec(src);
assert.ok(body, "parseExtraNodes is in rpc.ts");
const PUBLIC = JSON.parse(/const PUBLIC = (\[[^\]]*\]);/.exec(src)[1]);
const parse = new Function("PUBLIC", "EXTRA_NODE_MAX", `return (raw) => {${body[1].replace("const out: string[] = [];", "const out = [];")}}`)(PUBLIC, 8);

test("STARKNET_RPC_URLS: https only, no duplicates, never a public node twice, at most 8", () => {
  assert.deepEqual(parse("https://a.example/v1/k1, https://b.example/rpc\nhttps://a.example/v1/k1"), ["https://a.example/v1/k1", "https://b.example/rpc"]);
  assert.deepEqual(parse("http://a.example/x ftp://b javascript:1 not-a-url"), [], "only https");
  assert.deepEqual(parse(PUBLIC[0]), [], "a keyless public node is already in the list");
  assert.deepEqual(parse(""), []); assert.deepEqual(parse(undefined), []);
  assert.equal(parse(Array.from({ length: 20 }, (_, i) => `https://n${i}.example/k`).join(",")).length, 8);
});

test("the extra nodes sit after the main node and before the public ones, each with a low cap, and only beside STARKNET_RPC_URL", () => {
  assert.match(src, /\[env, \.\.\.extraNodes\(\)\.filter\(\(u\) => u !== env\), \.\.\.PUBLIC\]/);
  assert.match(src, /export const EXTRA_NODE_CAP = 6;/);
  assert.match(src, /if \(NODE_CAP\[u\] === undefined\) NODE_CAP\[u\] = EXTRA_NODE_CAP;/);
  assert.match(src, /if \(!env\) return PUBLIC;/, "no main node: public only, as before");
});
