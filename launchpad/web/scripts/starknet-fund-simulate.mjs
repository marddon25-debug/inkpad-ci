// READ-ONLY live check of the desk's Fund on Starknet MAINNET: builds exactly what Fund signs (fundChunkCalls: each
// wallet's STRK + the 0.5% fee) from the owner's address to N fresh desk wallets and asks the node to simulate it
// (starknet_estimateFee, SKIP_VALIDATE: no signature exists, nothing is sent, nothing is spent).
//   npm run sim:starknet-fund -- [owner] [wallets] [strkEach]
import { register, createRequire } from "node:module";
import { randomBytes } from "node:crypto";
const WEB = new URL("../", import.meta.url).pathname;
const RPC = process.env.STARKNET_RPC_URL || "https://starknet-rpc.publicnode.com";
Object.assign(process.env, { NEXT_PUBLIC_BASE_PATH: "", NODE_ENV: "development" });
globalThis.window = { location: { href: "http://local/" } };
register(new URL("./sn-fork-hook.mjs", import.meta.url));
const { transaction, hash: H } = createRequire(WEB + "package.json")("starknet");
const { starknetAdapter: A, fundChunkCalls } = await import(`${WEB}lib/client/bundle/starknetAdapter.ts`);
const { V2 } = await import(`${WEB}lib/starknet/v2.ts`);
const STARKPAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const [OWNER = V2.platformRecipient, N = "3", EACH = "1"] = process.argv.slice(2);
const rpc = async (method, params) => { const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 400)}`); return j.result; };

const ws = await A.deriveWallets("0x" + randomBytes(32).toString("hex"), STARKPAD, 0, Number(N));
const amount = BigInt(Math.round(Number(EACH) * 1e6)) * 10n ** 12n;
const calls = fundChunkCalls(ws.map((w) => ({ to: w.address, amount })), null);
const calldata = transaction.getExecuteCalldata(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), "1").map((x) => "0x" + BigInt(x).toString(16));
const nonce = await rpc("starknet_getNonce", ["latest", OWNER]);
const zero = { max_amount: "0x0", max_price_per_unit: "0x0" };
const t0 = Date.now();
const [est] = await rpc("starknet_estimateFee", { request: [{ type: "INVOKE", version: "0x3", sender_address: OWNER, calldata, signature: [], nonce, resource_bounds: { l1_gas: zero, l2_gas: zero, l1_data_gas: zero }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" }], simulation_flags: ["SKIP_VALIDATE"], block_id: "latest" });
const fee = Number(BigInt(est.overall_fee)) / 1e18;
console.log(`owner ${OWNER.slice(0, 8)}…${OWNER.slice(-4)} · ${calls.length} calls (${ws.length} wallets × ${EACH} STRK + fee transfer) · nonce ${BigInt(nonce)}`);
console.log(ws.map((w) => `  ${w.address}`).join("\n"));
console.log(`simulated OK in ${Date.now() - t0} ms · network fee ≈ ${fee.toFixed(5)} STRK · UniPad fund fee ${(Number(amount) * ws.length * 0.005 / 1e18).toFixed(4)} STRK · nothing sent`);
process.exit(0);
