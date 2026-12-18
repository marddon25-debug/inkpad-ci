// The STARKPad account's network fee paid in another token (lib/starknet/paymaster.ts): what gets signed is built by
// us and the paymaster's answer is accepted only when it is exactly that. Offline. The fixture is a real
// paymaster_buildTransaction answer (mainnet, 2026-12-08, build only: nothing was signed or sent).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const ROOT = new URL("../", import.meta.url).pathname;
const P = await import("../lib/starknet/paymaster.ts");
const { typedData } = await import("starknet");

const USER = "0x56be89cb8e575d0e7778b3c3192708aa2969c6f22ee8a40f7f5b0dee33ad589";
const USDC = P.GAS_TOKENS[0];
const FWD = "0x127021a1b5a52d3174c2ab077c2b043c80369250d29428cee956d76ee51584f";
const SEL_TRANSFER = "0x83afd3f4caedc6eebf44246fe54e38c95e3179a5ec9ea81740eca5b482d12e";
const BEFORE = 0x6b18955f; // the fixture's Execute Before
const NOW = BEFORE - 120;
const calls = [{ contract_address: USDC.address, entry_point: "transfer", calldata: [USER, "0x0", "0x0"] }];
const fixture = () => ({
  type: "invoke",
  typed_data: {
    types: {
      StarknetDomain: [{ name: "name", type: "shortstring" }, { name: "version", type: "shortstring" }, { name: "chainId", type: "shortstring" }, { name: "revision", type: "shortstring" }],
      OutsideExecution: [{ name: "Caller", type: "ContractAddress" }, { name: "Nonce", type: "felt" }, { name: "Execute After", type: "u128" }, { name: "Execute Before", type: "u128" }, { name: "Calls", type: "Call*" }],
      Call: [{ name: "To", type: "ContractAddress" }, { name: "Selector", type: "selector" }, { name: "Calldata", type: "felt*" }],
    },
    primaryType: "OutsideExecution",
    domain: { name: "Account.execute_from_outside", version: "2", chainId: "SN_MAIN", revision: "1" },
    message: {
      Caller: FWD, Nonce: "0x4d2287db9046e0896a483fa8c29888c7", "Execute After": "0x1", "Execute Before": "0x6b18955f",
      Calls: [
        { To: "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", Selector: SEL_TRANSFER, Calldata: [USER, "0x0", "0x0"] },
        { To: "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", Selector: SEL_TRANSFER, Calldata: [FWD, "0x1ace", "0x0"] },
      ],
    },
  },
  parameters: { version: "0x1", feeMode: { mode: "default", gasToken: USDC.address } },
  fee: { suggested_max_fee_in_gas_token: "0x1ace" },
});
const W = (o = {}) => ({ account: USER, calls, gas: USDC, nowSec: NOW, ...o });
const refuses = (prep, w = W()) => assert.throws(() => P.verifyPrepared(prep, w), /different transaction|above the limit/);

test("the real answer passes, and what we sign is our own rebuild with the same hash", () => {
  const f = fixture();
  const v = P.verifyPrepared(f, W());
  assert.equal(v.feeRaw, 0x1acen);
  assert.equal(v.before, BEFORE);
  assert.equal(typedData.getMessageHash(v.typedData, USER), typedData.getMessageHash(f.typed_data, USER));
  assert.equal(typedData.getMessageHash(f.typed_data, USER), "0x153558492deb038e09274e4434c1c491cb2edbc7bfdee6e403894d27211290b");
  assert.notEqual(v.typedData, f.typed_data); // never the service's object
  assert.equal(BigInt(v.typedData.message.Caller), BigInt(P.PAYMASTER_FORWARDER));
  assert.equal(v.typedData.message.Calls.length, calls.length + 1);
});

test("refused: an added, changed, reordered or missing call", () => {
  const extra = fixture(); extra.typed_data.message.Calls.splice(1, 0, { To: USDC.address, Selector: SEL_TRANSFER, Calldata: ["0xbad", "0x5f5e100", "0x0"] }); refuses(extra);
  const changed = fixture(); changed.typed_data.message.Calls[0].Calldata[0] = "0xbad"; refuses(changed);
  const amount = fixture(); amount.typed_data.message.Calls[0].Calldata[1] = "0x1"; refuses(amount);
  const target = fixture(); target.typed_data.message.Calls[0].To = "0xbad"; refuses(target);
  const sel = fixture(); sel.typed_data.message.Calls[0].Selector = "0x219209e083275171774dab1df80982e9df2096516f06319c5c6d71ae0a8480c"; refuses(sel); // approve
  const dropped = fixture(); dropped.typed_data.message.Calls.shift(); refuses(dropped);
  const swapped = fixture(); swapped.typed_data.message.Calls.reverse(); refuses(swapped);
  // asked for other calls than the ones answered
  refuses(fixture(), W({ calls: [{ contract_address: USDC.address, entry_point: "transfer", calldata: [USER, "0x1", "0x0"] }] }));
});

test("refused: a fee to anyone but the forwarder, in another token, above the cap, zero, or with a high word", () => {
  const to = fixture(); to.typed_data.message.Calls[1].Calldata[0] = "0xbad"; refuses(to);
  const tok = fixture(); tok.typed_data.message.Calls[1].To = P.GAS_TOKENS[1].address; refuses(tok);
  const cap = fixture(); cap.typed_data.message.Calls[1].Calldata[1] = "0x" + (USDC.maxFeeRaw + 1n).toString(16);
  assert.throws(() => P.verifyPrepared(cap, W()), (e) => e.overCap === true && /above the limit/.test(e.message));
  const atCap = fixture(); atCap.typed_data.message.Calls[1].Calldata[1] = "0x" + USDC.maxFeeRaw.toString(16);
  // (at the cap the amount is allowed, but this fixture's hash no longer matches a real answer for it: still our own rebuild)
  assert.equal(P.verifyPrepared(atCap, W()).feeRaw, USDC.maxFeeRaw);
  const zero = fixture(); zero.typed_data.message.Calls[1].Calldata[1] = "0x0"; refuses(zero);
  const high = fixture(); high.typed_data.message.Calls[1].Calldata[2] = "0x1"; refuses(high);
  const selx = fixture(); selx.typed_data.message.Calls[1].Selector = "0x219209e083275171774dab1df80982e9df2096516f06319c5c6d71ae0a8480c"; refuses(selx); // an approve, not a transfer
});

test("refused: another caller, another chain or domain, other types, or a window outside ours", () => {
  const anyone = fixture(); anyone.typed_data.message.Caller = "0x414e595f43414c4c4552"; refuses(anyone); // ANY_CALLER
  const other = fixture(); other.typed_data.message.Caller = "0xbad"; refuses(other);
  const chain = fixture(); chain.typed_data.domain.chainId = "SN_SEPOLIA"; refuses(chain);
  const name = fixture(); name.typed_data.domain.name = "Account.other"; refuses(name);
  const ver = fixture(); ver.typed_data.domain.version = "1"; refuses(ver);
  const types = fixture(); types.typed_data.types.Call[2].type = "felt"; refuses(types);
  const pt = fixture(); pt.typed_data.primaryType = "Call"; refuses(pt);
  // time: not yet valid, already (nearly) expired, or valid far longer than we allow
  refuses(fixture(), W({ nowSec: 0 }));
  refuses(fixture(), W({ nowSec: BEFORE - 5 }));
  refuses(fixture(), W({ nowSec: BEFORE + 1 }));
  refuses(fixture(), W({ nowSec: BEFORE - P.PAYMASTER_WINDOW_S - 31 }));
  const later = fixture(); later.typed_data.message["Execute After"] = "0x" + (NOW + 5).toString(16); refuses(later);
  // another account's hash is another message
  assert.notEqual(typedData.getMessageHash(fixture().typed_data, USER), typedData.getMessageHash(fixture().typed_data, "0x1"));
  // junk
  for (const junk of [null, {}, { type: "invoke" }, { type: "invoke", typed_data: {} }, { type: "invoke", typed_data: { message: { Calls: [] } } }, { type: "deploy", typed_data: fixture().typed_data }]) refuses(junk);
});

test("a new account: the deployment must be ours, field for field, and the kind must match", () => {
  const dep = { address: USER, class_hash: "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f", salt: "0x123", calldata: ["0x0", "0x123", "0x1"], version: 1 };
  const ok = { ...fixture(), type: "deploy_and_invoke", deployment: { ...dep, class_hash: "0x36078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f" } }; // (padding differs: same felt)
  assert.equal(P.verifyPrepared(ok, W({ deployment: dep })).feeRaw, 0x1acen);
  refuses({ ...ok, type: "invoke" }, W({ deployment: dep }));
  refuses(fixture(), W({ deployment: dep })); // we asked to create the account; the answer doesn't
  refuses(ok, W()); // we did not ask to create one
  for (const [k, bad] of [["class_hash", "0x1"], ["salt", "0x124"], ["address", "0x2"], ["calldata", ["0x0", "0x999", "0x1"]], ["calldata", ["0x0", "0x123"]]])
    refuses({ ...ok, deployment: { ...ok.deployment, [k]: bad } }, W({ deployment: dep }));
  refuses(ok, W({ deployment: { ...dep, address: "0x2" } })); // a deployment for another address than the signer's
});

test("our own message: built from our values, forwarder-only, fee last", () => {
  const t = P.outsideTypedData({ calls, gasToken: USDC.address, feeRaw: 5n, nonce: 7n, after: 1, before: 2 });
  assert.deepEqual(t.domain, { name: "Account.execute_from_outside", version: "2", chainId: "SN_MAIN", revision: "1" });
  assert.equal(t.primaryType, "OutsideExecution");
  const last = t.message.Calls.at(-1);
  assert.equal(BigInt(last.To), BigInt(USDC.address));
  assert.equal(last.Selector, SEL_TRANSFER);
  assert.deepEqual(last.Calldata.map(BigInt), [BigInt(P.PAYMASTER_FORWARDER), 5n, 0n]);
  assert.throws(() => P.outsideTypedData({ calls: [], gasToken: USDC.address, feeRaw: 5n, nonce: 7n, after: 1, before: 2 }));
  assert.throws(() => P.outsideTypedData({ calls, gasToken: USDC.address, feeRaw: 0n, nonce: 7n, after: 1, before: 2 }));
  assert.throws(() => P.outsideTypedData({ calls, gasToken: USDC.address, feeRaw: 1n << 128n, nonce: 7n, after: 1, before: 2 }));
  // an entry point given as a selector is kept as that selector
  const s = P.outsideTypedData({ calls: [{ contract_address: "0x1", entry_point: SEL_TRANSFER, calldata: [] }], gasToken: USDC.address, feeRaw: 5n, nonce: 7n, after: 1, before: 2 });
  assert.equal(BigInt(s.message.Calls[0].Selector), BigInt(SEL_TRANSFER));
});

test("fee tokens: fixed, capped at about a dollar, the forwarder is AVNU's", () => {
  assert.deepEqual(P.GAS_TOKENS.map((g) => g.symbol), ["USDC", "STRK", "ETH", "USDT", "USDC.e"]);
  for (const g of P.GAS_TOKENS) { assert.match(g.address, /^0x0[0-9a-f]{63}$/); assert.ok(g.maxFeeRaw > 0n); }
  assert.equal(P.GAS_TOKENS[0].maxFeeRaw, 1_000_000n);
  assert.equal(P.GAS_TOKENS[3].maxFeeRaw, 1_000_000n);
  assert.equal(P.GAS_TOKENS[1].maxFeeRaw, 20n * 10n ** 18n);
  assert.ok(P.GAS_TOKENS[2].maxFeeRaw <= 10n ** 15n);
  assert.equal(P.PAYMASTER_FORWARDER, "0x0127021a1b5a52d3174c2ab077c2b043c80369250d29428cee956d76ee51584f");
  assert.equal(P.PAYMASTER_URL, "https://starknet.paymaster.avnu.fi");
  assert.ok(P.PAYMASTER_WINDOW_S <= 300);
});

test("errors read: which call failed decides what happens next", () => {
  // the live answer for an account holding none of the fee token (1 call of ours: the fee transfer is index 1)
  const live = { code: 156, message: "An error occurred (TRANSACTION_EXECUTION_ERROR)", baseError: { code: 156, data: { execution_error: "… error: Message(\"('argent/multicall-failed'), 0x1, ('Transfer amount exceeds balance'), ('ENTRYPOINT_FAILED')\") })" } } };
  assert.deepEqual(P.classifyPaymasterError(live, 1), { kind: "fee" });
  // the same index when we sent two calls is OUR second call failing
  assert.deepEqual(P.classifyPaymasterError(live, 2), { kind: "calls", reason: "Transfer amount exceeds balance" });
  assert.deepEqual(P.classifyPaymasterError({ code: 156, message: "('argent/multicall-failed'), 0x0, ('Insufficient tokens received')" }, 3), { kind: "calls", reason: "Insufficient tokens received" });
  assert.equal(P.classifyPaymasterError({ code: 156, message: "argent/invalid-owner-sig" }, 1).kind, "calls");
  assert.deepEqual(P.classifyPaymasterError({ code: 154, message: "MAX_AMOUNT_TOO_LOW" }, 1), { kind: "price" });
  assert.deepEqual(P.classifyPaymasterError({ baseError: { code: 171 }, message: "x" }, 1), { kind: "uncertain" });
  assert.equal(P.classifyPaymasterError(new Error("fetch failed"), 1).kind, "service");
  assert.equal(P.classifyPaymasterError({ code: 163, message: "UNKNOWN_ERROR" }, 1).kind, "service");
});

test("amount text", () => {
  assert.equal(P.gasAmountText(0x1acen, USDC), "0.006862 USDC");
  assert.equal(P.gasAmountText(1_000_000n, USDC), "1 USDC");
  assert.equal(P.gasAmountText(15n * 10n ** 17n, P.GAS_TOKENS[1]), "1.5 STRK");
  assert.equal(P.gasAmountText(1n, P.GAS_TOKENS[1]), "<0.000001 STRK");
});

test("the account module: the fee service only after a no-STRK refusal, asked first, nothing of the service's signed", () => {
  const v = fs.readFileSync(ROOT + "lib/client/virtualStarknet.ts", "utf8");
  // reached only from the three "refused for lack of STRK" points
  assert.equal((v.match(/return viaPaymaster\(/g) ?? []).length, 3);
  assert.match(v, /catch \(e\) \{ if \(isNoGas\(e\)\) return viaPaymaster\(calls, e as Error\); throw e; \}/);
  assert.equal((v.match(/if \(isNoGas\(r\)\) return viaPaymaster\(calls, r\); throw r;/g) ?? []).length, 2);
  // a retry after a lost answer never reaches it
  assert.ok(v.indexOf("if (attempt) throw new Error(") < v.indexOf("if (!transient) { const r = refused(e); if (isNoGas(r)) return viaPaymaster"));
  const fn = v.slice(v.indexOf("async function viaPaymaster"), v.indexOf("async function execute("));
  // the sign-policy review still runs first (execute calls it before the queue)
  assert.ok(v.indexOf("reviewCalls(calls") > v.indexOf("async function execute("));
  // checked, then confirmed, then signed: in that order, and the signature is over OUR typed data
  const iVerify = fn.indexOf("verifyPrepared("), iAsk = fn.indexOf("confirmGasPayment("), iSign = fn.indexOf("acct.signMessage(v.typedData"), iSend = fn.indexOf("pm.executeTransaction(");
  assert.ok(iVerify > 0 && iAsk > iVerify && iSign > iAsk && iSend > iSign);
  assert.doesNotMatch(fn, /signMessage\(prep/);
  assert.match(fn, /throw new Error\("Cancelled: nothing was sent\."\)/);
  // an unknown failure after the signature left is never called "nothing was sent"
  assert.match(fn, /pmUncertainUntil = v\.before \* 1000;\s*throw new Error\(UNCERTAIN\);/);
  assert.match(fn, /if \(Date\.now\(\) < pmUncertainUntil\) throw new Error\(UNCERTAIN\);/);
  // the public typed-data door still refuses outside executions
  assert.match(v, /const TYPED_OK = new Set\(\["Membership", "Comment", "Referral", "TokenProfile", "ManageOrders", "Unlock"\]\)/);
  // no key or signature in a log line
  for (const line of v.split("\n").filter((l) => /console\./.test(l))) assert.doesNotMatch(line, /secret|signature|sig\b|pk\b/);
});

test("the page may reach the fee service, and the sheet names the cost", () => {
  const cfg = fs.readFileSync(ROOT + "next.config.js", "utf8");
  assert.match(cfg, /"https:\/\/starknet\.paymaster\.avnu\.fi " \+/);
  const sheet = fs.readFileSync(ROOT + "components/starknet/VirtualSignConfirm.tsx", "utf8");
  assert.match(sheet, /Pay the network fee in \{symbol\}\?/);
  assert.match(sheet, /At most <span[^>]*>\{max\}<\/span>/);
  assert.match(sheet, /not a platform fee/);
  assert.doesNotMatch(sheet, /UniPad|—/);
});
