// READ-ONLY rehearsal of the Starknet stock boxes on the LIVE Arc mainnet node: eth_simulateV1, nothing is signed or
// broadcast, no key is read. It complements test/StarknetStockBoxArcFork.t.sol: forge can't run the node precompile
// that Arc's USDC predeploy moves native balance through (0x1800…, code 0xef), so the fork test stands in for it; this
// runs every USDC leg on Arc's own execution, mock-free:
//   1. the deploy script's deterministic deploy (CREATE2 deployer 0x4e59…, the script's salt) lands at its address;
//   2. a pay box Circle funded runs the quoted Relay deposit (depositNative into Relay's depository);
//   3. Relay's depository refunds a deposit to the deliver box (its real execute; the allocator slot points at a
//      throwaway key generated here), and after the hour `home` burns it with Circle CCTP V2 fast to Starknet;
//   4. a pay box never run goes home after its 5 minutes;
//   5. a sale's proceeds go home and the keeper is repaid the CCIP fee it fronted (box state set to "sold");
//   6. a `transfer`/`send` (2300-gas stipend) into an opened box fails in a fresh tx, a plain call with 10k gas works.
// Usage (from launchpad/contracts, after `forge build`):
//   node script/starknet-stock-box-simulate.mjs [rpc]      default https://arc.drpc.org (rpc.mainnet.arc.io has no eth_simulateV1)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const contracts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { concat, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, getContractAddress, hashTypedData, keccak256, toBytes, toHex, decodeFunctionResult } = req("viem");
const { generatePrivateKey, privateKeyToAccount } = req("viem/accounts");

const RPC = process.argv[2] || "https://arc.drpc.org";
const art = (f, c) => JSON.parse(readFileSync(path.join(contracts, "out", f, `${c}.json`), "utf8"));
const FACTORY = art("StarknetStockBox.sol", "StarknetStockBoxFactory");
const BOX = art("StarknetStockBox.sol", "StarknetStockBox");

const DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = keccak256(toBytes("UniPad StarknetStockBoxFactory v1")); // StarknetStockBoxAddress.SALT
const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const DEPOSITORY = "0x4cD00E387622C35bDDB9b4c962C136462338BC31";
const TSLA = "0x5d5226bf7b0FA7A878ff6eCd9D61B07a55C48115";
const SN = `0x${"05a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d".padStart(64, "0")}`;
const KEEPER = "0x000000000000000000000000000000000000c0Fe";
const FROM = "0x00000000000000000000000000000000000Fa11E";
const DEPOSIT_FOR_BURN = keccak256(toBytes("DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)"));
const STARKNET_MESSENGER = "0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a";

let failed = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failed++; };
async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error).slice(0, 300)}`);
  return r.result;
}

const ORDER = BOX.abi.find((x) => x.name === "run").inputs[0];
const factory = getContractAddress({ opcode: "CREATE2", from: DEPLOYER, salt: SALT, bytecode: FACTORY.bytecode.object });
const impl = getContractAddress({ from: factory, nonce: 1n });
const boxOf = (o) => getContractAddress({
  opcode: "CREATE2", from: factory, salt: keccak256(encodeAbiParameters([ORDER], [o])),
  bytecode: `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`,
});
const f = (fn, args) => encodeFunctionData({ abi: FACTORY.abi, functionName: fn, args });
const b = (fn, args) => encodeFunctionData({ abi: BOX.abi, functionName: fn, args });
const call = (to, data, value = 0n, from = FROM) => ({ from, to, data, value: toHex(value), gas: toHex(8_000_000) });
const salt = (s) => keccak256(toBytes(s));

const head = await rpc("eth_getBlockByNumber", ["latest", false]);
const now = BigInt(head.timestamp);
console.log(`Arc ${RPC} block ${BigInt(head.number)}  factory ${factory}  implementation ${impl}`);
const deployed = (await rpc("eth_getCode", [factory, "latest"])) !== "0x";

// the orders, as lib/server/starknet/stockRoute.ts builds them (deliver box D, pay box P)
const order = (o) => ({ snUser: SN, buy: true, stock: TSLA, warp: "0x0000000000000000000000000000000000000001", relayTo: "0x0000000000000000000000000000000000000000", relayHash: `0x${"0".repeat(64)}`, relayValue: 0n, deadline: now + 3600n, cctpFeeBps: 2, salt: salt("d"), ...o });
const D = order({ salt: salt("deliver") });
const dBox = boxOf(D);
const usdcIn = 25_000_000n;
const depositData = (depositor, id) => encodeFunctionData({ abi: [{ type: "function", name: "depositNative", stateMutability: "payable", inputs: [{ type: "address" }, { type: "bytes32" }], outputs: [] }], args: [depositor, id] });
const runData = depositData(dBox, salt("relay request"));
const P = order({ relayTo: DEPOSITORY, relayHash: keccak256(runData), relayValue: usdcIn * 10n ** 12n, deadline: now + 300n, salt: salt("pay") });
const pBox = boxOf(P);
const P2 = { ...P, salt: salt("pay, never run") };
const p2Box = boxOf(P2);
const S = order({ buy: false, salt: salt("sale") });
const sBox = boxOf(S);

// Relay's refund: an allocator-signed call request, signed by a throwaway key the allocator slot is pointed at
const alloc = privateKeyToAccount(generatePrivateKey());
const refund = { calls: [{ to: dBox, data: "0x", value: usdcIn * 10n ** 12n, allowFailure: false }], nonce: BigInt(salt("nonce")), expiration: now + 7200n };
const sig = await alloc.signTypedData({
  domain: { name: "RelayDepository", version: "1", chainId: 5042, verifyingContract: DEPOSITORY },
  types: { CallRequest: [{ name: "calls", type: "Call[]" }, { name: "nonce", type: "uint256" }, { name: "expiration", type: "uint256" }], Call: [{ name: "to", type: "address" }, { name: "data", type: "bytes" }, { name: "value", type: "uint256" }, { name: "allowFailure", type: "bool" }] },
  primaryType: "CallRequest", message: refund,
});
const execData = encodeFunctionData({
  abi: [{ type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ type: "tuple", components: [{ name: "calls", type: "tuple[]", components: [{ name: "to", type: "address" }, { name: "data", type: "bytes" }, { name: "value", type: "uint256" }, { name: "allowFailure", type: "bool" }] }, { name: "nonce", type: "uint256" }, { name: "expiration", type: "uint256" }] }, { type: "bytes" }], outputs: [] }],
  args: [refund, sig],
});
const balOf = (who) => call(USDC, encodeFunctionData({ abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], args: [who] }));
const fee = 120_000_000_000_000_000n; // a CCIP fee the keeper fronted (0.12 USDC, the hub's live quote for 1 share)
const proceeds = 17n * 10n ** 18n;
const word = (v) => toHex(v, { size: 32 });
// a contract that sends 1 wei to `to` with `gas` (0 = only the stipend, as transfer/send) and returns 1 if it went
const sender = (to, gas) => `0x60006000600060006001` + `73${to.slice(2).toLowerCase()}` + `61${gas.toString(16).padStart(4, "0")}` + "f160005260206000f3";
const STIPEND = "0x0000000000000000000000000000000000057195", CALLER = "0x00000000000000000000000000000000000ca11e";

const blocks = [
  { // now: deploy, open the boxes, Circle's mints land, run the deposit
    blockOverrides: { time: toHex(now + 1n) },
    stateOverrides: { [FROM]: { balance: toHex(10n ** 18n) }, [pBox]: { balance: toHex(P.relayValue) }, [p2Box]: { balance: toHex(P.relayValue) } },
    calls: [
      ...(deployed ? [] : [call(DEPLOYER, concat([SALT, FACTORY.bytecode.object]))]),
      call(factory, f("open", [P])), call(factory, f("open", [P2])), call(factory, f("open", [D])), call(factory, f("open", [S])),
      call(pBox, b("run", [P, runData])), balOf(pBox),
    ],
  },
  { // Relay refunds the deposit to the deliver box; the sale has been "sold" (fronter = keeper, fronted = fee) and paid
    blockOverrides: { time: toHex(now + 30n) },
    stateOverrides: {
      [DEPOSITORY]: { stateDiff: { [word(1n)]: word(BigInt(alloc.address)) } },
      // StarknetStockBox storage: slot 1 = ran (byte 0) | fronter (bytes 1..20), slot 2 = fronted
      [sBox]: { balance: toHex(proceeds), stateDiff: { [word(1n)]: word(BigInt(KEEPER) << 8n), [word(2n)]: word(fee) } },
    },
    calls: [call(DEPOSITORY, execData), balOf(dBox), call(sBox, b("home", [S])), balOf(sBox), balOf(KEEPER)],
  },
  { // past the pay box's 5 minutes and the deliver box's hour: both go home
    blockOverrides: { time: toHex(now + 3601n) },
    stateOverrides: { [STIPEND]: { code: sender(sBox, 0), balance: toHex(10n) }, [CALLER]: { code: sender(sBox, 10_000), balance: toHex(10n) } },
    calls: [call(p2Box, b("home", [P2])), call(dBox, b("home", [D])), balOf(p2Box), balOf(dBox), call(STIPEND, "0x"), call(CALLER, "0x")],
  },
];

const res = await rpc("eth_simulateV1", [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, "latest"]);
const [r1, r2, r3] = res.map((x) => x.calls);
const u = (c) => BigInt(c.returnData);
const burnOf = (c) => {
  const l = (c.logs || []).find((x) => x.address.toLowerCase() === TOKEN_MESSENGER.toLowerCase() && x.topics[0] === DEPOSIT_FOR_BURN);
  if (!l) return null;
  const [amount, mintRecipient, domain, destMessenger, destCaller, maxFee] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }, { type: "uint32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes" }], l.data);
  return { amount, mintRecipient, domain, destMessenger, destCaller, maxFee, threshold: BigInt(l.topics[3]), depositor: `0x${l.topics[2].slice(26)}` };
};
const checkBurn = (c, box, amount, label) => {
  ok(c.status === "0x1", `${label}: home succeeded (${BigInt(c.gasUsed)} gas)${c.error ? ` ${JSON.stringify(c.error)}` : ""}`);
  const x = burnOf(c);
  ok(!!x, `${label}: Circle CCTP V2 DepositForBurn emitted`);
  if (!x) return;
  ok(x.amount === amount, `${label}: burned ${x.amount} (want ${amount})`);
  ok(x.depositor.toLowerCase() === box.toLowerCase(), `${label}: depositor is the box`);
  ok(BigInt(x.mintRecipient) === BigInt(SN) && x.domain === 25, `${label}: minted to the Starknet user on domain 25`);
  ok(BigInt(x.destMessenger) === BigInt(STARKNET_MESSENGER) && BigInt(x.destCaller) === 0n, `${label}: Starknet's TokenMessenger, any caller`);
  ok(x.maxFee === (amount * 2n + 9_999n) / 10_000n && x.threshold === 1000n, `${label}: maxFee ${x.maxFee} (2 bps, rounded up), fast`);
};

const n0 = deployed ? 0 : 1;
if (!deployed) ok(r1[0].status === "0x1" && BigInt(r1[0].returnData) === BigInt(factory), `deterministic deploy lands at ${factory} (${BigInt(r1[0].gasUsed)} gas)`);
else console.log(`factory already on Arc at ${factory}: deploy step skipped`);
ok(r1.slice(n0, n0 + 4).every((c) => c.status === "0x1"), `open x4 (${r1.slice(n0, n0 + 4).map((c) => BigInt(c.gasUsed)).join(", ")} gas)`);
ok(r1[n0 + 4].status === "0x1", `pay box ran the Relay deposit (${BigInt(r1[n0 + 4].gasUsed)} gas)${r1[n0 + 4].error ? ` ${JSON.stringify(r1[n0 + 4].error)}` : ""}`);
ok(u(r1[n0 + 5]) === 0n, "pay box empty after the deposit");
ok(r2[0].status === "0x1" && u(r2[1]) === usdcIn, `Relay's depository refunded ${u(r2[1])} to the deliver box${r2[0].error ? ` ${JSON.stringify(r2[0].error)}` : ""}`);
checkBurn(r2[2], sBox, (proceeds - fee) / 10n ** 12n, "sale proceeds");
ok(u(r2[3]) === 0n, "sell box empty");
ok(u(r2[4]) === fee / 10n ** 12n, `keeper repaid the fronted CCIP fee (${u(r2[4])} 6dp)`);
checkBurn(r3[0], p2Box, usdcIn, "pay box never run, after 5 min");
checkBurn(r3[1], dBox, usdcIn, "Relay refund at the deliver box, after 1 h");
ok(u(r3[2]) === 0n && u(r3[3]) === 0n, "both boxes empty");
ok(r3[4].status === "0x1" && u(r3[4]) === 0n, "transfer/send (2300 stipend) into an opened box fails in a fresh tx: senders must use call");
ok(r3[5].status === "0x1" && u(r3[5]) === 1n, "a plain call with 10k gas into an opened box works");
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
