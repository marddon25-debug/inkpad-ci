import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePlatformAuthority, hasPlatformAuthority } from "../lib/platformAuthority.ts";
import { serverRpcPolicy } from "../lib/rpcPolicy.ts";
import { readSnapshotBalance } from "../lib/snapshotBalance.ts";
import { multisigFindings, coreAuthorityFindings } from "../lib/deploymentAuthority.ts";
import { assertRpcChainIdentity, withVerifiedRpcChain } from "../lib/rpcIdentity.ts";
import { authorizePreflightAttestation, resolvePreflightOwner, knownTestnetSignerFindings, attestationMatchesOwner } from "../lib/preflightAuthority.ts";

const ZERO = "0x0000000000000000000000000000000000000000";
const OWNER = "0x276BFF753c71Af2eF8649e568c521a08a8EF6005";
const SECOND = "0xa6274c9b22C127143B201294EDdc51C344444444";

test("multisig checks reject one-key control, duplicates and impossible thresholds", () => {
  assert.deepEqual(multisigFindings([OWNER, SECOND], 2n), []);
  for (const [owners, threshold] of [[[OWNER], 1n], [[OWNER, SECOND], 1n], [[OWNER, SECOND], 3n], [[OWNER, OWNER], 2n], [[OWNER, ZERO], 2n]]) {
    assert.ok(multisigFindings(owners, threshold).length > 0);
  }
});

test("configured owner is not proof of actual core handover or immutable treasury", () => {
  const input = { expectedOwner: OWNER, expectedTreasury: OWNER, admin: OWNER, lockerOwner: OWNER, feeRecipient: OWNER, lockerFeeRecipient: OWNER };
  assert.deepEqual(coreAuthorityFindings(input), []);
  assert.equal(coreAuthorityFindings({ ...input, admin: SECOND, lockerOwner: SECOND }).length, 2);
  assert.equal(coreAuthorityFindings({ ...input, feeRecipient: SECOND, lockerFeeRecipient: SECOND }).length, 2);
});

test("missing/malformed owner never appoints the legacy testnet key", () => {
  for (const raw of [undefined, "", " ", "not-an-address", ZERO]) {
    assert.equal(resolvePlatformAuthority(raw), ZERO);
    assert.equal(hasPlatformAuthority(resolvePlatformAuthority(raw)), false);
  }
  assert.equal(resolvePlatformAuthority(` ${OWNER} `), OWNER);
  assert.equal(hasPlatformAuthority(OWNER), true);
});

test("private RPC settings are chain-specific with explicit fallback", () => {
  const env = { SERVER_RPC_BSC_MAINNET: "https://primary.example/key", ARCHIVE_RPC_BSC_MAINNET: "https://archive.example/key" };
  assert.deepEqual(serverRpcPolicy("bsc-mainnet", "https://public.example", env), { primary: env.SERVER_RPC_BSC_MAINNET, archive: env.ARCHIVE_RPC_BSC_MAINNET });
  assert.deepEqual(serverRpcPolicy("base-mainnet", "https://base.example", env), { primary: "https://base.example", archive: "https://base.example" });
  assert.deepEqual(serverRpcPolicy("bsc-mainnet", "https://public.example", { SERVER_RPC_BSC_MAINNET: env.SERVER_RPC_BSC_MAINNET }), { primary: env.SERVER_RPC_BSC_MAINNET, archive: env.SERVER_RPC_BSC_MAINNET });
});

test("malformed private RPC fails without exposing credentials", () => {
  assert.throws(() => serverRpcPolicy("bsc-mainnet", "https://public.example", { SERVER_RPC_BSC_MAINNET: "file:///private-provider-secret" }), (error) => {
    assert.equal(error.message, "SERVER_RPC_BSC_MAINNET must be an HTTP(S) RPC URL");
    assert.ok(!error.message.includes("private-provider-secret"));
    return true;
  });
});

test("successful snapshot uses the historical balance only", async () => {
  let liveReads = 0;
  const value = await readSnapshotBalance({ mainnet: true, historical: async () => 17n, live: async () => { liveReads++; return 99n; } });
  assert.deepEqual(value, { balance: 17n, historical: true });
  assert.equal(liveReads, 0);
});

test("mainnet never falls back on archive rejection or transient failure", async () => {
  for (const message of ["missing trie node", "archive required", "rate limited", "request failed"]) {
    let liveReads = 0;
    await assert.rejects(readSnapshotBalance({ mainnet: true, historical: async () => { throw Error(message); }, live: async () => { liveReads++; return 100n; } }), { status: 503 });
    assert.equal(liveReads, 0);
  }
});

test("testnet archive fallback stays explicitly nonhistorical", async () => {
  assert.deepEqual(await readSnapshotBalance({ mainnet: false, historical: async () => { throw Error("missing trie node"); }, live: async () => 3n }), { balance: 3n, historical: false });
});

test("testnet transient failure does not silently weaken voting", async () => {
  let liveReads = 0;
  await assert.rejects(readSnapshotBalance({ mainnet: false, historical: async () => { throw Error("rate limited"); }, live: async () => { liveReads++; return 3n; } }), { status: 503 });
  assert.equal(liveReads, 0);
});

test("RPC identity comes from eth_chainId, not configured client metadata", async () => {
  let operations = 0;
  const wrongEndpoint = { chain: { id: 56 }, getChainId: async () => 1 };
  await assert.rejects(withVerifiedRpcChain(wrongEndpoint, 56, async () => { operations++; return true; }), { status: 503, code: "RPC_CHAIN_ID_MISMATCH" });
  assert.equal(operations, 0, "no read, verification or authority probe may run on a mismatched network");
  assert.equal(await withVerifiedRpcChain({ getChainId: async () => 56 }, 56, async () => { operations++; return "verified"; }), "verified");
  assert.equal(operations, 1);
});

test("unreachable RPC identity fails before verification without exposing the provider URL", async () => {
  let verifications = 0;
  await assert.rejects(withVerifiedRpcChain({ getChainId: async () => { throw Error("https://provider.example/private-token"); } }, 56, async () => { verifications++; return true; }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "RPC_CHAIN_ID_UNAVAILABLE");
    assert.ok(!error.message.includes("private-token"));
    return true;
  });
  assert.equal(verifications, 0);
});

test("wrong archive network cannot trigger even the testnet live fallback", async () => {
  for (const mainnet of [true, false]) {
    let historicalReads = 0;
    let liveReads = 0;
    await assert.rejects(withVerifiedRpcChain({ getChainId: async () => 1 }, 56, () => readSnapshotBalance({
      mainnet,
      historical: async () => { historicalReads++; throw Error("missing trie node"); },
      live: async () => { liveReads++; return 99n; },
    })), { code: "RPC_CHAIN_ID_MISMATCH" });
    assert.equal(historicalReads, 0);
    assert.equal(liveReads, 0);
  }
});

test("testnet live fallback independently verifies the primary endpoint", async () => {
  let liveReads = 0;
  await assert.rejects(withVerifiedRpcChain({ getChainId: async () => 97 }, 97, () => readSnapshotBalance({
    mainnet: false,
    historical: async () => { throw Error("missing trie node"); },
    live: () => withVerifiedRpcChain({ getChainId: async () => 56 }, 97, async () => { liveReads++; return 99n; }),
  })), { code: "RPC_CHAIN_ID_MISMATCH" });
  assert.equal(liveReads, 0);
});

test("malformed chain identities fail closed", async () => {
  for (const actual of [0, -1, NaN, Infinity, "56", 56.5]) {
    await assert.rejects(assertRpcChainIdentity({ getChainId: async () => actual }, 56), { code: "RPC_CHAIN_ID_MISMATCH" });
  }
});

test("preflight checks and writes resolve the same explicit per-chain authority", () => {
  const env = { PLATFORM_OWNER: OWNER, PLATFORM_OWNER_BSC_MAINNET: SECOND };
  assert.equal(resolvePreflightOwner("bsc-mainnet", env)?.toLowerCase(), SECOND.toLowerCase());
  assert.equal(resolvePreflightOwner("base-mainnet", env), OWNER);
  for (const invalid of ["not-an-address", ZERO]) {
    assert.equal(resolvePreflightOwner("bsc-mainnet", { ...env, PLATFORM_OWNER_BSC_MAINNET: invalid }), null);
  }
  assert.equal(resolvePreflightOwner("bsc-mainnet", {}), null);
});

test("known frontend-excluded deployment target verifies only its own authority and endpoint", async () => {
  const target = { key: "base-mainnet", chainId: 8453, rpc: "https://target.example" };
  const env = { PLATFORM_OWNER: OWNER, PLATFORM_OWNER_BASE_MAINNET: SECOND };
  const order = [];
  const authority = await authorizePreflightAttestation({
    chainKey: target.key, target, unactivated: false, env, signatureShaped: true,
    verify: (resolved, owner) => {
      assert.equal(resolved, target, "the explicit catalog target is not replaced by a frontend default");
      assert.equal(owner.toLowerCase(), SECOND.toLowerCase());
      return withVerifiedRpcChain({ getChainId: async () => { order.push("identity"); return target.chainId; } }, resolved.chainId, async () => { order.push("signature"); return true; });
    },
  });
  assert.equal(authority.toLowerCase(), SECOND.toLowerCase());
  assert.deepEqual(order, ["identity", "signature"]);
});

test("unknown, mismatched and unactivated attestation targets have no verification side effect", async () => {
  const target = { key: "bsc-mainnet", chainId: 56 };
  for (const config of [
    { chainKey: "unknown", target: undefined, unactivated: false },
    { chainKey: "unknown", target, unactivated: false },
    { chainKey: target.key, target, unactivated: true },
  ]) {
    let calls = 0;
    await assert.rejects(authorizePreflightAttestation({ ...config, env: { PLATFORM_OWNER: OWNER }, signatureShaped: true, verify: async () => { calls++; return true; } }), { status: 400 });
    assert.equal(calls, 0);
  }
});

test("attestation refuses missing owners, malformed signatures and the old global owner", async () => {
  const target = { key: "bsc-mainnet", chainId: 56 };
  for (const config of [{ env: {}, signatureShaped: true }, { env: { PLATFORM_OWNER: OWNER }, signatureShaped: false }]) {
    let calls = 0;
    await assert.rejects(authorizePreflightAttestation({ chainKey: target.key, target, unactivated: false, ...config, verify: async () => { calls++; return true; } }), { status: 403 });
    assert.equal(calls, 0);
  }
  await assert.rejects(authorizePreflightAttestation({
    chainKey: target.key, target, unactivated: false,
    env: { PLATFORM_OWNER: OWNER, PLATFORM_OWNER_BSC_MAINNET: SECOND }, signatureShaped: true,
    verify: async (_target, owner) => owner.toLowerCase() === OWNER.toLowerCase(),
  }), { status: 403 });
});

test("wrong target RPC prevents attestation signature verification", async () => {
  const target = { key: "bsc-mainnet", chainId: 56 };
  let verifications = 0;
  await assert.rejects(authorizePreflightAttestation({
    chainKey: target.key, target, unactivated: false, env: { PLATFORM_OWNER: OWNER }, signatureShaped: true,
    verify: (resolved) => withVerifiedRpcChain({ getChainId: async () => 1 }, resolved.chainId, async () => { verifications++; return true; }),
  }), { code: "RPC_CHAIN_ID_MISMATCH" });
  assert.equal(verifications, 0);
});

test("mainnet signer policy rejects known testnet keys inside an otherwise valid Safe", () => {
  const testnetOwner = "0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72";
  const blocked = new Set([testnetOwner.toLowerCase()]);
  assert.deepEqual(multisigFindings([OWNER, testnetOwner], 2n), []);
  assert.equal(knownTestnetSignerFindings([OWNER, testnetOwner], blocked).length, 1);
  assert.equal(knownTestnetSignerFindings([testnetOwner.toUpperCase()], blocked).length, 1);
  assert.deepEqual(knownTestnetSignerFindings([OWNER, SECOND], blocked), []);
});

test("read-side attestations require the current authority without mutating prior records or sequence", () => {
  const record = Object.freeze({ by: OWNER, value: true, seq: 7, at: 1234 });
  const current = resolvePreflightOwner("bsc-mainnet", { PLATFORM_OWNER: OWNER });
  const rotated = resolvePreflightOwner("bsc-mainnet", { PLATFORM_OWNER: OWNER, PLATFORM_OWNER_BSC_MAINNET: SECOND });
  assert.equal(attestationMatchesOwner(record.by, current), true);
  assert.equal(attestationMatchesOwner(record.by.toLowerCase(), current), true);
  assert.equal(attestationMatchesOwner(record.by, rotated), false);
  assert.equal(attestationMatchesOwner(record.by, null), false);
  assert.equal(attestationMatchesOwner("malformed-owner", current), false);
  assert.deepEqual(record, { by: OWNER, value: true, seq: 7, at: 1234 });
  assert.equal(record.seq + 1, 8, "re-attestation uses the existing next sequence, not a reset");
});
