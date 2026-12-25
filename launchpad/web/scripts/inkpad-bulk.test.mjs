// Wallets by the hundred: the list field (components/inkpad/InkWalletList.tsx) on the launch form and on the Multisender, and a launch
// that pays five hundred of them. The pages are the app's own, on the made-up Ink of inkpad-launchfix-world.mjs.
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { AIR, all, at, button, calm, draw, E, end, leave, leaveAll, makeInk, ME, pause, press, say, text, TOKEN, type, until, wallet } from "./inkpad-launchfix-world.mjs";

afterEach(async () => { await calm(); leaveAll(); });
after(end);
const who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`, many = (n, from = 1) => Array.from({ length: n }, (_, i) => who(from + i));
const asked = (name) => wallet.asked.filter((q) => q.name === name), file = (t) => new Blob([t]);
/** The two pages that take such a list, each with its field. */
const PAGES = [["the launch form", "components/inkpad/InkLaunchForm.tsx", "InkLaunchForm", "data-ink-drop-list"], ["the Multisender", "components/inkpad/InkAirdrop.tsx", "InkAirdrop", "data-ink-airdrop-list"]];
const list = (h, F) => at(h, F).props.value, said = (h) => say(h, "data-ink-list-said"), wrong = (h) => say(h, "data-ink-airdrop-problem"), count = (h) => say(h, "data-ink-list-count");
const upload = async (h, t) => { at(h, "data-ink-list-file").props.onChange({ target: { files: [file(t)], value: "x" } }); await pause(50); };
const cures = (h) => all(h).filter((e) => e.type === "button" && e.props?.["data-ink-list-cure"] !== undefined).map((b) => text(b).trim());

for (const [name, path, part, F] of PAGES) test(`${name}: a spreadsheet is pasted, a file is taken in, and what was left out of them is said`, async () => {
  await makeInk(); const h = await draw(path, part), [a, b, c] = many(3);
  // out of a spreadsheet: a heading, tabs, commas between thousands
  await type(h, F, `Wallet\tAmount\n${a}\t1,000,000\n${b}\t250.5\n`); assert.equal(list(h, F), `${a} 1000000\n${b} 250.5`); assert.equal(said(h), "Left out: 1 line without a wallet."); assert.equal(count(h), "2 wallets"); assert.equal(wrong(h), "");
  // typed on behind it, sign by sign: nothing is rewritten under one's hands
  await type(h, F, `${list(h, F)}\n`); assert.equal(list(h, F), `${a} 1000000\n${b} 250.5\n`); assert.equal(said(h), "");
  // a file comes to what stands there
  await upload(h, `address,amount\n"${c}","7"\n`); assert.equal(list(h, F), `${a} 1000000\n${b} 250.5\n${c} 7`); assert.equal(count(h), "3 wallets"); assert.equal(said(h), "Left out: 1 line without a wallet.");
  await press(h, "data-ink-list-clear", 20); assert.equal(list(h, F), ""); assert.equal(said(h), ""); assert.equal(at(h, "data-ink-list-count"), undefined);
  // dropped on the field
  let stopped = 0; at(h, F).props.onDrop({ dataTransfer: { files: [file(`${a}\n${b}`)] }, preventDefault() { stopped++; } }); await pause(50); assert.equal(stopped, 1); assert.equal(list(h, F), `${a}\n${b}`);
  // files that are none: said, and the list stays
  for (const [t, why] of [["nothing here", "There is no wallet in this file."], ["PK\u0003\u0004zip", "This is a spreadsheet file. Save it as CSV first."]]) { await upload(h, t); assert.equal(said(h), why); assert.equal(list(h, F), `${a}\n${b}`); }
});

for (const [name, path, part, F] of PAGES) test(`${name}: a file with private keys leaves the keys out, and says so`, async () => {
  await makeInk(); const h = await draw(path, part), key = (n) => `0x${n.toString(16).padStart(64, "9")}`, ws = many(3);
  await upload(h, ["address,private_key", ...ws.map((w, i) => `${w},${key(i + 1)}`)].join("\n")); assert.equal(list(h, F), ws.join("\n")); assert.equal(said(h), "Left out: 3 private keys and 1 line without a wallet.");
  for (let i = 1; i < 4; i++) assert.ok(!JSON.stringify(all(h).map((e) => Object.values(e.props ?? {}).filter((v) => typeof v === "string"))).includes(key(i).slice(2)));
});

for (const [name, path, part, F] of PAGES) test(`${name}: what is wrong with a list is said with one press that puts it right`, async () => {
  await makeInk(); const h = await draw(path, part), [a, b, c] = many(3);
  await type(h, F, `${a} 5\n${b} 1,000\n${c} 2,500`); assert.match(wrong(h), /^Line 2: /); assert.deepEqual(cures(h), ["Read 1,000 as 1000", "Read 1,000 as 1.000"]); await press(h, "Read 1,000 as 1000", 20); assert.equal(list(h, F), `${a} 5\n${b} 1000\n${c} 2500`); assert.equal(wrong(h), "");
  await type(h, F, `${a} 5\n${b} 7\n${a} 2`); assert.match(wrong(h), /^Line 3: /); assert.deepEqual(cures(h), ["Add them up", "Keep the first of each"]); await press(h, "Add them up", 20); assert.equal(list(h, F), `${a} 7\n${b} 7`); assert.equal(wrong(h), "");
  await type(h, F, `${a} 5\n${b.slice(0, 20)} 7`); assert.match(wrong(h), /^Line 2: /); assert.deepEqual(cures(h), ["Take out this line"]); await press(h, "Take out this line", 20); assert.equal(list(h, F), `${a} 5`);
  await type(h, F, many(620).map((w) => `${w} 5`).join("\n")); assert.match(wrong(h), /500/); assert.deepEqual(cures(h), ["Keep the first 500"]); await press(h, "Keep the first 500", 20); assert.equal(list(h, F).split("\n").length, 500); assert.equal(count(h), "500 wallets"); assert.equal(wrong(h), "");
});

for (const [name, path, part, F] of PAGES) test(`${name}: a corrected file comes to the list it was made from, or takes its place with one press`, async () => {
  await makeInk(); const h = await draw(path, part), [a, b, c] = many(3), only = () => at(h, "data-ink-list-only");
  await upload(h, `${a},1000\n${b},2000`); assert.equal(only(), undefined, "no list was there before it");
  await upload(h, `${a},1500\n${b},2000\n${c},5`); assert.equal(list(h, F), `${a} 1000\n${b} 2000\n${a} 1500\n${b} 2000\n${c} 5`); assert.match(wrong(h), /^Line 3: this wallet is already on the list/); assert.equal(text(only()).trim(), "Use only the file");
  await press(h, "data-ink-list-only", 20); assert.equal(list(h, F), `${a} 1500\n${b} 2000\n${c} 5`); assert.equal(wrong(h), ""); assert.equal(only(), undefined);
  // (gone as soon as the list is another one: nothing typed since is taken away by it)
  await upload(h, `${a},7`); assert.ok(only()); await type(h, F, `${list(h, F)}\n`); assert.equal(only(), undefined);
});

for (const [name, path, part, F] of PAGES) test(`${name}: thousands with a point or in quotes are read as such or asked about, and a typed 1.000 is said to be one`, async () => {
  await makeInk(); const h = await draw(path, part), [a, b, c] = many(3), point = () => say(h, "data-ink-list-point");
  await upload(h, `Wallet;Menge\n${a};500\n${b};1.000\n${c};25.000`); assert.equal(wrong(h), "Line 2: 1.000 can mean 1000 or 1. Pick one."); assert.deepEqual(cures(h), ["Read 1.000 as 1000", "Read 1.000 as 1"]); assert.equal(point(), "");
  await press(h, "Read 1.000 as 1000", 20); assert.equal(list(h, F), `${a} 500\n${b} 1000\n${c} 25000`); assert.equal(wrong(h), ""); await press(h, "data-ink-list-clear", 20);
  await upload(h, `"HolderAddress","Balance","PendingBalanceUpdate"\n"${a}","1,234,567.89","No"\n"${b}","25,000","No"\n"${c}","12.5","No"`); assert.equal(list(h, F), `${a} 1234567.89\n${b} 25000\n${c} 12.5`); assert.equal(wrong(h), "");
  // sign by sign
  await type(h, F, a); for (const next of [" ", " 1", " 1.", " 1.0", " 1.00"]) { await type(h, F, a + next); assert.equal(point(), "", next); } await type(h, F, `${a} 1.000`); assert.equal(list(h, F), `${a} 1.000`); assert.equal(wrong(h), ""); assert.equal(point(), "1.000 is read as 1, not as 1000.");
});

test("the launch form: wallets without amounts share out what is picked of the supply, and a list with some amounts can be evened out", async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const h = await draw(PAGES[0][1], PAGES[0][2]), F = PAGES[0][3], says = () => say(h, "data-ink-drop-says"), [a, b] = many(2);
  await upload(h, many(500).join("\n")); assert.equal(count(h), "500 wallets"); assert.equal(says(), "", "how much is not picked yet"); assert.ok(at(h, "data-ink-drop-share"));
  await type(h, "data-ink-drop-pct", "7.5"); await until(() => says(), "what everybody gets", 10_000); assert.match(says(), /^500 wallets get 150,000 each, 7\.5% of the supply/);
  await type(h, F, `${a} 5\n${b}`); assert.match(wrong(h), /Give every wallet an amount, or none of them\./); assert.deepEqual(cures(h), ["Give everybody the same"]); await press(h, "Give everybody the same", 20); assert.equal(list(h, F), `${a}\n${b}`); assert.match(says(), /^2 wallets get 37,500,000 each, 7\.5% of the supply/);
  // one's own wallet is not somebody to give to
  await type(h, F, `${a} 5\n${ME} 5`); assert.match(wrong(h), /that is your own wallet/); await press(h, "Take your own wallet out", 20); assert.equal(list(h, F), `${a} 5`);
});

/** The launch page, filled in, with `text` pasted as its airdrop and a first buy of 0.05 ETH. */
async function ready(C, list, { holders = "" } = {}) {
  C.api["/api/dev/price"] = { usd: 2500, live: true }; const h = await draw(PAGES[0][1], PAGES[0][2]);
  for (const [k, v] of [["name", "Bulk"], ["symbol", "BULK"], ["link", "example.com"]]) await type(h, "data-ink-f", v, k);
  all(h).find((e) => e.props?.type === "file").props.onChange({ target: { files: [{ type: "image/png", size: 9 }], value: "" } }); await until(() => button(h, /^Launch on Ink$/), "the form", 20_000);
  if (holders) { await press(h, "data-ink-adv-toggle", 30); await type(h, "data-ink-tax", "2"); all(at(h, "data-ink-split")).find((e) => e.type === "input").props.onChange({ target: { value: holders } }); await pause(20); }
  await type(h, "data-ink-pool-buy", "0.05"); await type(h, "data-ink-drop-list", list); await until(() => !button(h, /^Launch on Ink$/).props.disabled, () => `it can be launched: ${text(h).slice(-500)}`, 60_000);
  return h;
}
for (const [holders, parts] of [["", 1], ["50", 2]]) test(`a launch with five hundred wallets on its list: every one gets exactly its amount, in ${parts === 1 ? "one transaction" : "two, where holders share the tax"}`, async () => {
  const C = await makeInk(); C.setEth(ME, 10n * E); const ws = many(500), of = (i) => 20_000n + BigInt(i), h = await ready(C, ws.map((w, i) => `${w} ${of(i)}`).join("\n"), { holders });
  await press(h, /^Launch on Ink$/); await until(() => at(h, "data-ink-sent") || all(h).some((e) => e.props?.role === "alert"), () => text(h).slice(0, 600), 240_000);
  assert.equal(say(h, "data-ink-sent"), "Sent to 500 other wallets.", text(h).slice(0, 700)); assert.equal(C.launches().length, 1); const { token } = C.launches()[0];
  assert.deepEqual(ws.map((w) => C.tok(w, token)), ws.map((_, i) => of(i) * E)); assert.equal(asked("send").length, parts); assert.equal(C.allow(ME, AIR, token), 0n, "and no allowance is left standing"); leave(h);
});

test("the Multisender: a file of five hundred is sent as it is written", async () => {
  const C = await makeInk(); C.setTok(ME, 10_000_000n * E); C.setEth(ME, E); const h = await draw(PAGES[1][1], PAGES[1][2]), ws = many(500);
  await type(h, "data-ink-airdrop-token", TOKEN); await until(() => /holds/.test(text(h)), "the token is read", 20_000); await upload(h, ws.map((w, i) => `${w};${i + 1}.25`).join("\r\n")); assert.equal(count(h), "500 wallets");
  await press(h, "data-ink-airdrop-send"); await until(() => text(at(h, "data-ink-airdrop-send")) === "Send airdrop" && !list(h, PAGES[1][3]), () => text(h).slice(-500), 240_000);
  assert.deepEqual(ws.map((w) => C.tok(w)), ws.map((_, i) => (BigInt(i + 1) * 100n + 25n) * E / 100n));
});
