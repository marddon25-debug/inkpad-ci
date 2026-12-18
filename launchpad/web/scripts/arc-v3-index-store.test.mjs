import assert from "node:assert/strict";
import { test } from "node:test";
import { createArcV3IndexStore, validateArcV3IndexBinding, validateArcV3IndexSnapshot, arcV3IndexKey, ARC_V3_INDEX_MAX_RECORDS, ARC_V3_INDEX_MAX_STATE_BYTES } from "../lib/server/arcV3IndexStore.ts";

const address = n => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
const hash = n => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const binding = { schemaVersion: 1, chainId: 5042, launcher: address(100), deploymentBlock: "10", deploymentBlockHash: hash(10), releaseFingerprint: hash(100) };
const config = { url: "https://redis.example.test", token: "test-only-not-a-credential" };
const record = (i = 0) => ({ registryIndex: String(i), token: address(1000 + i * 2), pool: address(1001 + i * 2), creator: address(200),
  event: { blockNumber: "11", blockHash: hash(11), transactionHash: hash(30 + i), transactionIndex: String(i), logIndex: String(i + 1) },
  observedTokenRuntimeHash: hash(40 + i), observedPoolRuntimeHash: hash(50 + i) });
const snapshot = (changes = {}) => ({ schemaVersion: 1, binding: structuredClone(binding), revision: "1", evidence: "observed-only-not-source-verified",
  checkpoint: { blockNumber: "12", blockHash: hash(12), timestamp: "1000" }, records: [record()], ...changes });
const clean = value => validateArcV3IndexSnapshot(value, binding);
const code = expected => error => error?.code === expected;
function fixture(respond, options = {}) {
  let raw = null;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const cmd = JSON.parse(init.body); calls.push({ url, init, cmd });
    if (respond) return respond(cmd, calls.length, init);
    if (cmd[0] === "GET") return Response.json({ result: raw });
    assert.equal(cmd[0], "EVAL"); assert.equal(cmd[2], 1);
    const matches = cmd[4] === "absent" ? raw === null : raw === cmd[5];
    if (matches) raw = cmd[6];
    return Response.json({ result: matches ? 1 : 0 });
  };
  return { store: createArcV3IndexStore({ binding, config, fetchImpl, ...options }), calls,
    setRaw: value => { raw = value; }, getRaw: () => raw,
    second: () => createArcV3IndexStore({ binding, config, fetchImpl, ...options }) };
}

test("unconfigured store performs no network or persistence and exposes no activation method", async () => {
  let reads = 0; const store = createArcV3IndexStore({ binding, fetchImpl: async () => { reads++; throw Error("unexpected"); } });
  assert.equal(store.configured, false); assert.deepEqual(await store.read(), { status: "not-configured" });
  assert.deepEqual(await store.compareAndSet({ expected: null, next: snapshot() }), { status: "not-configured" });
  assert.equal(reads, 0); assert.deepEqual(Object.keys(store).sort(), ["configured", "key", "read", "compareAndSet"].sort());
});
test("exact namespace binds chain, launcher, deployment block/hash and release fingerprint", () => {
  assert.equal(arcV3IndexKey(binding), `arc:v3:index:v1:5042:${address(100)}:10:${hash(10)}:${hash(100)}`);
  for (const change of [{ launcher: address(101) }, { deploymentBlock: "11" }, { deploymentBlockHash: hash(11) }, { releaseFingerprint: hash(101) }]) {
    assert.notEqual(arcV3IndexKey({ ...binding, ...change }), arcV3IndexKey(binding));
  }
});
test("mocked atomic persistence stores checkpoint and records in the same no-TTL CAS", async () => {
  const f = fixture(); assert.deepEqual(await f.store.read(), { status: "absent" });
  const result = await f.store.compareAndSet({ expected: null, next: snapshot() });
  assert.equal(result.status, "stored"); assert.equal(JSON.parse(f.getRaw()).checkpoint.blockHash, hash(12));
  assert.equal(JSON.parse(f.getRaw()).records.length, 1);
  assert.deepEqual(await f.second().read(), { status: "found", snapshot: clean(snapshot()) });
  const write = f.calls.find(c => c.cmd[0] === "EVAL");
  assert.equal(write.cmd.length, 7); assert.match(write.cmd[1], /redis.call\('SET', KEYS\[1\], ARGV\[3\]\)/);
  assert.equal(write.cmd[3], f.store.key); assert.equal(write.init.redirect, "error"); assert.equal(write.init.credentials, "omit"); assert.equal(write.init.cache, "no-store");
  assert.equal(write.init.headers.Authorization, `Bearer ${config.token}`);
  assert.ok(!f.calls.some(c => ["SET", "DEL", "EXPIRE"].includes(c.cmd[0])));
});
test("concurrent independent writers cannot overwrite the winner", async () => {
  const f = fixture(); const a = snapshot(); const b = snapshot({ records: [], checkpoint: { blockNumber: "13", blockHash: hash(13), timestamp: "1001" } });
  const results = await Promise.all([f.store.compareAndSet({ expected: null, next: a }), f.second().compareAndSet({ expected: null, next: b })]);
  assert.deepEqual(results.map(r => r.status).sort(), ["conflict", "stored"]);
  assert.deepEqual((await f.second().read()).snapshot, clean(a));
});
test("stale and repeated CAS return conflict without advancing revision", async () => {
  const f = fixture(); const a = snapshot(); await f.store.compareAndSet({ expected: null, next: a });
  const b = snapshot({ revision: "2", records: [record(), record(1)] });
  assert.equal((await f.store.compareAndSet({ expected: a, next: b })).status, "stored");
  assert.equal((await f.store.compareAndSet({ expected: a, next: b })).status, "conflict");
  assert.equal((await f.store.read()).snapshot.revision, "2");
});
test("snapshots are immutable detached copies with observed-only evidence", async () => {
  const original = snapshot(); const validated = clean(original); original.records[0].token = address(222);
  assert.equal(validated.records[0].token, record().token);
  for (const value of [validated, validated.binding, validated.checkpoint, validated.records, validated.records[0], validated.records[0].event]) assert.equal(Object.isFrozen(value), true);
  assert.throws(() => { validated.records[0].event.blockHash = hash(99); }, TypeError);
  assert.equal(validated.evidence, "observed-only-not-source-verified");
  assert.throws(() => clean(snapshot({ evidence: "reviewed" })), code("INVALID_INPUT"));
});
test("new revision must advance exactly one including an absent initial store", async () => {
  const f = fixture();
  for (const [expected, next] of [[null, snapshot({ revision: "2" })], [snapshot(), snapshot()], [snapshot(), snapshot({ revision: "3" })]]) {
    await assert.rejects(f.store.compareAndSet({ expected, next }), code("INVALID_INPUT"));
  }
  assert.equal(f.calls.length, 0);
});
test("wrong deployment or source binding cannot be loaded or written into a namespace", async () => {
  const f = fixture();
  for (const change of [{ chainId: 1 }, { launcher: address(101) }, { deploymentBlock: "11" }, { deploymentBlockHash: hash(1001) }, { releaseFingerprint: hash(1001) }]) {
    const bad = snapshot({ binding: { ...binding, ...change } });
    await assert.rejects(f.store.compareAndSet({ expected: null, next: bad }), code("INVALID_INPUT"));
    f.setRaw(JSON.stringify(bad)); await assert.rejects(f.store.read(), code("CORRUPT_STATE"));
  }
  assert.ok(f.calls.every(c => c.cmd[0] === "GET"));
});
test("corrupt stored state cannot look absent or trigger an overwrite", async () => {
  for (const raw of ["{", "null", "[]", "{}", "", " "+JSON.stringify(clean(snapshot())), JSON.stringify(snapshot({ schemaVersion: 2 })), JSON.stringify(snapshot({ revision: "01" }))]) {
    const f = fixture(); f.setRaw(raw); await assert.rejects(f.store.read(), code("CORRUPT_STATE"));
    assert.equal((await f.store.compareAndSet({ expected: null, next: snapshot() })).status, "conflict"); assert.equal(f.getRaw(), raw);
  }
});
test("duplicate JSON keys and noncanonical JSON property order fail closed", async () => {
  const good = JSON.stringify(clean(snapshot()));
  for (const raw of [good.replace('"revision":"1"', '"revision":"1","revision":"1"'), JSON.stringify({ ...snapshot(), schemaVersion: 1 }, null, 2)]) {
    const f = fixture(); f.setRaw(raw); await assert.rejects(f.store.read(), code("CORRUPT_STATE"));
  }
});
test("HTTP-200 error, ambiguous, missing or malformed envelopes are not cache misses", async () => {
  for (const body of [{ error: "provider-secret" }, { result: null, error: null }, {}, [], null, { result: null, unknown: true }]) {
    const f = fixture(() => Response.json(body)); await assert.rejects(f.store.read(), code("STORE_UNAVAILABLE")); assert.equal(f.calls.length, 1);
  }
});
test("invalid GET result types are corrupt, not absent", async () => {
  for (const result of [false, 0, {}, [], 1]) await assert.rejects(fixture(() => Response.json({ result })).store.read(), code("CORRUPT_STATE"));
});
test("CAS exact integer zero means conflict; every other unexpected result is an error", async () => {
  for (const result of [null, false, true, "0", "1", 2, {}, []]) {
    const f = fixture(() => Response.json({ result })); await assert.rejects(f.store.compareAndSet({ expected: null, next: snapshot() }), code("STORE_UNAVAILABLE")); assert.equal(f.calls.length, 1);
  }
  assert.deepEqual(await fixture(() => Response.json({ result: 0 })).store.compareAndSet({ expected: null, next: snapshot() }), { status: "conflict" });
});
test("EVAL refusal never degrades to SET or retries ambiguously", async () => {
  for (const response of [() => new Response("provider-secret", { status: 403 }), () => Response.json({ error: "EVAL disabled" }), () => new Response("provider-secret", { status: 503 })]) {
    const f = fixture(response); await assert.rejects(f.store.compareAndSet({ expected: null, next: snapshot() }), code("STORE_UNAVAILABLE"));
    assert.deepEqual(f.calls.map(c => c.cmd[0]), ["EVAL"]);
  }
});
test("network failures do not expose provider credentials and are not retried", async () => {
  const f = fixture(() => { throw Error(`${config.url}/${config.token}`); });
  await assert.rejects(f.store.read(), error => error.code === "STORE_UNAVAILABLE" && !error.message.includes(config.token) && !error.message.includes(config.url)); assert.equal(f.calls.length, 1);
});
test("deadline bounds a fetch that ignores cancellation", async () => {
  const f = fixture(() => new Promise(() => {}), { timeoutMs: 10 });
  await assert.rejects(f.store.read(), code("STORE_UNAVAILABLE")); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].init.signal.aborted, true);
});
test("deadline also bounds body reads and marks an uncertain write for reconciliation", async () => {
  let cancelled = false;
  const f = fixture(() => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"result":')); }, cancel() { cancelled = true; } }), { headers: { "content-type": "application/json" } }), { timeoutMs: 10 });
  await assert.rejects(f.store.compareAndSet({ expected: null, next: snapshot() }), error => error.code === "STORE_UNAVAILABLE" && /reconcile/.test(error.message)); assert.equal(cancelled, true); assert.equal(f.calls.length, 1);
});
test("response size, media type, malformed JSON and UTF8 are bounded", async () => {
  const responses = [
    () => new Response("{}", { headers: { "content-type": "application/json", "content-length": "1048577" } }),
    () => new Response("x".repeat(1048577), { headers: { "content-type": "application/json" } }),
    () => new Response("{}", { headers: { "content-type": "text/html" } }),
    () => new Response("{", { headers: { "content-type": "application/json" } }),
    () => new Response(new Uint8Array([255]), { headers: { "content-type": "application/json" } }),
  ];
  for (const respond of responses) await assert.rejects(fixture(respond).store.read(), code("STORE_UNAVAILABLE"));
});
test("stored state size is bounded independently from response size", async () => {
  const f = fixture(() => Response.json({ result: " ".repeat(ARC_V3_INDEX_MAX_STATE_BYTES + 1) }));
  await assert.rejects(f.store.read(), code("CORRUPT_STATE"));
});
test("unsafe or incomplete server config cannot silently fall back", () => {
  for (const c of [{ url: "https://redis.example.test" }, { ...config, token: "" }, { ...config, token: "a\nb" }, { ...config, url: "http://redis.example.test" },
    { ...config, url: "https://user:pass@redis.example.test" }, { ...config, url: "https://redis.example.test/?token=secret" }, { ...config, url: "https://redis.example.test/#hash" }, { ...config, extra: true }]) {
    assert.throws(() => createArcV3IndexStore({ binding, config: c }), code("INVALID_INPUT"));
  }
  for (const timeoutMs of [0, -1, 1.5, 10001, Infinity]) assert.throws(() => createArcV3IndexStore({ binding, timeoutMs }), code("INVALID_INPUT"));
});
test("binding accepts only exact mainnet and canonical nonzero identities", () => {
  for (const change of [{ schemaVersion: 2 }, { chainId: 5042002 }, { chainId: "5042" }, { launcher: address(0) }, { launcher: "0x3600000000000000000000000000000000000000" },
    { deploymentBlock: "01" }, { deploymentBlock: "0xa" }, { deploymentBlock: 10 }, { deploymentBlock: String(1n << 64n) }, { deploymentBlockHash: hash(0) }, { extra: true }]) assert.throws(() => validateArcV3IndexBinding({ ...binding, ...change }), code("INVALID_INPUT"));
});
test("state has bounded contiguous registry entries and unique token/pool identities", () => {
  assert.equal(clean(snapshot({ records: Array.from({ length: ARC_V3_INDEX_MAX_RECORDS }, (_, i) => record(i)) })).records.length, ARC_V3_INDEX_MAX_RECORDS);
  for (const records of [[{ ...record(), registryIndex: "1" }], [record(), { ...record(1), token: record().token }], [record(), { ...record(1), pool: record().token }], [{ ...record(), token: binding.launcher }],
    [{ ...record(), pool: record().token }], Array.from({ length: ARC_V3_INDEX_MAX_RECORDS + 1 }, (_, i) => record(i)), new Array(2)]) assert.throws(() => clean(snapshot({ records })), code("INVALID_INPUT"));
});
test("event order and block/hash boundaries are strictly checked", () => {
  for (const event of [{ ...record().event, blockNumber: "9" }, { ...record().event, blockNumber: "13" }, { ...record().event, blockNumber: "12" }, { ...record().event, blockNumber: "10" },
    { ...record().event, transactionIndex: "-1" }, { ...record().event, logIndex: String(1n << 32n) }, { ...record().event, transactionHash: hash(0) }]) assert.throws(() => clean(snapshot({ records: [{ ...record(), event }] })), code("INVALID_INPUT"));
  for (const event of [{ ...record(1).event, blockHash: hash(99) }, { ...record(1).event, logIndex: "1" }, { ...record(1).event, transactionIndex: "0" }]) assert.throws(() => clean(snapshot({ records: [record(), { ...record(1), event }] })), code("INVALID_INPUT"));
});
test("transaction and block identities cannot appear at conflicting positions", () => {
  for (const event of [{ ...record(1).event, transactionHash: record().event.transactionHash }, { ...record(1).event, blockNumber: "12", blockHash: record().event.blockHash }]) {
    assert.throws(() => clean(snapshot({ checkpoint: { blockNumber: "13", blockHash: hash(13), timestamp: "1001" }, records: [record(), { ...record(1), event }] })), code("INVALID_INPUT"));
  }
  const sameTransaction = { ...record(1), event: { ...record().event, logIndex: "2" } };
  assert.equal(clean(snapshot({ records: [record(), sameTransaction] })).records.length, 2);
});
test("a separately verified rollback can be atomically represented without a finality claim", async () => {
  const f = fixture(); const before = snapshot(); await f.store.compareAndSet({ expected: null, next: before });
  const rollback = snapshot({ revision: "2", checkpoint: { blockNumber: "10", blockHash: hash(10), timestamp: "900" }, records: [] });
  assert.equal((await f.store.compareAndSet({ expected: before, next: rollback })).status, "stored"); assert.deepEqual((await f.store.read()).snapshot.records, []);
  assert.throws(() => clean(snapshot({ checkpoint: { blockNumber: "10", blockHash: hash(99), timestamp: "900" }, records: [] })), code("INVALID_INPUT"));
});
test("unknown fields, accessors and prototype payloads cannot grant reviewed status", () => {
  const accessor = snapshot(); Object.defineProperty(accessor, "revision", { get() { throw Error("must not invoke"); }, enumerable: true });
  for (const value of [snapshot({ approved: true }), snapshot({ schemaVersion: 2 }), Object.assign(Object.create({}), snapshot()), accessor,
    snapshot({ records: [{ ...record(), approved: true }] }), snapshot({ binding: { ...binding, sourceApproved: true } })]) assert.throws(() => clean(value), code("INVALID_INPUT"));
});
test("array accessors are rejected without executing them", () => {
  const records = [record()]; let called = 0;
  Object.defineProperty(records, "0", { enumerable: true, get() { called++; return record(); } });
  assert.throws(() => clean(snapshot({ records })), code("INVALID_INPUT")); assert.equal(called, 0);
});
