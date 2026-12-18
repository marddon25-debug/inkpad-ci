// lib/stellar/rpc.ts (timeouts, retry, fallback URLs), the signed-envelope check in
// lib/stellar/wallet.ts, and chain gating in lib/chains.ts (mainnet off without its env).
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { StellarRpc, isTransientRpcMessage, rpcUrlsFor } = await import("../lib/stellar/rpc.ts");
const { verifySignedEnvelope } = await import("../lib/stellar/wallet.ts");
const { Account, Keypair, Networks, Operation, TransactionBuilder } = await import("@stellar/stellar-sdk");

const json = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("falls back across URLs on 503, 'no available server' and RPC latency errors", async () => {
  const seen = [];
  const answers = {
    "https://a": () => json("no available server\n", 503),
    "https://b": () => json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "rpc latency too high" } }),
    "https://c": () => json({ jsonrpc: "2.0", id: 1, result: { sequence: 42 } }),
  };
  const rpc = new StellarRpc(["https://a", "https://b", "https://c"], { fetchImpl: async (u) => { seen.push(u); return answers[u](); }, backoffMs: 1 });
  assert.deepEqual(await rpc.call("getLatestLedger"), { sequence: 42 });
  assert.deepEqual(seen, ["https://a", "https://b", "https://c"]);
  // the URL that answered is tried first next time
  seen.length = 0;
  await rpc.call("getLatestLedger");
  assert.deepEqual(seen, ["https://c"]);
});

test("a deterministic RPC error is not retried", async () => {
  let n = 0;
  const rpc = new StellarRpc(["https://a", "https://b"], { fetchImpl: async () => { n++; return json({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "startLedger must be between the oldest ledger: 5 and the latest ledger: 9" } }); } });
  await assert.rejects(rpc.call("getEvents", {}), /startLedger must be/);
  assert.equal(n, 1);
  assert.equal(isTransientRpcMessage("rpc latency too high", -32603), true);
  assert.equal(isTransientRpcMessage("invalid cursor", -32602), false);
});

test("each attempt has its own timeout", async () => {
  const rpc = new StellarRpc(["https://slow"], { timeoutMs: 50, attempts: 2, backoffMs: 1, fetchImpl: (u, init) => new Promise((_, rej) => {
    // AbortSignal.timeout's timer is unref'd: hold the loop open like a real socket would.
    const hold = setTimeout(() => {}, 5000);
    init.signal.addEventListener("abort", () => { clearTimeout(hold); rej(Object.assign(new Error("t"), { name: "TimeoutError" })); });
  }) });
  const t0 = Date.now();
  await assert.rejects(rpc.call("getHealth"), /timed out/);
  assert.ok(Date.now() - t0 < 2000);
});

test("rpcUrlsFor puts the configured URL first and keeps https only", () => {
  const urls = rpcUrlsFor({ rpcUrl: "https://mine.example", network: "testnet" });
  assert.equal(urls[0], "https://mine.example");
  assert.ok(urls.includes("https://soroban-rpc.testnet.stellar.gateway.fm"));
  assert.ok(urls.every((u) => u.startsWith("https://")));
});

function signed(passphraseForSigning) {
  const kp = Keypair.random();
  const build = (p) => new TransactionBuilder(new Account(kp.publicKey(), "7"), { fee: "100", networkPassphrase: p }).addOperation(Operation.bumpSequence({ bumpTo: "9" })).setTimebounds(0, 1900000000).build(); // fixed bounds: two builds a second apart must hash the same (gate flake 2026-12-13)
  const ours = build(Networks.TESTNET);
  const hash = Buffer.from(ours.hash()).toString("hex");
  const theirs = build(passphraseForSigning);
  theirs.sign(kp);
  return { kp, hash, xdr: theirs.toXDR() };
}

test("a signed envelope must be our transaction, signed by the account, for THIS network", () => {
  const ok = signed(Networks.TESTNET);
  assert.equal(verifySignedEnvelope(ok.xdr, { hash: ok.hash }, Networks.TESTNET, ok.kp.publicKey()), ok.xdr);
  const wrongNet = signed(Networks.PUBLIC);
  assert.throws(() => verifySignedEnvelope(wrongNet.xdr, { hash: wrongNet.hash }, Networks.TESTNET, wrongNet.kp.publicKey()), /not valid for this network/);
  assert.throws(() => verifySignedEnvelope(ok.xdr, { hash: ok.hash }, Networks.TESTNET, Keypair.random().publicKey()), /not valid/);
  assert.throws(() => verifySignedEnvelope(ok.xdr, { hash: "00".repeat(32) }, Networks.TESTNET, ok.kp.publicKey()), /changed the transaction/);
  assert.throws(() => verifySignedEnvelope("garbage", { hash: ok.hash }, Networks.TESTNET, ok.kp.publicKey()), /not a Stellar transaction/);
});

function liveKeys(env) {
  const code = `const { register } = await import("node:module"); register(${JSON.stringify(new URL("./ts-esm-hook.mjs", import.meta.url).href)}); const c = await import(${JSON.stringify(new URL("../lib/chains.ts", import.meta.url).href)}); console.log(JSON.stringify({ live: c.STELLAR_LIVE.map((x) => x.key), main: c.stellarLive(c.stellarChain("stellar-mainnet")) }));`;
  const out = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", code], { env: { ...process.env, NEXT_PUBLIC_STELLAR_MAINNET_PAD: "", ...env }, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1));
}

test("chain gating: mainnet is off without a valid pad id in its env", () => {
  assert.deepEqual(liveKeys({}), { live: ["stellar-testnet"], main: false });
  assert.deepEqual(liveKeys({ NEXT_PUBLIC_STELLAR_MAINNET_PAD: "not-a-contract" }), { live: ["stellar-testnet"], main: false });
  const pad = "CB7CZTYXC4REVUSEIS2CMBXYLJ6UUZEOUQLS4MLMCTSNCZ7TEK4IFZ6D";
  assert.deepEqual(liveKeys({ NEXT_PUBLIC_STELLAR_MAINNET_PAD: pad }), { live: ["stellar-testnet", "stellar-mainnet"], main: true });
});
