// The bridge's safety checks, offline: what a source-chain swap (Relay) may ask a wallet to
// sign, and the receive-address formats out of Starknet. Live routing across every chain is
// checked by the opt-in scripts/starknet-bridge-matrix.mjs and starknet-bridge-out-matrix.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/server/starknet/srcswap.ts");
const O = await import("../lib/server/starknet/bridgeOut.ts");

const USER = "0x1111111111111111111111111111111111111111";
const PROXY = "0xccc88a9d1b4ed6b0eaba998850414b24f1c315be";
const ROUTER = "0xb92fe925dc43a0ecde6c8b1a2709c170ec4fff4f";
const TOKEN = "0x55d398326f99059ff775485246999027b3197955";
const allowed = new Set([PROXY, ROUTER]);
const approve = (spender, amt) => "0x095ea7b3" + spender.slice(2).padStart(64, "0") + amt.toString(16).padStart(64, "0");
const step = (kind, items) => ({ id: "x", kind, requestId: "0x" + "ab".repeat(32), items: items.map((data) => ({ data: { from: USER, chainId: 56, value: "0", ...data } })) });
const check = (steps, over = {}) => S.checkRelaySteps({ steps }, { chainId: 56, user: USER, fromToken: TOKEN, amount: 1000n, allowed, ...over });

test("Relay: an approve to Relay's proxy + a swap on Relay's contract is accepted, split into approval and txs", () => {
  const r = check([step("transaction", [{ to: TOKEN, data: approve(PROXY, 1000n) }]), step("transaction", [{ to: PROXY, data: "0xf9e4bab4" }])]);
  assert.deepEqual(r.approval, { token: TOKEN, spender: PROXY, amount: "1000" });
  assert.equal(r.txs.length, 1);
  assert.equal(r.txs[0].to, PROXY);
  assert.equal(r.requestId, "0x" + "ab".repeat(32));
});

test("Relay: native input must carry exactly the amount", () => {
  const native = "0x0000000000000000000000000000000000000000";
  assert.equal(check([step("transaction", [{ to: ROUTER, data: "0x01", value: "1000" }])], { fromToken: native }).txs[0].value, "0x3e8");
  assert.throws(() => check([step("transaction", [{ to: ROUTER, data: "0x01", value: "1001" }])], { fromToken: native }), /value/);
  assert.throws(() => check([step("transaction", [{ to: ROUTER, data: "0x01", value: "5" }])]), /value/); // ERC-20 input sends no value
});

test("Relay: anything off the allow-list is refused", () => {
  const evil = "0x2222222222222222222222222222222222222222";
  assert.throws(() => check([step("transaction", [{ to: evil, data: "0x01" }])]), /contract/);
  assert.throws(() => check([step("transaction", [{ to: TOKEN, data: approve(evil, 1000n) }]), step("transaction", [{ to: PROXY, data: "0x01" }])]), /spender/);
  assert.throws(() => check([step("transaction", [{ to: TOKEN, data: approve(PROXY, 1001n) }]), step("transaction", [{ to: PROXY, data: "0x01" }])]), /approval amount/);
  assert.throws(() => check([step("transaction", [{ to: PROXY, data: "0x01", chainId: 1 }])]), /chain/);
  assert.throws(() => check([step("transaction", [{ to: PROXY, data: "0x01", from: evil }])]), /sender/);
  assert.throws(() => check([step("signature", [{ to: PROXY, data: "0x01" }])]), /signature step/);
  assert.throws(() => check([step("transaction", [{ to: TOKEN, data: approve(PROXY, 1000n) }])]), /no swap/);
  assert.throws(() => check([]), /no steps/);
});

test("Relay contracts come only from the chain's own contract list", () => {
  const set = S.relayContracts({ contracts: { relayReceiver: "0xa5f565650890fba1824ee0f21ebbbf660a179934", erc20Router: ROUTER, approvalProxy: PROXY, multicall3: "0xca11bde05977b3631167028862be2a173976ca11", v3: { approvalProxy: PROXY } }, protocol: { v2: { depository: "0x4cd00e387622c35bddb9b4c962c136462338bc31" } } });
  assert.deepEqual([...set].sort(), ["0x4cd00e387622c35bddb9b4c962c136462338bc31", "0xa5f565650890fba1824ee0f21ebbbf660a179934", ROUTER, PROXY].sort());
  assert.equal(S.relayContracts(undefined).size, 0);
});

test("receive addresses out of Starknet: each network's own format", () => {
  assert.ok(O.destAddressOk("evm", USER));
  assert.ok(!O.destAddressOk("evm", "0x123"));
  assert.ok(O.destAddressOk("solana", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"));
  assert.ok(!O.destAddressOk("solana", USER));
  assert.ok(O.destAddressOk("tron", "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE"));
  assert.ok(O.destAddressOk("bitcoin", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"));
  assert.ok(!O.destAddressOk("bitcoin", USER));
  assert.ok(O.destAddressOk("ton", "UQBvW8Z5huBkMJYdnfAEM5JqTNkuWX3diqYENkWsIL0XggGG"));
  assert.ok(!O.destAddressOk("evm", ""));
});

test("EVM deposits are plain transfers to Layerswap's deposit address (MetaMask can preview them)", async () => {
  const B = await import("../lib/server/starknet/bridge.ts");
  const net = { name: "BSC_MAINNET", display: "BSC", type: "evm", chainId: "56", logo: "", nodes: [], explorerTx: "", native: "BNB", tokens: [], depositMethods: ["wallet", "deposit_address"] };
  const usdt = { symbol: "USDT", decimals: 18, contract: "0x55d398326f99059fF775485246999027B3197955", logo: "", priceUsd: 1 };
  const dep = "0x5e8026e740065d9ae4e18907ed3df245d76cb953";
  const d = B.evmPlainDeposit({ type: "manual_transfer", step: "deposit", to_address: dep, amount: 10, amount_in_base_units: "10000000000000000000", call_data: null, token: { symbol: "USDT" } }, { src: usdt, raw: 10n ** 19n, chainId: "56", network: net });
  assert.equal(d.to, usdt.contract);
  assert.equal(d.data, "0xa9059cbb" + dep.slice(2).padStart(64, "0") + (10n ** 19n).toString(16).padStart(64, "0"));
  assert.equal(d.data.length, 138, "standard transfer calldata, nothing appended");
  const eth = { symbol: "ETH", decimals: 18, contract: null, logo: "", priceUsd: 1 };
  const n = B.evmPlainDeposit({ type: "manual_transfer", step: "deposit", to_address: dep, amount: 0.005, amount_in_base_units: "5000000000000000", call_data: null }, { src: eth, raw: 5n * 10n ** 15n, chainId: "8453", network: net });
  assert.deepEqual([n.to, n.data, n.value], [dep, "0x", "0x11c37937e08000"]);
  const bad = (a) => assert.throws(() => B.evmPlainDeposit({ type: "manual_transfer", step: "deposit", amount: 10, call_data: null, ...a }, { src: usdt, raw: 10n ** 19n, chainId: "56", network: net }), /didn't check out/);
  bad({ to_address: dep, amount_in_base_units: "1" }); // amount changed
  bad({ to_address: "not-an-address", amount_in_base_units: "10000000000000000000" });
  bad({ to_address: usdt.contract, amount_in_base_units: "10000000000000000000" }); // paying the token itself
  bad({ to_address: dep, amount_in_base_units: "10000000000000000000", token: { symbol: "USDC" } });
});

test("Solana: a tx with no signature slots is rebuilt in the standard unsigned form", async () => {
  const T = await import("../lib/solanaTx.ts");
  // legacy message: header (1 required signer, 0, 2 readonly), 3 keys, blockhash, 0 instructions
  const key = (n) => new Uint8Array(32).fill(n);
  const msg = new Uint8Array([1, 0, 2, 3, ...key(7), ...key(8), ...key(9), ...new Uint8Array(32), 0]);
  const bare = Buffer.from(new Uint8Array([0, ...msg])).toString("base64"); // 0 signature slots
  const fixed = Buffer.from(T.normalizeSolanaTx(bare), "base64");
  assert.equal(fixed[0], 1, "one signature slot");
  assert.ok(fixed.subarray(1, 65).every((x) => x === 0), "zeroed signature");
  assert.deepEqual([...fixed.subarray(65)], [...msg], "message unchanged");
  assert.equal(T.parseSolanaTx(T.normalizeSolanaTx(bare)).keys.length, 3);
  const already = Buffer.from(fixed).toString("base64");
  assert.equal(T.normalizeSolanaTx(already), already, "a well-formed tx is left alone");
});

test("wallet errors: readable, and never mislabelled across chains", async () => {
  const { walletError } = await import("../lib/client/walletError.ts");
  assert.equal(walletError(new Error("The bridge deposit would fail (ERC20: transfer amount exceeds balance) - nothing was sent.")), "The bridge deposit would fail (ERC20: transfer amount exceeds balance) - nothing was sent.");
  assert.match(walletError(new Error("execution reverted: BEP20: transfer amount exceeds balance")), /^The transaction would revert \(BEP20: transfer amount exceeds balance\)/);
  assert.match(walletError(new Error('RPC: starknet_estimateFee with params {...} ... 0x4e4f545f494e495449414c495a4544 (\'NOT_INITIALIZED\').')), /would fail on Starknet \(NOT_INITIALIZED\)/);
  assert.equal(walletError({ code: 4001, message: "User rejected the request." }), "Request rejected in your wallet");
  assert.match(walletError(new Error("x".repeat(5000))), /…$/);
});

test("CCTP to Starknet: fee ceiling, recipient, burn calldata, message decoding", async () => {
  const C = await import("../lib/server/starknet/cctp.ts");
  const { decodeFunctionData } = await import("viem");
  const { tokenMessengerV2Abi, CCTP_V2 } = await import("../lib/cctp.ts");
  // fee: ceil(amount * bps), +1 unit; 0 bps = no fee
  assert.equal(C.cctpMaxFee(25_000_000n, 1.3), 3251n); // 25 USDC * 1.3 bps = 3250 (+1)
  assert.equal(C.cctpMaxFee(25_000_000n, 0), 0n);
  // recipient: the Starknet address left-padded to 32 bytes
  const sn = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
  assert.equal(C.starknetRecipient32(sn), "0x" + sn.slice(2).padStart(64, "0"));
  // burn: only our values, Circle's canonical messenger, domain 25, anyone may mint
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const b = C.cctpBurnTx({ chainId: 8453, usdc, amount: 25_000_000n, starknet: sn, mode: "fast", maxFee: 3251n });
  assert.equal(b.tx.to, CCTP_V2.tokenMessenger);
  assert.equal(b.approval.spender, CCTP_V2.tokenMessenger);
  const d = decodeFunctionData({ abi: tokenMessengerV2Abi, data: b.tx.data });
  assert.equal(d.functionName, "depositForBurn");
  assert.deepEqual(d.args.map(String), ["25000000", "25", "0x" + sn.slice(2).padStart(64, "0"), usdc, "0x" + "0".repeat(64), "3251", "1000"]);
  assert.throws(() => C.cctpBurnTx({ chainId: 8453, usdc, amount: 100n, starknet: sn, mode: "fast", maxFee: 100n }), /too small/);
  // message: header (148 bytes) + BurnMessageV2 body
  const w = (n) => n.toString(16).padStart(64, "0"), u = (n) => n.toString(16).padStart(8, "0");
  const msg = "0x" + u(1) + u(3) + u(25) + w(77n) + w(1n) + w(2n) + w(0n) + u(1000) + u(1000) + u(1) + w(9n) + w(BigInt(sn)) + w(5_000_000_000n) + w(3n) + w(0n) + w(12n) + w(0n);
  const m = C.decodeCctpMessage(msg);
  assert.deepEqual([m.sourceDomain, m.destinationDomain, m.nonce, m.mintRecipient, m.amount, m.feeExecuted], [3, 25, 77n, BigInt(sn), 5_000_000_000n, 12n]);
  assert.throws(() => C.decodeCctpMessage("0x1234"), /too short/);
});
