// /stocks lists only tokens scripts/stocks-catalog.mjs read on chain. These checks keep a hand
// edit from slipping a lookalike, a stablecoin or a malformed address into the list.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cat = JSON.parse(readFileSync(path.join(web, "lib/generated/stocks.json"), "utf8"));
const src = readFileSync(path.join(web, "lib/stocks.ts"), "utf8");

test("catalog: every entry is a well-formed, unique stock token", () => {
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(cat.verifiedAt));
  const seen = new Set();
  for (const s of cat.stocks) {
    const key = s.chain + ":" + s.address.toLowerCase();
    assert.ok(!seen.has(key), `duplicate ${key}`);
    seen.add(key);
    assert.ok(s.symbol && s.name, `${key} has a symbol and name`);
    if (s.chain === "robinhood") {
      assert.match(s.address, /^0x[0-9a-fA-F]{40}$/);
      assert.equal(s.issuer, "robinhood");
      assert.equal(s.decimals, 18);
    } else {
      assert.equal(s.chain, "solana");
      assert.match(s.address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
      assert.ok(["xstocks", "backpack", "ondo"].includes(s.issuer), `${s.symbol} issuer ${s.issuer}`);
      assert.ok(s.controls, `${s.symbol} carries its on-chain issuer controls`);
    }
  }
  assert.ok(cat.stocks.some((s) => s.chain === "robinhood") && cat.stocks.some((s) => s.chain === "solana"));
});

test("catalog: no stablecoin or wrapped native is listed as a stock", () => {
  const not = new Set(["WETH", "ETH", "USDG", "USDC", "USDe", "SOL", "VIRTUAL"]);
  for (const s of cat.stocks) assert.ok(!not.has(s.symbol), `${s.symbol} is not a stock`);
});

test("pay assets and the Kyber router are the verified addresses", () => {
  assert.match(src, /EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/); // Circle USDC on Solana
  assert.match(src, /0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168/); // USDG on Robinhood Chain (lib/generated/robinhood.json)
  assert.match(src, /KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"/);
});

test("the nav's Stocks entry opens /stocks", () => {
  const nav = readFileSync(path.join(web, "components/Nav.tsx"), "utf8");
  assert.match(nav, /href: "\/stocks", label: "Stocks"/);
});

test("Solana fee leg: a System transfer for SOL, a TransferChecked of the pay token otherwise", async () => {
  const { feeInstruction, WSOL, SYSTEM_PROGRAM, TOKEN_PROGRAM } = await import("../lib/stockSolanaTx.ts");
  const user = "9XrBDeTr6CobcQry1jnrwNNpsYfqjv3vQZARnZMrubTX";
  const to = "FEubtR6kyQc9fXVi5v1KLSYKJ1BymqNdpH8L9vAUdnwy";
  const sol = await feeInstruction(user, { mint: WSOL, decimals: 9, amount: 60_000n, to });
  assert.equal(sol.programAddress, SYSTEM_PROGRAM);
  assert.deepEqual([...sol.data.slice(0, 4)], [2, 0, 0, 0]);
  assert.equal(new DataView(sol.data.buffer).getBigUint64(4, true), 60_000n);
  assert.equal(sol.accounts[0].address, user);
  assert.equal(sol.accounts[1].address, to);
  const usdc = await feeInstruction(user, { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, amount: 6_000n, to });
  assert.equal(usdc.programAddress, TOKEN_PROGRAM);
  assert.equal(usdc.data[0], 12);
  assert.equal(new DataView(usdc.data.buffer).getBigUint64(1, true), 6_000n);
  assert.equal(usdc.data[9], 6);
  assert.equal(usdc.accounts[3].address, user, "the user signs as owner of the source account");
});

test("Solana fee leg: a route that asks any other key to sign is refused", async () => {
  const { buildSwapWithFee } = await import("../lib/stockSolanaTx.ts");
  const user = "9XrBDeTr6CobcQry1jnrwNNpsYfqjv3vQZARnZMrubTX";
  const other = "FEubtR6kyQc9fXVi5v1KLSYKJ1BymqNdpH8L9vAUdnwy";
  const ix = { programId: "11111111111111111111111111111111", accounts: [{ pubkey: other, isSigner: true, isWritable: true }], data: "" };
  await assert.rejects(
    buildSwapWithFee({ user, ixs: { swapInstruction: ix }, fee: null, blockhash: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1n }, lookupTables: {} }),
    /another key/,
  );
});
