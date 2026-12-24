// Relay asked from the site's own server: the door itself (lib/inkpad/server/relayDoor.ts), what the bridge's page may ask through it
// (app/api/ink-bridge), and what Solana's card and "pay from another network" get when it has no time (lib/server/relay.ts,
// app/api/relay). No network: Relay's answers are recordings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./inkpad-server-hook.mjs", import.meta.url));
process.env.VERCEL = "1"; // (there the visitor's address is the one the platform writes)
delete process.env.RELAY_API_KEY;
const DOOR = await import("../lib/inkpad/server/relayDoor.ts");
const PAGE = await import("../app/api/ink-bridge/route.ts");
const S = await import("../lib/server/relay.ts");
const SITE = await import("../app/api/relay/route.ts");
const R = await import("../lib/inkpad/bridge/relay.ts");
const { loose } = await import("../lib/inkpad/bridge/net.ts");
const T = await import("../lib/inkpad/bridge/types.ts");

const fix = (n) => JSON.parse(readFileSync(new URL(`./fixtures/ink-bridge/${n}.json`, import.meta.url), "utf8"));
const SOLANA = fix("solana"), REC = fix("relay"), PRICE = fix("price");
const real = { fetch: globalThis.fetch, now: Date.now }, clock = { on: 0 };
Date.now = () => real.now() + clock.on;
const json = (x, status = 200) => new Response(typeof x === "string" ? x : JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
/** Everything that is asked of Relay, answered by `say`; the rest of the world as the recordings have it. */
async function relay(say, f) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (/\/chains/.test(u)) return json({ chains: SOLANA.chains });
    if (/getLatestBlockhash/.test(String(init?.body))) return json({ result: { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 100 } } });
    if (!u.startsWith("https://api.relay.link/")) throw new TypeError(`nobody was to be asked that: ${u}`);
    asked.push({ door: u.slice(23), body: JSON.parse(init.body), key: init.headers["x-api-key"] }); return say(asked.length, u.slice(23), init);
  };
  try { return [await f(), asked]; } finally { globalThis.fetch = real.fetch; }
}
/** Later: whatever was resting is asked again. */
const later = (ms = 700_000) => { clock.on += ms; };

test("the door: the question as it is, the answer as it came, and no key unless there is one", async () => {
  later(); const [r, asked] = await relay(() => json({ steps: [], x: 1 }), () => DOOR.askRelay("quote", { a: 1 })); assert.deepEqual(r, { status: 200, body: { steps: [], x: 1 } }); assert.deepEqual(asked, [{ door: "quote", body: { a: 1 }, key: undefined }]);
  assert.deepEqual((await relay(() => json({ errorCode: "AMOUNT_TOO_LOW" }, 400), () => DOOR.askRelay("price", {})))[0], { status: 400, body: { errorCode: "AMOUNT_TOO_LOW" } }); assert.deepEqual((await relay(() => json("<html>"), () => DOOR.askRelay("price", {})))[0], { status: 200, body: null }, "no words that read");
});

test("the door: too often is not asked again for twenty seconds, and the lighter question goes on meanwhile", async () => {
  later(); const [r, asked] = await relay((_, door) => (door === "quote" ? json({ message: "Too many" }, 429) : json({ ok: 1 })), async () => {
    const all = [await DOOR.askRelay("quote", {}), await DOOR.askRelay("quote", {}), await DOOR.askRelay("price", {})]; clock.on += 19_000; all.push(await DOOR.askRelay("quote", {})); clock.on += 2_000; all.push(await DOOR.askRelay("quote", {})); return all.map((x) => x.status);
  });
  assert.deepEqual(r, [429, 429, 200, 429, 429]); assert.deepEqual(asked.map((x) => x.door), ["quote", "price", "quote"]);
});

test("the door: a line that broke is tried once more, a wait that ran out is not", async () => {
  later(); const [a, one] = await relay((n) => { if (n === 1) throw new TypeError("fetch failed"); return json({ ok: 1 }); }, () => DOOR.askRelay("quote", {})); assert.equal(a.status, 200); assert.equal(one.length, 2);
  const [b, two] = await relay(() => { throw new TypeError("fetch failed"); }, () => DOOR.askRelay("quote", {})); assert.deepEqual(b, { status: 0, body: null }); assert.equal(two.length, 2);
  const [c, three] = await relay(() => { throw Object.assign(new Error("late"), { name: "TimeoutError" }); }, () => DOOR.askRelay("quote", {})); assert.deepEqual(c, { status: 0, body: null }); assert.equal(three.length, 1);
});

test("the door: a key goes along when there is one; one that Relay refuses is left out for ten minutes, and the visitor notices nothing", async () => {
  later(); process.env.RELAY_API_KEY = " made-up "; const warn = console.warn, warned = []; console.warn = (...x) => warned.push(x.join(" "));
  try {
    const [, asked] = await relay(() => json({ ok: 1 }), () => DOOR.askRelay("quote", {})); assert.deepEqual(asked.map((x) => x.key), ["made-up"]);
    for (const status of [401, 403]) {
      later(); const [r, all] = await relay((n, _, init) => (init.headers["x-api-key"] ? json({ message: "Invalid API key" }, status) : json({ ok: n })), async () => [(await DOOR.askRelay("quote", {})).status, (await DOOR.askRelay("quote", {})).status]);
      assert.deepEqual(r, [200, 200]); assert.deepEqual(all.map((x) => x.key), ["made-up", undefined, undefined]);
    }
    later(); assert.deepEqual((await relay(() => json({ ok: 1 }), () => DOOR.askRelay("quote", {})))[1].map((x) => x.key), ["made-up"], "asked with it again after that");
    assert.equal(warned.length, 2); assert.doesNotMatch(warned.join(" "), /made-up/, "the key is not in the log");
  } finally { delete process.env.RELAY_API_KEY; console.warn = warn; }
});

let who = 0;
const post = (body, ip = `10.0.0.${++who}`) => PAGE.POST(new Request("https://inklauncher.fun/launchpad/api/ink-bridge", { method: "POST", headers: { "x-forwarded-for": ip }, body: typeof body === "string" ? body : JSON.stringify(body) }));
const GOOD = REC["base-ink-usdc-friend"].ask, ZERO = `0x${"0".repeat(40)}`;

test("the bridge's page through the site: this very transfer is asked, with nothing of ours in it, and Relay's words come back as they are", async () => {
  later(); const [r, asked] = await relay(() => json(REC["base-ink-usdc-friend"].body), () => post(GOOD)), a = { ...GOOD, amount: BigInt(GOOD.amount) };
  assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store"); const said = await r.json(); assert.deepEqual(said, { status: 200, body: REC["base-ink-usdc-friend"].body });
  assert.deepEqual(asked, [{ door: "quote", body: R.relayBody(a, loose(a)), key: undefined }]); assert.doesNotMatch(JSON.stringify(asked), /appFee|referrer/i); assert.ok(T.isRoute(R.readRelay(a, said.status, said.body)), "and the page can sign it");
  later(); assert.deepEqual(await (await relay(() => json({}, 429), () => post(GOOD)))[0].json(), { status: 429, body: {} }); assert.deepEqual(await (await relay(() => assert.fail("it rests"), () => post(GOOD)))[0].json(), { status: 429, body: null });
});

test("the bridge's page through the site: nothing else can be asked with it", async () => {
  later(); const none = () => assert.fail("Relay was asked");
  for (const [what, x] of Object.entries({
    "no side is Ink": { ...GOOD, to: 10, get: ZERO }, "both sides are": { ...GOOD, from: 57073, coin: ZERO }, "an unknown chain": { ...GOOD, from: 5 }, "a coin that is not offered": { ...GOOD, coin: `0x${"ab".repeat(20)}` }, "another coin that arrives": { ...GOOD, get: `0x${"ab".repeat(20)}` },
    "no amount": { ...GOOD, amount: "0" }, "a negative one": { ...GOOD, amount: "-5" }, "one that is no number": { ...GOOD, amount: "1e18" }, "more than there is": { ...GOOD, amount: "9".repeat(39) }, "no address": { ...GOOD, recipient: "me" }, "a payer that is none": { ...GOOD, owner: `0x${"1".repeat(39)}` },
    "a list": [GOOD], "nothing": {}, "not even JSON": "{", "far too long": { ...GOOD, note: "x".repeat(3_000) },
  })) { const [r] = await relay(none, () => post(x)); assert.equal(r.status, 400, what); assert.equal(r.headers.get("cache-control"), "no-store"); }
  // what stands beside the transfer goes no further
  const [, asked] = await relay(() => json({}), () => post({ ...GOOD, appFees: [{ recipient: GOOD.owner, fee: "100" }], txs: [{ to: GOOD.owner }] })); assert.deepEqual(Object.keys(asked[0].body).sort(), Object.keys(R.relayBody({ ...GOOD, amount: 1n }, 1)).sort());
});

test("the bridge's page through the site: twelve questions a minute for one visitor, and nobody else pays for that", async () => {
  later(); const [codes, asked] = await relay(() => json({}), async () => { const l = []; for (let i = 0; i < 14; i++) l.push((await post(GOOD, "10.9.9.9")).status); l.push((await post(GOOD, "10.9.9.8")).status); return l; });
  assert.deepEqual(codes, [...Array(12).fill(200), 429, 429, 200]); assert.equal(asked.length, 13);
});

const ME = "0xE1264B8009EA92244bCF861ccBdaB28D81DB9369", WALLET = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", SOL = "1".repeat(32), ETH = { chainId: 57073, currency: ZERO }, SOLS = { chainId: 792703809, currency: SOL };
let n = 0;
const transfer = (out, more = {}) => ({ origin: out ? ETH : SOLS, dest: out ? SOLS : ETH, user: out ? ME : WALLET, recipient: out ? WALLET : ME, amount: out ? "10000000000000000" : "100000000", minDeliver: String(1 + ++n), ...more });

test("Solana's card: the figure comes from Relay's price, and there is nothing in it that could be signed", async () => {
  for (const out of [false, true]) {
    later(); const rec = PRICE[out ? "solana-out" : "solana-in"], [q, asked] = await relay(() => json(rec.body), () => S.quoteRelayTransfer(transfer(out, { look: true })));
    assert.deepEqual(asked.map((x) => x.door), ["price"]); assert.deepEqual([q.look, q.requestId, q.steps], [true, "", { kind: "evm", chainId: out ? 57073 : 792703809, approval: null, txs: [] }]);
    assert.deepEqual([q.in.amount, q.out.amount, q.minOut], [rec.body.details.currencyIn.amount, rec.body.details.currencyOut.amount, rec.body.details.currencyOut.minimumAmount]); assert.ok(q.in.usd > 0 && q.out.usd > 0);
    // a figure for another coin or another amount is none
    for (const change of [(d) => { d.currencyOut.currency.address = `0x${"ab".repeat(20)}`; }, (d) => { d.currencyOut.currency.chainId = 1; }, (d) => { d.currencyOut.minimumAmount = "5"; }, (d) => { d.currencyOut.amount = "0"; }, (d) => { d.currencyIn.currency.address = `0x${"ab".repeat(20)}`; }]) {
      later(); const bent = structuredClone(rec.body); change(bent.details); await assert.rejects(relay(() => json(bent), () => S.quoteRelayTransfer(transfer(out, { look: true }))), /didn't check out|bad Relay/);
    }
    // the press: the other question, and what it says is something to sign
    later(); const [s, two] = await relay(() => json(out ? SOLANA.out : SOLANA.in), () => S.quoteRelayTransfer(transfer(out))); assert.deepEqual(two.map((x) => x.door), ["quote"]); assert.match(s.requestId, /^0x[0-9a-f]{64}$/); assert.equal(s.look, undefined); assert.ok(s.steps.kind === "svm" ? s.steps.tx : s.steps.txs.length === 1);
    assert.deepEqual(Object.keys(two[0].body).sort(), Object.keys(asked[0].body).sort(), "both questions are about the same transfer");
  }
});

test("Relay has no time for the site: the question goes back with the refusal, and the answer that the visitor's browser brings is checked like our own", async () => {
  const busy = () => json({ message: "Too many requests" }, 429), site = async (body, ip = `10.1.0.${++who}`) => { const r = await SITE.POST(new Request("https://inklauncher.fun/launchpad/api/relay", { method: "POST", headers: { "x-forwarded-for": ip, origin: "https://inklauncher.fun", host: "inklauncher.fun" }, body: JSON.stringify(body) })); return [r.status, await r.json(), r.headers.get("cache-control")]; };
  for (const out of [false, true]) {
    later(); const b = { op: "transfer", ...transfer(out) }, [[status, said, kept], asked] = await relay(busy, () => site(b)), good = out ? SOLANA.out : SOLANA.in;
    assert.equal(status, 503); assert.match(said.error, /rate-limiting/); assert.equal(said.ask.door, "quote"); assert.deepEqual(said.ask.question, asked[0].body, "the very same question"); assert.match(String(kept), /no-store/);
    // it comes back with the answer: Relay is not asked by us, and the quote is the one we would have made
    const [[ok, one], none] = await relay(() => assert.fail("asked again"), () => site({ ...b, answer: { status: 200, body: good } })); assert.equal(ok, 200, one.error); assert.equal(none.length, 0); assert.match(one.quote.requestId, /^0x[0-9a-f]{64}$/); assert.ok(one.quote.steps.tx || one.quote.steps.txs.length === 1);
    // a changed one is refused, whoever changed it
    const bent = structuredClone(good); bent.protocol.v2.orderData.output.payments[0].recipient = out ? "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" : `0x${"ab".repeat(20)}`;
    const [[bad, no]] = await relay(() => assert.fail("asked again"), () => site({ ...b, answer: { status: 200, body: bent } })); assert.equal(bad, 502); assert.match(no.error, /pays for another order/);
    for (const answer of [{ status: 200, body: null }, { status: 200, body: "x" }, { status: 429, body: null }, { status: 0 }]) { const [[s, x]] = await relay(() => assert.fail("asked again"), () => site({ ...b, answer })); assert.ok(s >= 400 && x.error && !x.quote && !x.ask, JSON.stringify(answer)); }
    // what one visitor brought is nobody else's: the next question is ours to ask again
    later(); const [[again], own] = await relay(() => json(good), () => site(b)); assert.equal(again, 200); assert.equal(own.length, 1);
  }
  // the figure as well, by the lighter question
  later(); const [[, said]] = await relay(busy, () => site({ op: "transfer", ...transfer(true, { look: true }) })); assert.equal(said.ask.door, "price");
});
process.on("exit", () => { Date.now = real.now; });
