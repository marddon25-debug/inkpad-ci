// A trade is never listed under one of the pad's own contracts (lib/server/padActors.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { padContractSet, shownTrader } = await import("../lib/server/padActors.ts");
const ROUTER = "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F", BUNDLER = "0x9e79000000000000000000000000000000a438aa", WALLET = "0x1111111111111111111111111111111111111111";
const cfg = { contracts: { launchpad: "0xD920a16306B13b6C745B0bb61bDd24f3956305F2", padFeeRouter: ROUTER, missing: undefined, zero: "0x0000000000000000000000000000000000000000", padTools: { v3: { bundler: BUNDLER } }, note: "not an address" } };

test("the set holds every address in the chain's contracts, nested ones too, lowercase, never the zero address", () => {
  const s = padContractSet(cfg);
  assert.equal(s.size, 3);
  assert.ok(s.has(ROUTER.toLowerCase()) && s.has(BUNDLER.toLowerCase()));
  assert.equal(padContractSet(null).size, 0);
  assert.equal(padContractSet({}).size, 0);
});
test("a wallet's own trade keeps the wallet", () => {
  assert.equal(shownTrader(WALLET, undefined, padContractSet(cfg)), WALLET);
});
test("a trade the pad recorded under the fee router is shown under the wallet that signed it", () => {
  assert.equal(shownTrader(ROUTER, WALLET, padContractSet(cfg)), WALLET);
  assert.equal(shownTrader(ROUTER.toLowerCase(), WALLET, padContractSet(cfg)), WALLET);
});
test("the router is never shown: no signer read, or a signer that is itself a pad contract, is blank", () => {
  assert.equal(shownTrader(ROUTER, undefined, padContractSet(cfg)), "");
  assert.equal(shownTrader(ROUTER, BUNDLER, padContractSet(cfg)), "");
});

test("bundle buys: each row is the wallet that received the tokens, never the signer or a pad contract", async () => {
  const A = await import("../lib/server/padActors.ts");
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const w = (a) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
  const PAD = "0x" + "a".repeat(40), BUNDLER = "0x" + "b".repeat(40), ROUTER = "0x" + "c".repeat(40), TOKEN = "0x" + "d".repeat(40), OTHER = "0x" + "e".repeat(40);
  const CUT = "0x" + "1".repeat(40), W1 = "0x" + "2".repeat(40), W2 = "0x" + "3".repeat(40), W3 = "0x" + "4".repeat(40), SIGNER = "0x" + "5".repeat(40);
  const ours = new Set([PAD, BUNDLER, ROUTER]);
  const mv = (li, from, to, token = TOKEN) => ({ address: token, topics: [T, w(from), w(to)], logIndex: li });
  // a launch with a bundle: supply cut, then three legs (pad -> bundler, bundler -> wallet), then the fee in another coin
  const logs = [
    mv(1, PAD, CUT),
    { address: PAD, topics: ["0x01"], logIndex: 2 }, mv(3, PAD, BUNDLER), mv(4, BUNDLER, W1),
    { address: PAD, topics: ["0x01"], logIndex: 5 }, mv(6, PAD, BUNDLER), mv(7, BUNDLER, W2),
    { address: PAD, topics: ["0x01"], logIndex: 8 }, mv(9, PAD, BUNDLER), mv(10, BUNDLER, W3),
    mv(11, BUNDLER, CUT, OTHER),
  ];
  const buys = [2, 5, 8].map((logIndex) => ({ logIndex, trader: BUNDLER }));
  const got = A.buyRecipients(logs, TOKEN, buys, ours);
  assert.deepEqual([...got], [[2, W1], [5, W2], [8, W3]]);
  // hex log indexes (a raw node answer) read the same
  assert.deepEqual([...A.buyRecipients(logs.map((l) => ({ ...l, logIndex: "0x" + l.logIndex.toString(16) })), TOKEN, buys, ours)], [[2, W1], [5, W2], [8, W3]]);
  // a leg that bought nothing hands nothing over: it borrows no other leg's wallet
  const short = logs.filter((l) => l.logIndex !== 7);
  assert.deepEqual([...A.buyRecipients(short, TOKEN, buys, ours)], [[2, W1], [8, W3]], "the empty leg stays unanswered and the next keeps its own wallet");
  // a plain buy by a wallet is not looked up; a router buy the pad paid directly has no transfer out of the router
  assert.equal(A.buyRecipients([mv(3, PAD, SIGNER)], TOKEN, [{ logIndex: 2, trader: ROUTER }], ours).size, 0);
  // another token's transfers never answer
  assert.equal(A.buyRecipients(logs, "0x" + "f".repeat(40), buys, ours).size, 0);
  // what the row shows
  assert.equal(A.shownBuyer(BUNDLER, W1, SIGNER, ours), W1);
  assert.equal(A.shownBuyer(BUNDLER, undefined, SIGNER, ours), SIGNER, "no hand-over read: the signer");
  assert.equal(A.shownBuyer(BUNDLER, undefined, undefined, ours), "", "nothing read: the page shows -");
  assert.equal(A.shownBuyer(BUNDLER, ROUTER, undefined, ours), "", "never a pad contract");
  assert.equal(A.shownBuyer(SIGNER, undefined, undefined, ours), SIGNER, "a wallet's own buy is its own");
  assert.equal(A.shownBuyer(SIGNER, W1, undefined, ours), W1, "a buy the signer made for another wallet is that wallet's");

  // the pad buying for two wallets in the launch itself, as on Ink on 18 December 2026: mint, supply cut, burn,
  // launch event, then per wallet [pad -> wallet, buy event], both buys recorded under the signer
  const DEAD = "0x000000000000000000000000000000000000dead", ZERO = "0x" + "0".repeat(40);
  const live = [mv(0, ZERO, PAD), mv(2, PAD, CUT), mv(3, PAD, DEAD), { address: PAD, topics: ["0x01"], logIndex: 4 }, mv(7, PAD, SIGNER), { address: PAD, topics: ["0x02"], logIndex: 8 }, mv(11, PAD, W1), { address: PAD, topics: ["0x02"], logIndex: 12 }];
  const lb = [{ logIndex: 8, trader: SIGNER }, { logIndex: 12, trader: SIGNER }];
  assert.deepEqual([...A.buyRecipients(live, TOKEN, lb, ours)], [[8, SIGNER], [12, W1]]);
  // a plain buy: the nearest transfer before it is the pad paying the buyer
  assert.deepEqual([...A.buyRecipients([mv(1, PAD, SIGNER), { address: PAD, topics: ["0x02"], logIndex: 2 }], TOKEN, [{ logIndex: 2, trader: SIGNER }], ours)], [[2, SIGNER]]);
  // the supply cut is never taken for a buyer: a buy whose nearest transfer went to the dead address has no answer
  assert.equal(A.buyRecipients([mv(2, PAD, CUT), mv(3, PAD, DEAD)], TOKEN, [{ logIndex: 8, trader: SIGNER }], ours).size, 0);
});
