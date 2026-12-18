// Supply kept aside on Arc: the passkey-gated permit route (lib/server/allocationPermit.ts) and
// the shared allocation rules (lib/arcAllocations.ts). Offline; throwaway key and passkey only.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { scryptSync } from "node:crypto";
// apiError.ts (callerIp) imports next/server: resolve it the way starknet-server-hardening.test.mjs does.
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/server/allocationPermit.ts");
const A = await import("../lib/arcAllocations.ts");
const { hashTypedData, recoverTypedDataAddress } = await import("viem");
const { privateKeyToAccount } = await import("viem/accounts");

const KEY = "0x" + "11".repeat(32); // throwaway
const SALT = "test-salt";
const PASSKEY = "correct horse";
const env = { SUPPLY_ASIDE_PASSKEY_SALT: SALT, SUPPLY_ASIDE_PASSKEY_SCRYPT: scryptSync(PASSKEY, SALT, 32).toString("hex"), ALLOC_SIGNER_KEY: KEY };
const LAUNCHER = "0x000000000000000000000000000000000000a11c";
const NOW = 1_790_000_000_000;
const nowSec = NOW / 1000;
const creator = "0xa6274c9b22c127143b201294eddc51c344444444";
const allocations = [
  { recipient: "0x0000000000000000000000000000000000001111", bps: 500, lock: 0, cliff: "0", duration: "0" },
  { recipient: "0x0000000000000000000000000000000000002222", bps: 700, lock: 1, cliff: String(nowSec + 86400 * 180), duration: "0" },
  { recipient: "0x0000000000000000000000000000000000003333", bps: 800, lock: 2, cliff: String(nowSec + 86400 * 30), duration: String(86400 * 365) },
];
const good = () => ({ passkey: PASSKEY, chainId: 5042, creator, allocations, name: "Kept Aside", symbol: "KEPT", tokenSalt: "0x" + "5a".repeat(32), deadline: String(nowSec + 600) });
let ipN = 0;
const ctx = (over = {}) => ({ ip: `ip${++ipN}`, env, launcher: LAUNCHER, nowMs: NOW, ...over });

test("viem typed-data hash equals the digest the forge test pins (ArcV4Launcher.t.sol)", () => {
  const d = hashTypedData({
    domain: A.arcAllocDomain("0x000000000000000000000000000000000000a11c"), types: A.ARC_ALLOC_PERMIT_TYPES, primaryType: "AllocationPermit",
    message: { creator: "0x0000000000000000000000000000000000c0ffee", allocations: [
      { recipient: "0x0000000000000000000000000000000000001111", bps: 500, lock: 0, cliff: 0n, duration: 0n },
      { recipient: "0x0000000000000000000000000000000000002222", bps: 750, lock: 2, cliff: 1800000000n, duration: 31536000n },
    ], salt: "0x" + "5a17".padStart(64, "0"), name: "Kept Aside", symbol: "KEPT", nonce: 42n, deadline: 1790000600n },
  });
  assert.equal(d, "0x091bb9077dfa24ab4496918d0e748c07fef8a4eb28202dc17ef23f88b832e687");
});

test("missing secrets or launcher: 503 not configured", async () => {
  for (const over of [{ env: {} }, { env: { ...env, ALLOC_SIGNER_KEY: "" } }, { env: { ...env, SUPPLY_ASIDE_PASSKEY_SCRYPT: "zz" } }, { launcher: null }]) {
    const r = await P.handleAllocationPermit(good(), ctx(over));
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: "not configured" });
  }
});

test("right passkey signs a permit the launcher's signer recovers, bound to every field", async () => {
  const r = await P.handleAllocationPermit(good(), ctx());
  assert.equal(r.status, 200);
  const signer = privateKeyToAccount(KEY).address;
  assert.equal(r.body.signer, signer);
  const message = { creator, allocations: allocations.map((a) => ({ ...a, cliff: BigInt(a.cliff), duration: BigInt(a.duration) })), salt: good().tokenSalt, name: "Kept Aside", symbol: "KEPT", nonce: BigInt(r.body.nonce), deadline: BigInt(r.body.deadline) };
  const rec = await recoverTypedDataAddress({ domain: A.arcAllocDomain(LAUNCHER), types: A.ARC_ALLOC_PERMIT_TYPES, primaryType: "AllocationPermit", message, signature: r.body.signature });
  assert.equal(rec, signer);
  const changed = { ...message, allocations: message.allocations.map((a, i) => (i === 0 ? { ...a, bps: 501 } : a)) };
  assert.notEqual(await recoverTypedDataAddress({ domain: A.arcAllocDomain(LAUNCHER), types: A.ARC_ALLOC_PERMIT_TYPES, primaryType: "AllocationPermit", message: changed, signature: r.body.signature }), signer);
  const parsed = A.parsePermitJson(r.body);
  assert.equal(parsed.deadline, BigInt(nowSec + 600));
  const r2 = await P.handleAllocationPermit(good(), ctx());
  assert.notEqual(r2.body.nonce, r.body.nonce, "fresh nonce per permit");
});

test("every refusal reads the same: wrong passkey, bad chain, bad allocations, expired or far deadline", async () => {
  const cases = [
    { ...good(), passkey: "wrong" }, { ...good(), passkey: "" }, { ...good(), passkey: 42 },
    { ...good(), chainId: 1 }, { ...good(), creator: "0x12" }, { ...good(), allocations: [] },
    { ...good(), allocations: [{ ...allocations[0], bps: 3001 }] },
    { ...good(), allocations: [allocations[0], allocations[0]] },
    { ...good(), allocations: [{ ...allocations[1], cliff: String(nowSec - 1) }] },
    { ...good(), allocations: [{ ...allocations[0], recipient: LAUNCHER }] },
    { ...good(), deadline: String(nowSec - 1) }, { ...good(), deadline: String(nowSec + 3600) },
    { ...good(), symbol: "BAD SYMBOL" }, { ...good(), tokenSalt: "0x12" },
  ];
  for (const b of cases) {
    P.resetPermitRateLimit(); // one creator across all cases: isolate them from the limiter
    const r = await P.handleAllocationPermit(b, ctx());
    assert.equal(r.status, 403, JSON.stringify(b).slice(0, 80));
    assert.deepEqual(r.body, { error: "Permit refused." });
  }
});

test("check mode verifies the passkey only", async () => {
  assert.deepEqual((await P.handleAllocationPermit({ passkey: PASSKEY, check: true, creator }, ctx())).body, { ok: true });
  assert.equal((await P.handleAllocationPermit({ passkey: "nope", check: true, creator }, ctx())).status, 403);
});

test("5 per 15 minutes per IP and per creator, failures included", async () => {
  P.resetPermitRateLimit();
  const ip = { ...ctx(), ip: "same-ip" };
  for (let i = 0; i < 5; i++) assert.equal((await P.handleAllocationPermit({ passkey: "nope", check: true, creator }, ip)).status, 403);
  assert.equal((await P.handleAllocationPermit({ passkey: PASSKEY, check: true, creator }, ip)).status, 429);
  assert.equal((await P.handleAllocationPermit({ passkey: PASSKEY, check: true, creator }, { ...ip, nowMs: NOW + 15 * 60_000 + 1 })).status, 200);
  P.resetPermitRateLimit();
  // Audit C-2: junk naming a creator must NOT lock that creator out (it used to: 429 here).
  for (let i = 0; i < 5; i++) assert.equal((await P.handleAllocationPermit({ ...good(), passkey: "nope" }, ctx())).status, 403);
  assert.equal((await P.handleAllocationPermit(good(), ctx())).status, 200, "a stranger's junk cannot lock the creator out");
  // ...while signed permits per creator stay capped, across IPs.
  for (let i = 0; i < 4; i++) assert.equal((await P.handleAllocationPermit(good(), ctx())).status, 200);
  assert.equal((await P.handleAllocationPermit(good(), ctx())).status, 429, "per creator across IPs, after the passkey");
  P.resetPermitRateLimit();
});

test("audit C-1: a server-wide cap bounds scrypt work whatever IP each request claims", async () => {
  P.resetPermitRateLimit();
  for (let i = 0; i < P.PERMIT_MAX_GLOBAL; i++) assert.equal((await P.handleAllocationPermit({ passkey: "nope", check: true, creator }, ctx())).status, 403);
  assert.equal((await P.handleAllocationPermit({ passkey: PASSKEY, check: true, creator }, ctx())).status, 429, "fresh IP, but the server-wide window is full");
  assert.equal((await P.handleAllocationPermit({ passkey: PASSKEY, check: true, creator }, { ...ctx(), nowMs: NOW + 15 * 60_000 + 1 })).status, 200);
  P.resetPermitRateLimit();
});

test("audit C-1: on Fly the rate-limit IP is Fly-Client-IP (Fly overwrites it), never a client-sent X-Real-IP", async () => {
  const E = await import("../lib/server/apiError.ts");
  const ip = (h) => E.callerIp(new Request("http://x/", { headers: h }));
  const was = process.env.FLY_APP_NAME;
  try {
    process.env.FLY_APP_NAME = "starkpad-fun";
    assert.equal(ip({ "x-real-ip": "5.5.5.5", "fly-client-ip": "203.0.113.7" }), "203.0.113.7");
    assert.equal(ip({ "x-real-ip": "5.5.5.5", "x-forwarded-for": "203.0.113.7" }), "203.0.113.7", "x-real-ip is ignored on Fly");
    delete process.env.FLY_APP_NAME;
    assert.equal(ip({ "x-real-ip": "5.5.5.5", "fly-client-ip": "203.0.113.7" }), "5.5.5.5", "off Fly: unchanged");
  } finally {
    if (was === undefined) delete process.env.FLY_APP_NAME; else process.env.FLY_APP_NAME = was;
  }
});

test("audit C-4: permits are only ever issued for ArcV4Launcher (the domain the server signs under)", async () => {
  process.env.NEXT_PUBLIC_CHAINS = process.env.NEXT_PUBLIC_CHAINS || "arc-mainnet";
  const C = await import("../lib/chains.ts");
  const arc = C.requireChain("arc-mainnet");
  const v3Only = { ...arc, contracts: { ...arc.contracts, arcV4Launcher: "", arcV3Launcher: "0x00000000000000000000000000000000000000b3" } };
  assert.equal(C.arcAllocLauncherFor(v3Only), null);
  const v4 = { ...arc, contracts: { ...arc.contracts, arcV4Launcher: LAUNCHER } };
  assert.equal(C.arcAllocLauncherFor(v4), LAUNCHER);
  assert.equal(A.arcAllocDomain(LAUNCHER).name, "ArcV4Launcher");
});

test("allocation rules mirror the contract", () => {
  const now = 1_790_000_000n;
  const ok = [{ recipient: "0x0000000000000000000000000000000000001111", bps: 2000, lock: 0, cliff: 0n, duration: 0n }];
  assert.equal(A.arcAllocationError(ok, now, 2000), "");
  assert.match(A.arcAllocationError([{ ...ok[0], bps: 2001 }], now, 2000), /limit is 20%/);
  assert.match(A.arcAllocationError(Array.from({ length: 21 }, (_, i) => ({ ...ok[0], bps: 1, recipient: "0x" + (0x1000 + i).toString(16).padStart(40, "0") })), now, 3000), /At most 20/);
  assert.match(A.arcAllocationError([{ ...ok[0], lock: 1, cliff: now }], now, 3000), /future/);
  assert.match(A.arcAllocationError([{ ...ok[0], lock: 2, cliff: 0n, duration: 0n }], now, 3000), /1 day to 10 years/);
  const d = A.arcAllocationsFromDrafts([{ recipient: ok[0].recipient, pct: "2.5", lock: "linear", cliffDate: "", durationDays: "365" }]);
  assert.deepEqual(d[0], { recipient: ok[0].recipient, bps: 250, lock: 2, cliff: 0n, duration: 365n * 86400n });
  assert.throws(() => A.arcAllocationsFromDrafts([{ recipient: ok[0].recipient, pct: "2.555", lock: "none", cliffDate: "", durationDays: "" }]));
  assert.equal(A.describeArcLock(d[0], now), "Vests linearly over 365 days from launch");
});

test("only the owner wallet may keep supply aside", async () => {
  P.resetPermitRateLimit();
  const other = "0x00000000000000000000000000000000000beef1";
  assert.equal((await P.handleAllocationPermit({ ...good(), creator: other }, ctx())).status, 403);
  assert.equal((await P.handleAllocationPermit({ passkey: PASSKEY, check: true, creator: other }, ctx())).status, 403);
  assert.equal((await P.handleAllocationPermit({ passkey: PASSKEY, check: true }, ctx())).status, 403);
});
