import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Exercise the production module offline; only the Next server import marker is omitted.
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });

let instance = 0;
async function remote(t, respond) {
  process.env.KV_REST_API_URL = "https://offline-kv.invalid";
  process.env.KV_REST_API_TOKEN = "offline-fixture-not-a-credential";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://offline-kv.invalid");
    const cmd = JSON.parse(init.body);
    calls.push({ cmd, init });
    return respond(cmd, init);
  });
  const kv = await import(`../lib/server/kv.ts?offline=${++instance}`);
  kv.kvBreakerState(true); // the rate-limit breaker is process-wide (globalThis): every fixture starts closed
  return { kv, calls };
}

async function local(t) {
  delete process.env.NODE_ENV;
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  delete process.env.VERCEL;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pad-kv-safety-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = process.cwd();
  let kv;
  try {
    process.chdir(dir);
    kv = await import(`../lib/server/kv.ts?offline=${++instance}`);
  } finally {
    process.chdir(cwd);
  }
  t.mock.method(globalThis, "fetch", () => assert.fail("local storage must never call a provider"));
  return { kv, dir, data: path.join(dir, ".data") };
}

const unavailable = error => error?.status === 503 && !error.message.includes("provider-secret");

test("provider error/malformed envelopes cannot look absent or acknowledge a write", async t => {
  for (const envelope of [{ error: "provider-secret" }, {}, null, [], { result: null, error: null }]) {
    await t.test(JSON.stringify(envelope), async t => {
      const { kv, calls } = await remote(t, () => Response.json(envelope));
      assert.deepEqual(await kv.kvRead("ledger", { count: 9 }), { v: { count: 9 }, read: false });
      await assert.rejects(kv.kvSave("ledger", { count: 1 }), unavailable);
      let mutations = 0;
      await assert.rejects(kv.kvMutate("ledger", () => ({}), () => { mutations++; return { next: {}, result: true }; }), unavailable);
      assert.equal(mutations, 0);
      assert.deepEqual(calls.map(c => c.cmd[0]), ["GET", "SET", "GET"]);
    });
  }
});

for (const [name, env] of [
  ["production", { NODE_ENV: "production" }],
  ["Vercel preview", { VERCEL: "1", NODE_ENV: "development" }],
  ["missing token", { KV_REST_API_URL: "https://offline-kv.invalid" }],
  ["missing URL", { KV_REST_API_TOKEN: "offline-fixture" }],
  ["insecure URL", { KV_REST_API_URL: "http://offline-kv.invalid", KV_REST_API_TOKEN: "offline-fixture" }],
  ["URL credentials", { KV_REST_API_URL: "https://user:provider-secret@offline-kv.invalid", KV_REST_API_TOKEN: "offline-fixture" }],
  ["URL fragment", { KV_REST_API_URL: "https://offline-kv.invalid/#fragment", KV_REST_API_TOKEN: "offline-fixture" }],
  ["invalid token", { KV_REST_API_URL: "https://offline-kv.invalid", KV_REST_API_TOKEN: "offline\nfixture" }],
]) {
  test(`${name} never falls back to filesystem storage`, async t => {
    const keys = ["KV_REST_API_URL", "KV_REST_API_TOKEN", "NODE_ENV", "VERCEL"];
    const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    t.after(() => { for (const key of keys) {
      if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    } });
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, env);
    const kv = await import(`../lib/server/kv.ts?offline=${++instance}`);
    t.mock.method(globalThis, "fetch", () => assert.fail("invalid configuration must not transmit credentials"));
    for (const method of ["readFileSync", "writeFileSync", "mkdirSync", "renameSync", "unlinkSync"]) {
      t.mock.method(fs, method, () => assert.fail("blocked storage must never touch disk"));
    }
    assert.equal(kv.KV_ENABLED, false);
    assert.deepEqual(await kv.kvRead("ledger", {}), { v: {}, read: false });
    await assert.rejects(kv.kvSave("ledger", {}), unavailable);
    await assert.rejects(kv.kvMutate("ledger", () => ({}), () => assert.fail("must not mutate")), unavailable);
    await assert.rejects(kv.kvClaim("payment", "owner"), unavailable);
    await assert.rejects(kv.kvClaimOwner("payment"), unavailable);
    await kv.kvUnclaim("payment", "owner"); // best effort, still cannot touch disk
  });
}

test("valid production configuration uses the shared store", async t => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  t.after(() => { if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before; });
  const { kv, calls } = await remote(t, cmd => Response.json({ result: cmd[0] === "GET" ? null : "OK" }));
  assert.equal(kv.KV_ENABLED, true);
  await kv.kvSave("ledger", { count: 1 });
  assert.deepEqual(await kv.kvRead("ledger", {}), { v: { count: 1 }, read: true });
  assert.deepEqual(calls.map(c => c.cmd[0]), ["SET"]);
});

test("EVAL refusal fails closed on every attempt and never falls back to SET", async t => {
  for (const status of [400, 403, 429, 503]) {
    await t.test(String(status), async t => {
      const { kv, calls } = await remote(t, cmd => cmd[0] === "GET"
        ? Response.json({ result: '{"count":4}' }) : new Response("provider-secret", { status }));
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(kv.kvMutate("ledger", () => ({ count: 0 }), cur => ({ next: { count: cur.count + 1 }, result: true })), unavailable);
      }
      // 429 is the store pushing back: the shared breaker (2026-12-05) then fails the second attempt locally, without a
      // request. Either way: never a SET.
      assert.deepEqual(calls.map(c => c.cmd[0]), status === 429 ? ["GET", "EVAL"] : ["GET", "EVAL", "GET", "EVAL"]);
    });
  }
});

test("invalid command results cannot confirm durable saves, mutations or claims", async t => {
  const { kv } = await remote(t, cmd => Response.json({ result: cmd[0] === "GET" ? null : "1" }));
  await assert.rejects(kv.kvSave("ledger", {}), unavailable);
  await assert.rejects(kv.kvMutate("ledger", () => ({}), () => ({ next: {}, result: true })), unavailable);
  await assert.rejects(kv.kvClaim("payment", "owner"), unavailable);
});

test("invalid GET result types are unavailable rather than empty stored state", async t => {
  for (const result of [false, 0, {}, []]) {
    await t.test(JSON.stringify(result), async t => {
      const { kv, calls } = await remote(t, () => Response.json({ result }));
      assert.equal((await kv.kvRead("ledger", {})).read, false);
      await assert.rejects(kv.kvClaimOwner("payment"), unavailable);
      let applied = false;
      await assert.rejects(kv.kvMutate("ledger", () => ({}), () => { applied = true; return { result: true }; }), unavailable);
      assert.equal(applied, false);
      assert.ok(calls.every(c => c.cmd[0] === "GET"));
    });
  }
});

test("corrupt JSON cannot be replaced with an empty ledger", async t => {
  const { kv, calls } = await remote(t, () => Response.json({ result: "{corrupt" }));
  let applied = false;
  await assert.rejects(kv.kvMutate("ledger", () => ({}), () => { applied = true; return { next: {}, result: true }; }), unavailable);
  assert.equal(applied, false);
  assert.deepEqual(calls.map(c => c.cmd[0]), ["GET"]);
});

test("claim release never degrades to a racy GET then DEL after EVAL rejection", async t => {
  const { kv, calls } = await remote(t, cmd => cmd[0] === "EVAL"
    ? new Response("provider-secret", { status: 403 }) : Response.json({ result: "owner" }));
  await kv.kvUnclaim("payment", "owner");
  assert.deepEqual(calls.map(c => c.cmd[0]), ["EVAL"]);
});

test("legitimate compare-and-set, conflict retry, claims and cache remain functional", async t => {
  let raw = '{"count":4}';
  let conflict = true;
  const claims = new Map();
  const { kv, calls } = await remote(t, cmd => {
    if (cmd[0] === "GET") return Response.json({ result: cmd[1] === "ledger" ? raw : claims.get(cmd[1]) ?? null });
    if (cmd[0] === "EVAL") {
      if (conflict) { conflict = false; raw = '{"count":7}'; return Response.json({ result: 0 }); }
      assert.equal(cmd[5], raw);
      raw = cmd[6];
      return Response.json({ result: 1 });
    }
    assert.equal(cmd[0], "SET");
    if (claims.has(cmd[1])) return Response.json({ result: null });
    claims.set(cmd[1], cmd[2]);
    return Response.json({ result: "OK" });
  });
  assert.equal(await kv.kvMutate("ledger", () => ({ count: 0 }), cur => ({ next: { count: cur.count + 1 }, result: cur.count + 1 })), 8);
  assert.deepEqual(await kv.kvRead("ledger", {}), { v: { count: 8 }, read: true });
  assert.equal(await kv.kvClaim("payment", "owner"), true);
  assert.equal(await kv.kvClaim("payment", "owner"), true);
  assert.equal(await kv.kvClaim("payment", "different-owner"), false);
  assert.equal(await kv.kvClaimOwner("payment"), "owner");
  for (const { init } of calls) {
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("a same-millisecond save cannot be overwritten by an older in-flight read", async t => {
  let release;
  const { kv } = await remote(t, cmd => cmd[0] === "GET"
    ? new Promise(resolve => { release = () => resolve(Response.json({ result: '{"count":1}' })); })
    : Response.json({ result: "OK" }));
  t.mock.method(Date, "now", () => 1000);
  const oldRead = kv.kvRead("ledger", {});
  await kv.kvSave("ledger", { count: 2 });
  release();
  await oldRead;
  assert.deepEqual(await kv.kvRead("ledger", {}), { v: { count: 2 }, read: true });
});

test("local persistence failure refuses saves, claims and mutations", async t => {
  const { kv, data } = await local(t);
  fs.writeFileSync(data, "file blocking the storage directory");
  await assert.rejects(kv.kvSave("ledger", {}), unavailable);
  await assert.rejects(kv.kvClaim("payment", "owner"), unavailable);
  await assert.rejects(kv.kvClaimOwner("payment"), unavailable);
  let applied = false;
  await assert.rejects(kv.kvMutate("ledger", () => ({}), () => { applied = true; return { next: {}, result: true }; }), unavailable);
  assert.equal(applied, false);
  assert.equal((await kv.kvRead("ledger", {})).read, false);
});

test("local corruption is preserved and never passed to the mutation callback", async t => {
  const { kv, data } = await local(t);
  fs.mkdirSync(data);
  const file = path.join(data, "ledger.json");
  fs.writeFileSync(file, "{corrupt");
  let applied = false;
  await assert.rejects(kv.kvMutate("ledger", () => ({}), () => { applied = true; return { next: {}, result: true }; }), unavailable);
  assert.equal(applied, false);
  assert.equal(fs.readFileSync(file, "utf8"), "{corrupt");
});

test("local claim ownership is read from durable storage after another instance releases it", async t => {
  const { kv, dir } = await local(t);
  const cwd = process.cwd();
  let second;
  try {
    process.chdir(dir);
    second = await import(`../lib/server/kv.ts?offline=${++instance}`);
  } finally { process.chdir(cwd); }
  assert.equal(await kv.kvClaim("payment", "first"), true);
  await second.kvUnclaim("payment", "first");
  assert.equal(await second.kvClaim("payment", "second"), true);
  assert.equal(await kv.kvClaimOwner("payment"), "second");
  assert.equal(await kv.kvClaim("payment", "first"), false);
});
