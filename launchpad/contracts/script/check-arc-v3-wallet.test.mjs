import assert from "node:assert/strict";
import { test } from "node:test";
import { ARC_PUBLIC_WALLET_RPC, checkArcV3Wallet, createArcWalletReadRpc, parseArcWalletArgs, runArcWalletPreflight } from "./check-arc-v3-wallet.mjs";

const ADDRESS = "0xa6274c9b22C127143B201294EDdc51C344444444";
const USDC = "0x3600000000000000000000000000000000000000";
const NOW = 1_789_490_000;
const HEAD = { number: "0x12345", timestamp: `0x${(NOW - 10).toString(16)}`, hash: `0x${"12".repeat(32)}` };
const RAW = 9_355_344_270_750_000_000n;
const calls = () => [
  ["eth_chainId", [], "0x13b2"], ["eth_getBlockByNumber", ["latest", false], HEAD],
  ["eth_getBalance", [ADDRESS, HEAD.number], `0x${RAW.toString(16)}`],
  ["eth_call", [{ to: USDC, data: `0x70a08231${ADDRESS.slice(2).toLowerCase().padStart(64, "0")}` }, HEAD.number], `0x${(RAW / 1_000_000_000_000n).toString(16).padStart(64, "0")}`],
  ["eth_getCode", [ADDRESS, HEAD.number], "0x"], ["eth_getTransactionCount", [ADDRESS, HEAD.number], "0x2"],
  ["eth_getBlockByNumber", [HEAD.number, false], HEAD], ["eth_chainId", [], "0x13b2"],
];
function fixture(sequence = calls()) {
  let index = 0;
  return { get count() { return index; }, async rpc(method, params) {
    const expected = sequence[index++]; assert.ok(expected, "unexpected read");
    assert.equal(method, expected[0]); assert.deepEqual(params, expected[1]);
    if (expected[2] instanceof Error) throw expected[2]; return expected[2];
  } };
}
function unverified(report) {
  assert.equal(report.walletStateVerified, false); assert.equal(report.chainId, null);
  assert.equal(report.wallet, null); assert.equal(report.block, null);
  assert.equal(report.walletControlVerified, false); assert.equal(report.releaseApproved, false);
  assert.equal(report.fundingSufficiencyVerified, false); assert.equal(report.transactionSent, false);
}
const reply = (request, result) => Response.json({ jsonrpc: "2.0", id: JSON.parse(request.body).id, result });

test("coherent pinned observation preserves exact 18/6 decimals without adding shared balances", async () => {
  const stub = fixture(); const report = await checkArcV3Wallet({ address: ADDRESS, rpc: stub.rpc, nowSeconds: () => NOW });
  assert.equal(stub.count, 8); assert.equal(report.walletStateVerified, true); assert.equal(report.chainId, 5042);
  assert.equal(report.wallet.nativeUsdcRaw, RAW.toString()); assert.equal(report.wallet.nativeUsdc, "9.355344270750000000");
  assert.equal(report.wallet.erc20Usdc, "9.355344"); assert.equal(report.wallet.nonce, "2");
  assert.equal(report.wallet.codeKind, "no-code"); assert.equal(report.wallet.hasPositiveNativeBalance, true);
  assert.equal(report.fundingSufficiencyVerified, false); assert.equal(report.walletControlVerified, false);
  assert.equal(report.ownerPolicyVerified, false); assert.equal(report.deploymentGasEstimated, false);
  assert.equal(report.releaseApproved, false); assert.equal(report.status, "observed-not-deployment-ready");
  assert.ok(Object.isFrozen(report) && Object.isFrozen(report.wallet) && Object.isFrozen(report.block));
});

test("zero and dust observations stay distinct from failed balance reads", async () => {
  for (const amount of [0n, 1n, 999_999_999_999n]) {
    const sequence = calls(); sequence[2][2] = `0x${amount.toString(16)}`; sequence[3][2] = `0x${"0".repeat(64)}`;
    const report = await checkArcV3Wallet({ address: ADDRESS, rpc: fixture(sequence).rpc, nowSeconds: () => NOW });
    assert.equal(report.walletStateVerified, true); assert.equal(report.wallet.hasPositiveNativeBalance, amount > 0n);
    assert.equal(report.wallet.erc20UsdcRaw, "0"); assert.equal(report.fundingSufficiencyVerified, false);
  }
});

test("regular and delegated code never assert EOA control or multisig ownership", async () => {
  for (const [code, expected] of [["0x60006000", "contract-code"], [`0xef0100${"11".repeat(20)}`, "delegated-code"]]) {
    const sequence = calls(); sequence[4][2] = code;
    const report = await checkArcV3Wallet({ address: ADDRESS, rpc: fixture(sequence).rpc, nowSeconds: () => NOW });
    assert.equal(report.wallet.codeKind, expected); assert.equal(report.walletControlVerified, false); assert.equal(report.ownerPolicyVerified, false);
  }
});

test("every failed read nulls all partial evidence and never echoes provider content", async () => {
  const stages = ["chain-before", "head", "native-balance", "usdc-balance", "wallet-code", "wallet-nonce", "block-continuity", "chain-after"];
  for (let i = 0; i < 8; i++) {
    const sequence = calls(); sequence[i][2] = new Error("private-provider-credential"); const stub = fixture(sequence);
    const report = await checkArcV3Wallet({ address: ADDRESS, rpc: stub.rpc, nowSeconds: () => NOW });
    unverified(report); assert.equal(report.failure.stage, stages[i]); assert.equal(report.failure.code, "read-failed");
    assert.equal(stub.count, i + 1); assert.ok(!JSON.stringify(report).includes("private-provider-credential"));
  }
});

test("wrong initial or final chain rejects instead of accepting testnet or continuity drift", async () => {
  for (const index of [0, 7]) {
    const sequence = calls(); sequence[index][2] = "0x4cef52"; const stub = fixture(sequence);
    const report = await checkArcV3Wallet({ address: ADDRESS, rpc: stub.rpc, nowSeconds: () => NOW });
    unverified(report); assert.equal(report.failure.code, "wrong-chain"); assert.equal(stub.count, index + 1);
  }
});

test("stale, future, malformed, padded or changed heads fail closed", async () => {
  const invalid = [null, [], { ...HEAD, number: "0x00" }, { ...HEAD, timestamp: "0x0" },
    { ...HEAD, timestamp: `0x${(NOW + 31).toString(16)}` }, { ...HEAD, hash: `0x${"0".repeat(64)}` },
    { ...HEAD, number: `0x1${"0".repeat(16)}` }];
  for (const bad of invalid) {
    const sequence = calls(); sequence[1][2] = bad;
    unverified(await checkArcV3Wallet({ address: ADDRESS, rpc: fixture(sequence).rpc, nowSeconds: () => NOW }));
  }
  for (const changed of [{ ...HEAD, hash: `0x${"23".repeat(32)}` }, { ...HEAD, number: "0x12346" }, { ...HEAD, timestamp: `0x${(NOW - 9).toString(16)}` }]) {
    const sequence = calls(); sequence[6][2] = changed;
    const report = await checkArcV3Wallet({ address: ADDRESS, rpc: fixture(sequence).rpc, nowSeconds: () => NOW });
    unverified(report); assert.equal(report.failure.code, "block-changed");
  }
});

test("freshness is rechecked after the final chain response", async () => {
  let clocks = 0;
  const report = await checkArcV3Wallet({ address: ADDRESS, rpc: fixture().rpc, nowSeconds: () => ++clocks < 3 ? NOW : NOW + 181 });
  unverified(report); assert.equal(report.failure.code, "stale-head");
});

test("noncanonical balances/code/nonce and mismatched shared USDC views fail closed", async () => {
  for (const [index, invalid] of [[2, "0x00"], [2, `0x1${"0".repeat(64)}`], [3, "0x00"],
    [3, `0x${"0".repeat(64)}`], [4, "0x0"], [4, `0x${"60".repeat(24_577)}`], [5, "0x01"], [5, `0x1${"0".repeat(16)}`]]) {
    const sequence = calls(); sequence[index][2] = invalid;
    unverified(await checkArcV3Wallet({ address: ADDRESS, rpc: fixture(sequence).rpc, nowSeconds: () => NOW }));
  }
});

test("invalid public addresses are rejected before a network read", async () => {
  let count = 0;
  for (const address of [undefined, "0x123", `0x${"0".repeat(40)}`, ADDRESS.replace("C127", "c127"), "seed words private key"]) {
    await assert.rejects(checkArcV3Wallet({ address, rpc: async () => { count++; } }), /invalid-public-address/);
  }
  assert.equal(count, 0);
});

test("HTTP bridge verifies an actual shaped RPC sequence and sends only public getters", async () => {
  const stub = fixture(); const seen = [];
  const report = await runArcWalletPreflight(["--address", ADDRESS], { nowSeconds: () => NOW, fetchImpl: async (url, request) => {
    seen.push(JSON.parse(request.body)); assert.equal(url, `${ARC_PUBLIC_WALLET_RPC}/`);
    assert.equal(request.redirect, "error"); assert.equal(request.credentials, "omit"); assert.equal(request.cache, "no-store");
    const input = JSON.parse(request.body); assert.ok(!Array.isArray(input));
    return reply(request, await stub.rpc(input.method, input.params));
  } });
  assert.equal(report.walletStateVerified, true); assert.equal(seen.length, 8); assert.equal(new Set(seen.map(value => value.id)).size, 8);
});

test("signing, writes, arbitrary call data and state/block overrides never reach fetch", async () => {
  let count = 0; const rpc = createArcWalletReadRpc(undefined, { fetchImpl: async () => { count++; } });
  for (const method of ["eth_sendTransaction", "eth_sendRawTransaction", "eth_sign", "personal_sign", "debug_traceCall"])
    await assert.rejects(rpc(method, []), /read-method-refused/);
  for (const [method, params] of [["eth_chainId", ["extra"]], ["eth_getBalance", [ADDRESS, "latest"]],
    ["eth_call", [{ to: USDC, data: "0x095ea7b3" }, HEAD.number]], ["eth_call", [...calls()[3][1], {}]],
    ["eth_call", [{ ...calls()[3][1][0], from: ADDRESS }, HEAD.number]], ["eth_getBlockByNumber", ["pending", false]],
    ["eth_getBlockByNumber", [HEAD.number, true]]]) await assert.rejects(rpc(method, params));
  assert.equal(count, 0);
});

test("RPC URL and retry/deadline limits reject unsafe or unbounded inputs", () => {
  for (const url of ["bad", "http://rpc.example", "https://user:pass@rpc.example", "https://rpc.example?key=secret", "https://rpc.example#key"])
    assert.throws(() => createArcWalletReadRpc(url), /invalid-public-rpc/);
  for (const options of [{ attempts: 0 }, { attempts: 3 }, { timeoutMs: 0 }, { timeoutMs: 10_001 }, { timeoutMs: 1.5 }])
    assert.throws(() => createArcWalletReadRpc(undefined, options), /invalid-rpc-limits/);
});

test("only bounded transient failures retry; 503 never turns into a zero balance", async () => {
  let count = 0;
  const rpc = createArcWalletReadRpc(undefined, { attempts: 2, fetchImpl: async () => { count++; return new Response("provider secret", { status: 503 }); } });
  const report = await checkArcV3Wallet({ address: ADDRESS, rpc, nowSeconds: () => NOW });
  unverified(report); assert.equal(count, 2); assert.equal(report.failure.code, "http-503");
  count = 0;
  const success = createArcWalletReadRpc(undefined, { attempts: 2, fetchImpl: async (_url, request) => ++count === 1 ? new Response("", { status: 503 }) : reply(request, "0x13b2") });
  assert.equal(await success("eth_chainId", []), "0x13b2"); assert.equal(count, 2);
});

test("provider envelopes, errors and deterministic HTTP failures do not leak or retry", async () => {
  const examples = [
    request => Response.json({ jsonrpc: "2.0", id: JSON.parse(request.body).id, result: "0x13b2", error: { code: 3, message: "secret" } }),
    () => Response.json({ jsonrpc: "2.0", id: 999, result: "0x13b2" }),
    () => Response.json([{ jsonrpc: "2.0", id: 1, result: "0x13b2" }]),
    request => Response.json({ jsonrpc: "2.0", id: JSON.parse(request.body).id, error: { code: 3, message: "secret" } }),
    () => new Response("secret", { status: 401 }), () => new Response("secret", { headers: { "content-type": "text/html" } }),
  ];
  for (const example of examples) {
    let count = 0; const rpc = createArcWalletReadRpc(undefined, { attempts: 2, fetchImpl: async (_url, request) => { count++; return example(request); } });
    await assert.rejects(rpc("eth_chainId", []), error => !error.message.includes("secret")); assert.equal(count, 1);
  }
});

test("response bodies are bounded and require valid UTF-8 and JSON", async () => {
  for (const response of [new Response("x", { headers: { "content-type": "application/json", "content-length": "65537" } }),
    new Response("x".repeat(65_537), { headers: { "content-type": "application/json" } }),
    new Response(Uint8Array.of(255), { headers: { "content-type": "application/json" } }),
    new Response("not json", { headers: { "content-type": "application/json" } })]) {
    const rpc = createArcWalletReadRpc(undefined, { fetchImpl: async () => response }); await assert.rejects(rpc("eth_chainId", []));
  }
});

test("deadline completes even when a fetch ignores abort", async () => {
  const rpc = createArcWalletReadRpc(undefined, { timeoutMs: 10, fetchImpl: async () => new Promise(() => {}) });
  await assert.rejects(rpc("eth_chainId", []), /read-timeout/);
});

test("deadline also covers a hanging response body and cancellation cannot block completion", async () => {
  const response = new Response(new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { return new Promise(() => {}); } }), { headers: { "content-type": "application/json" } });
  const rpc = createArcWalletReadRpc(undefined, { timeoutMs: 10, fetchImpl: async () => response });
  await assert.rejects(rpc("eth_chainId", []), /read-timeout/);
  const errorResponse = new Response(new ReadableStream({ cancel() { return new Promise(() => {}); } }), { status: 401 });
  const refused = createArcWalletReadRpc(undefined, { timeoutMs: 10, fetchImpl: async () => errorResponse });
  await assert.rejects(refused("eth_chainId", []), /http-401/);
});

test("a delayed response after timeout cannot start a new body read or more RPC calls", async () => {
  let resolveFetch; let count = 0;
  const rpc = createArcWalletReadRpc(undefined, { timeoutMs: 10, fetchImpl: async () => { count++; return new Promise(resolve => { resolveFetch = resolve; }); } });
  await assert.rejects(rpc("eth_chainId", []), /read-timeout/);
  resolveFetch(new Response("not consumed", { headers: { "content-type": "application/json" } }));
  await new Promise(resolve => setTimeout(resolve, 1)); assert.equal(count, 1);
});

test("CLI takes only explicit public flags and never reads a profile", () => {
  assert.deepEqual(parseArcWalletArgs(["--address", ADDRESS]), { address: ADDRESS, url: ARC_PUBLIC_WALLET_RPC, attempts: 1, timeoutMs: 5000 });
  for (const args of [[], ["--private-key", "secret"], ["--address", ADDRESS, "--address", ADDRESS],
    ["--address", ADDRESS, "--timeout-ms", "01"], ["--address", ADDRESS, "--attempts", "-1"],
    ["--address", ADDRESS, "--env", "profile.local"], ["--address", ADDRESS, "--rpc"]]) assert.throws(() => parseArcWalletArgs(args));
});
