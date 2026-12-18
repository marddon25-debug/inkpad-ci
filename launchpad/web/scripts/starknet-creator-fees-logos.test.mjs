// (1) "Claim creator fees" for a Launchy-factory launch ($STARKPAD): shown only to the token's recorded creator, the
// claim pays the connected wallet (recipient = the wallet), amounts from a dry run of that exact call, "Claimed" only
// after the receipt. (2) Logos (2026-12-06 "the logos are gone"): Launchy moved its logo hosting off Supabase to its
// own asset path and the Supabase-only check dropped every one; they are accepted again and served same-origin, and
// $STARKPAD carries STARKPad's own logo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("creator fees: creator-only, pays the connected wallet, dry-run amounts, one call", () => {
  const s = read("lib/server/starknet/creatorFees.ts");
  assert.match(s, /snCall\(LAUNCHY_FACTORY, "is_memecoin"/);
  assert.match(s, /CREATOR_FEES_MS = 9_000/, "answers well inside Cloudflare's 100 s");
  assert.match(s, /boxed\(fresh, CREATOR_FEES_QUICK_MS, undefined\)/);
  assert.match(s, /\.finally\(\(\) => \{ if \(reading\.get\(k\)\?\.p === p\) reading\.delete\(k\); \}\)/, "one read per token:account at a time; its answer is kept for the next poll");
  assert.match(read("components/starknet/useCreatorFees.ts"), /\{ every: pending \|\| claimed \? 5_000 : known \? 60_000 : 15_000 \}/);
  // a major at its quote, the launched token at its pool mid (2026-12-07 audit H1: tokens.ts marketUsd)
  assert.match(s, /boxed\(marketUsd\(addr, decimals\), PRICE_MS, 0\)/);
  assert.match(s, /const eligible = isPayee\(t, account\);/);
  assert.match(s, /if \(!eligible\) return \{ token, source, creator, eligible, receive: null, usd: null, call: null \};/);
  assert.match(s, /entry_point: "withdraw_creator_fees", calldata: \[hexFelt\(BigInt\(token\)\), hexFelt\(BigInt\(account\)\)\]/);
  assert.match(s, /simulateCalls\(account, \[\.\.\.\(t\.pre \?\? \[\]\), call\]\)/); // (Qubyt's collect_fees first, dry-run with it)
  assert.match(read("lib/starknet/launchyFactory.ts"), /LAUNCHY_FACTORY = "0x03865fb40c5b7a493299323e71967656243006101e6221246eccdda2bba356c3"/);
});

test("creator fees card: hidden unless eligible, 'Claimed' only after a succeeded receipt, no other launchpad named", () => {
  const c = read("components/starknet/ClaimCreatorFees.tsx");
  assert.match(c, /if \(!address \|\| !f\?\.eligible \|\| !f\.call \|\| f\.source === "starkpad"\) return null;/);
  const h = read("components/starknet/useCreatorFees.ts");
  assert.ok(h.indexOf("const r = await waitStarknetTx(hash);") < h.indexOf("setDone("), "receipt first");
  assert.match(h, /if \(r\.state === "succeeded"\) \{\s*setDone/);
  const ui = c.slice(c.indexOf("return (\n    <div"));
  assert.doesNotMatch(ui, /launchy/i);
  assert.doesNotMatch(c, /\p{Extended_Pictographic}/u, "no emojis");
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /\{starknet && <ClaimCreatorFees token=\{d\.address\} \/>\}/);
  assert.match(read("components/owner/OwnerStarknetPanel.tsx"), /<ClaimCreatorFees token=\{STARKPAD_TOKEN\} \/>/);
});

test("logos: the new asset path is accepted, proxied same-origin; $STARKPAD uses STARKPad's own logo", async () => {
  const ext = read("lib/server/starknet/external.ts");
  const m = /const safeUrl = \(u: unknown\) => \(typeof u === "string" && \((.+)\) \? u : ""\);/.exec(ext);
  assert.ok(m, "safeUrl");
  const ok = new Function("u", `return ${m[1]};`);
  assert.equal(ok("https://starklaunchy.fun/api/assets/token-logos/sb2dd2a63005c67c88ba2f7f8163ec21784b9acea27f2c0d439378fdc85a30d95db"), true);
  assert.equal(ok("https://abc.supabase.co/storage/v1/object/public/logos/x.png"), true);
  assert.equal(ok("https://starklaunchy.fun/api/other/x"), false);
  assert.equal(ok("https://evil.example/api/assets/token-logos/abcdefgh"), false);
  assert.match(ext, /BigInt\(o\.token\) === BigInt\(STARKPAD_TOKEN\) \? \{ \.\.\.o, logo: "\/starkpad-512\.png" \}/);
  const { logoSrc } = await import("../lib/logoSrc.ts");
  assert.match(logoSrc("https://starklaunchy.fun/api/assets/token-logos/sb2dd2a63005c67c8"), /\/api\/logo\?u=https%3A%2F%2Fstarklaunchy\.fun/);
  const term = read("lib/server/terminal.ts");
  assert.match(term, /ext\?\.logo\?\.startsWith\("\/"\) \? ext\.logo : safeHttpUrl\(p\?\.info\?\.imageUrl/);
});

test("claim: wallet errors read as sentences, never 'UNKNOWN_ERROR'; the wallet API's catch-all falls back to the account once", async () => {
  const { walletError } = await import("../lib/client/walletError.ts");
  const argent = (code) => Object.assign(new Error(`An error occurred (${code})`), { code });
  assert.match(walletError(argent("UNKNOWN_ERROR")), /^Your wallet stopped before signing .* nothing was sent/);
  assert.equal(walletError(argent("USER_REFUSED_OP")), "Request rejected in your wallet");
  assert.match(walletError(new Error("Execute failed")), /nothing was sent/);
  assert.match(walletError(new Error("Timeout")), /^Your wallet didn't answer in time - nothing was sent/);
  const w = read("lib/client/communityWallets.ts");
  const ex = w.slice(w.indexOf("export async function executeStarknet("), w.indexOf("export async function declareStarknet("));
  assert.match(ex, /if \(!isWalletUnknownError\(e\) \|\| !acct\?\.execute\) throw e;\s*res = await legacy\(\);/);
  assert.match(ex, /contract_address: padFelt\(x\.contract_address\)/);
  assert.match(read("components/starknet/useCreatorFees.ts"), /\/rejected in your wallet\|abort\/i\.test\(m\) \? "Cancelled\." : m/);
});

test("server: background RPC (indexer, quote warmer) never takes a person's slot", () => {
  const rpc = read("lib/server/starknet/rpc.ts");
  assert.match(rpc, /export const BG_MAX = 6;/);
  assert.match(rpc, /else if \(waiting\.length\) w = waiting\.shift\(\);/, "past its reserve, a freed slot goes to a person first");
  assert.match(read("lib/server/tradeIndexer.ts"), /void snBackground\(\(\) => runStream\(st\)\)/);
  assert.match(read("lib/server/starknet/quoteWarm.ts"), /snBackground\(\(\) => warmQuotes\(\)\)/);
});

test("rpcSlot: with 20 background calls queued, a person's call starts at the next free slot", async () => {
  const { execFileSync } = await import("node:child_process");
  const WEB = new URL("../", import.meta.url).pathname;
  const probe = `
const R = await import(${JSON.stringify(WEB + "lib/server/starknet/rpc.ts")});
const order = []; let maxBg = 0, bgNow = 0;
const job = (tag, ms) => R.rpcSlot(async () => { if (tag === "bg") maxBg = Math.max(maxBg, ++bgNow); await new Promise((r) => setTimeout(r, ms)); if (tag === "bg") bgNow--; order.push(tag); });
const bg = Array.from({ length: 20 }, () => R.snBackground(() => job("bg", 30)));
await new Promise((r) => setTimeout(r, 5));
const t0 = Date.now(); await job("fg", 1); const fgMs = Date.now() - t0;
await Promise.all(bg);
console.log(JSON.stringify({ maxBg, fgMs, fgAt: order.indexOf("fg") }));`;
  const r = JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } }).trim().split("\n").at(-1));
  assert.equal(r.maxBg, 6, "background holds at most BG_MAX slots");
  assert.ok(r.fgMs < 25, `the person's call did not wait for background work: ${r.fgMs} ms`);
});
