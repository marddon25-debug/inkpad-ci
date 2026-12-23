// The small client (lib/inkpad/small.ts): every question it offers is answered by a node, and nothing that is handed one asks
// for something it has not got. The types do not see the second: some of these files take it as viem's full client.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { createClient, custom, publicActions } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { small } = await import("../lib/inkpad/small.ts");

const me = "0x00000000000000000000000000000000000000a1", coin = "0x99C7A1C652Ee73379b0292318603de5636187743", hash = `0x${"ab".repeat(32)}`, word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const block = { number: "0x10", hash, parentHash: hash, timestamp: "0x64", baseFeePerGas: "0x7", gasLimit: "0x1c9c380", gasUsed: "0x0", difficulty: "0x0", nonce: "0x0", transactions: [], size: "0x1", uncles: [], logsBloom: "0x", miner: me, mixHash: hash, extraData: "0x", receiptsRoot: hash, stateRoot: hash, sha3Uncles: hash, transactionsRoot: hash };
const answers = {
  eth_call: word(5), eth_estimateGas: "0x5208", eth_getBalance: "0x9", eth_getBlockByNumber: block, eth_blockNumber: "0x10", eth_getCode: "0x6001", eth_gasPrice: "0x8", eth_maxPriorityFeePerGas: "0x1", eth_getTransactionCount: "0x3", eth_sendRawTransaction: hash, eth_chainId: "0xdef1",
  eth_getTransactionByHash: { hash, from: me, to: coin, nonce: "0x3", value: "0x0", input: "0x", gas: "0x5208", gasPrice: "0x8", type: "0x0", blockNumber: "0x10", blockHash: hash, transactionIndex: "0x0" },
  eth_getTransactionReceipt: { transactionHash: hash, status: "0x1", blockNumber: "0x10", blockHash: hash, transactionIndex: "0x0", from: me, to: coin, logs: [], logsBloom: "0x", cumulativeGasUsed: "0x5208", gasUsed: "0x5208", effectiveGasPrice: "0x8", type: "0x0", contractAddress: null },
};
const node = () => createClient({ transport: custom({ request: async ({ method }) => { if (!(method in answers)) throw new Error(`nobody answers ${method}`); return answers[method]; } }) });
const abi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "of", type: "address" }], outputs: [{ type: "uint256" }] }];
const read = { address: coin, abi, functionName: "balanceOf", args: [me] };
const asks = {
  call: [{ to: coin, data: "0x70a08231" }, (x) => x.data === word(5)], estimateFeesPerGas: [undefined, (x) => x.maxFeePerGas > 0n], estimateGas: [{ account: me, to: coin }, (x) => x === 21_000n],
  getBalance: [{ address: me }, (x) => x === 9n], getBlock: [undefined, (x) => x.number === 16n], getBlockNumber: [{ cacheTime: 0 }, (x) => x === 16n], getCode: [{ address: coin }, (x) => x === "0x6001"],
  getGasPrice: [undefined, (x) => x === 8n], getTransaction: [{ hash }, (x) => x.nonce === 3], getTransactionCount: [{ address: me }, (x) => x === 3], getTransactionReceipt: [{ hash }, (x) => x.status === "success"],
  readContract: [read, (x) => x === 5n], sendRawTransaction: [{ serializedTransaction: "0x02" }, (x) => x === hash], simulateContract: [read, (x) => x.result === 5n],
};

test("the small client asks a node everything it offers, and a client is made small once", async () => {
  const plain = node(), it = small(plain);
  for (const [name, [what, right]] of Object.entries(asks)) assert.ok(right(await it[name](what)), name);
  assert.equal(await it.request({ method: "eth_chainId" }), "0xdef1");
  assert.equal(small(plain), it); assert.notEqual(small(node()), it);
  assert.deepEqual(Object.keys(it).filter((k) => typeof it[k] === "function" && !(k in plain)).sort(), Object.keys(asks).sort(), "each one is tried above");
});

test("no file that is handed the small client asks it for a question it has not got", () => {
  const all = Object.keys(node().extend(publicActions)).filter((k) => typeof node().extend(publicActions)[k] === "function" && !(k in node()) && !(k in asks));
  assert.ok(all.includes("getEnsName") && all.includes("waitForTransactionReceipt") && all.includes("multicall"), "viem's own list was read");
  const files = ["lib/inkpad/bridge/wallet.ts", "lib/inkpad/bundleFund.ts", "lib/inkpad/bundleToken.ts", "lib/client/walletWriteGuard.ts", "lib/client/localWriteGuard.ts", "lib/client/v4Venue.ts", "lib/client/exec.ts", "lib/recipientSafety.ts",
    "lib/client/bundle/evmAdapter.ts", "lib/client/bundle/padRoute.ts", "lib/client/evmSend.ts", "lib/elysium/bundleClaims.ts"];
  for (const f of files) {
    const said = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
    for (const m of said.matchAll(/\b(?:client|c|pub|pubOf|n|reader|node|r|p|publicClient)(?:\(\s*(?:chainId|a\.from)?\s*\))?[!?]?\.(\w+)[(<]/g)) assert.ok(!all.includes(m[1]), `${f} asks for ${m[1]}`);
    assert.doesNotMatch(said, /\b(?:getPublicClient|createPublicClient|usePublicClient)\(/, `${f} makes a full client`);
  }
});
