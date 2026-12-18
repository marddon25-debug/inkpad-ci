import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

// lib/*.ts uses extensionless relative imports (Next/tsc style): resolve them to .ts here.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  return next(spec, ctx);
}`));
const K = await import("../lib/kolSupply.ts");

const SUPPLY = (1_000_000_000n * 10n ** 18n).toString();
const TOKEN = "0x1111111111111111111111111111111111111111";
const CREATOR = "0x2222222222222222222222222222222222222222";
const ESCROW = "0xa6274c9b22C127143B201294EDdc51C344444444";
const KOL = "0x3333333333333333333333333333333333333333";
const budget = (over = {}) => ({
  id: K.budgetIdOf("arc", TOKEN), chain: "arc", token: TOKEN, symbol: "TST", decimals: 18, totalSupply: SUPPLY, creator: CREATOR, escrow: ESCROW,
  perDealBps: 100, capBps: 300, vesting: { cliffDays: 7, tranches: 2, trancheDays: 7 }, open: true, issuedAt: 1, createdAt: 1, updatedAt: 1,
  deposits: [], refunds: [], ...over,
});
const deal = (over = {}) => ({
  id: "d1", budgetId: K.budgetIdOf("arc", TOKEN), kol: KOL, handle: "@kol", payout: KOL, bps: 100, amount: K.amountFor(SUPPLY, 100).toString(),
  terms: "one thread on X", vesting: { cliffDays: 7, tranches: 2, trancheDays: 7 }, status: "approved", offeredAt: 1, approvedAt: 2, releases: [], ...over,
});

test("amounts: 0.5% and 1% of supply, tranches sum exactly", () => {
  assert.equal(K.amountFor(SUPPLY, 50), 5_000_000n * 10n ** 18n);
  assert.equal(K.amountFor(SUPPLY, 100), 10_000_000n * 10n ** 18n);
  const parts = K.trancheAmounts(1001n, 3);
  assert.deepEqual(parts, [333n, 333n, 335n]);
  assert.equal(parts.reduce((a, x) => a + x, 0n), 1001n);
  assert.equal(K.pct(50), "0.5%");
  assert.equal(K.pct(100), "1%");
});

test("bounds: per deal max 5%, cap max 10%, vesting clamped", () => {
  assert.equal(K.normBps("50", K.MAX_DEAL_BPS), 50);
  assert.equal(K.normBps(501, K.MAX_DEAL_BPS), 0);
  assert.equal(K.normBps(0, K.MAX_DEAL_BPS), 0);
  assert.equal(K.normBps(1001, K.MAX_CAP_BPS), 0);
  assert.deepEqual(K.normVesting({ cliffDays: 999, tranches: 50, trancheDays: 0 }), { cliffDays: 180, tranches: 6, trancheDays: 1 });
  assert.deepEqual(K.normVesting({ tranches: 1, trancheDays: 30 }), { cliffDays: 0, tranches: 1, trancheDays: 0 });
});

test("gate: nothing is released without deployer approval, a post and a verification", () => {
  assert.match(K.dealGate({ status: "offered" }, "approve", "kol"), /deployer/);
  assert.match(K.dealGate({ status: "offered" }, "approve", "owner"), /deployer/);
  assert.equal(K.dealGate({ status: "offered" }, "approve", "deployer"), "");
  assert.match(K.dealGate({ status: "offered" }, "post", "kol"), /not approved/);
  assert.equal(K.dealGate({ status: "approved" }, "post", "kol"), "");
  for (const s of ["offered", "approved", "posted"]) assert.notEqual(K.dealGate({ status: s }, "release", "owner"), "", s);
  assert.equal(K.dealGate({ status: "verified" }, "release", "owner"), "");
  assert.notEqual(K.dealGate({ status: "verified" }, "release", "deployer"), "");
  assert.notEqual(K.dealGate({ status: "posted" }, "verify", "deployer"), "");
  assert.notEqual(K.dealGate({ status: "posted" }, "cancel", "deployer"), "", "a deployer cannot walk away after the KOL posted");
  assert.equal(K.dealGate({ status: "posted" }, "cancel", "owner"), "");
  assert.notEqual(K.dealGate({ status: "paid" }, "cancel", "owner"), "");
});

test("vesting: nothing before the cliff, tranches in order", () => {
  const d = deal({ status: "verified", verifiedAt: 1000 });
  const DAY = 86400;
  assert.match(K.nextTranche(d, 1000 + 7 * DAY - 1).error, /unlocks/);
  const t0 = K.nextTranche(d, 1000 + 7 * DAY);
  assert.equal(t0.error, "");
  assert.equal(t0.index, 0);
  const d1 = { ...d, releases: [{ txHash: "0x1", amount: t0.amount.toString(), at: 0 }] };
  assert.match(K.nextTranche(d1, 1000 + 13 * DAY).error, /unlocks/);
  assert.equal(K.nextTranche(d1, 1000 + 14 * DAY).error, "");
  const d2 = { ...d1, releases: [...d1.releases, { txHash: "0x2", amount: "1", at: 0 }] };
  assert.match(K.nextTranche(d2, 1e12).error, /already/);
  assert.match(K.nextTranche(deal(), 1e12).error, /not verified/);
});

test("ledger: shortfall, secured in approval order, refundable excludes commitments", () => {
  const one = K.amountFor(SUPPLY, 100);
  const deals = [deal({ id: "a", approvedAt: 1 }), deal({ id: "b", kol: CREATOR, approvedAt: 2 })];
  let b = budget({ deposits: [{ txHash: "0xd", amount: (one + one / 2n).toString(), at: 0 }] });
  let l = K.ledgerOf(b, deals);
  assert.equal(BigInt(l.shortfall), one / 2n);
  assert.equal(l.refundable, "0");
  assert.deepEqual([...K.securedIds(b, deals)], ["a"]);
  b = budget({ deposits: [{ txHash: "0xd", amount: (3n * one).toString(), at: 0 }] });
  l = K.ledgerOf(b, deals);
  assert.equal(BigInt(l.refundable), one);
  assert.deepEqual([...K.securedIds(b, deals)].sort(), ["a", "b"]);
  // A pending refund request is promised to the creator: it no longer covers deals.
  b.refunds = [{ id: "r", amount: (2n * one).toString(), requestedAt: 0 }];
  assert.deepEqual([...K.securedIds(b, deals)], ["a"]);
  // Declined/rejected deals free their share; released supply stays counted against the cap.
  const done = [deal({ id: "x", status: "rejected" }), deal({ id: "y", status: "paid", releases: [{ txHash: "0x1", amount: one.toString(), at: 0 }] })];
  l = K.ledgerOf(budget(), done);
  assert.equal(BigInt(l.committed), one);
  assert.equal(l.outstanding, "0");
});

test("cap: approvals cannot exceed the total cap", () => {
  const b = budget({ capBps: 200 });
  assert.ok(K.fitsCap(b, [deal()], K.amountFor(SUPPLY, 100)));
  assert.ok(!K.fitsCap(b, [deal(), deal({ id: "b" })], K.amountFor(SUPPLY, 1)));
});

test("chain move: only what leaves escrow in this token counts, taxed tokens included", () => {
  const moves = [
    { token: TOKEN, from: ESCROW, to: KOL, value: 95n },
    { token: TOKEN, from: ESCROW, to: "0x9999999999999999999999999999999999999999", value: 5n },
    { token: "0x8888888888888888888888888888888888888888", from: ESCROW, to: KOL, value: 1000n },
  ];
  assert.deepEqual(K.moveOf(moves, TOKEN, ESCROW.toLowerCase(), KOL), { left: 100n, received: 95n });
  assert.deepEqual(K.moveOf(moves, TOKEN, CREATOR, ESCROW), { left: 0n, received: 0n });
});

test("messages: the deployer's approval names every number that leaves escrow", () => {
  const m = K.approveMessage(deal(), "TST");
  for (const s of ["d1", "1%", K.amountFor(SUPPLY, 100).toString(), "cliff 7d", "one thread on X", "paid promotion"]) assert.ok(m.includes(s), s);
  assert.notEqual(K.dealActionMessage("post", "d1", "https://a"), K.dealActionMessage("post", "d1", "https://b"));
  assert.match(K.budgetMessage({ chain: "arc", token: TOKEN, perDealBps: 50, capBps: 200, vesting: K.normVesting({}), open: true, issuedAt: 5 }), /up to 0.5%/);
  assert.ok(!/Pad/i.test(Object.values(K).filter((x) => typeof x === "string").join(" ") + K.RULES.join(" ")));
});

test("freshness + amounts round trip", () => {
  assert.ok(K.fresh(1000, 1000 + K.SIG_TTL_SEC));
  assert.ok(!K.fresh(1000, 1001 + K.SIG_TTL_SEC));
  assert.ok(!K.fresh(2000, 1000));
  assert.equal(K.toRaw("1.5", 18), 15n * 10n ** 17n);
  assert.equal(K.toRaw("1,000", 6), 1_000_000_000n);
  assert.equal(K.toRaw("abc", 6), null);
  assert.equal(K.fmtRaw(15n * 10n ** 17n, 18), "1.5");
  assert.equal(K.fmtRaw(1_234_567n * 10n ** 18n, 18), "1,234,567");
  assert.equal(K.normHandleSupply(" kol<x> "), "@kolx");
});

test("reasons are normalised the same way on both sides (they ride in the signed bytes)", () => {
  assert.equal(K.normReason("  no <b>disclosure</b>\r\nsorry "), "no  b disclosure /b   sorry");
  assert.equal(K.normReason("x".repeat(300)).length, 200);
});

test("families: chain keys, addresses, tx ids, budget ids", () => {
  assert.equal(K.familyOfChain("arc"), "evm");
  assert.equal(K.familyOfChain("starknet"), "starknet");
  assert.equal(K.familyOfChain("solana-devnet"), "solana");
  const SOL = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";
  assert.ok(K.isAddrFor("solana", SOL));
  assert.ok(!K.isAddrFor("evm", SOL));
  assert.ok(K.isAddrFor("starknet", "0x0abc"));
  assert.ok(!K.isAddrFor("starknet", "0x0"));
  // Starknet felts compare padded or not; Solana keeps case.
  assert.ok(K.sameAddr("starknet", "0x00ABC", "0xabc"));
  assert.ok(!K.sameAddr("solana", SOL, SOL.toLowerCase()));
  assert.equal(K.showAddr("starknet", "0xabc"), "0x" + "abc".padStart(64, "0"));
  assert.equal(K.budgetIdOf("solana-devnet", SOL), `solana-devnet:${SOL}`);
  assert.equal(K.budgetIdOf("starknet", "0x00AbC"), "starknet:0xabc");
  assert.equal(K.budgetIdOf("arc", TOKEN.toUpperCase().replace("0X", "0x")), `arc:${TOKEN}`);
  assert.ok(K.isTxFor("solana", "5".repeat(88)));
  assert.ok(!K.isTxFor("evm", "5".repeat(88)));
  assert.equal(K.txKey("starknet", "0x00AB"), "0xab");
  assert.equal(K.tokenHref("starknet", "0xabc"), "/terminal/0xabc?chain=starknet");
  assert.equal(K.tokenHref("solana-devnet", SOL), `/token/${SOL}?chain=solana-devnet`);
});

test("starknet moves compare felts by value; solana moves come from balance changes", () => {
  const moves = [{ token: "0x0123", from: "0x00aa", to: "0xbb", value: 7n }];
  assert.deepEqual(K.moveOf(moves, "0x123", "0xaa", "0x000bb", "starknet"), { left: 7n, received: 7n });
  const mint = "So11111111111111111111111111111111111111112";
  const bal = (owner, amount) => ({ mint, owner, uiTokenAmount: { amount: String(amount) } });
  const pre = [bal("ESC", 1000), bal("KOL", 5)];
  const post = [bal("ESC", 900), bal("KOL", 104)]; // 1 withheld as a Token-2022 transfer fee
  assert.deepEqual(K.solanaMove(pre, post, mint, "ESC", "KOL"), { left: 100n, received: 99n });
  // A new token account (no pre balance) still counts what arrived.
  assert.deepEqual(K.solanaMove([bal("C", 50)], [bal("C", 0), bal("ESC", 50)], mint, "C", "ESC"), { left: 50n, received: 50n });
  // Another mint moving is ignored.
  assert.deepEqual(K.solanaMove([{ ...bal("C", 9), mint: "x" }], [], mint, "C", "ESC"), { left: 0n, received: 0n });
});

test("messages carry the payout on the token's chain; Starknet typed data wraps the text", () => {
  const SOL = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";
  const d = deal({ budgetId: `solana-devnet:${SOL}`, payout: SOL });
  assert.ok(K.approveMessage(d, "TST").includes(`paid to: ${SOL}`));
  const o = K.offerMessage({ budgetId: "starknet:0xabc", kol: KOL, payout: "0xdef", handle: "@k", bps: 50, terms: "t", issuedAt: 1 });
  assert.ok(o.includes("paid to: 0x" + "def".padStart(64, "0")));
  const a = K.kolSupplyTypedData("hello");
  const b = K.kolSupplyTypedData("hello!");
  assert.equal(a.domain.name, "UniPad");
  assert.notEqual(a.message.digest, b.message.digest);
  assert.equal(a.message.digest.length, 2 + 62);
});

test("Solana creator lookup offsets match the market layout (viewerRole getProgramAccounts filter)", async () => {
  const S = await import("../lib/sol/padSol.ts");
  const { getBase58Decoder } = await import("@solana/kit");
  const b58 = getBase58Decoder();
  const data = new Uint8Array(S.MARKET_LEN);
  data[0] = 2; // the tag the filter matches as base58 "3"
  for (let i = 0; i < 32; i++) { data[4 + i] = i + 1; data[36 + i] = 200 - i; }
  const m = S.decodeMarket(data);
  assert.equal(String(m.mint), b58.decode(data.slice(4, 36)));
  assert.equal(String(m.creator), b58.decode(data.slice(36, 68)));
  assert.equal(b58.decode(new Uint8Array([2])), "3");
});
