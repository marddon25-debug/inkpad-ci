// "Your creator fees" card + "My launches": the per-chain adapters in lib/client/creatorFees/*.ts
// (what is claimable, by which call, and why nothing is), checked against the contract calls they
// encode and the house rules: unknown is "-" (null), never $0; holder money is never the creator's;
// UI copy carries no en/em dashes and never the old brand.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { toFunctionSelector } from "viem";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { fromFeeRow, isFeeRecipient, whyNothingFeeRow } = await import("../lib/client/creatorFees/feeRow.ts");
const { fromMoveMarket } = await import("../lib/client/creatorFees/move.ts");
const { fromSolanaMarket } = await import("../lib/client/creatorFees/solana.ts");
const { fromTonMarket, TON_PAYOUT_FLOOR, TON_CLAIM_GAS, TON_MAX_MESSAGES } = await import("../lib/client/creatorFees/ton.ts");
const T = await import("../lib/client/creatorFees/types.ts");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CREATOR = "0xAbCdEf0000000000000000000000000000001234";
const STRANGER = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const QUOTE = "0x3333333333333333333333333333333333333333";
const LOCKER = "0x4444444444444444444444444444444444444444";
const VAULT = "0x5555555555555555555555555555555555555555";
const ROUTER = "0x6666666666666666666666666666666666666666";

const amt = (asset, symbol, decimals, raw, usd) => ({ asset, symbol, decimals, raw: String(raw), usd });
const PAID_SYNCING = { state: "syncing", progress: 0.4, creator: [], creatorUsd: null, platformLp: [], platformLpUsd: null, note: "" };

/** A FeeRow as /api/fees answers (lib/fees.ts), v3 locker launch with fees waiting. */
function row(over = {}) {
  return {
    chain: "arc-mainnet", token: TOKEN, symbol: "PAD", name: "Pad", href: `/token/${TOKEN}?chain=arc-mainnet`,
    lp: {
      state: "ok", venue: "v3", locker: LOCKER,
      amounts: [amt(TOKEN, "PAD", 18, 10n ** 18n, 2), amt(QUOTE, "USDC", 6, 4_000_000n, 4)],
      creatorAmounts: [amt(TOKEN, "PAD", 18, 5n * 10n ** 17n, 1), amt(QUOTE, "USDC", 6, 2_000_000n, 2)],
      usd: { creator: 3, platform: 3, holders: 0 }, splitNote: "50% creator, 50% platform", creatorTo: "creator",
      collect: { kind: "evm", chainId: 5042, to: LOCKER, fn: "collectFees", args: [TOKEN] },
    },
    creator: { vault: null, holdersUnclaimed: null, escrow: null },
    platform: { lpUsd: 3, escrow: null },
    creatorUsd: 3, platformUsd: 3, totalUsd: 6, unread: [], creatorAddress: CREATOR, paid: PAID_SYNCING,
    ...over,
  };
}

test("sameAddr: hex by value (case, Starknet padding), never the zero address; base58/TON exact", () => {
  assert.equal(T.sameAddr(CREATOR, CREATOR.toLowerCase()), true);
  assert.equal(T.sameAddr("0x0123", "0x000000000000000000000000000000000000000000000000000000000000123"), true);
  assert.equal(T.sameAddr("0x0", "0x00"), false);
  assert.equal(T.sameAddr("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"), true);
  assert.equal(T.sameAddr("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "7xkxtg2cw87d97txjsdpbd5jbkhetqa83tzrujosgasu"), false);
  assert.equal(T.sameAddr("", CREATOR), false);
});

test("EVM v3 locker: the creator's share per asset, both paid by ONE collectFees(token) on the locker", () => {
  const v = fromFeeRow(row(), { wallet: CREATOR.toLowerCase(), chainId: 5042 });
  assert.equal(v.isRecipient, true);
  assert.equal(v.items.length, 2);
  assert.deepEqual(v.items.map((i) => [i.source, i.symbol, i.amountRaw]), [["lp-fees", "PAD", String(5n * 10n ** 17n)], ["lp-fees", "USDC", "2000000"]]);
  const acts = T.claimActions(v.items);
  assert.equal(acts.length, 1, "both assets come from one collect");
  assert.equal(acts[0].kind, "evm");
  assert.equal(acts[0].to, LOCKER);
  assert.equal(acts[0].data.slice(0, 10), toFunctionSelector("function collectFees(address)"));
  assert.ok(acts[0].data.toLowerCase().endsWith(TOKEN.slice(2).toLowerCase()), "the token is the argument");
  assert.equal(T.claimableUsd(v), 3);
  assert.equal(v.whyNothing, null);
  // history still syncing: earned / claimed are not shown (null = "-"), and the card says why
  assert.equal(v.earned, null);
  assert.equal(v.claimed, null);
  assert.ok(v.notes.some((n) => /syncing \(40%\)/.test(n)));
});

test("a stranger is not shown the card; a reassigned payee is", () => {
  assert.equal(fromFeeRow(row(), { wallet: STRANGER, chainId: 5042 }).isRecipient, false);
  assert.equal(fromFeeRow(row(), { wallet: undefined, chainId: 5042 }).isRecipient, false);
  assert.equal(isFeeRecipient({ creatorAddress: CREATOR, payees: [STRANGER] }, STRANGER.toUpperCase().replace("0X", "0x")), true);
});

test("paid history synced: claimed = paid to the creator, earned = claimed + claimable now", () => {
  const paid = { state: "synced", progress: 1, creator: [amt(QUOTE, "USDC", 6, 1_000_000n, 1), amt(TOKEN, "PAD", 18, 0n, 0)], creatorUsd: 1, platformLp: [], platformLpUsd: 0, note: "" };
  const v = fromFeeRow(row({ paid }), { wallet: CREATOR, chainId: 5042 });
  assert.deepEqual(v.claimed.map((t) => [t.symbol, t.amountRaw]), [["USDC", "1000000"], ["PAD", "0"]]);
  const e = Object.fromEntries(v.earned.map((t) => [t.symbol, [t.amountRaw, t.usd]]));
  assert.deepEqual(e.USDC, ["3000000", 3]);
  assert.deepEqual(e.PAD, [String(5n * 10n ** 17n), 1]);
});

test("RewardsVault tax: distribute() is a second action; the holders' slice is never counted as the creator's", () => {
  const r = row({
    creator: {
      vault: { address: VAULT, amounts: [amt(TOKEN, "PAD", 18, 10n ** 18n, 2), amt(QUOTE, "USDC", 6, 10_000_000n, 10)], usd: 12, creatorUsd: 6, distribute: true, creatorAmounts: [amt(TOKEN, "PAD", 18, 5n * 10n ** 17n, 1), amt(QUOTE, "USDC", 6, 5_000_000n, 5)] },
      holdersUnclaimed: { amounts: [amt(QUOTE, "USDC", 6, 7_000_000n, 7)], usd: 7 }, escrow: null,
    },
  });
  const v = fromFeeRow(r, { wallet: CREATOR, chainId: 5042 });
  const acts = T.claimActions(v.items);
  assert.equal(acts.length, 2);
  assert.equal(acts[1].to, VAULT);
  assert.equal(acts[1].data, toFunctionSelector("function distribute()"));
  assert.equal(v.items.filter((i) => i.source === "tax").length, 2);
  assert.equal(T.claimableUsd(v), 3 + 6, "LP 3 + vault creator 6; holders' 7 and the vault's non-creator 6 excluded");
  assert.ok(v.notes.some((n) => /holders/i.test(n)));
});

test("Arc v4 hook launch: trading-fee share via the split vault; nothing waiting says why; earned is the hook's lifetime cut", () => {
  const base = row({
    lp: { state: "trade-fee", venue: "", locker: "", amounts: [], usd: { creator: 0, platform: 0, holders: 0 }, splitNote: "" },
    paid: { state: "synced", progress: 1, creator: [amt(QUOTE, "USDC", 6, 9_000_000n, 9)], creatorUsd: 9, platformLp: [], platformLpUsd: 0, note: "" },
  });
  const waiting = fromFeeRow({ ...base, creator: { vault: { address: VAULT, amounts: [], usd: 4, creatorUsd: 4, distribute: true, creatorAmounts: [amt(QUOTE, "USDC", 6, 4_000_000n, 4)] }, holdersUnclaimed: null, escrow: null } }, { wallet: CREATOR, chainId: 5042 });
  assert.deepEqual(waiting.items.map((i) => i.source), ["trade-fee"]);
  assert.equal(waiting.earned[0].amountRaw, "9000000");
  assert.equal(waiting.claimed, null, "the hook's lifetime figure is before the split: claimed is not derivable");
  const idle = fromFeeRow({ ...base, creator: { vault: { address: VAULT, amounts: [], usd: 0, creatorUsd: 0, distribute: false, creatorAmounts: [amt(QUOTE, "USDC", 6, 0n, 0)] }, holdersUnclaimed: null, escrow: null } }, { wallet: CREATOR, chainId: 5042 });
  assert.equal(idle.items.length, 0);
  assert.match(idle.whyNothing, /Accrues on every trade into the launch's split vault/);
  assert.equal(T.claimableUsd(idle), 0, "a read zero is a zero");
});

test("unknown is never $0: no price -> null USD; an unread row -> null total and 'not zero'", () => {
  const noPrice = row({ lp: { ...row().lp, creatorAmounts: [amt(TOKEN, "PAD", 18, 10n ** 18n, null)] } });
  const v = fromFeeRow(noPrice, { wallet: CREATOR, chainId: 5042 });
  assert.equal(v.items[0].usd, null);
  assert.equal(T.claimableUsd(v), null);
  const unread = fromFeeRow(row({ lp: { state: "unread", venue: "v3", locker: LOCKER, amounts: [], usd: { creator: null, platform: null, holders: null }, splitNote: "" }, unread: ["pool fee state"] }), { wallet: CREATOR, chainId: 5042 });
  assert.equal(unread.readable, false);
  assert.equal(T.claimableUsd(unread), null);
  assert.match(unread.whyNothing, /not zero/);
  // an older server with no per-asset creator split: one USD-only line, amount unknown
  const old = row();
  delete old.lp.creatorAmounts;
  const ov = fromFeeRow(old, { wallet: CREATOR, chainId: 5042 });
  assert.deepEqual(ov.items.map((i) => [i.amountRaw, i.usd]), [[null, 3]]);
});

test("community mode: the LP share goes to holders, so it is not offered to the creator", () => {
  const v = fromFeeRow(row({ lp: { ...row().lp, creatorTo: "community", creatorAmounts: [] } }), { wallet: CREATOR, chainId: 5042 });
  assert.equal(v.items.length, 0);
  assert.match(v.whyNothing, /holders \(community mode\)/);
});

test("LP states without anything to claim each say why", () => {
  const why = (state, chain = "arc-mainnet", vault = null) => whyNothingFeeRow(row({ chain, lp: { ...row().lp, state }, creator: { vault, holdersUnclaimed: null, escrow: null } }));
  assert.match(why("on-curve"), /no LP fees until it graduates/);
  assert.match(why("on-curve", "starknet"), /inside every trade/);
  assert.match(why("in-pool"), /compound inside the v2 pair/);
  assert.match(why("burned"), /never be collected/);
  assert.match(why("withdrawn"), /lock was released/);
  assert.match(why("none"), /No locked LP/);
});

test("F-1 escrow: only this wallet's entries; locker entries retry claimEscrow(asset, to), router entries are listed only", () => {
  const entries = [
    { ...amt(QUOTE, "USDC", 6, 1_500_000n, 1.5), contract: LOCKER, holder: CREATOR, kind: "locker" },
    { ...amt(QUOTE, "USDC", 6, 2_000_000n, 2), contract: ROUTER, holder: CREATOR, kind: "router" },
    { ...amt(QUOTE, "USDC", 6, 9_000_000n, 9), contract: LOCKER, holder: STRANGER, kind: "locker" },
  ];
  const v = fromFeeRow(row({ lp: { ...row().lp, creatorAmounts: [] }, creator: { vault: null, holdersUnclaimed: null, escrow: { amounts: [], usd: 3.5, entries } } }), { wallet: CREATOR, chainId: 5042 });
  const esc = v.items.filter((i) => i.source === "escrow");
  assert.equal(esc.length, 2);
  assert.equal(esc[0].claim.data.slice(0, 10), toFunctionSelector("function claimEscrow(address,address)"));
  assert.equal(esc[1].claim, undefined);
  assert.ok(v.notes.some((n) => /router/.test(n)));
});

test("Starknet: the server's collect calls become one starknet action", () => {
  const calls = [{ contract_address: "0x7", entry_point: "collect_lp_fees", calldata: ["0x2"] }];
  const v = fromFeeRow(row({ chain: "starknet", creatorAddress: "0x0000abc", lp: { ...row().lp, collect: { kind: "starknet", calls } } }), { wallet: "0xabc" });
  assert.equal(v.isRecipient, true);
  const acts = T.claimActions(v.items);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].kind, "starknet");
  assert.deepEqual(acts[0].calls, calls);
});

test("Sui / Aptos: nothing ever waits; why says so per route; Sui earned = paid; Aptos earned unknown", () => {
  const base = { vm: "sui", chain: "sui-mainnet", token: "0xm", symbol: "S", creator: "0x0a", earnedRaw: "2500000000", nativeSymbol: "SUI", nativeDecimals: 9, unitUsd: 2, wallet: "0x00a" };
  const s = fromMoveMarket({ ...base, route: { mode: 0, receiver: "0x0a" } });
  assert.equal(s.isRecipient, true);
  assert.equal(s.items.length, 0);
  assert.match(s.whyNothing, /inside every trade/);
  assert.equal(s.earned[0].usd, 5);
  assert.deepEqual(s.claimed, s.earned);
  assert.match(fromMoveMarket({ ...base, route: { mode: 2, receiver: "0x0" } }).whyNothing, /community mode/);
  const recv = fromMoveMarket({ ...base, wallet: "0x0b", route: { mode: 1, receiver: "0x0b" } });
  assert.equal(recv.isRecipient, true, "the reassigned receiver sees it");
  const a = fromMoveMarket({ ...base, vm: "aptos", earnedRaw: null, unitUsd: null, route: null });
  assert.equal(a.earned, null);
  assert.ok(a.notes.some((n) => /Aptos/.test(n)));
  // testnet (no price): a non-zero earned has no USD, not $0
  assert.equal(fromMoveMarket({ ...base, unitUsd: null, route: null }).earned[0].usd, null);
});

test("Solana: unclaimed is claimable by ClaimFees; claimed = all time - unclaimed", () => {
  const i = { chain: "solana-devnet", mint: "Mint1", symbol: "S", market: "Mkt1", creator: "Cre1", treasury: "Tre1", unclaimed: 500_000_000n, allTime: 1_000_000_000n, solUsd: 100, wallet: "Cre1" };
  const v = fromSolanaMarket(i);
  assert.equal(v.isRecipient, true);
  assert.deepEqual(v.items.map((x) => [x.amountRaw, x.usd, x.claim.kind]), [["500000000", 50, "solana"]]);
  assert.equal(v.claimed[0].amountRaw, "500000000");
  const none = fromSolanaMarket({ ...i, unclaimed: 0n, solUsd: null });
  assert.equal(none.items.length, 0);
  assert.match(none.whyNothing, /Accrues in the market/);
  assert.equal(none.earned[0].usd, null, "no price: '-' not $0");
});

test("TON: pays out only from 0.01 TON per bucket; below it says how much and when; one message per curve", () => {
  const i = { chain: "ton-testnet", curve: "EQcurve", symbol: "T", creator: "EQme", creatorFees: TON_PAYOUT_FLOOR - 1n, graduated: false, tonUsd: 5, wallet: "EQme" };
  const low = fromTonMarket(i);
  assert.equal(low.items.length, 0);
  assert.match(low.whyNothing, /at least 0\.01 TON/);
  assert.match(low.whyNothing, /now 0\.0/);
  const ok = fromTonMarket({ ...i, creatorFees: TON_PAYOUT_FLOOR });
  assert.equal(ok.items.length, 1);
  assert.deepEqual([ok.items[0].claim.kind, ok.items[0].claim.to, ok.items[0].claim.amount], ["ton", "EQcurve", String(TON_CLAIM_GAS)]);
  assert.match(fromTonMarket({ ...i, creatorFees: 0n, graduated: true }).whyNothing, /STON\.fi/);
  assert.equal(fromTonMarket({ ...i, wallet: "UQme", same: (a, b) => a.slice(2) === b.slice(2) }).isRecipient, true, "friendly-form equality is the caller's");
  assert.equal(T.chunks([1, 2, 3, 4, 5, 6, 7, 8, 9], TON_MAX_MESSAGES).length, 3);
});

test("helpers: addTotals sums per asset and refuses unknown; settleResults keeps landed hashes", () => {
  const a = [{ asset: "A", symbol: "A", amountRaw: "5", decimals: 0, usd: 1 }];
  assert.deepEqual(T.addTotals(a, [{ asset: "a", symbol: "A", amountRaw: "7", decimals: 0, usd: 2 }]), [{ asset: "A", symbol: "A", amountRaw: "12", decimals: 0, usd: 3 }]);
  assert.equal(T.addTotals(a, [{ asset: "A", symbol: "A", amountRaw: null, decimals: 0, usd: null }]), null);
  assert.equal(T.addTotals(a, null), null);
  const acts = [{ kind: "evm", id: "x", label: "X", chainId: 1, to: "0x", data: "0x" }, { kind: "evm", id: "y", label: "Y", chainId: 1, to: "0x", data: "0x" }];
  const r = T.settleResults(acts, new Map([["x", "0xhash"]]), "Cancelled in the wallet.");
  assert.deepEqual(r.map((x) => [x.id, x.ok, x.hash, x.error ?? ""]), [["x", true, "0xhash", ""], ["y", false, "", "Cancelled in the wallet."]]);
  // claimActions dedupes by id (two items of one collect)
  const act = acts[0];
  assert.equal(T.claimActions([{ claim: act }, { claim: act }, { claim: acts[1] }, {}]).length, 2);
});

test("house rules: the staged creator-fees UI has no en/em dashes and never the old brand", () => {
  const files = [
    "components/fees/CreatorFeesCard.tsx", "components/fees/CreatorFeesEvm.tsx", "components/fees/CreatorFeesStarknet.tsx",
    "components/fees/SuiCreatorFees.tsx", "components/fees/AptosCreatorFees.tsx", "components/fees/SolanaCreatorFees.tsx",
    "components/fees/TonCreatorFees.tsx", "components/fees/MyLaunchesFees.tsx",
    "lib/client/creatorFees/types.ts", "lib/client/creatorFees/feeRow.ts", "lib/client/creatorFees/move.ts",
    "lib/client/creatorFees/solana.ts", "lib/client/creatorFees/ton.ts", "lib/client/creatorFees/runEvm.ts",
    "lib/client/creatorFees/runStarknet.ts", "lib/client/creatorFees/runTon.ts",
  ];
  for (const f of files) {
    const s = fs.readFileSync(path.join(root, f), "utf8");
    assert.ok(!/[–—]/.test(s), `${f}: en/em dash`);
    // the brand as written ("Pad" / "Pad"); the existing module path lib/sol/padSol is not copy
    assert.ok(!/Pad|Pad|PAD/.test(s), `${f}: old brand`);
  }
});
