// The Starknet bundle desk's live-log fixes (site.log 2026-12-12, 141 errors) and the u30 round: what the desk accepts,
// how it words refusals, the token shown in every review, wallets from another token, staged "Sell all" and the timing
// line. lib/starknet/deskInput.ts + wiring pins. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const I = await import("../lib/starknet/deskInput.ts");
const F = await import("../lib/starknet/bundleAmounts.ts");
const TOKEN = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd";

test("log 8: wallet numbers in the forms people type", () => {
  for (const t of ["3-10", "3 - 10", "3..10", "3 to 10", "3–10", "#3 - #10", "3 ~ 10"]) assert.deepEqual(F.parseRange(t, 20), [2, 3, 4, 5, 6, 7, 8, 9], t);
  assert.deepEqual(F.parseRange("3 - 5, 15", 20), [2, 3, 4, 14]);
  assert.deepEqual(F.parseRange("all", 4), [0, 1, 2, 3]);
  assert.deepEqual(F.parseRange(" ALL ", 2), [0, 1]);
  assert.deepEqual(F.parseRange("nonsense", 4), []);
});

test("log 8: amounts as typed", () => {
  assert.equal(I.cleanAmount("1,000"), "1000");
  assert.equal(I.cleanAmount("1,000.5"), "1000.5");
  assert.equal(I.cleanAmount("0,5"), "0.5");
  assert.equal(I.cleanAmount("10 STRK"), "10");
  assert.equal(I.cleanAmount(" 2.25 "), "2.25");
  assert.equal(I.cleanAmount(""), "");
  assert.equal(I.cleanAmount("."), "");
  assert.equal(I.cleanAmount("abc"), "");
  // the desk reads every amount through it
  assert.match(read("components/bundle/StarknetDesk.tsx"), /const toUnits = \(v: string, d: number\): bigint => \{ const c = cleanAmount\(v\);/);
});

test("log 1: a pasted link or text is read for the token address; an account is called a wallet", () => {
  assert.equal(I.pickTokenInput(TOKEN), TOKEN);
  assert.equal(I.pickTokenInput(`https://starkpad.fun/token/${TOKEN}?ref=0x12`), TOKEN);
  assert.equal(I.pickTokenInput(`https://terminal.unipad.club/starknet/${TOKEN}`), TOKEN);
  assert.equal(I.pickTokenInput(`  ${TOKEN}  `), TOKEN);
  assert.equal(I.pickTokenInput("hello"), "hello");
  assert.ok(I.isAccountAbi([{ type: "function", name: "__validate__" }]));
  assert.ok(I.isAccountAbi(JSON.stringify([{ name: "is_valid_signature" }])));
  assert.ok(!I.isAccountAbi([{ name: "decimals" }, { name: "transfer" }]));
  const A = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(A, /t = snNormalize\(pickTokenInput\(input\)\)/);
  assert.match(A, /fetch\(withBase\(`\/api\/starknet\/token-check\?address=\$\{t\}`\)/, "the server's read (paid node) before answering");
  assert.match(A, /if \(abi && isAccountAbi\(abi\)\) return \{ error: TOKEN_TEXT\.wallet \};/);
  assert.match(A, /return \{ error: TOKEN_TEXT\.notFound \};/);
  assert.equal(I.TOKEN_TEXT.notFound, "Not found yet. Just launched? Try again in a few seconds.");
});

test("logs 3, 4, 6, 7: gas, empty pool, dry-run wording, planning retry", () => {
  assert.ok(I.isGasShort("not enough STRK for gas: this trade can cost up to 1.20 STRK and the wallet holds 0.01. Fund"));
  assert.ok(I.isGasShort("not enough STRK for this trade and its gas: nothing was sent"));
  assert.ok(!I.isGasShort("reverted on chain"));
  assert.equal(I.poolEmptyText("nobody has bought FOO yet: its pool holds no STRK to sell into"), "The pool has no STRK left to sell into. Nothing was sent");
  assert.equal(I.poolEmptyText("other"), "other");
  // the old pick printed "dry run refused: class_hash:"
  const node = 'RPC: starknet_estimateFee with params {...} 41: Transaction execution error: {"transaction_index":0,"execution_error":{"class_hash":"0x0540d7f5","contract_address":"0x1","selector":"0x15d40a3d6ca2ac30f4031e42be28da9b056fef9bb7357ac5e85627ee876e5ad","error":{"class_hash":"0x7","error":"0x4d6178206275792061742066697273742073656373 (\'Max buy at first secs\')"}}}';
  assert.equal(I.dryRunText(node), "dry run refused: Max buy at first secs: nothing was sent");
  assert.doesNotMatch(I.dryRunText('{"execution_error":{"class_hash":"0x1"}}'), /class_hash/);
  assert.match(I.dryRunText("Contract not found"), /isn't deployed yet/);
  assert.match(I.dryRunText("Account validation failed: invalid signature"), /doesn't sign for this account/);
  assert.match(read("lib/client/starknetPlanBatch.ts"), /if \(\(r\.status === 502 \|\| r\.status === 504\) && attempt < 1\) \{ await wait\(2_000\); continue; \}/);
  const G = read("lib/bundle/snGasFit.ts");
  assert.match(G, /export const SN_BUY_KEEP = SN_GAS_RESERVE \+ SN_COLLECT_RESERVE;/);
  const D = read("components/bundle/StarknetDesk.tsx");
  assert.match(D, /const BUY_RESERVE = SN_BUY_KEEP;/, "desk buys keep the sell AND the collect gas");
  assert.match(D, /const short = res\.filter\(\(l\) => l\.phase === "failed" && isGasShort\(l\.note\)\)/);
  assert.match(D, /sn\.fundAsset\(\{ asset: STRK\.address, source: \{ kind: "owner" \}, legs: ws\.map/, "top-up only from the connected wallet, only the short wallets");
  assert.match(read("lib/client/bundle/starknetAdapter.ts"), /"The pool has no STRK left to sell into\. Nothing was sent"/);
});

test("u30 a: the review names the token; a newer own launch is a warning", () => {
  const now = 1_800_000_000_000;
  assert.equal(I.ageText(now - 30_000, now), "just now");
  assert.equal(I.ageText(now - 5 * 60_000, now), "5 min ago");
  assert.equal(I.ageText(now - 3 * 3600_000, now), "3 h ago");
  assert.equal(I.ageText(now - 2 * 86_400_000, now), "2 d ago");
  assert.equal(I.ageText(null, now), null);
  const OLD = "0x0487ac27aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3d63";
  const mine = [{ token: OLD, symbol: "OLD", at: now - 86_400_000 }, { token: TOKEN, symbol: "NEW", at: now - 5 * 60_000 }];
  assert.match(I.newerLaunchWarning(mine, { address: OLD, symbol: "OLD" }, now), /^You launched \$NEW 5 min ago; this run trades \$OLD \(0x0487…3d63\)/);
  assert.equal(I.newerLaunchWarning(mine, { address: TOKEN, symbol: "NEW" }, now), null);
  assert.equal(I.newerLaunchWarning([], { address: OLD, symbol: "OLD" }, now), null);
  const D = read("components/bundle/StarknetDesk.tsx");
  assert.match(D, /<ReviewPanel r=\{review\} symbol=\{token\.symbol\} decimals=\{token\.decimals\} tok=\{tokenView\} \/>/);
  assert.match(D, /data-desk-review-contract/);
  assert.match(D, /data-desk-token-warning/);
  assert.match(read("lib/server/starknet/creatorTokens.ts"), /\.\.\.\(l\.createdAt \? \{ at: l\.createdAt \} : \{\}\), source: "starkpad" as const/);
});

test("u30 b: other tokens' wallet sets on this browser; keys stay here", () => {
  const P = "bundle:set:v1:starknet:0xowner:";
  const keys = [`${P}0x0abc`, `${P}${TOKEN}`, "bundle:set:v1:starknet:0xother:0x0def", `${P}0x0ABC`, `${P}junk`, "unrelated"];
  assert.deepEqual(I.otherSetTokens(keys, P, TOKEN), ["0x0abc"]);
  const D = read("components/bundle/StarknetDesk.tsx");
  const body = D.slice(D.indexOf("const loadFrom = async"), D.indexOf("const hasStoredImports"));
  assert.match(body, /await saveImported\(mergeImported\(await loadImported\(seed\), found\)\)/, "merged into what this browser holds");
  assert.doesNotMatch(body, /fetch\(/, "nothing is sent to the server");
});

test("u30 c and e: staged Sell all and the timing line", () => {
  assert.equal(I.timingLine({ plannedMs: 4_100, sentMs: 6_300, confirmedMs: 9_800 }), "planned 4.1 s · sent 6.3 s · confirmed 9.8 s");
  const A = read("lib/client/bundle/starknetAdapter.ts");
  const st = A.slice(A.indexOf("export async function stagedSell"));
  assert.match(st, /const amount = final \? h : h \/ BigInt\(parts - r\);/, "round r sells 1/(parts - r) of what is left; the last all of it");
  assert.match(st, /await starknetAdapter\.trade\(\{ token, side: "sell", legs,/, "each part is a normal checked run");
  assert.match(st, /if \(!res\.some\(\(l\) => l\.phase === "done"\)\) \{ stopped =/, "a part that lands nothing stops the rest");
  assert.match(A, /export async function sellPreview/);
  assert.match(A, /if \(go\.length\) p\.onTiming\?\.\(\{ plannedMs: reviewAt - t0, sentMs: sentAt - sendAt, confirmedMs: Date\.now\(\) - sendAt \}\);/);
  const D = read("components/bundle/StarknetDesk.tsx");
  assert.match(D, /if \(pv && !pv\.canPay\)/, "refused when the pool can't pay");
  // owner 2026-12-19: no Continue? box before a staged Sell all; the summary goes on the stage line as the first part starts
  assert.doesNotMatch(D, /window\.confirm\(`\$\{head\}/, "no re-confirm box");
  assert.match(D, /setStage\(head\.split\("\\n"\)\[0\]\);/, "the expected STRK is shown as the sale starts");
  assert.match(D, /data-desk-timing-line>\{timingLine\(timing\)\}/);
});
