// Owner rule (2026-12-06): nothing named Launchy anywhere related to $STARKPAD (card, board row, featured strip,
// terminal header, picker, metadata, API fields). Other Launchy tokens keep their small source tag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { scrubFeatured, STARKPAD_TOKEN } = await import("../lib/starknet/featuredScrub.ts");
const { boardRows } = await import("../lib/starknet/boardRows.ts");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const NO = /launchy/i;
// What Launchy's list hands us for $STARKPAD (worst case: its name in every field).
const raw = (token, extra = {}) => ({
  token, name: "STARKPad", symbol: "STARKPAD", logo: "https://bccmhqyawasrynpraxix.supabase.co/storage/v1/object/public/token-logos/x", source: "launchy",
  url: `https://starklaunchy.fun/token/${token}`, quoteSymbol: "STRK", mcapUsd: 12000, volume24hUsd: 900, change24hPct: 3.1, holders: 210, trades24h: 40,
  createdAt: 1760140800000, lastTradeAt: 1765000000, spark: [[1765000000, 0.001]], ...extra,
});
const OTHER = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd";

test("$STARKPAD's entry (API/card/terminal/picker source) carries no Launchy name, tag or link", () => {
  for (const t of [raw(STARKPAD_TOKEN), raw(STARKPAD_TOKEN, { name: "STARKPad on StarkLaunchy", symbol: "STARKPAD" }), raw(STARKPAD_TOKEN.toUpperCase().replace("0X", "0x"))]) {
    const s = scrubFeatured(t, [STARKPAD_TOKEN]);
    assert.doesNotMatch(JSON.stringify(s), NO);
    assert.equal(s.source, "featured");
    assert.equal(s.url, `/terminal/${t.token}?chain=starknet`);
    assert.equal(s.mcapUsd, 12000); // market numbers kept
  }
});

test("other Launchy tokens keep their source tag", () => {
  const s = scrubFeatured(raw(OTHER, { symbol: "MEME", name: "Meme" }), [STARKPAD_TOKEN]);
  assert.equal(s.source, "launchy");
});

test("$STARKPAD's board row (board, featured strip, Discover) has no Launchy tag; others do", () => {
  const rows = boardRows([scrubFeatured(raw(STARKPAD_TOKEN), [STARKPAD_TOKEN]), raw(OTHER, { symbol: "MEME", name: "Meme" })], [], [STARKPAD_TOKEN], 0.12);
  const sp = rows.find((r) => r.token === STARKPAD_TOKEN);
  assert.doesNotMatch(JSON.stringify(sp), NO);
  assert.equal(sp.source, "featured");
  assert.equal(rows.find((r) => r.token === OTHER).source, "launchy");
});

test("every path $STARKPAD reaches the UI by goes through the scrub, and no surface prints Launchy for it", () => {
  const ext = read("lib/server/starknet/external.ts");
  // (since 2026-12-06 Launchy + Qubyt merge into ONE return, and every entry still passes the scrub)
  assert.match(ext, /return \[\.\.\.launchy, \.\.\.qubyt\]\.filter\(\(t\) => !hidden\(t\.token\)\)\.map\(own\);/);
  assert.equal((ext.match(/^export async function externalTokens/gm) ?? []).length, 1);
  assert.doesNotMatch((() => { const i = ext.indexOf("export async function externalTokens"); return ext.slice(i, ext.indexOf("\n}\n", i)); })(), /\n  return (?!\[\.\.\.launchy, \.\.\.qubyt\]\.filter\(\(t\) => !hidden\(t\.token\)\)\.map\(own\))/);
  assert.match(ext, /FEATURED_TOKENS: string\[\] = \[STARKPAD_TOKEN\]/);
  // the launches API never ships the other pad's url / source label
  assert.match(read("app/api/starknet/launches/route.ts"), /\.map\(\(\{ url: _u, source: _s, \.\.\.t \}\) => t\)/);
  // the board tag shows only for rows whose source is launchy (never "featured")
  const board = read("components/starknet/TerminalBoard.tsx");
  for (const m of board.matchAll(/Launchy/g)) assert.match(board.slice(Math.max(0, m.index - 120), m.index), /r\.source === "launchy"/);
  // card, terminal page + metadata, token picker, OG: no Launchy text at all
  for (const f of ["components/starknet/LaunchBoard.tsx", "app/(site)/terminal/[address]/page.tsx", "app/(site)/terminal/[address]/layout.tsx", "app/(site)/token/[address]/opengraph-image.tsx", "app/api/og/[address]/route.ts", "lib/server/starknet/router.ts"])
    assert.doesNotMatch(read(f).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""), NO, f);
});

// Owner 2026-12-12 (standing rule): the word never appears in ANY UI text, label, title, alt or tooltip; their tokens
// are tagged by venue ("Ekubo"). Internal identifiers (`source === "launchy"`), cache keys and comments may keep it.
test("no page or component prints Launchy: every .tsx under components/ and app/, comments and the source id aside", async () => {
  const { readdirSync } = await import("node:fs");
  const walk = (d) => readdirSync(new URL(`../${d}`, import.meta.url), { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? walk(`${d}/${f.name}`) : f.name.endsWith(".tsx") ? [`${d}/${f.name}`] : []));
  const files = [...walk("components"), ...walk("app")];
  assert.ok(files.length > 50);
  for (const f of files) {
    const code = read(f).replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1").replace(/source === "launchy"/g, "");
    assert.doesNotMatch(code, NO, f);
  }
  assert.match(read("components/starknet/TerminalBoard.tsx"), /r\.source === "launchy" && <span[^>]*>Ekubo<\/span>/);
});
