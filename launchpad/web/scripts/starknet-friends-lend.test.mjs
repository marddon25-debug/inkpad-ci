// Friends lending pool (cairo/friends_lend, lib/starknet/friendsLend.ts, components/starknet/LendPanel.tsx), offline:
// the math matches the contract, the calls approve exactly what is pulled, the decoders, the TVL split, and that the
// contract has no path for the owner to take a borrower's USDC or a supplier's tokens.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const LEND = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde";
Object.assign(process.env, { NEXT_PUBLIC_STARKPAD_LEND: LEND, KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
globalThis.fetch = async () => { throw new Error("offline test: no network"); };

const L = await import("../lib/starknet/friendsLend.ts");
const src = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const E18 = 10n ** 18n, USDC = 1_000_000n;
const TOK = "0x111", USDC_ADDR = "0x222";
const felt = (v) => "0x" + BigInt(v).toString(16);
const u = (v) => [felt(v & ((1n << 128n) - 1n)), felt(v >> 128n)];

test("on with the deployed address", () => {
  assert.equal(L.friendsLendOn(), true);
  assert.equal(BigInt(L.FRIENDS_LEND), BigInt(LEND));
});

test("math is the contract's: lock rounds up, release rounds down, a full repay releases everything", () => {
  assert.equal(L.usdcFor(50_000n * E18, 20_000n, E18), 1_000n * USDC);
  assert.equal(L.usdcFor(1n, 20_000n, E18), 1n);
  assert.equal(L.usdcFor(E18 / 3n, 1_000_000n, E18), 333_334n);
  assert.equal(L.usdcFor(E18, 0n, E18), 0n);
  assert.equal(L.usdcBack(1_000n, 1n, 3n), 333n);
  assert.equal(L.usdcBack(1_000n, 3n, 3n), 1_000n);
  assert.equal(L.usdcBack(1_000n, 0n, 3n), 0n);
  // the same figures are pinned in the Cairo test
  const cairo = src("cairo/friends_lend/tests/test_lend.cairo");
  assert.match(cairo, /usdc_for\(E18 \/ 3, 1_000_000, E18\), 333_334/);
  assert.match(cairo, /usdc_back\(1_000, 1, 3\), 333/);
});

test("borrow: approves exactly the USDC it locks and caps the borrow at that figure", () => {
  const c = L.borrowCalls({ usdc: USDC_ADDR, token: TOK, amount: 50_000n * E18, price: 20_000n, unit: E18 });
  assert.equal(c.length, 2);
  assert.equal(c[0].contract_address, USDC_ADDR);
  assert.equal(c[0].entry_point, "approve");
  assert.deepEqual(c[0].calldata, [felt(LEND), ...u(1_000n * USDC)]);
  assert.equal(BigInt(c[1].contract_address), BigInt(LEND));
  assert.equal(c[1].entry_point, "borrow");
  assert.deepEqual(c[1].calldata, [felt(TOK), ...u(50_000n * E18), ...u(1_000n * USDC)]);
  assert.throws(() => L.borrowCalls({ usdc: USDC_ADDR, token: TOK, amount: 0n, price: 1n, unit: E18 }), /amount/);
  assert.throws(() => L.borrowCalls({ usdc: USDC_ADDR, token: TOK, amount: E18, price: 0n, unit: E18 }), /no price/);
  assert.throws(() => L.borrowCalls({ usdc: USDC_ADDR, token: USDC_ADDR, amount: E18, price: 1n, unit: E18 }), /collateral/);
});

test("repay, supply, withdraw: exact approvals, never more than owed", () => {
  const r = L.repayCalls({ token: TOK, amount: 5n * E18, debt: 5n * E18 });
  assert.deepEqual(r.map((x) => x.entry_point), ["approve", "repay"]);
  assert.deepEqual(r[0].calldata, [felt(LEND), ...u(5n * E18)]);
  assert.deepEqual(r[1].calldata, [felt(TOK), ...u(5n * E18)]);
  assert.throws(() => L.repayCalls({ token: TOK, amount: 5n * E18 + 1n, debt: 5n * E18 }), /more than you owe/);
  const s = L.supplyCalls({ token: TOK, amount: 7n });
  assert.deepEqual(s.map((x) => x.entry_point), ["approve", "supply"]);
  assert.deepEqual(s[0].calldata, [felt(LEND), ...u(7n)]);
  const w = L.withdrawCalls({ token: TOK, amount: 7n });
  assert.deepEqual(w.map((x) => x.entry_point), ["withdraw"]);
  assert.throws(() => L.withdrawCalls({ token: TOK, amount: 0n }), /amount/);
});

test("owner calls", () => {
  const f = L.setFriendCall("0xabc", true);
  assert.equal(f.entry_point, "set_friend");
  assert.equal(BigInt(f.calldata[0]), 0xabcn);
  assert.equal(f.calldata[1], "0x1");
  assert.equal(L.setFriendCall("0xabc", false).calldata[1], "0x0");
  assert.throws(() => L.setFriendCall("nope", true), /address/);
  const p = L.setPriceCall(TOK, 2_500_000n);
  assert.equal(p.entry_point, "set_price");
  assert.deepEqual(p.calldata.slice(1), u(2_500_000n));
  assert.deepEqual(L.setBorrowPausedCall(true).calldata, ["0x1"]);
});

test("decoders", () => {
  const m = L.decodeMarket(["0x1", ...u(E18), ...u(20_000n), ...u(100n), ...u(40n), ...u(8n)]);
  assert.deepEqual(m, { listed: true, unit: E18, price: 20_000n, totalSupplied: 100n, totalBorrowed: 40n, usdcLocked: 8n });
  assert.equal(L.decodeMarket(["0x1"]), null);
  assert.equal(L.decodeTokens(["0x2", "0x111", "0x222"]).length, 2);
  assert.deepEqual(L.decodeTokens([]), []);
  assert.deepEqual(L.decodeLoan([...u(5n), ...u(9n)]), { debt: 5n, locked: 9n });
});

test("TVL split: locked USDC and third-party tokens count, own tokens are reported apart", () => {
  const STRK = "0x333", OWN = "0x444";
  const s = L.tvlSplit([{ token: STRK, inPool: 10n }, { token: OWN, inPool: 99n }, { token: "0x555", inPool: 0n }], 7n, USDC_ADDR, [OWN]);
  assert.deepEqual(s.tvl.map((x) => [BigInt(x.token), x.raw]), [[0x222n, 7n], [0x333n, 10n]]);
  assert.deepEqual(s.ownToken.map((x) => [BigInt(x.token), x.raw]), [[0x444n, 99n]]);
});

test("contract: the owner has no way to take locked USDC or supplied tokens", () => {
  const c = src("cairo/friends_lend/src/lend.cairo");
  const iface = c.slice(c.indexOf("pub trait IFriendsLend"), c.indexOf("/// USDC to lock for"));
  const fns = [...iface.matchAll(/fn (\w+)\(ref self/g)].map((m) => m[1]).sort();
  assert.deepEqual(fns, ["accept_ownership", "borrow", "repay", "set_borrow_paused", "set_friend", "set_price", "supply", "transfer_ownership", "withdraw"]);
  // tokens only ever leave to the caller
  const outs = [...c.matchAll(/\.transfer\((\w+),/g)].map((m) => m[1]);
  assert.ok(outs.length >= 3 && outs.every((x) => x === "me"), `transfers go to: ${outs}`);
  // repay and withdraw are never gated by the pause or the friends list
  const body = (name) => { const i = c.indexOf(`fn ${name}(ref self: ContractState`); return c.slice(i, c.indexOf("\n        }\n", i)); };
  for (const f of ["repay", "withdraw"]) {
    assert.doesNotMatch(body(f), /borrow_paused|allowed\(/, f);
  }
  assert.match(body("borrow"), /borrow_paused/);
  assert.match(body("borrow"), /allowed\(me\)/);
  assert.doesNotMatch(c, /replace_class|upgrade/);
});

test("page: hidden until deployed, never indexed, and shows a change only after its receipt", () => {
  const page = src("app/(site)/starknet/lend/page.tsx");
  assert.match(page, /if \(!friendsLendOn\(\)\) notFound\(\)/);
  assert.match(page, /robots: \{ index: false, follow: false \}/);
  const ui = src("components/starknet/LendPanel.tsx");
  assert.match(ui, /r\.state === "succeeded"[\s\S]{0,200}setBump/);
  assert.doesNotMatch(ui, /interest rate|APY|APR/i);
});
