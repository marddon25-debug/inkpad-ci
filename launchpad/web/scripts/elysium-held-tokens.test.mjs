// 2026-11-11 owner: "what's in the wallet doesn't reflect on the dapp". The Elysium swap picker listed the 60 most traded
// tokens only, so 0x3ab8…e5dc's 160,823 Volta UNIPAD (0x7f89…bc26) never showed there (the token page's Sell box had it).
// The picker now adds every token Portfolio's wallet walk found (/api/wallet holdings); it reads their balances itself
// and sorts held ones first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { heldFromWallet, mergeHeld } from "../lib/elysium/heldTokens.ts";

const UNIPAD = "0x7f89cc7bc518ea8fa54c09d0de8d2722d957bc26";
const KNTQ = "0xf5aace0fe21f94651d3143b0e1cb5c345d9e67d8";
const logo = (a) => `/img/${a.toLowerCase()}`;

test("held tokens from the wallet read: checksummed, each once, only with a balance, logo attached", () => {
  const rows = heldFromWallet({ holdings: [
    { address: UNIPAD, symbol: "UNIPAD", name: "UniPad", balance: 160823, external: true },
    { address: UNIPAD.toUpperCase().replace("0X", "0x"), symbol: "UNIPAD", balance: 160823 },
    { address: KNTQ, symbol: "KNTQ", balance: 0 },
    { address: "not an address", symbol: "X", balance: 5 },
  ] }, logo);
  assert.deepEqual(rows.map((r) => [r.address.toLowerCase(), r.symbol, r.logo]), [[UNIPAD, "UNIPAD", `/img/${UNIPAD}`]]);
  assert.notEqual(rows[0].address, UNIPAD, "checksummed (viem getAddress), as the feed's rows are");
  assert.deepEqual(heldFromWallet({}, logo), []);
  assert.deepEqual(heldFromWallet(null, logo), []);
});

test("merged into the feed: a held token the feed lacks is added, one already listed is not doubled", () => {
  const feed = [{ address: "0x0000000000000000000000000000000000000000", symbol: "HYPE", decimals: 18 }, { address: KNTQ, symbol: "KNTQ", decimals: 18 }];
  const held = heldFromWallet({ holdings: [{ address: UNIPAD, symbol: "UNIPAD", balance: 1 }, { address: KNTQ, symbol: "KNTQ", balance: 2 }] }, logo);
  const m = mergeHeld(feed, held);
  assert.deepEqual(m.map((t) => t.symbol), ["HYPE", "KNTQ", "UNIPAD"]);
  assert.equal(mergeHeld(feed, []), feed, "nothing held: the feed as it is");
});

test("wiring: the swap picker lists the merged tokens, read from the wallet walk when the picker opens", () => {
  const src = readFileSync(new URL("../components/elysium/ElysiumSwapCard.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("tokens={pickerTokens}") && !src.includes("tokens={feed}"));
  assert.ok(src.includes("/api/wallet?chain=elysium-mainnet&address=${account}"));
  assert.ok(src.includes('d.unread.includes("holdings") && ++tries < 8'), "read again while the walk is still running");
  assert.ok(src.includes("if (picking === null || !account || heldFor.current === account.toLowerCase()) return;"), "not on page load");
});

test("the swap card shows a swap only after its success receipt (owner rule 2026-11-08)", () => {
  const src = readFileSync(new URL("../components/elysium/ElysiumSwapCard.tsx", import.meta.url), "utf8");
  // no history row or balance change on the hash (it stayed shown when the swap reverted or never landed)
  assert.ok(!src.includes("optimistic"), "no row posted before landing");
  const send = src.slice(src.indexOf("async function send("), src.indexOf("const needsApprove"));
  assert.ok(send.indexOf("waitElysiumLanded(hash)") < send.indexOf("return hash"), "send returns only after the receipt");
  assert.ok(send.includes('if (r.status !== "success") throw'), "a revert throws");
  const after = src.slice(src.indexOf("setPending((p) => (p.some((x) => x.tx === last)"));
  assert.ok(after.length > 0 && after.indexOf("closeCond(last)") > 0, "the row and the order close follow the landed hash");
});
