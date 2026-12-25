// Receivers of the Multisender that are no wallets, and what is said about an opening before a launch: node --test
// scripts/inkpad-receivers.test.mjs. (The pages themselves are played through in scripts/inkpad-launchfix.test.mjs.)
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
// (no node answers here: what can be told without one is told)
globalThis.fetch = async () => { throw new Error("no line"); };
const { inkDoubts, inkNoWallets, inkWithout } = await import("../lib/inkpad/receivers.ts"), { inkOpeningDoubt, inkShareWords } = await import("../lib/inkpad/opening.ts"), { HOUSES, UNISWAP } = await import("../lib/inkpad/swap/houses.ts");
const W = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`, TOKEN = { address: "0x17057D3237Fb4848aF4b5822300b90eb253f7beF", symbol: "INKLAUNCH" };
const rows = (...of) => of.map((wallet, i) => ({ wallet, amount: 1n, line: i + 1 }));

test("the token's own address, a burn address, a key that everybody has and the houses that hold the pools are told without a node", async () => {
  const d = await inkDoubts(rows(W(1), TOKEN.address.toLowerCase(), "0x000000000000000000000000000000000000dEaD", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", UNISWAP.manager, HOUSES.calamari.manager.toLowerCase(), "0x4200000000000000000000000000000000000006", W(2)), TOKEN);
  assert.deepEqual(d.map((x) => x.line), [2, 3, 4, 5, 6, 7]);
  assert.equal(d[0].why, "the address of $INKLAUNCH itself. What is sent there is lost."); assert.match(d[1].why, /^that is a zero \/ burn address/); assert.match(d[2].why, /^that is a public test wallet/);
  for (const x of d.slice(3)) assert.equal(x.why, "a contract, not a wallet. Tokens sent there are usually lost.");
});

test("for a launch, whose token does not exist yet, the addresses alone are looked at: no node is asked", async () => {
  const was = globalThis.fetch; let asked = 0; globalThis.fetch = async () => { asked++; throw new Error("no line"); };
  try {
    const d = await inkNoWallets(rows(W(1), "0x000000000000000000000000000000000000dEaD", UNISWAP.manager, W(2), "0xF39FD6e51aad88F6F4ce6aB8827279cffFb92266".toLowerCase())); assert.deepEqual(d.map((x) => [x.line, x.why.slice(0, 26)]), [[2, "that is a zero / burn addr"], [3, "a contract, not a wallet. "], [5, "that is a public test wall"]]);
    assert.deepEqual(await inkNoWallets([]), []); assert.deepEqual(await inkNoWallets(rows(W(1), W(2))), []); assert.equal(asked, 0);
  } finally { globalThis.fetch = was; }
});

test("a list of plain wallets goes on without a word when no node answers", async () => { assert.deepEqual(await inkDoubts(rows(W(1), W(2), W(3)), TOKEN), []); });

test("lines are left out by their number, and the others stay as they were typed", () => {
  assert.equal(inkWithout("a 1\n\nb, 2\r\nc\t3\nd 4", [1, 4]), "\nb, 2\nd 4"); assert.equal(inkWithout("a 1", [1]), ""); assert.equal(inkWithout("a 1\nb 2", []), "a 1\nb 2");
});

test("an opening in the coin that was meant in dollars, and a first buy that gets next to nothing", () => {
  const o = (x) => inkOpeningDoubt({ cap: 3.27, symbol: "ETH", usd: 0, buy: 0, share: null, ...x });
  assert.equal(o({}), ""); assert.equal(o({ cap: 100 }), ""); assert.equal(o({ cap: 5_000, usd: 1_528 }), "", "the page shows the dollars");
  assert.equal(o({ cap: 5_000 }), "This opens at a market cap of 5,000 ETH. No dollar price could be read: the field is in ETH, not in dollars.");
  assert.match(o({ cap: 5_000, symbol: "kBTC" }), /5,000 kBTC/); assert.equal(o({ cap: 5_000, symbol: "USDC", usd: 1 }), "");
  assert.equal(o({ cap: 5_000, usd: 1_528, buy: 0.1, share: 0.0019 }), "The opening buy of 0.1 ETH gets about 0.002% of the supply: the market cap is far too high for it.");
  assert.equal(o({ usd: 1_528, buy: 0.0001, share: 0.003 }), "", "a buy that is small itself"); assert.equal(o({ usd: 1_528, buy: 0.1, share: 2 }), "");
  assert.match(o({ cap: 5_000, buy: 0.1, share: 0.0019 }), /not in dollars\. The opening buy of 0\.1 ETH gets about 0\.002%/);
  assert.deepEqual([0, 0.0019, 0.01, 0.1, 9.994, 12.34].map(inkShareWords), ["About 0.00%", "Less than 0.01%", "About 0.01%", "About 0.10%", "About 9.99%", "About 12.3%"]);
});
