#!/usr/bin/env node
// NEAR chain gating (lib/chains.ts) and the dev-only test wallet (lib/near/testWallet.ts).
// Nothing NEAR is offered for a chain that is not deployed; mainnet is not deployed; the test
// wallet exists only for a non-production build, flag "1", a loopback host, a testnet account
// and an ed25519 key, and never for mainnet.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const chains = await import("../lib/chains.ts");
const tw = await import("../lib/near/testWallet.ts");
const rpc = await import("../lib/near/rpc.ts");

test("nearLive needs deployed:true AND a valid factory account", () => {
  const base = chains.nearChain("near-testnet");
  assert.ok(base);
  assert.equal(chains.nearLive({ ...base, deployed: false }), false);
  assert.equal(chains.nearLive({ ...base, deployed: true, factory: "" }), false);
  assert.equal(chains.nearLive({ ...base, deployed: true, factory: "Bad.Testnet" }), false);
  assert.equal(chains.nearLive({ ...base, deployed: true, factory: "pad-near-r2.testnet" }), true);
  assert.equal(chains.nearLive(undefined), false);
});

test("the configured chains: every live one has a factory; mainnet is not live", () => {
  for (const c of chains.NEAR_LIVE) assert.ok(chains.isNearAccountId(c.factory), c.key);
  const main = chains.nearChain("near-mainnet");
  assert.equal(main.deployed, false);
  assert.equal(chains.NEAR_LIVE.some((c) => c.mainnet), false);
  // a chain marked not deployed contributes nothing, whatever else it says
  const off = chains.NEAR_CHAINS.filter((c) => !c.deployed);
  assert.ok(off.every((c) => !chains.NEAR_LIVE.includes(c)));
  // NEAR stays out of the EVM/Move CHAINS table
  assert.equal(chains.CHAINS.some((c) => String(c.key).startsWith("near")), false);
  assert.equal(chains.nearChain("solana-devnet"), undefined);
});

test("market accounts: direct sub-accounts of the current or a legacy factory only", () => {
  const c = { ...chains.nearChain("near-testnet"), factory: "f.testnet", legacyFactories: ["old.testnet"] };
  assert.equal(chains.isNearMarketAccount(c, "pepe.f.testnet"), true);
  assert.equal(chains.isNearMarketAccount(c, "pepe-3.f.testnet"), true);
  assert.equal(chains.isNearMarketAccount(c, "arcn.old.testnet"), true);
  assert.equal(chains.isNearMarketAccount(c, "a.b.f.testnet"), false);
  assert.equal(chains.isNearMarketAccount(c, "f.testnet"), false);
  assert.equal(chains.isNearMarketAccount(c, "pepe.evilf.testnet"), false);
  assert.equal(chains.isNearMarketAccount(c, "PEPE.f.testnet"), false);
  assert.equal(chains.nearExplorerUrl(c, "tx", "AbC"), "https://testnet.nearblocks.io/txns/AbC");
});

const KEY = "ed25519:" + "3".repeat(88);
const DEV = { nodeEnv: "development", flag: "1", account: "throwaway-1.testnet", key: KEY };

test("test wallet: allowed only on loopback with flag 1, a testnet account and an ed25519 key", () => {
  for (const h of ["localhost", "127.0.0.1", "[::1]", "LOCALHOST"]) assert.equal(tw.testWalletAllowed(DEV, h), true, h);
  for (const h of ["0xvault.dev", "localhost.evil.com", "127.0.0.1.nip.io", "192.168.1.10", "0.0.0.0", "", null, undefined]) {
    assert.equal(tw.testWalletAllowed(DEV, h), false, String(h));
  }
  assert.equal(tw.testWalletAllowed({ ...DEV, nodeEnv: "production" }, "localhost"), false);
  assert.equal(tw.testWalletAllowed({ ...DEV, flag: "true" }, "localhost"), false);
  assert.equal(tw.testWalletAllowed({ ...DEV, flag: undefined }, "localhost"), false);
  assert.equal(tw.testWalletAllowed({ ...DEV, account: "someone.near" }, "localhost"), false);
  assert.equal(tw.testWalletAllowed({ ...DEV, account: undefined }, "localhost"), false);
  assert.equal(tw.testWalletAllowed({ ...DEV, key: "secp256k1:abc" }, "localhost"), false);
  assert.equal(tw.testWalletAllowed({ ...DEV, key: undefined }, "localhost"), false);
});

test("test wallet: refused for mainnet, outside a browser, and on a non-localhost page", () => {
  const testnet = chains.nearChain("near-testnet");
  const mainnet = chains.nearChain("near-mainnet");
  const saved = { ...process.env };
  Object.assign(process.env, { NEXT_PUBLIC_NEAR_TEST_WALLET: "1", NEXT_PUBLIC_NEAR_TEST_WALLET_ACCOUNT: DEV.account, NEXT_PUBLIC_NEAR_TEST_WALLET_KEY: KEY });
  try {
    assert.equal(tw.nearTestWallet(testnet), null, "no window: no wallet");
    globalThis.window = { location: { hostname: "0xvault.dev" } };
    assert.equal(tw.nearTestWallet(testnet), null, "public host");
    globalThis.window = { location: { hostname: "localhost" } };
    assert.equal(tw.nearTestWallet(mainnet), null, "mainnet");
    const w = tw.nearTestWallet(testnet);
    assert.ok(w, "localhost + testnet + env");
    assert.equal(w.accountId, DEV.account);
    process.env.NODE_ENV = "production";
    assert.equal(tw.nearTestWallet(testnet), null, "production build");
  } finally {
    delete globalThis.window;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("bs58 and base64 helpers", () => {
  assert.deepEqual([...tw.bs58Decode("11")], [0, 0]);
  assert.deepEqual([...tw.bs58Decode("5Q")], [255]);
  assert.equal(tw.bs58Decode("GYFxguc3FQdo3Z5AfCkoE5UA6VidBJaW6vnzbhnmBVcN").length, 32);
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  assert.deepEqual([...rpc.base64ToBytes(rpc.bytesToBase64(bytes))], [...bytes]);
  assert.equal(rpc.jsonToBase64({}), "e30=");
  assert.deepEqual(rpc.decodeResultBytes([123, 34, 97, 34, 58, 49, 125]), { a: 1 });
  assert.equal(rpc.availableBalance({ amount: "100000000000000000000000", locked: "0", storage_usage: 1000, code_hash: "" }), 90000000000000000000000n);
});

test("nearRpc: falls through transport failures, stops at contract errors", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url) => {
      seen.push(new URL(url).host);
      if (seen.length === 1) return new Response("bad gateway", { status: 502 });
      return new Response(JSON.stringify({ result: { result: [34, 55, 34] } }));
    };
    assert.equal(await rpc.nearView(["https://a.example", "https://b.example"], "x.testnet", "m"), "7");
    assert.deepEqual(seen, ["a.example", "b.example"]);
    seen.length = 0;
    globalThis.fetch = async (url) => {
      seen.push(new URL(url).host);
      return new Response(JSON.stringify({ result: { error: "wasm execution failed with error: GuestPanic", logs: [] } }));
    };
    await assert.rejects(rpc.nearView(["https://a.example", "https://b.example"], "x.testnet", "m"), (e) => e.kind === "contract");
    assert.deepEqual(seen, ["a.example"]);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { cause: { name: "UNKNOWN_ACCOUNT" }, message: "Server error" } }));
    await assert.rejects(rpc.nearView(["https://a.example"], "nope.testnet", "m"), (e) => e.kind === "contract");
    globalThis.fetch = async () => { throw new Error("offline"); };
    await assert.rejects(rpc.nearView(["https://a.example", "https://b.example"], "x.testnet", "m"), (e) => e.kind === "rpc");
  } finally {
    globalThis.fetch = realFetch;
  }
});
