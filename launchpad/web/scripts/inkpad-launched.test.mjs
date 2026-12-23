// A launch in every open list seconds after it landed (lib/inkpad/justLaunched.ts), on a made-up chain and a played clock.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { LAUNCHED, launchWatch } = await import("../lib/inkpad/justLaunched.ts");
const { PAD_TOPIC } = await import("../lib/inkpad/padBook.ts").then((m) => ({ PAD_TOPIC: Object.values(m).find((x) => x?.launched)?.launched }));

const A = "0x00000000000000000000000000000000000000a1", B = "0x00000000000000000000000000000000000000b2", PAD = "0xd920a16306b13b6c745b0bb61bdd24f3956305f2";
const word = (a) => `0x${a.slice(2).padStart(64, "0")}`;
/** One block a second, `down`: nodes that do not answer, `site`: what the site knows by now. */
function world() {
  mock.timers.reset(); mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000_000 });
  const w = { launches: [], site: new Map(), down: new Set(), asked: [], ranges: [], tokens: [], hidden: false, seen: null };
  const head = () => 5_000 + Math.floor((Date.now() - 1_000_000_000) / 1_000);
  globalThis.document = { get visibilityState() { return w.hidden ? "hidden" : "visible"; }, addEventListener: (_, f) => { w.seen = f; }, removeEventListener: () => { w.seen = null; } };
  const node = (i) => async (qs) => {
    w.asked.push(i);
    if (w.down.has(i)) throw new Error("away");
    return qs.map((q) => {
      if (q.method === "eth_blockNumber") return `0x${head().toString(16)}`;
      const [{ address, topics, fromBlock, toBlock }] = q.params;
      assert.deepEqual([address, topics, toBlock], [[PAD], [LAUNCHED], "latest"]);
      const from = Number(fromBlock); w.ranges.push(head() - from + 1);
      return w.launches.filter((l) => l.block >= from && l.block <= head()).map((l) => ({ topics: [LAUNCHED, word(l.token)] }));
    });
  };
  w.launch = (token) => w.launches.push({ block: head(), token });
  w.watch = launchWatch({ pads: [PAD], nodes: [node(0), node(1)], token: async (a) => { w.tokens.push(a); return w.site.get(a) ?? null; } });
  w.pass = async (ms) => { for (let i = 0; i < ms; i += 500) { mock.timers.tick(500); for (let k = 0; k < 12; k++) await Promise.resolve(); } };
  return w;
}
const names = (l) => l.map((t) => t.address);

test("the topic is the pad's own", () => assert.equal(LAUNCHED, PAD_TOPIC));

test("a launch stands in front of the list within one look, and once only when the list has it too", async () => {
  const w = world(), old = [{ address: B }]; let told = 0;
  const off = w.watch.on(() => told++); await w.pass(2_000);
  assert.equal(w.watch.into(old), old, "nothing new: the very same list");
  w.site.set(A, { address: A, symbol: "NEW" }); w.launch(A); await w.pass(5_500);
  assert.deepEqual(names(w.watch.into(old)), [A, B]); assert.equal(told, 1); assert.equal(w.watch.edition(), 1);
  const whole = [{ address: A.toUpperCase().replace("0X", "0x") }, { address: B }]; assert.equal(w.watch.into(whole), whole);
  await w.pass(60_000); assert.deepEqual(w.tokens, [A], "asked of the site once");
  assert.ok(w.ranges[0] > 100 && w.ranges.slice(1).every((n) => n <= 10), `each look reads a few blocks: ${w.ranges}`);
  off(); assert.equal(w.seen, null);
});

test("two launched in one block, the newest first; the one the site does not know yet is asked for again", async () => {
  const w = world(), off = w.watch.on(() => {}); await w.pass(1_000);
  w.launch(B); w.launch(A); w.site.set(A, { address: A }); await w.pass(5_000);
  assert.deepEqual(names(w.watch.into([])), [A]);
  w.site.set(B, { address: B }); await w.pass(2_000);
  assert.deepEqual(names(w.watch.into([])), [A, B]); off();
});

test("a node that does not answer: the next one is asked from where the last look ended", async () => {
  const w = world(), off = w.watch.on(() => {}); await w.pass(11_000);
  w.down.add(0); w.launch(A); w.site.set(A, { address: A }); await w.pass(16_000);
  assert.deepEqual(names(w.watch.into([])), [A]); assert.ok(w.asked.includes(1)); off();
});

test("nothing is asked while nobody looks; back after an hour only the last two minutes are read", async () => {
  const w = world(), off = w.watch.on(() => {}); await w.pass(6_000);
  w.hidden = true; await w.pass(6_000); const n = w.asked.length; await w.pass(60_000); assert.equal(w.asked.length, n);
  mock.timers.tick(3_600_000); w.launch(A); w.site.set(A, { address: A }); w.hidden = false; w.seen(); await w.pass(1_000);
  assert.deepEqual(names(w.watch.into([])), [A]); assert.ok(Math.max(...w.ranges) <= 125, `${Math.max(...w.ranges)} blocks`);
  off(); const m = w.asked.length; await w.pass(30_000); assert.equal(w.asked.length, m, "the page was left");
});
