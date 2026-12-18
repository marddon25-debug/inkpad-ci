import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("token-stats: a Sui/Aptos market off the feed is read from its own object, not 404'd", () => {
  const r = read("app/api/token-stats/route.ts");
  // the Move branch comes before the EVM one and asks the market itself (getMove: null = not a market, errors throw)
  const move = r.indexOf('c.kind === "move"');
  assert.ok(move > 0 && move < r.indexOf("getToken(chain, address)"));
  assert.match(r, /const t = await getMove\(chain, address\);\s*if \(t\) target = \{ chain, family: "move", token: t \};/);
  // a chain error must not turn into "not a launch": no .catch on the Move read
  assert.doesNotMatch(r, /getMove\(chain, address\)\.catch/);
  assert.match(r, /\{ error: "not a launch on this network" \}, \{ status: 404 \}/);
});

test("Move stats: DEV counts the creator plus its bundle wallets, holdings summed", () => {
  const s = read("lib/server/tokenStats.ts");
  const fn = s.slice(s.indexOf("async function moveStats"), s.indexOf("// ─── NEAR"));
  assert.match(fn, /within\(devWalletsFor\(chainKey, t\.address, t\), 6_000\)/);
  assert.match(fn, /s\.devLinkedUnread = !devs\?\.linkedRead;/);
  assert.match(fn, /new Set\(\[canonical\(t\.creator\), \.\.\.\(devs\?\.linked \?\? \[\]\)\.map\(canonical\)\]\)/);
  assert.match(fn, /mine\.reduce\(\(a, h\) => a \+ h\.pct, 0\)/);
  assert.match(fn, /s\.liquidityBase = t\.realBase > 0 \? t\.realBase \* 2 : 0;/);
});

test("market strip: a final 'not a launch' answer stops the 30 s poll", () => {
  const c = read("components/TokenMarketStrip.tsx");
  assert.match(c, /export const NOT_A_LAUNCH = "not a launch on this network";/);
  assert.match(c, /usePoll<Answer>\(url && gone !== url \? url : null/);
  assert.match(c, /if \(url && q\.error === NOT_A_LAUNCH\) setGone\(url\)/);
  // the route and the strip agree on the text
  assert.ok(read("app/api/token-stats/route.ts").includes('"not a launch on this network"'));
});
