// STARKPad stocks u108 (2026-12-16 live: the keeper start line said deployed=unknown; the first Starknet node, the
// owner's own, was refusing, and every delivery used only that node). No network, no key.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
const RL = await import("../lib/server/starknet/stockRouteBRelay.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("node trouble is told apart from the transaction's own refusal", () => {
  for (const m of ["fetch failed", "RPC: starknet_estimateFee with params {}\n 429: Too Many Requests", "Monthly capacity limit exceeded", "-32603: Internal error", "The operation was aborted due to timeout", "503 Service Unavailable", "Unexpected token '<', \"<html>\" is not valid JSON"])
    assert.equal(RL.snNodeTrouble(new Error(m)), true, m);
  for (const m of ["RPC: starknet_estimateFee with params {}\n 41: Transaction execution error: execution reverted", "Invalid transaction nonce", "Account: invalid signature", "already delivered"])
    assert.equal(RL.snNodeTrouble(new Error(m)), false, m);
  assert.equal(RL.snNodeTrouble(Object.assign(new Error("request failed"), { cause: new Error("connect ECONNREFUSED") })), true, "the cause counts");
});
test("a send moves past a refusing node (and benches it); a transaction's own error is thrown at once", async () => {
  const benched = [], tried = [];
  const send = (bad) => async (n) => { tried.push(n); if (bad[n]) throw new Error(bad[n]); return `took:${n}`; };
  assert.equal(await RL.overSnNodes(["own", "pub", "alc"], send({ own: "Monthly capacity limit exceeded" }), (n) => benched.push(n)), "took:pub");
  assert.deepEqual([tried, benched], [["own", "pub"], ["own"]]);
  tried.length = 0; benched.length = 0;
  await assert.rejects(RL.overSnNodes(["own", "pub"], send({ own: "execution reverted" }), (n) => benched.push(n)), /execution reverted/);
  assert.deepEqual([tried, benched], [["own"], []], "a revert is not retried on another node");
  await assert.rejects(RL.overSnNodes(["a", "b"], send({ a: "fetch failed", b: "429 Too Many Requests" }), () => {}), /429/);
  assert.equal(RL.SN_SEND_NODES, 3);
});
test("deliveries and the status read use every node, not only the first", () => {
  const s = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(s, /await overSnNodes\(starknetNodes\(\)\.slice\(0, SN_SEND_NODES\), async \(node\) => \{\n\s+const \{ provider, acct \} = relayerAccount\(node, address, signer\);/);
  assert.doesNotMatch(s, /relayerAccount\(starknetNodes\(\)\[0\]/);
  assert.match(s, /snRpc<string>\("starknet_getClassHashAt", \{ block_id: "latest", contract_address: address \}\)/);
  assert.doesNotMatch(s.slice(s.indexOf("export async function relayerStatus"), s.indexOf("async function logRelayerFail")), /starknetNodes\(\)\[0\]/);
});

test("the delivered check reads the block being built too (a delivery seconds old shows there first)", () => {
  const s = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(s, /return \(await at\("latest"\)\) \|\| \(await at\("pre_confirmed"\)\.catch\(\(\) => false\)\);/);
  assert.match(s, /if \(r\.ok\) v\.snTx = r\.tx;/);
});
