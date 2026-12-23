// The visitor's own wallets in the Bundler (lib/inkpad/ownWallets.ts), the part without a page: what a pasted text or a file has in
// it, how the keys are locked up for the address that brought them in, and what a token's list makes of them. The keys are made here.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { register } from "node:module";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const O = await import("../lib/inkpad/ownWallets.ts"), S = await import("../lib/bundleWalletSet.ts"), { inkFileText } = await import("../lib/inkpad/textFile.ts");

const low = (a) => a.toLowerCase();
const some = (n) => Array.from({ length: n }, () => { const secret = generatePrivateKey(); return { secret, address: privateKeyToAddress(secret) }; });
const keysOf = (t) => O.inkKeysIn(t).keys.map((k) => k.secret);
const ME = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", SEED = `0x${"5a".repeat(32)}`, SEED2 = `0x${"a5".repeat(32)}`;

/** The browser's store: another page of the same browser is the module's own memory forgotten. */
let store;
const browser = (o = {}) => { store = new Map(); globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { o.full?.(k); store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); }, key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } }; };
/** `navigator.locks` as browsers have it: the next one waits. */
const locks = (on) => { let last = Promise.resolve(); Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: on ? { request: (_n, _o, f) => (last = last.then(f, f)) } : undefined }); };
const reload = () => O.forgetOwnWallets();
const have = async (owner, seed = SEED) => [...(await O.inkOwnOpen(owner, seed)).keys()].sort();
const names = (ws) => ws.map((w) => low(w.address)).sort();
beforeEach(() => { browser(); locks(true); reload(); });

test("keys are found however they are written, each once", () => {
  const [a, b, c] = some(3).map((w) => w.secret), bare = (k) => k.slice(2), all = [a, b, c];
  for (const [how, t] of Object.entries({
    "one per line": all.join("\n"), "a Windows file with empty lines": `\r\n${all.join("\r\n\r\n")}\r\n`, "an old Mac's lines": all.join("\r"), "commas": all.join(", "), "spaces": all.join("  "), "semicolons and tabs": `${a};${b}\t${c}`,
    "without 0x": all.map(bare).join("\n"), "in capitals": all.map((k) => `0X${bare(k).toUpperCase()}`).join("\n"), "in quotes": all.map((k) => `"${k}"`).join("\n"), "a JSON list": JSON.stringify(all),
    "a JSON file": JSON.stringify(all.map((privateKey, i) => ({ name: `Wallet ${i}`, privateKey })), null, 2), "with names": all.map((k, i) => `Wallet ${i + 1}: ${k}`).join("\n"), "numbered": all.map((k, i) => `${i + 1}. ${k}`).join("\n"),
    "twice": [...all, ...all.map(bare)].join("\n"), "with signs nobody sees": all.map((k) => `\ufeff${k.slice(0, 20)}\u200b${k.slice(20)}\u00ad`).join("\n"),
  })) assert.deepEqual(keysOf(t), all, how);
});

test("the file that Export keys saves comes back, with the archived ones, and every address beside its key", async () => {
  const ws = some(4), t = ["address,private_key", ...ws.map((w, i) => `${w.address},${w.secret}${i === 3 ? ",archived" : ""}`)].join("\n"), found = O.inkKeysIn(t);
  assert.deepEqual(found.keys, ws.map((w, i) => ({ secret: w.secret, said: low(w.address), line: i + 2 }))); assert.deepEqual(found.broken, []);
  const r = await O.inkOwnRead(found, ME); assert.deepEqual({ ...r, wallets: r.wallets.map((w) => ({ secret: w.secret, address: w.address })) }, { wallets: ws, broken: [], other: [], self: false });
  assert.ok(ws.every((w) => !JSON.stringify(r.wallets).includes(w.secret.slice(2))), "written down as text, a wallet has no key in it"); await O.inkOwnAdd(ME, SEED, r.wallets); reload(); const m = await O.inkOwnOpen(ME, SEED); assert.ok(ws.every((w) => m.get(low(w.address)).secret === w.secret && !JSON.stringify([...m.values()]).includes(w.secret.slice(2))), "nor when it comes back from the store");
});

test("what is no key is named by its line, and nothing of it is taken", async () => {
  const [a] = some(1), short = a.secret.slice(0, 65), long = `${a.secret}0`, tx = `https://explorer.inkonchain.com/tx/0x${"ab".repeat(32)}`, sol = "4".repeat(88);
  const t = O.inkKeysIn([a.secret, short, "hello", long, tx, sol, "12", ""].join("\n")); assert.deepEqual([t.keys.length, t.broken, t.instead], [1, [2, 4, 5, 6], ""]);
  const only = O.inkKeysIn(`${short}\n${long}`); assert.equal(O.inkNoKeys(only, "x"), "Lines 1, 2: not a private key. A key has 64 characters, 0 to 9 and a to f.");
  assert.equal(O.inkNoKeys(O.inkKeysIn(short), short), "Line 1: not a private key. A key has 64 characters, 0 to 9 and a to f.");
  // (64 characters, and still no key: nothing but zeros, or past the last one there is)
  const r = await O.inkOwnRead(O.inkKeysIn([`0x${"0".repeat(64)}`, a.secret, `0x${"f".repeat(64)}`].join("\n")), ME); assert.deepEqual([names(r.wallets), r.broken], [names([a]), [1, 3]]);
  assert.equal(O.inkNoKeys(O.inkKeysIn(a.secret), a.secret), ""); assert.equal(O.inkNoKeys(O.inkKeysIn("0x12"), "0x12"), "", "somebody is still typing"); assert.match(O.inkNoKeys(O.inkKeysIn("my wallets are here"), "my wallets are here"), /^No private key in it\./);
});

test("addresses, a recovery phrase and a file under a password are refused in words", () => {
  const ws = some(3), said = (t) => O.inkNoKeys(O.inkKeysIn(t), t);
  assert.equal(said(ws.map((w) => w.address).join("\n")), "These are addresses. Use the wallets' private keys.");
  const phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident";
  for (const t of [phrase, phrase.split(" ").join("\n"), phrase.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n"), phrase.toUpperCase()]) assert.equal(said(t), "Recovery phrases are not taken here. Use each wallet's private key.");
  const locked = JSON.stringify({ version: 3, id: "x", address: ws[0].address.slice(2), crypto: { ciphertext: "ab".repeat(32), cipher: "aes-128-ctr", kdf: "scrypt", kdfparams: { salt: "cd".repeat(32) }, mac: "ef".repeat(32) } });
  assert.deepEqual(keysOf(locked), [], "its codes are as long as a key"); assert.equal(said(locked), "This file is under a password. Export the private key in your wallet app instead.");
});

test("a key that is not the one of the address beside it, and the connected wallet's own, are left out", async () => {
  const [a, b, c, me] = some(4), t = O.inkKeysIn([`${a.address},${b.secret}`, `${b.address},${b.secret}`, c.secret, me.secret].join("\n"));
  const r = await O.inkOwnRead(t, me.address); assert.deepEqual([names(r.wallets), r.other, r.self], [names([c]), [1], true], "the second line repeats the first one's key");
  assert.equal(O.inkOwnSays(r, { added: 1, here: 0, over: 0 }, true), "1 wallet imported. Line 1: the key belongs to another address. The wallet you are connected with was left out.");
  const again = await O.inkOwnRead(O.inkKeysIn(`${b.address} ${b.secret}\n${a.address} ${c.secret}`), ME); assert.deepEqual([names(again.wallets), again.other], [names([b]), [2]]);
  await assert.rejects(O.inkOwnRead({ keys: Array.from({ length: O.INK_OWN_MAX + 1 }, () => ({ secret: a.secret, said: null, line: 1 })), broken: [], instead: "" }, ME), /^Error: Up to 2,000 wallets at once\.$/);
});

test("locked for the address that brought them in: after a reload its signature opens them, and nothing else does", async () => {
  const ws = some(3); assert.equal(await O.inkOwnAdd(ME, SEED, ws), true); reload();
  assert.deepEqual(await have(ME), names(ws)); assert.equal((await O.inkOwnOpen(ME, SEED)).get(low(ws[1].address)).secret, ws[1].secret); assert.deepEqual(await have(low(ME)), names(ws), "however the address is written"); reload();
  assert.equal(O.inkOwnCount(ME), 3, "how many there are is known before it signs"); assert.equal(O.inkOwnCount(OTHER), 0, "another address is not told of them");
  assert.deepEqual(await have(OTHER), []); assert.deepEqual(await have(OTHER, SEED2), []); assert.deepEqual(await have(ME, SEED2), [], "another signature");
  // (even somebody who moves the box to his own address, with the same seed)
  const [place] = [...store.keys()]; assert.equal(place, `ink:bundle:own:v1:${low(ME)}`); store.set(place.replace(low(ME), low(OTHER)), store.get(place)); assert.deepEqual(await have(OTHER), []);
  // nothing of it can be read in the browser's store
  const all = [...store.values()].join(" ").toLowerCase(); for (const w of ws) for (const x of [w.secret.slice(2), low(w.address).slice(2)]) assert.ok(!all.includes(x)); assert.ok(!all.includes(SEED.slice(2)));
});

test("adding keeps what is there; the same wallet is kept once; each box is locked anew", async () => {
  const [a, b, c] = some(3); await O.inkOwnAdd(ME, SEED, [a, b]); const first = [...store.values()][0]; reload(); await O.inkOwnAdd(ME, SEED, [b, c]); reload();
  assert.deepEqual(await have(ME), names([a, b, c])); assert.equal(O.inkOwnCount(ME), 3); const then = JSON.parse([...store.values()][0]); assert.equal(then.boxes.length, 1); assert.notEqual(then.boxes[0].iv, JSON.parse(first).boxes[0].iv);
  await assert.rejects(O.inkOwnAdd(ME, SEED, Array.from({ length: O.INK_OWN_MAX }, (_, i) => ({ address: `0x${i.toString(16).padStart(40, "0")}`, secret: a.secret }))), /Up to 2,000 imported wallets are kept for one address\. Forget some first\./); reload(); assert.deepEqual(await have(ME), names([a, b, c]), "nothing is lost by it");
});

test("what a signature does not open is never written over, and a damaged box takes nothing with it", async () => {
  const [a, b, c] = some(3); await O.inkOwnAdd(ME, SEED, [a]); reload(); await O.inkOwnAdd(ME, SEED2, [b]); reload();
  assert.equal(O.inkOwnCount(ME), 2); assert.deepEqual(await have(ME, SEED), names([a])); reload(); assert.deepEqual(await have(ME, SEED2), names([b])); reload();
  const place = [...store.keys()][0], v = JSON.parse(store.get(place)); v.boxes.push({ n: 4, iv: "AAAA", ct: "not a box" }, { n: "x" }, null); store.set(place, JSON.stringify(v));
  await O.inkOwnAdd(ME, SEED, [c]); reload(); assert.deepEqual(await have(ME, SEED), names([a, c])); reload(); assert.deepEqual(await have(ME, SEED2), names([b])); assert.equal(JSON.parse(store.get(place)).boxes.length, 3);
  store.set(place, "{broken"); reload(); assert.deepEqual(await have(ME), []); assert.equal(O.inkOwnCount(ME), 0); assert.equal(await O.inkOwnAdd(ME, SEED, [a]), true); reload(); assert.deepEqual(await have(ME), names([a]));
});

for (const on of [true, false]) test(`two tabs that import at once: both sets are kept (${on ? "one waits for the other" : "a browser without locks: whoever comes late starts again"})`, async () => {
  locks(on); const ws = some(6); assert.deepEqual(await Promise.all([0, 1, 2].map((i) => O.inkOwnAdd(ME, SEED, ws.slice(i * 2, i * 2 + 2)))), [true, true, true]);
  reload(); assert.deepEqual(await have(ME), names(ws));
});

test("a browser that keeps nothing: they are there until the page is left, and it is said", async () => {
  const ws = some(2); browser({ full: () => { throw new Error("QuotaExceededError"); } }); assert.equal(await O.inkOwnAdd(ME, SEED, ws), false);
  assert.deepEqual(await have(ME), names(ws)); assert.equal(O.inkOwnCount(ME), 2); assert.equal(O.inkOwnCount(OTHER), 0); assert.match(O.inkOwnSays({ wallets: ws, broken: [], other: [], self: false }, { added: 2, here: 0, over: 0 }, false), /^2 wallets imported\. This browser keeps nothing: they stay until you leave the page\.$/);
  await O.inkOwnForget(ME, SEED, new Set(names(ws.slice(0, 1)))); assert.deepEqual(await have(ME), names(ws.slice(1))); reload(); assert.deepEqual(await have(ME), []);
  delete globalThis.localStorage; assert.equal(await O.inkOwnAdd(ME, SEED, ws), false); assert.deepEqual(await have(ME), names(ws)); assert.equal(O.inkOwnCount(ME), 2);
});

test("forgetting takes them out of the box and out of every list of this address, and of no other", async () => {
  const [a, b, c] = some(3), id = (w) => S.xid(w.address), list = (owner, token) => `${S.setKey("ink-mainnet", owner, token)}:ink`, T1 = `0x${"11".repeat(20)}`, T2 = `0x${"22".repeat(20)}`;
  await O.inkOwnAdd(ME, SEED, [a, b, c]); await O.inkOwnAdd(OTHER, SEED2, [a]);
  const put = (owner, token, active, archived = []) => store.set(list(owner, token), S.serializeSet({ v: 1, active, archived, next: 5 })), of = (owner, token) => { const s = S.parseSet(store.get(list(owner, token))); return [s.active, s.archived, s.next]; };
  put(ME, T1, ["t0", id(a), id(b)], ["t1", id(c)]); put(ME, T2, [id(c)]); put(OTHER, T1, [id(a), "t0"]);
  await O.inkOwnForget(ME, SEED, new Set(names([a, c]))); reload();
  assert.deepEqual(await have(ME), names([b])); assert.deepEqual(of(ME, T1), [["t0", id(b)], ["t1"], 5]); assert.deepEqual(of(ME, T2), [[], [], 5]); assert.deepEqual(of(OTHER, T1), [[id(a), "t0"], [], 5]); reload(); assert.deepEqual(await have(OTHER, SEED2), names([a]));
  await O.inkOwnForget(ME, SEED, new Set(names([b]))); reload(); assert.equal(O.inkOwnCount(ME), 0); assert.ok(!store.has(`ink:bundle:own:v1:${low(ME)}`), "nothing is left of them");
});

test("on a token's list: a wallet that is there under a number is not listed twice, one put away comes back, the rest waits when it is full", () => {
  const ws = some(4), id = (w) => S.xid(w.address), set = { v: 1, active: ["t0", "t1", id(ws[0])], archived: [id(ws[1]), "t2"], next: 3 };
  const j = O.inkOwnJoin(set, ws, new Map([[low(ws[2].address), "t1"]]), 300); assert.deepEqual(j, { set: { v: 1, active: ["t0", "t1", id(ws[0]), id(ws[1]), id(ws[3])], archived: ["t2"], next: 3 }, added: 2, here: 2, over: 0 });
  assert.equal(O.inkOwnSays({ wallets: ws, broken: [], other: [], self: false }, j, true), "2 wallets imported. 2 were here already."); assert.equal(O.inkOwnSays(null, j, true), "2 wallets added. 2 were here already.");
  const n = O.inkOwnJoin(set, ws, new Map([[low(ws[3].address), "t2"]]), 300); assert.deepEqual([n.set.active, n.set.archived, n.added], [["t0", "t1", id(ws[0]), id(ws[1]), id(ws[2]), "t2"], [], 3], "a numbered one that was put away comes back under its number");
  const full = O.inkOwnJoin(set, ws, new Map(), 4); assert.deepEqual([full.set.active, full.set.archived, full.added, full.here, full.over], [["t0", "t1", id(ws[0]), id(ws[1])], ["t2", id(ws[2]), id(ws[3])], 1, 1, 2]);
  assert.match(O.inkOwnSays({ wallets: ws, broken: [], other: [], self: false }, full, true), /2 are under Archived: the list is full\./);
  assert.deepEqual(O.inkOwnJoin(S.emptySet(), ws, new Map(), 300).set.active, ws.map(id)); assert.deepEqual(O.inkOwnOn(set), [ws[0], ws[1]].map((w) => low(w.address)));
  assert.equal(O.inkOwnDrop(set, new Set([low(ws[3].address)])), set, "nothing to take out: the same list"); assert.deepEqual(O.inkOwnDrop(set, new Set(names(ws))), { v: 1, active: ["t0", "t1"], archived: ["t2"], next: 3 });
});

test("a file is read as spreadsheets and wallet apps save it", async () => {
  const [a, b] = some(2).map((w) => w.secret), t = `private_key\r\n${a}\r\n${b}\r\n`, utf16 = (big) => { const u = new Uint8Array(2 + t.length * 2); u.set(big ? [0xfe, 0xff] : [0xff, 0xfe]); for (let i = 0; i < t.length; i++) u[2 + i * 2 + (big ? 1 : 0)] = t.charCodeAt(i); return u; };
  for (const file of [t, `\ufeff${t}`, utf16(false), utf16(true)]) assert.deepEqual(keysOf(await inkFileText(new Blob([file]))), [a, b]);
  await assert.rejects(inkFileText(new Blob([new Uint8Array([0x50, 0x4b, 3, 4])])), /Save it as CSV first/); await assert.rejects(inkFileText(new Blob([new Uint8Array(2_000_001)])), /too large/);
});
