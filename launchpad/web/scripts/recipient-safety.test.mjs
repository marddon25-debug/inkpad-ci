// lib/recipientSafety.ts: the one recipient check every send form uses (owner 2026-11-02, after a 2% allocation sent to
// Hardhat #0 was swept in a block).
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const rs = await import("../lib/recipientSafety.ts");
// the generator embeds the public dev mnemonics, so the CI secret scan withholds it: its test skips there, runs here
const GEN_URL = new URL("./gen-public-key-wallets.mjs", import.meta.url);
const gen = existsSync(GEN_URL) ? await import(GEN_URL.href) : null;

test("the generated public-key list matches a fresh derivation (dev mnemonics + keys 1..1000)", (t) => {
  if (!gen) return t.skip("skipped: input withheld from CI (scripts/gen-public-key-wallets.mjs holds mnemonics and is not shipped to the runner)");
  const list = gen.publicKeyWallets();
  assert.equal(list.length, 1050);
  assert.equal(readFileSync(new URL("../lib/generated/publicKeyWallets.ts", import.meta.url), "utf8"), gen.render(list));
});

test("public-key wallets, burn addresses and the sweeper are blocked with no network", () => {
  for (const a of [
    "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", // Hardhat/Anvil #0 (the swept allocation)
    "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", // Anvil #9
    "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf", // private key 1
    "0x90F8bf6A479f320ead074411a4B0e7944Ea8c9C1", // Ganache deterministic #0
  ]) assert.match(rs.recipientBlockReason(a), /public test wallet/, a);
  assert.match(rs.recipientBlockReason("0x0000000000000000000000000000000000000000"), /burn/);
  assert.match(rs.recipientBlockReason("0x000000000000000000000000000000000000dEaD"), /burn/);
  assert.match(rs.recipientBlockReason("0x8a67b5020ee254ef48e3b6a04927f39baf7e408a"), /sweeper/);
  assert.match(rs.recipientBlockReason("0xbbb074f17a54b7673b95cc04506d439d338bde8e"), /sweeper/); // its collector
  assert.equal(rs.recipientBlockReason("0xa6274c9b22C127143B201294EDdc51C344444444"), null); // the owner wallet
  assert.equal(rs.recipientBlockReason("not an address"), null);
  assert.equal(rs.recipientsError(["0xa6274c9b22C127143B201294EDdc51C344444444", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"], (i) => `Line ${i + 1}`).startsWith("Line 2: That is a public test wallet"), true);
  assert.match(rs.solRecipientBlockReason("1nc1nerator11111111111111111111111111111111"), /burn/);
  assert.equal(rs.solRecipientBlockReason("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"), null);
});

test("on-chain verdicts: sweeper delegate blocks, official delegate passes, unknown delegate / token / pool warn", async () => {
  const deleg = (d) => `0xef0100${d.slice(2).toLowerCase()}`;
  const code = {
    "0x1111111111111111111111111111111111111111": "0x", // plain wallet
    "0x2222222222222222222222222222222222222222": deleg("0x8a67b5020ee254ef48e3b6a04927f39baf7e408a"),
    "0x3333333333333333333333333333333333333333": deleg("0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B"),
    "0x4444444444444444444444444444444444444444": deleg("0x9999999999999999999999999999999999999999"),
    "0x5555555555555555555555555555555555555555": "0x6080", // token
    "0x6666666666666666666666666666666666666666": "0x6080", // pool
    "0x7777777777777777777777777777777777777777": "0x6080", // other contract (a Safe)
  };
  const word = `0x${"0".repeat(63)}1`;
  const reader = {
    getCode: async ({ address }) => code[address.toLowerCase()],
    call: async ({ to, data }) => {
      if (to === "0x5555555555555555555555555555555555555555" && data === "0x313ce567") return { data: word };
      if (to === "0x6666666666666666666666666666666666666666" && data === "0x0dfe1681") return { data: word };
      throw new Error("execution reverted");
    },
  };
  const v = Object.fromEntries((await rs.checkRecipients(reader, Object.keys(code))).map((x) => [x.address, x]));
  assert.equal(v["0x1111111111111111111111111111111111111111"].level, "ok");
  assert.equal(v["0x2222222222222222222222222222222222222222"].level, "block");
  assert.equal(v["0x3333333333333333333333333333333333333333"].level, "ok");
  assert.equal(v["0x4444444444444444444444444444444444444444"].level, "warn");
  assert.match(v["0x5555555555555555555555555555555555555555"].reason, /token contract/);
  assert.match(v["0x6666666666666666666666666666666666666666"].reason, /pool/);
  assert.equal(v["0x7777777777777777777777777777777777777777"].level, "ok");
  // a failed read never invents a warning; a public-key wallet is blocked even with the network down
  const down = { getCode: async () => { throw new Error("rpc down"); }, call: async () => { throw new Error("rpc down"); } };
  const d = await rs.checkRecipients(down, ["0x1111111111111111111111111111111111111111", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"]);
  assert.deepEqual(d.map((x) => x.level), ["ok", "block"]);
});
