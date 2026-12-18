// INK Launcher airdrop list: node --test scripts/inkpad-airdrop.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
const A = await import("../lib/inkpad/airdrop.ts");
const W = (n) => "0x" + n.toString(16).padStart(40, "0");

test("amounts: exact units, never rounded", () => {
  assert.equal(A.inkAirdropAmount("1", 18), 10n ** 18n);
  assert.equal(A.inkAirdropAmount("1,000.5", 6), 1000500000n);
  assert.equal(A.inkAirdropAmount("0.000001", 6), 1n);
  assert.equal(A.inkAirdropAmount("0.0000001", 6), null, "more decimals than the token has");
  for (const bad of ["", "0", "0.0", "-1", "1e3", "abc", "1.2.3", " "]) assert.equal(A.inkAirdropAmount(bad, 18), null, bad);
});

test("a list with its own amounts: every row and the total", () => {
  const l = A.inkAirdropParse(`${W(1)} 10\n${W(2)},2.5\n\n${W(3)}\t0.5`, 18);
  assert.equal(l.problem, null);
  assert.deepEqual(l.rows.map((r) => r.amount), [10n * 10n ** 18n, 25n * 10n ** 17n, 5n * 10n ** 17n]);
  assert.equal(l.total, 13n * 10n ** 18n);
  const args = A.inkAirdropArgs(W(99), l);
  assert.equal(args[1].length, 3);
  assert.equal(args[3], args[2].reduce((s, v) => s + v, 0n), "the total the contract checks is the sum sent");
});

test("the same amount for everyone", () => {
  const l = A.inkAirdropParse(`${W(1)}\n${W(2)}\n${W(3)} 7`, 6, "100");
  assert.equal(l.problem, null);
  assert.deepEqual(l.rows.map((r) => r.amount), [100000000n, 100000000n, 7000000n]);
});

test("bad lists are refused with the line that is wrong", () => {
  assert.match(A.inkAirdropParse("", 18).problem, /at least one wallet/);
  assert.match(A.inkAirdropParse("hello 5", 18).problem, /Line 1: that is not a wallet/);
  assert.match(A.inkAirdropParse(`${W(0)} 5`, 18).problem, /Line 1/, "the zero address");
  assert.match(A.inkAirdropParse(`${W(1)} 5\n${W(1).toUpperCase().replace("0X", "0x")} 6`, 18).problem, /Line 2: this wallet is already/);
  assert.match(A.inkAirdropParse(`${W(1)}`, 18).problem, /Line 1: no amount/);
  assert.match(A.inkAirdropParse(`${W(1)} 0`, 18).problem, /Line 1: enter the amount/);
  assert.match(A.inkAirdropParse(`${W(1)} 5 6`, 18).problem, /Line 1: write the wallet, then the amount/);
  assert.match(A.inkAirdropParse(`${W(1)}`, 18, "0").problem, /amount per wallet/);
  const many = Array.from({ length: 501 }, (_, i) => `${W(i + 1)} 1`).join("\n");
  assert.match(A.inkAirdropParse(many, 18).problem, /up to 500 wallets/);
  assert.equal(A.inkAirdropParse(Array.from({ length: 500 }, (_, i) => `${W(i + 1)} 1`).join("\n"), 18).problem, null);
  assert.equal(A.inkAirdropArgs(W(9), A.inkAirdropParse("x", 18)), null);
});

test("the wallet must hold the total; unknown balance claims nothing", () => {
  const l = A.inkAirdropParse(`${W(1)} 10`, 18);
  assert.equal(A.inkAirdropBlocker(l, null), null);
  assert.equal(A.inkAirdropBlocker(l, 10n ** 19n), null);
  assert.match(A.inkAirdropBlocker(l, 10n ** 19n - 1n), /holds less/);
});

test("the contract address comes from the build, or the tool is off", () => {
  assert.equal(A.inkAirdropAddress(""), null);
  assert.equal(A.inkAirdropAddress(W(0)), null);
  assert.equal(A.inkAirdropAddress("0x12"), null);
  assert.equal(A.inkAirdropAddress(W(5)), W(5));
});

test("a mixed-case address with a typo is refused in words; lower case and correct capitals pass", () => {
  const good = "0xa6274c9b22C127143B201294EDdc51C344444444";
  assert.equal(A.inkAirdropParse(`${good} 1`, 18).problem, null);
  assert.equal(A.inkAirdropParse(`${good.toLowerCase()} 1`, 18).problem, null);
  assert.match(A.inkAirdropParse("0xA6274c9b22C127143B201294EDdc51C344444444 1", 18).problem, /Line 1: this address has a typo/);
  const args = A.inkAirdropArgs(good, A.inkAirdropParse(`${good} 1`, 18));
  assert.equal(args[1][0], good.toLowerCase());
});
