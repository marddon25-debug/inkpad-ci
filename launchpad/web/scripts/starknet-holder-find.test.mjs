// Finding a wallet in a Starknet holder list (owner 2026-12-12: "i bought using this: 0x5023…F215 and it doesn't show
// me the address in holders ... need to include everything and always"): lib/starknet/holderFind.ts, the terminal's
// every-holder list (components/starknet/AllHolders.tsx) and the desk's Holder book search.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { findHolders, hexKey, linkTag, linksByStarknet, parseHolderQuery, parseKnownLinks } from "../lib/starknet/holderFind.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const EVM = "0x5023c546F824b94e6E5f2E311E4d95E108AeF215";
const ACC = "0x04a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f";
const SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SOLACC = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const known = {
  [`evm:1:${EVM.toLowerCase()}`]: ACC,
  [`solana:2:${SOL}`]: { a: SOLACC, c: 0 },
  "evm:1:not-an-address": ACC,
  "evm:1:0x1111111111111111111111111111111111111111": "garbage",
};
const rows = [
  { address: "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", balance: 900 },
  { address: ACC.replace("0x0", "0x"), balance: 12 }, // the holder scan's canonical form (no leading zero)
  { address: SOLACC, balance: 3 },
];

test("remembered STARKPad accounts parse into links; damaged lines are skipped", () => {
  const links = parseKnownLinks(known);
  assert.equal(links.length, 2);
  assert.deepEqual(links.find((l) => l.kind === "evm"), { kind: "evm", source: EVM.toLowerCase(), address: ACC });
  assert.equal(links.find((l) => l.kind === "solana").address, SOLACC);
  assert.deepEqual(parseKnownLinks(null), []);
  assert.deepEqual(parseKnownLinks("x"), []);
});

test("an EVM address finds its STARKPad account's holder row (padding ignored)", () => {
  const links = parseKnownLinks(known);
  const r = findHolders(rows, EVM, links);
  assert.equal(r.rows.length, 1);
  assert.equal(hexKey(r.rows[0].address), hexKey(ACC));
  assert.deepEqual(r.mapped, [hexKey(ACC)]);
  assert.equal(r.note, null);
  // the tag beside the row
  const tag = linksByStarknet(links).get(hexKey(rows[1].address));
  assert.equal(linkTag(tag[0]), "EVM 0x5023…f215");
});

test("an EVM address with no remembered account says why it is not a holder (never a silent empty)", () => {
  const r = findHolders(rows, EVM, []);
  assert.equal(r.rows.length, 0);
  assert.match(r.note, /not a Starknet holder itself/);
  assert.match(r.note, /STARKPad account/);
});

test("an account that holds none now says so", () => {
  const r = findHolders(rows.slice(0, 1), EVM, parseKnownLinks(known));
  assert.equal(r.rows.length, 0);
  assert.match(r.note, /holds none of this token now/);
});

test("Starknet, Solana and partial queries", () => {
  const links = parseKnownLinks(known);
  assert.equal(findHolders(rows, ACC, links).rows.length, 1);
  assert.equal(findHolders(rows, SOL, links).rows[0].address, SOLACC);
  assert.equal(findHolders(rows, "dc7", links).note, "Not an address: paste a Starknet, EVM or Solana address (or 4+ hex digits of one).");
  assert.equal(findHolders(rows, "004dc7", links).rows.length, 1);
  assert.equal(findHolders(rows, "", links).rows.length, 3);
  assert.equal(parseHolderQuery(EVM).kind, "evm");
  assert.equal(parseHolderQuery(ACC).kind, "starknet");
  assert.equal(parseHolderQuery(SOL).kind, "solana");
  assert.equal(parseHolderQuery("hello!").kind, "invalid");
});

test("the terminal lists every holder from the holder book, the desk searches past its filters", () => {
  const all = read("components/starknet/AllHolders.tsx");
  assert.match(all, /\/api\/starknet\/holder-book\?token=/);
  assert.match(all, /data-all-holders/);
  // one tag only: the deployer (owner 2026-12-14); no own-account / EVM tag, no "received", no DEV on bundle wallets
  assert.match(all, /data-holder-deployer>DEV</);
  assert.doesNotMatch(all, /data-holder-evm|>received<|byStarknet/);
  assert.match(all, /Show all/);
  const page = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(page, /<AllHolders token=\{d\.address\}/);
  const desk = read("components/bundle/DeskHolders.tsx");
  assert.match(desk, /find\.trim\(\) \? findHolders\(base, find, links\)\.rows : filterRows/);
  assert.match(desk, /data-holder-find/);
  // the book itself is every balance from the Transfer scan, not only the tape
  const book = read("lib/server/starknet/holderBook.ts");
  assert.match(book, /scanHolders\(launch\?\.token \?\? token, fromBlock, 20_000, Infinity\)/);
});
