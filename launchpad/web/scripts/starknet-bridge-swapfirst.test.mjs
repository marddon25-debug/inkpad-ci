// Out of Starknet, the whole transaction checked before a wallet sees it (lib/starknet/bridgeSwapFirst.ts):
// [STARKPad fee] + [swap of the token into the bridged one, to the user, minimum >= deposit] + Layerswap's deposit of
// exactly that. Every venue shape the planner makes is accepted; an altered or malicious answer is refused.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/starknet/bridgeSwapFirst.ts");
const LSW = await import("../lib/starknet/layerswap.ts");
const AV = await import("../lib/starknet/avnu.ts");

const hex = (n) => "0x" + BigInt(n).toString(16);
const u256 = (n) => [hex(BigInt(n) & ((1n << 128n) - 1n)), hex(BigInt(n) >> 128n)];
const USER = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const FEE_TO = "0x0777000000000000000000000000000000000000000000000000000000000777";
const EKUBO_ROUTER = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";
const SP_ROUTER = "0x0555000000000000000000000000000000000000000000000000000000000555";
const ATTACKER = "0x0666000000000000000000000000000000000000000000000000000000000666";
const LS_WALLET = LSW.LAYERSWAP_SN_DEPOSIT_WALLETS[0];
const venues = { ekuboRouter: EKUBO_ROUTER, starkpadRouter: SP_ROUTER };

const GROSS = 1000n * 10n ** 18n; // 1,000 STRK
const FEE = GROSS * 30n / 10_000n; // 0.3%
const NET = GROSS - FEE;
const DEPOSIT = 29_500_000n; // 29.5 USDC (the swap's minimum, floored)
const feeCall = (raw = FEE, to = FEE_TO, token = STRK) => ({ contract_address: token, entry_point: "transfer", calldata: [to, ...u256(raw)] });
const deposit = (raw = DEPOSIT, to = LS_WALLET, token = USDC, seq = 123456) => [
  { contract_address: token, entry_point: "transfer", calldata: [to, ...u256(raw)] },
  { contract_address: LSW.LAYERSWAP_SN_WATCHDOG, entry_point: "watch", calldata: [hex(seq)] },
];
const ekubo = ({ amount = NET, min = DEPOSIT, to = USER, out = USDC, router = EKUBO_ROUTER, refund = true, entry = "swap" } = {}) => [
  { contract_address: STRK, entry_point: "transfer", calldata: [router, ...u256(amount)] },
  { contract_address: router, entry_point: entry, calldata: ["0x1", "0x2", "0x3"] },
  { contract_address: router, entry_point: "clear_minimum_to_recipient", calldata: [out, ...u256(min), to] },
  ...(refund ? [{ contract_address: router, entry_point: "clear", calldata: [STRK] }] : []),
];
const avnu = ({ amount = NET, min = DEPOSIT, to = USER, feeBps = 0 } = {}) => [
  { contract_address: STRK, entry_point: "approve", calldata: [AV.AVNU_EXCHANGE, ...u256(amount)] },
  { contract_address: AV.AVNU_EXCHANGE, entry_point: "multi_route_swap", calldata: [STRK, ...u256(amount), USDC, ...u256(30_000_000n), ...u256(min), to, hex(feeBps), "0x0", "0x1", "0x9"] },
];
const router = ({ amount = NET, min = DEPOSIT, to = USER } = {}) => [
  { contract_address: STRK, entry_point: "approve", calldata: [SP_ROUTER, ...u256(amount)] },
  { contract_address: SP_ROUTER, entry_point: "swap", calldata: [STRK, ...u256(amount), USDC, ...u256(min), to, hex(1_900_000_000), "0x1", "0x5", "0x1"] },
];
const want = (over = {}) => ({ user: USER, sell: STRK, gross: GROSS, fee: { to: FEE_TO, raw: FEE }, swap: { buy: USDC, amountIn: NET }, deposit: { token: USDC, raw: DEPOSIT }, venues, ...over });
const check = (calls, over) => S.swapFirstProblem(calls, want(over));

test("accepted: fee + Ekubo single / with refund / multihop / split + deposit; AVNU; StarkPad Router", () => {
  assert.equal(check([feeCall(), ...ekubo(), ...deposit()]), "");
  assert.equal(check([feeCall(), ...ekubo({ refund: false }), ...deposit()]), "");
  assert.equal(check([feeCall(), ...ekubo({ entry: "multihop_swap" }), ...deposit()]), "");
  assert.equal(check([feeCall(), ...ekubo({ entry: "multi_multihop_swap" }), ...deposit()]), "");
  assert.equal(check([feeCall(), ...avnu(), ...deposit()]), "");
  assert.equal(check([feeCall(), ...router(), ...deposit()]), "");
  // a swap guaranteeing MORE than the deposit is fine (the rest stays with the user)
  assert.equal(check([feeCall(), ...ekubo({ min: DEPOSIT + 5n }), ...deposit()]), "");
});

test("accepted: no swap (the token itself is bridged), with and without a fee", () => {
  const raw = NET;
  assert.equal(check([feeCall(), ...deposit(raw, LS_WALLET, STRK)], { swap: null, deposit: { token: STRK, raw } }), "");
  assert.equal(check(deposit(GROSS, LS_WALLET, STRK), { fee: null, swap: null, deposit: { token: STRK, raw: GROSS } }), "");
});

test("refused: the fee altered (recipient, amount, token, missing)", () => {
  assert.equal(check([feeCall(FEE, ATTACKER), ...ekubo(), ...deposit()]), "fee transfer");
  assert.equal(check([feeCall(FEE * 2n), ...ekubo(), ...deposit()]), "fee transfer");
  assert.equal(check([feeCall(FEE, FEE_TO, USDC), ...ekubo(), ...deposit()]), "fee transfer");
  assert.notEqual(check([...ekubo(), ...deposit()]), "");
});

test("refused: the swap spends more or other, pays someone else, or guarantees less than the deposit", () => {
  assert.equal(check([feeCall(), ...ekubo({ amount: NET + 1n }), ...deposit()]), "swap input amount");
  assert.equal(check([feeCall(), ...ekubo({ to: ATTACKER }), ...deposit()]), "swap recipient");
  assert.equal(check([feeCall(), ...ekubo({ min: DEPOSIT - 1n }), ...deposit()]), "swap minimum");
  assert.equal(check([feeCall(), ...ekubo({ min: 0n }), ...deposit()]), "swap minimum");
  assert.equal(check([feeCall(), ...ekubo({ out: STRK }), ...deposit()]), "swap output token");
  assert.equal(check([feeCall(), ...ekubo({ router: ATTACKER }), ...deposit()]), "swap venue");
  assert.equal(check([feeCall(), ...avnu({ to: ATTACKER }), ...deposit()]), "swap call (AVNU)");
  assert.equal(check([feeCall(), ...avnu({ feeBps: 100 }), ...deposit()]), "swap call (AVNU)");
  assert.equal(check([feeCall(), ...avnu({ min: 1n }), ...deposit()]), "swap minimum");
  assert.equal(check([feeCall(), ...router({ to: ATTACKER }), ...deposit()]), "swap recipient");
  assert.equal(check([feeCall(), ...router({ min: DEPOSIT - 1n }), ...deposit()]), "swap minimum");
  // a router this server isn't configured with
  assert.equal(check([feeCall(), ...router(), ...deposit()], { venues: { ekuboRouter: EKUBO_ROUTER, starkpadRouter: null } }), "swap venue");
});

test("refused: extra calls anywhere (an approve to an attacker, a second clear, a stray transfer)", () => {
  const sneaky = { contract_address: STRK, entry_point: "approve", calldata: [ATTACKER, ...u256(GROSS)] };
  assert.notEqual(check([feeCall(), sneaky, ...ekubo(), ...deposit()]), "");
  assert.notEqual(check([feeCall(), ...ekubo(), sneaky, ...deposit()]), "");
  const e = ekubo();
  assert.notEqual(check([feeCall(), ...e, e[3], ...deposit()]), "");
  const stray = { contract_address: EKUBO_ROUTER, entry_point: "clear_minimum_to_recipient", calldata: [STRK, ...u256(0n), ATTACKER] };
  assert.notEqual(check([feeCall(), ...e.slice(0, 3), stray, ...deposit()]), "");
  assert.notEqual(check([feeCall(), ...ekubo(), ...deposit(), sneaky]), "");
});

test("refused: Layerswap's deposit altered (wallet, amount, token, watchdog, sequence)", () => {
  assert.equal(check([feeCall(), ...ekubo(), ...deposit(DEPOSIT, ATTACKER)]), "deposit address");
  assert.equal(check([feeCall(), ...ekubo(), ...deposit(DEPOSIT + 1n)]), "amount");
  assert.equal(check([feeCall(), ...ekubo(), ...deposit(DEPOSIT, LS_WALLET, STRK)]), "token transfer");
  const d = deposit();
  assert.equal(check([feeCall(), ...ekubo(), d[0], { ...d[1], contract_address: ATTACKER }]), "watch call");
  assert.equal(check([feeCall(), ...ekubo(), ...deposit(DEPOSIT, LS_WALLET, USDC, 0)]), "swap id");
  // the deposit isn't the swap's output token
  assert.equal(check([feeCall(), ...ekubo(), ...deposit()], { deposit: { token: STRK, raw: DEPOSIT } }), "deposit token");
});

test("refused: more than the user entered, malformed shapes", () => {
  assert.equal(check([feeCall(), ...ekubo(), ...deposit()], { gross: NET }), "amount");
  assert.equal(S.swapFirstProblem(null, want()), "calls");
  assert.equal(S.swapFirstProblem([{ contract_address: STRK }], want()), "calls");
  assert.equal(S.swapFirstProblem([feeCall(), { ...ekubo()[0], calldata: [1, 2, 3] }, ...deposit()], want()), "calls");
  const huge = { contract_address: STRK, entry_point: "transfer", calldata: [EKUBO_ROUTER, hex(1n << 130n), "0x0"] };
  assert.notEqual(check([feeCall(), huge, ...ekubo().slice(1), ...deposit()]), "");
});

test("swapLegProblem alone (the Circle CCTP path's swap): exact input, minimum covers the burn, to the user", () => {
  const w = { user: USER, sell: STRK, buy: USDC, amountIn: NET, minAtLeast: DEPOSIT, venues };
  assert.equal(S.swapLegProblem(ekubo(), w), "");
  assert.equal(S.swapLegProblem(avnu(), w), "");
  assert.equal(S.swapLegProblem(ekubo({ to: ATTACKER }), w), "swap recipient");
  assert.equal(S.swapLegProblem([], w), "swap missing");
});
