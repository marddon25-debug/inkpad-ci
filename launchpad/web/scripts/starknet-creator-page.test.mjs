// The creator page (owner 2026-12-06): the wallet's own tokens (STARKPad launches + Launchy-factory tokens), one Claim
// each, Claim all for 2+, simple. Pinned: one claim path (useCreatorFees, shared with the token card), amounts from the
// dry run, the connected wallet pays/receives, Claimed after the receipt, the empty / disconnected states, the menu
// link, and the Launchy creator index's event parsing (who created what, from MemecoinCreated).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const read = (p) => readFileSync(WEB + p, "utf8");
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--experimental-transform-types", "--no-warnings", "--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }).trim().split("\n").at(-1));

test("page: simple list, one claim path, Claim all for 2+, empty and disconnected states, no emojis", () => {
  const p = read("app/(site)/starknet/creator/page.tsx");
  assert.match(p, /useCreatorFees\(t\.token, bump\)/, "each row uses the shared claim hook");
  assert.match(p, /ready\.length >= 2 && \(/);
  assert.match(p, /sendClaims\(conn, ready\.flatMap\(\(f\) => claimCalls\(f as CreatorFeesJson & \{ call: SnCallJson \}\)\)\)/, "Claim all = the rows' own dry-run-checked calls in ONE transaction");
  assert.match(p, /if \(r\.state === "succeeded"\) \{ toast/, "success only after the receipt");
  assert.match(p, /No tokens created by this wallet\./);
  assert.match(p, /<Link href="\/starknet#launch"[^>]*>Launch a token<\/Link>/);
  assert.match(p, /<StarknetConnect \/>/);
  assert.match(p, /href=\{starknetTokenHref\(t\.token\)\}/);
  assert.doesNotMatch(p, /chart|history|<table/i, "nothing else on the page");
  assert.doesNotMatch(p, /\p{Extended_Pictographic}/u);
  const ui = p.slice(p.indexOf("function Row(")).replace(/source: "starkpad" \| "launchy"/g, "");
  assert.doesNotMatch(ui, /launchy/i, "no other launchpad named in the UI");
  const pg = read("app/(site)/starknet/page.tsx");
  assert.match(pg, /<Link role="menuitem" href="\/starknet\/creator"[^\n]*>Claim creator fees<\/Link>/, "More menu: Claim creator fees, first");
  assert.doesNotMatch(pg, /data-claim-fees/, "the intro banner (and its button) left on 2026-12-09; the More menu keeps the link");
  assert.match(read("components/starknet/LaunchSuccess.tsx"), /data-claim-hint[\s\S]*href="\/starknet\/creator"/, "success screen points creators to their fees");
  const h = read("components/starknet/useCreatorFees.ts");
  assert.match(h, /export const claimable = \(f: CreatorFeesJson \| null \| undefined\): f is CreatorFeesJson & \{ call: SnCallJson \} =>\s*!!f && f\.eligible && !!f\.call && !f\.pending && !\(f\.receive !== null && !f\.receive\.length\);/);
  assert.match(h, /const hash = await executeStarknet\(conn, calls\);\s*const r = await waitStarknetTx\(hash\);/);
});

test("server: tokens by creator (records + Launchy index); STARKPad v2 claims through the locker's collect", () => {
  const t = read("lib/server/starknet/creatorTokens.ts");
  assert.match(t, /\.filter\(\(l\) => sameAddress\(l\.creator, account\)\)/);
  assert.match(t, /const ly = launchyTokensOf\(account\);/);
  const c = read("lib/server/starknet/creatorFees.ts");
  assert.match(c, /const collect = info\.calls\.collect\[0\];/);
  assert.match(c, /\.\.\.\(!sh\.creatorCommunity \? \[sh\.creator\] : \[\]\), \.\.\.\(info\.tax\.bps > 0 && !sh\.taxCommunity \? \[sh\.taxReceiver\] : \[\]\)/, "only the wallets the locker pays");
  const l = read("lib/server/starknet/launchyCreators.ts");
  assert.match(l, /S\.job = snBackground\(scan\)/, "the scan runs in the background lane");
  assert.match(l, /export const LAUNCHY_FROM_BLOCK = 16_052_267;/);
  assert.match(read("app/api/starknet/creator/route.ts"), /rateLimit\(`sn:creator:\$\{callerIp\(req\)\}`, 30, 60_000\)/);
});

test("Launchy index: MemecoinCreated data -> owner, token, name, symbol", () => {
  const r = run(`
const L = await import(${JSON.stringify(WEB + "lib/server/starknet/launchyCreators.ts")});
const txt = (s) => "0x" + Buffer.from(s).toString("hex");
const row = L.parseCreated({ block_number: 19000000, data: ["0x7f9220c20f0b0990d01fbe735b4fa5748297d35e6aebb1af183e5065d0659d2", txt("Qi Coin"), txt("QI"), "0x33b2e3c9fd0803ce8000000", "0x0", "0x42ef227cd6f4bf8f22f967b5e1e166415d4bcb69cdd423678aa1da04fb4348b"] });
const bad = L.parseCreated({ data: ["0x1"] });
console.log(JSON.stringify({ row, bad, odd: L.shortText("0x00ff41") }));`);
  assert.equal(BigInt(r.row.owner), BigInt("0x7f9220c20f0b0990d01fbe735b4fa5748297d35e6aebb1af183e5065d0659d2"));
  assert.equal(BigInt(r.row.token), BigInt("0x42ef227cd6f4bf8f22f967b5e1e166415d4bcb69cdd423678aa1da04fb4348b"));
  assert.equal(r.row.name, "Qi Coin");
  assert.equal(r.row.symbol, "QI");
  assert.equal(r.row.block, 19000000);
  assert.equal(r.bad, null);
  assert.equal(r.odd, "A", "non-printable bytes dropped");
});
