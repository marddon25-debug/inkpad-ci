// Moving everything out of a Starknet account in one transaction (lib/starknet/moveAll.ts): the calls, what they keep,
// and the wiring. The fee-based reserve itself (a 0.2141 STRK account moves) is pinned in starknet-one-account.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { moveAllCalls, onlyTransfersTo, MOVE_MIN_STRK_RESERVE } = await import("../lib/starknet/moveAll.ts");
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const PAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const FROM = "0x0068a99b00d1cf0768d5d2b4d843fa0ce29a9d6546907f315f1e1757b055f408", TO = "0x1234";
const big = (c) => BigInt(c.calldata[1]) + (BigInt(c.calldata[2]) << 128n);

test("moves every token held, STRK last, keeping only what is asked for", () => {
  const calls = moveAllCalls([
    { address: STRK, raw: "9431100373911706000" },
    { address: USDC, raw: "9946921" },
    { address: PAD, raw: "108005099342029750000000" },
    { address: "0x5", raw: "0" },
  ], TO, FROM, { [STRK]: MOVE_MIN_STRK_RESERVE }, STRK);
  assert.deepEqual(calls.map((c) => BigInt(c.contract_address)), [BigInt(USDC), BigInt(PAD), BigInt(STRK)]);
  assert.ok(calls.every((c) => c.entry_point === "transfer" && BigInt(c.calldata[0]) === 0x1234n));
  assert.equal(big(calls[0]), 9946921n);
  assert.equal(big(calls[1]), 108005099342029750000000n);
  assert.equal(big(calls[2]), 9431100373911706000n - MOVE_MIN_STRK_RESERVE);
  assert.ok(onlyTransfersTo(calls, TO));
});

test("a token whose kept part is all of it is left out; nothing kept moves it all", () => {
  const calls = moveAllCalls([{ address: STRK, raw: "1000" }, { address: USDC, raw: "9946921" }], TO, FROM, { [STRK]: 5000n, [USDC]: 45000n }, STRK);
  assert.equal(calls.length, 1);
  assert.equal(big(calls[0]), 9946921n - 45000n);
  assert.equal(big(moveAllCalls([{ address: USDC, raw: "7" }], TO, FROM)[0]), 7n);
  assert.deepEqual(moveAllCalls([{ address: STRK, raw: "5" }], TO, FROM, { [STRK]: 5n }, STRK), []);
});

test("refuses a bad or same destination; u256 split is exact", () => {
  assert.throws(() => moveAllCalls([{ address: STRK, raw: "1" }], "0x0", FROM), /No account to move to/);
  assert.throws(() => moveAllCalls([{ address: STRK, raw: "1" }], "nope", FROM), /No account to move to/);
  assert.throws(() => moveAllCalls([{ address: STRK, raw: "1" }], "0x68a99b00d1cf0768d5d2b4d843fa0ce29a9d6546907f315f1e1757b055f408", FROM), /already your account/);
  const huge = (1n << 130n) + 7n;
  const [c] = moveAllCalls([{ address: STRK, raw: String(huge) }], TO, FROM);
  assert.equal(c.calldata[1], "0x7");
  assert.equal(c.calldata[2], "0x4");
  // a call to anyone else fails the guard the recovery checks before signing
  assert.equal(onlyTransfersTo([{ contract_address: STRK, entry_point: "transfer", calldata: ["0x999", "0x1", "0x0"] }], TO), false);
  assert.equal(onlyTransfersTo([{ contract_address: STRK, entry_point: "approve", calldata: [TO, "0x1", "0x0"] }], TO), false);
});

test("wiring: the move is the card's Recover (old account -> the one account), never a second account in the main view", () => {
  const w = readFileSync(new URL("../components/starknet/VirtualWallet.tsx", import.meta.url), "utf8");
  assert.match(w, /\(await import\("@\/lib\/client\/virtualRecover"\)\)\.recoverEarlierFunds\(/);
  assert.doesNotMatch(w, /<MoveToNew|moveEarlierToNew|lockVirtualStarknet\(\); await unlock/);
  const v = readFileSync(new URL("../lib/client/virtualStarknet.ts", import.meta.url), "utf8");
  assert.doesNotMatch(v, /moveEarlierToNew|newAccountForEarlier/);
  const r = readFileSync(new URL("../lib/client/virtualRecover.ts", import.meta.url), "utf8");
  assert.match(r, /moveEverything\(/);
  assert.doesNotMatch(r, /trustVirtualRecipients/, "no recipient is pre-trusted for it");
});

test("header wallet menu: each EVM / Solana wallet shows its one STARKPad account right under it", () => {
  const s = readFileSync(new URL("../components/wallet/WalletSheet.tsx", import.meta.url), "utf8");
  assert.match(s, /const snVirtual = snConn\?\.wallet\.id === VIRTUAL_WALLET_ID;/);
  assert.match(s, /useEffect\(\(\) => setSpHere\(starkpad && isVirtualHost\(window\.location\.host\)\), \[starkpad\]\);/);
  assert.match(s, /const StarkpadAccountCard = dynamic\(\(\) => import\("@\/components\/starknet\/VirtualWallet"\)\.then\(\(m\) => m\.StarkpadAccountCard\), \{ ssr: false \}\);/);
  assert.doesNotMatch(s, /data-manage-starkpad-account|manageSn/);
});
