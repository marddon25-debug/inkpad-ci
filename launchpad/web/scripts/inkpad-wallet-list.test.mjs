// Wallets by the hundred, pasted or from a file (lib/inkpad/walletList.ts): what is read by itself, what is left as it was written,
// and what one press puts right.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { inkListRead, inkListCures, inkListPoint } = await import("../lib/inkpad/walletList.ts"), { inkAirdropParse } = await import("../lib/inkpad/airdrop.ts");
const w = (n) => `0x${n.toString(16).padStart(40, "0")}`, A = w(0xa1), B = w(0xb2), C = w(0xc3), key = (n) => `0x${n.toString(16).padStart(2, "0").repeat(32)}`;
/** A text as it is pasted, and then the presses that are taken, by the beginning of their words: the list as it stands then. */
const press = (t, ...labels) => labels.reduce((list, l) => { const all = inkListCures(list), c = all.find((x) => x.label.startsWith(l)); assert.ok(c, `"${l}" is not among ${JSON.stringify(all.map((x) => x.label))} for ${list}`); return c.text; }, inkListRead(t).text).split("\n");
const offers = (t) => inkListCures(inkListRead(t).text).map((c) => c.label);
const read = (t) => inkListRead(t).text.split("\n"), said = (t) => inkListRead(t).said, wrong = (t, each = "") => inkAirdropParse(inkListRead(t).text, 18, each).problem;

test("a plain list stays as it is", () => {
  assert.deepEqual(read(`${A} 1000\n${B} 250.5\n`), [`${A} 1000`, `${B} 250.5`]); assert.equal(said(`${A} 1000`), ""); assert.deepEqual(read(`${A}\r\n${B}\r${C}`), [A, B, C]); assert.deepEqual(inkListRead(""), { text: "", said: "" });
});
test("commas, tabs, semicolons, quotes: the amount is the one number behind the wallet", () => {
  for (const line of [`${A},1000`, `${A}, 1000`, `${A}\t1000`, `${A};1000`, `"${A}","1000"`, `"${A}";"1000"`, `"${A}"\t"1,000.00"`, `${A} : 1000`, `${A} 1000 INK`, `${A} 1000 $INK`, `Alice,${A},1000`, `user42;${A};1000`, `{"address":"${A}","amount":"1000"},`, `"${A}","1000","No"`, `${A},1000,`])
    assert.equal(Number(inkListRead(line).text.split(" ")[1]), 1000, line);
  assert.deepEqual(read(`"${A}","1,234,567.89"`), [`${A} 1234567.89`]); assert.deepEqual(read(`${A}\t1,000,000`), [`${A} 1000000`]); assert.deepEqual(read(`${A} 1,000,000`), [`${A} 1000000`]);
});
test("headings, numbering, unseen signs and capitals", () => {
  const list = `\ufeffHolderAddress,Balance\n1. ${A} 5\n2. ${B}\u200b 6\n3. ${C}\u00a07`; assert.deepEqual(read(list), [`${A} 5`, `${B} 6`, `${C} 7`]); assert.equal(said(list), "Left out: 1 line without a wallet.");
  assert.deepEqual(read(`17,${A}\n18,${B}\n19,${C}`), [A, B, C]); assert.deepEqual(read(`1 ${A}`), [A]);
  const loud = `0X${"ABCDEF0123".repeat(4)}`; assert.deepEqual(read(loud), [loud.toLowerCase()]); const mixed = "0xa6274c9b22C127143B201294EDdc51C344444444"; assert.deepEqual(read(mixed), [mixed]);
});
test("many wallets in one line", () => {
  assert.deepEqual(read(`${A}, ${B},${C}`), [A, B, C]); assert.deepEqual(read(`["${A}","${B}"]`), [A, B]); assert.deepEqual(read(`${A} 10, ${B} 20`), [`${A} 10`, `${B} 20`]);
});
test("wallets that repeat without an amount are there once; with amounts they are asked about", () => {
  assert.deepEqual(inkListRead(`${A}\n${B}\n${A.toUpperCase().replace("0X", "0x")}\n${A}`), { text: `${A}\n${B}`, said: "Left out: 2 repeated wallets." });
  const t = `${A} 10\n${B} 20\n${A} 5.5`; assert.match(wrong(t), /^Line 3: this wallet is already on the list/); const [add, keep] = inkListCures(inkListRead(t).text);
  assert.deepEqual(add, { label: "Add them up", text: `${A} 15.5\n${B} 20` }); assert.deepEqual(keep, { label: "Keep the first of each", text: `${A} 10\n${B} 20` });
});
test("private keys beside the wallets, as in a file of saved keys, never come onto the list", () => {
  const file = `address,private_key\n${A},${key(0x11)}\n${B},${key(0x22)}`, r = inkListRead(file);
  assert.deepEqual(r, { text: `${A}\n${B}`, said: "Left out: 2 private keys and 1 line without a wallet." }); assert.deepEqual(inkListRead(`${key(0x33)}\n${A}`), { text: A, said: "Left out: 1 private key." }); assert.doesNotMatch(JSON.stringify(inkListRead(`${A} ${key(0x44).slice(2)} 5`)), /44{8}/);
});
test("whatever can be read in two ways stays as it was written, and its line is named", () => {
  for (const [line, says] of [[`${A},120,300,500`, /write the amount without commas/], [`${A} 5 M`, /write the wallet, then the amount/], [`${A} 5k`, /as a number above zero/], [`${A} 0.01 ETH`, /write the wallet/], [`${A} -5`, /as a number above zero/], [`${A} $100`, /as a number above zero/],
    [`${A} 5%`, /as a number above zero/], [`${A} 1e18`, /as a number above zero/], [`500 ${A}`, /not a wallet address/], [`vitalik.eth 100`, /not a wallet address/], [`vitalik.eth`, /not a wallet address/], [`${A},12,500`, /without commas/], [`"${A}","12","500"`, /write the wallet, then the amount/], [`0x12 5`, /not a wallet address/], [`${A} ${B} 100`, /./]])
    assert.match(String(wrong(line)), says, line);
  assert.deepEqual(read(`500 ${A}\n700 ${B}`), [`500 ${A}`, `700 ${B}`]);
});
test("one press for all lines with the same fault", () => {
  const list = inkListRead(`${A} 1,000\n${B} 25,000\nvitalik.eth 5\nfoo.eth 6`).text; assert.match(inkAirdropParse(list, 18).problem, /^Line 1: write the amount without commas/);
  const [thousand, point] = inkListCures(list); assert.equal(thousand.label, "Read 1,000 as 1000"); assert.deepEqual(thousand.text.split("\n").slice(0, 2), [`${A} 1000`, `${B} 25000`]); assert.equal(point.label, "Read 1,000 as 1.000"); assert.equal(point.text.split("\n")[1], `${B} 25.000`);
  assert.deepEqual(inkListCures(`${A} 1,5\n${B} 1,000`).map((c) => c.label), ["Read 1,5 as 1.5"]); assert.deepEqual(inkListCures(`${A} 1,000,000\n${B} 1,000`).map((c) => c.label), ["Read 1,000,000 as 1000000"]);
  assert.deepEqual(inkListCures(thousand.text), [{ label: "Take out these 2 lines", text: `${A} 1000\n${B} 25000` }]); assert.equal(inkListCures(`${A} 5\n0x12`)[0].label, "Take out this line"); assert.deepEqual(inkListCures(`${A} 5\n${B} 6`), []);
  assert.deepEqual(inkListCures(`${A}\n${B}\n${C}`, { own: B.toUpperCase().replace("0X", "0x") }), [{ label: "Take your own wallet out", text: `${A}\n${C}` }]); assert.deepEqual(inkListCures(`${A}\n${B}\n${C}`, { no: new Set([A, C]) }), [{ label: "Take out these 2 wallets", text: B }]);
  const typo = "0xa6274c9b22C127143B201294EDdc51C344444445"; assert.deepEqual(inkListCures(`${typo}\n${A}`), [{ label: "Take out this line", text: A }]);
});
test("thousands, by the other numbers of the same list: commas, points, quotes, spaces and apostrophes", () => {
  for (const [list, want] of [
    [`"HolderAddress","Balance","PendingBalanceUpdate"\n"${A}","1,234,567.89","No"\n"${B}","25,000","No"\n"${C}","12.5","No"`, ["1234567.89", "25000", "12.5"]],
    [`"${A}","1,000"\n"${B}","25,000"\n"${C}","3,500,000"`, ["1000", "25000", "3500000"]], [`${A}\t1,234.56\n${B}\t1,000`, ["1234.56", "1000"]],
    [`Wallet;Menge\n${A};500,50\n${B};1.000\n${C};25.000`, ["500.50", "1000", "25000"]], [`${A};1.000,50\n${B};1.000\n${C};2,5`, ["1000.50", "1000", "2.5"]], [`${A} 1.000.000\n${B} 1.000`, ["1000000", "1000"]], [`${A};0,500\n${B};1.000`, ["0.500", "1000"]],
    [`${A} 1'000'000\n${B} 25\u202f000\n${C} 3\u00a0500,5`, ["1000000", "25000", "3500.5"]], [`${A} 1,5\n${B} 2,25`, ["1.5", "2.25"]], [`${A} 1,00,000\n${B} 5`, ["100000", "5"]],
  ]) { assert.deepEqual(read(list), want.map((n, i) => `${[A, B, C][i]} ${n}`), list); assert.equal(wrong(list), null, list); }
});
test("1,000 and 1.000 are asked about where no other number tells", () => {
  const de = `Wallet;Menge\n${A};500\n${B};1.000\n${C};25.000`; assert.equal(wrong(de), "Line 2: 1.000 can mean 1000 or 1. Pick one."); assert.deepEqual(offers(de), ["Read 1.000 as 1000", "Read 1.000 as 1"]);
  assert.deepEqual(press(de, "Read 1.000 as 1000"), [`${A} 500`, `${B} 1000`, `${C} 25000`]); const [, one] = inkListCures(inkListRead(de).text); assert.deepEqual(inkAirdropParse(one.text, 18).rows.map((r) => r.amount / 10n ** 18n), [500n, 1n, 25n]);
  assert.deepEqual(offers(`"${A}","1,000"\n"${B}","25,000"`), ["Read 1,000 as 1000", "Read 1,000 as 1.000"]); assert.match(String(wrong(`"${A}","1,000"\n"${B}","25,000"`)), /^Line 1: write the amount without commas/, "nobody is dropped");
  assert.deepEqual(offers(`${A} 1.234\n${B} 2.345`), ["Read 1.234 as 1234", "Keep 1.234"]); assert.deepEqual(press(`${A} 1.234\n${B} 2.345`, "Keep 1.234"), [`${A} 1.234`, `${B} 2.345`]);
  // numbers that do not agree say nothing; a rank in front, or a name behind, changes nothing
  assert.deepEqual(read(`${A} 1,5\n${B} 2.5\n${C} 1,000`), [`${A} 1.5`, `${B} 2.5`, `${C} 1,000`]); assert.equal(wrong(`1;${A};1.000\n2;${B};2.500`), "Line 1: 1.000 can mean 1000 or 1. Pick one."); assert.deepEqual(press(`${A} 1,000 INK\n${B} 2,000 INK`, "Read 1,000 as 1000"), [`${A} 1000`, `${B} 2000`]);
});
test("a list that can be sent says what it takes a typed 1.000 for", () => {
  assert.equal(inkListPoint(`${A} 5\n${B} 1.000`), "1.000 is read as 1, not as 1000."); assert.equal(inkListPoint(`${A} 25.125`), "25.125 is read as 25.125, not as 25125."); for (const t of ["", A, `${A} 5`, `${A} 1.0`, `${A} 0.125`, `${A} 1000.125`]) assert.equal(inkListPoint(t), "", t);
});
test("nothing is added up before every number of the wallet is plain", () => {
  assert.deepEqual(press(`${A};10\n${A};20\n${B};1,5\n${B};2,5`, "Add them up"), [`${A} 30`, `${B} 4`]); assert.deepEqual(press(`${A} 1,5\n${A} 2,5\n${B} 1`, "Add them up"), [`${A} 4`, `${B} 1`]);
  assert.deepEqual(offers(`${A} 5\n${A} 1,000`), ["Read 1,000 as 1000", "Read 1,000 as 1.000"]); assert.deepEqual(press(`${A} 5\n${A} 1,000`, "Read 1,000 as 1000", "Add them up"), [`${A} 1005`]); assert.deepEqual(offers(`${A} 5\n${B} 1\n${A}`), ["Keep the first of each"]);
});
test("words that make another number of it: read with one press where they are clear, and never as a token's name", () => {
  assert.deepEqual(press(`${A} 5 Mio.\n${B} 5M\n${C} 2.5 mrd`, "Read 5 Mio. as 5000000"), [`${A} 5000000`, `${B} 5000000`, `${C} 2500000000`]); assert.deepEqual(press(`${A} 5 lakh\n${B} 2 crore`, "Read 5 lakh as 500000"), [`${A} 500000`, `${B} 20000000`]); assert.deepEqual(press(`${A} 1,5 million\n${B} 3 thousand`, "Read 1,5 million as 1500000"), [`${A} 1500000`, `${B} 3000`]);
  for (const n of ["5 mil", "5 T", "3 bio", "0.5 ETH", "1 eth", "0.5 ETHEREUM", "$500", "500$", "5 %", "5 USD", "1,000 million"]) { assert.notEqual(wrong(`${A} ${n}\n${B} 7`), null, n); assert.deepEqual(offers(`${A} ${n}\n${B} 7`), ["Take out this line"], n); }
  assert.deepEqual(press(`${A} 1000 ink\n${B} 2000 ink\n${C} 3000 pepe`, "Read 1000 ink as 1000"), [`${A} 1000`, `${B} 2000`, `${C} 3000 pepe`]);
});
test("two numbers behind a wallet: which one is it? A row that counts one, two, three is not offered first", () => {
  const rank = `${A},1500,1\n${B},900,2\n${C},100,3`; assert.deepEqual(offers(rank), ["Take the first number (1500)", "Read 1500,1 as 1500.1"]); assert.deepEqual(press(rank, "Take the first"), [`${A} 1500`, `${B} 900`, `${C} 100`]);
  const first = `${A},1,500\n${B},2,300\n${C},3,100`; assert.deepEqual(offers(first), ["Take the second number (500)", "Read 1,500 as 1500"]); assert.deepEqual(press(first, "Take the second"), [`${A} 500`, `${B} 300`, `${C} 100`]); assert.deepEqual(press(first, "Read 1,500"), [`${A} 1500`, `${B} 2300`, `${C} 3100`]);
  assert.deepEqual(offers(`1,${A},1500,15\n2,${B},900,9\n3,${C},100,1`), ["Read 1500,15 as 1500.15", "Take the first number (1500)", "Take the second number (15)"]); assert.deepEqual(read(`${A},1500,15%\n${B},900,9%`), [`${A} 1500`, `${B} 900`], "a share says that it is one"); assert.deepEqual(press(`"${A}","12","500"\n"${B}","7","9"`, "Take the second"), [`${A} 500`, `${B} 9`]);
  assert.deepEqual(offers(`"${A}","12","500"\n"${B}","7","9"`), ["Take the first number (12)", "Take the second number (500)"], "cells that are apart are not one number");
});
test("numbers in front of the wallet: the amount with one press; names, days and times are none", () => {
  assert.deepEqual(offers(`500 ${A}\n700 ${B}`), ["Read 500 as the amount"]); assert.deepEqual(press(`500 ${A}\n700 ${B}`, "Read 500"), [`${A} 500`, `${B} 700`]); assert.deepEqual(press(`25,000 ${A}\n30,000 ${B}`, "Read 25,000 as the amount", "Read 25,000 as 25000"), [`${A} 25000`, `${B} 30000`]); assert.deepEqual(press(`"1,500","${A}"\n"900","${B}"`, "Read 1,500 as the amount", "Read 1,500 as 1500"), [`${A} 1500`, `${B} 900`]);
  assert.deepEqual(press(`1,1500,${A}\n2,900,${B}\n3,700,${C}`, "Take the second number (1500)"), [`${A} 1500`, `${B} 900`, `${C} 700`]); assert.deepEqual(read(`2026-12-01,${A},500\n2026-12-02 11:00,${B},600`), [`${A} 500`, `${B} 600`]); assert.deepEqual(read(`Alice ${A} 500\nuser42 ${B} 600`), [`${A} 500`, `${B} 600`]); assert.deepEqual(read(`#1 ${A} 5\n#2 ${B} 6`), [`${A} 5`, `${B} 6`]);
  for (const t of [`5M ${A}\n6M ${B}`, `$500 ${A}\n$600 ${B}`, `5 M ${A}\n6 M ${B}`]) { assert.match(String(wrong(t)), /^Line 1: that is not a wallet address/, t); assert.deepEqual(offers(t), [], t); }
});
test("a number in brackets is an accountant's minus, and a press never empties the list", () => {
  assert.deepEqual(read(`"${A}","(500)"\n"${B}","20"`), [`${A} (500)`, `${B} 20`]); assert.deepEqual(press(`"${A}","(500)"\n"${B}","20"`, "Take out this line"), [`${B} 20`]); for (const t of [`${A} 0`, `${A} -5\n${B} -6`]) assert.deepEqual(offers(t), [], t);
});
test("what comes to a list leaves its lines as they are, and they say nothing about how the new ones are read", () => {
  const stood = `${A} 1.000\n${B} 2.5`, more = (t, was = stood) => inkListRead(`${was}\n${t}`, was);
  assert.equal(more(`${C};1.500,50`).text, `${stood}\n${C} 1500.50`); assert.equal(more(`${C};3.000`).text, `${stood}\n${C};3.000`, "2.5 was typed by somebody, 3.000 came out of a sheet"); assert.deepEqual(more(`${A}\n${C}`, `${A}\n${B}`), { text: `${A}\n${B}\n${C}`, said: "Left out: 1 repeated wallet." });
  assert.equal(more(`${A},1500\n${C},7`).text, `${stood}\n${A} 1500\n${C} 7`); assert.deepEqual(inkListCures(more(`${A},1500`).text).map((c) => c.label), ["Add them up", "Keep the first of each"]);
});
test("lines with more than one wallet are all taken, and that is said", () => {
  const r = inkListRead(`wallet,referrer\n${A},${B}\n${C},${B}`); assert.equal(r.text, [A, B, C].join("\n")); assert.equal(r.said, "2 lines had more than one wallet: all of them are on the list. Left out: 1 repeated wallet and 1 line without a wallet."); assert.equal(said(`["${A}","${B}"]`), "", "one line is a list");
});
test("five hundred lines are read in a moment", () => {
  const t = Array.from({ length: 500 }, (_, i) => `"${w(i + 1)}","${(i + 1) * 1000}"`).join("\n"), from = performance.now(), r = inkListRead(t), list = inkAirdropParse(r.text, 18); inkListCures(r.text);
  assert.equal(list.rows.length, 500); assert.equal(list.problem, null); assert.ok(performance.now() - from < 500, `${performance.now() - from} ms`);
});
