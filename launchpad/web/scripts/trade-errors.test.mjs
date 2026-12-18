// lib/client/tradeErrors.ts: known trade reverts in plain words, found anywhere in viem's error chain.
import test from "node:test";
import assert from "node:assert/strict";

const { explainTradeError, isPoolEmptyError, revertSelector } = await import("../lib/client/tradeErrors.ts");

test("v4 PriceLimitAlreadyExceeded (pool at its floor) reads as nothing to sell into", () => {
  const e = new Error('The contract function "v4Sell" reverted with the following signature:\n0x7c9c6e8f');
  assert.equal(revertSelector(e), "0x7c9c6e8f");
  assert.ok(isPoolEmptyError(e));
  assert.match(explainTradeError(e), /Nothing to sell into/);
});

test("found in a nested cause and in raw revert data", () => {
  const nested = Object.assign(new Error("Execution reverted"), { cause: { shortMessage: "x", data: "0x7c9c6e8f0000" } });
  assert.ok(isPoolEmptyError(nested));
  const data = Object.assign(new Error("call failed"), { cause: { data: { data: "0x8b063d73" } } });
  assert.match(explainTradeError(data), /slippage/);
});

test("unknown errors keep the wallet's own short message", () => {
  const e = Object.assign(new Error("long text"), { shortMessage: "User rejected the request." });
  assert.equal(isPoolEmptyError(e), false);
  assert.equal(explainTradeError(e), "User rejected the request.");
  assert.equal(explainTradeError("plain"), "plain");
});

// "Missing or invalid parameters. Double check you have provided the correct parameters." (viem's InvalidInputRpcError,
// JSON-RPC -32000; -32602 is InvalidParamsRpcError) reached the bundle UI as-is (2026-11-05): say what to do, keep the
// wallet's/node's reason and the method.
test("invalid params (-32602) reads in plain words with the method and the node's reason", async () => {
  const { InvalidInputRpcError, InvalidParamsRpcError, RpcRequestError, TransactionExecutionError } = await import("viem");
  const rpc = (message) => new RpcRequestError({ body: { method: "eth_estimateGas", params: [] }, error: { code: -32602, message }, url: "https://rpc.example" });
  const raw = new InvalidInputRpcError(rpc("Invalid RPC parameters."));
  assert.equal(raw.shortMessage.startsWith("Missing or invalid parameters"), true); // the text the user saw
  assert.match(explainTradeError(new InvalidParamsRpcError(rpc("bad"))), /refused the request \(eth_estimateGas: bad\)/);
  const text = explainTradeError(raw);
  assert.doesNotMatch(text, /Missing or invalid parameters/);
  assert.match(text, /refused the request \(eth_estimateGas: Invalid RPC parameters\.\)/);
  // wrapped the way a send wraps it, the reason still shows
  assert.match(explainTradeError(new TransactionExecutionError(raw, { account: undefined, chain: undefined })), /eth_estimateGas/);
  // known reasons get a specific next step
  assert.match(explainTradeError(new InvalidParamsRpcError(rpc("both gasPrice and (maxFeePerGas or maxPriorityFeePerGas) specified"))), /gas settings/);
  assert.match(explainTradeError(new InvalidParamsRpcError(rpc('Provided chainId "5042" must match the active chainId "1"'))), /Switch it to Arc/);
  // a wallet's bare -32602 (no details) still reads plainly
  const bare = Object.assign(new Error("Missing or invalid parameters."), { code: -32602 });
  assert.match(explainTradeError(bare), /^The wallet or network refused the request/);
});

test("Elysium's -32000 'insufficient funds' (shown by viem as 'Missing or invalid parameters') reads as a shortfall", async () => {
  const { InvalidInputRpcError, RpcRequestError } = await import("viem");
  const body = new RpcRequestError({ body: { method: "eth_estimateGas" }, error: { code: -32000, message: "failed with 30000000 gas: insufficient funds for gas * price + value: address 0x1111 have 1000000000000000 want 50000000000000000" }, url: "x" });
  const e = new InvalidInputRpcError(body);
  assert.match(e.shortMessage, /Missing or invalid parameters/);
  assert.match(explainTradeError(e), /^Not enough balance for this transaction plus its gas \(needs 0\.05000, has 0\.001000\)/);
});

test("ElysPad relay refusals keep their own words; a chain mismatch names the right chain", async () => {
  const { InvalidInputRpcError, RpcRequestError } = await import("viem");
  const relay = (m) => new InvalidInputRpcError(new RpcRequestError({ body: { method: "eth_sendRawTransaction" }, error: { code: -32000, message: m }, url: "x" }));
  assert.match(explainTradeError(relay("nonce gap: your wallet numbered this transaction 5, but Elysium's next for this address is 0")), /^nonce gap/);
  assert.match(explainTradeError(relay("Not enough HYPE on Elysium for this transaction and its gas.")), /^Not enough HYPE on Elysium/);
  assert.match(explainTradeError(relay('Provided chainId "99901" must match the active chainId "1"')), /Switch it to Elysium/);
});
