// zkSync Era pad: the call shapes the read-only mainnet probe simulates (scripts/zksync-flows-probe.mjs) are the
// shapes the app sends. Offline: no network. The probe itself is run by hand against mainnet; this file pins the
// parts that could drift without anyone noticing: the launch struct's field order, the defaults, the fee floor,
// and that the probe can only read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { encodeFunctionData, decodeFunctionData, zeroAddress } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const F = await import("../lib/zksync/flows.ts");
const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
const { EVM_LOCK_SECONDS, EVM_LP_MODE } = await import("../lib/lpPolicy.ts");

const fn = (name) => launchpadAbi.find((x) => x.type === "function" && x.name === name);

test("the launch struct: ZK_LAUNCH_FIELDS is the pad ABI's LaunchParams, field for field, on all four entry points", () => {
  for (const name of ["launch", "launchCurve", "launchAndBuy", "launchCurveAndBuy"]) {
    const f = fn(name);
    assert.ok(f, `${name} is in the pad ABI`);
    assert.deepEqual(f.inputs[0].components.map((c) => c.name), [...F.ZK_LAUNCH_FIELDS], name);
  }
  // the extra arguments after the struct, in the order the probe and exec.ts pass them
  assert.deepEqual(fn("launch").inputs.map((i) => i.type), ["tuple"]);
  assert.deepEqual(fn("launchCurve").inputs.map((i) => i.type), ["tuple", "uint256"]);
  assert.deepEqual(fn("launchAndBuy").inputs.map((i) => i.type), ["tuple", "address[]", "uint256[]", "uint256"]);
  assert.deepEqual(fn("launchCurveAndBuy").inputs.map((i) => i.type), ["tuple", "uint256", "address[]", "uint256[]", "uint256"]);
});

test("exec.ts builds the same struct: every field, in ABI order, in each launch path", () => {
  const exec = src("lib/client/exec.ts");
  // each struct literal that starts `name: p.name, symbol: p.symbol, metadataURI` is one launch path
  const literals = [...exec.matchAll(/name: p\.name, symbol: p\.symbol, metadataURI[\s\S]{0,420}?marketing,?\s*\}/g)].map((m) => m[0]);
  assert.ok(literals.length >= 2, `found ${literals.length} launch struct literals`);
  for (const lit of literals) {
    let at = -1;
    for (const field of F.ZK_LAUNCH_FIELDS) {
      const i = lit.search(new RegExp(`\\b${field}\\b`));
      assert.ok(i > at, `${field} is present and in ABI order`);
      at = i;
    }
  }
});

test("zkLaunchArgs: the create form's defaults, and the same refusals exec.ts makes", () => {
  const a = F.zkLaunchArgs({ mode: 1 });
  assert.deepEqual(Object.keys(a), [...F.ZK_LAUNCH_FIELDS]);
  assert.equal(a.mode, 1);
  assert.equal(a.category, 0);
  assert.equal(a.lpMode, EVM_LP_MODE, "liquidity is locked, never burned (lib/lpPolicy.ts)");
  assert.equal(a.lockDuration, EVM_LOCK_SECONDS);
  assert.equal(F.ZK_MIN_LOCK_S, 90 * 86400);
  assert.equal(a.quote, zeroAddress, "empty quote = the pad's base (WETH)");
  assert.equal(a.marketing, zeroAddress);
  assert.equal(a.taxBps + a.launchTaxBps + a.launchTaxDuration + a.holdersBps + a.marketingBps, 0);
  assert.match(a.metadataURI, /^data:application\/json;utf8,\{/);
  assert.throws(() => F.zkLaunchArgs({ mode: 2 }), /mode must be/);
  assert.throws(() => F.zkLaunchArgs({ mode: 1, holdersBps: 6000, marketingBps: 5000 }), /out of range/);
  assert.throws(() => F.zkLaunchArgs({ mode: 1, holdersBps: -1 }), /out of range/);
  const b = F.zkLaunchArgs({ mode: 0, name: "A", symbol: "B", taxBps: 100, launchTaxBps: 2000, launchTaxDuration: 600, quote: " 0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91 " });
  assert.equal(b.quote, "0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91");
  assert.deepEqual([b.mode, b.taxBps, b.launchTaxBps, b.launchTaxDuration], [0, 100, 2000, 600]);
});

test("calldata: every entry point encodes with the app's ABI and decodes back to the same call", () => {
  const p = F.zkLaunchArgs({ mode: 1, taxBps: 100, launchTaxBps: 2000, launchTaxDuration: 600 });
  const me = F.ZK_PROBE.wallet;
  const deadline = F.zkDeadline(1_800_000_000);
  const cases = [
    ["launch", [p]],
    ["launchCurve", [p, 41n * 10n ** 16n]],
    ["launchAndBuy", [p, [me], [5n * 10n ** 16n], deadline]],
    ["launchCurveAndBuy", [p, 41n * 10n ** 16n, [me], [5n * 10n ** 16n], deadline]],
  ];
  const selectors = new Set();
  for (const [functionName, args] of cases) {
    const data = encodeFunctionData({ abi: launchpadAbi, functionName, args });
    selectors.add(data.slice(0, 10));
    const back = decodeFunctionData({ abi: launchpadAbi, data });
    assert.equal(back.functionName, functionName);
    assert.equal(Number(back.args[0].lockDuration), EVM_LOCK_SECONDS, functionName);
    assert.equal(back.args[0].name, p.name);
    assert.equal(Number(back.args[0].launchTaxBps), 2000);
  }
  assert.equal(selectors.size, 4, "four different selectors");
  for (const [functionName, args] of [["buy", [me, 10n ** 16n, 0n, deadline]], ["sell", [me, 10n ** 18n, 0n, deadline]]]) {
    assert.equal(decodeFunctionData({ abi: launchpadAbi, data: encodeFunctionData({ abi: launchpadAbi, functionName, args }) }).functionName, functionName);
  }
});

test("deadline and fee: ten minutes past the chain's clock; the fee floors as the contract divides", () => {
  assert.equal(F.zkDeadline(1000), 1600n);
  assert.equal(F.zkDeadline(1000.9), 1600n);
  assert.equal(F.zkTradeFee(10n ** 16n, 10), 10n ** 13n, "0.01 ETH at 10 bps");
  assert.equal(F.zkTradeFee(9_999n, 10), 9n, "floors");
  assert.equal(F.zkTradeFee(999n, 10), 0n);
  assert.equal(F.zkTradeFee(10n ** 18n, 0), 0n);
});

test("the pretend wallet is not a real one, and the probe can only read", () => {
  assert.match(F.ZK_PROBE.wallet, /^0x0{35}f00D1$/, "35 zeros then f00D1: nobody holds its key");
  const probe = src("scripts/zksync-flows-probe.mjs");
  for (const banned of ["sendTransaction", "sendRawTransaction", "writeContract", "signTransaction", "signMessage", "signTypedData", "privateKey", "PRIVATE_KEY", "mnemonic", "createWalletClient", "privateKeyToAccount", "dotenv"]) {
    assert.equal(probe.includes(banned), false, `the probe never mentions ${banned}`);
  }
  assert.doesNotMatch(probe, /["'`\/]\.env\b/, "it opens no .env file (the one setting it reads is the RPC URL, from the environment)");
  // every RPC method it names by hand is a read
  const named = [...probe.matchAll(/method:\s*"([a-zA-Z_]+)"/g)].map((m) => m[1]);
  assert.ok(named.length > 0);
  for (const m of named) assert.ok(["zks_estimateFee", "eth_chainId"].includes(m), m);
  // and it reads through the app's own manifest, ABIs and builders, never a copy of them
  for (const dep of ["../lib/zksync/profile.ts", "../lib/generated/launchpad.abi.ts", "../lib/generated/router.abi.ts", "../lib/zksync/flows.ts", "../lib/client/curveSim.ts", "../lib/zkpad/launch.ts", "../lib/client/launchGuard.ts", "../lib/chains.ts"]) {
    assert.ok(probe.includes(`import("${dep}")`), dep);
  }
});

test("the probe covers every flow the pad has (ids it must report)", () => {
  const probe = src("scripts/zksync-flows-probe.mjs");
  for (const id of ["pad-settings", "launch-curve-default", "launch-curve-custom-floor", "launch-v3lp", "launch-era-fee", "curve-buy", "curve-buy-fee", "curve-buy-math", "token-platform-fee", "curve-sell",
    "graduation", "graduation-liquidity", "graduation-lock", "post-graduation-sell", "post-graduation-buy", "v3-buy", "v3-buy-fee", "v3-sell",
    "zkpad-launch", "zkpad-launchCurve", "zkpad-launchAndBuy", "zkpad-launchCurveAndBuy", "zkpad-launch-guard", "log-scan"]) {
    assert.ok(probe.includes(id), id);
  }
  // Era answers at most 10,000 results to one getLogs: the scan is checked against that cap
  assert.match(probe, /logs\.length < 10_000/);
});
