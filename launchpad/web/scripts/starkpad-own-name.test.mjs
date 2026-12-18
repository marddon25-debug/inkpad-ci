// STARKPad is its own product: the UniPad name never shows on it (owner 2026-12-08). This pins every place it used
// to: wallet signature prompts, the sign-in sentence, the update bar, the blocked-wallet notice, search, the tools'
// fee lines, saved wallet files, alerts, llms.txt, the 404 page and other chains' terminal pages on its domain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { register, createRequire } from "node:module";
import vm from "node:vm";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const root = new URL("../", import.meta.url);
const src = (p) => readFileSync(new URL(p, root), "utf8");
const S = await import("../lib/site.ts");

test("the name a page shows: STARKPad on its hosts and on every /starknet page", () => {
  assert.equal(S.siteNameFor("starkpad.fun", "/launchpad/terminal/0xabc"), "STARKPad");
  assert.equal(S.siteNameFor("www.starkpad.fun", "/"), "STARKPad");
  assert.equal(S.siteNameFor("starkpad.unipad.club", "/launchpad/starknet"), "STARKPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/starknet/referrals"), "STARKPad");
  assert.equal(S.siteNameFor("127.0.0.1:3991", "/launchpad/starknet?tab=bridge"), "STARKPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/tools"), "UniPad");
  assert.equal(S.siteNameFor("unipad.club", "/launchpad/starknetx"), "UniPad");
  assert.equal(S.siteNameFor("elysium.unipad.club", "/launchpad/chain/elysium-mainnet"), "ElysPad");
  assert.equal(S.siteNameFor(null, null), "UniPad");
  assert.equal(S.siteNameHere(), "UniPad", "no location on the server");
});

test("wallet signature prompts carry STARKPad's name; the old name still verifies on the server", async () => {
  const C = await import("../lib/starknet/conditions.ts");
  const M = await import("../lib/starknet/comments.ts");
  const R = await import("../lib/starknet/referral.ts");
  const maker = "0x" + "1".repeat(64);
  assert.equal(C.snCondAuthTypedData(maker, 1).domain.name, "STARKPad orders");
  assert.equal(C.snCondAuthTypedData(maker, 1, C.SN_ORDERS_DOMAIN_LEGACY).domain.name, "UniPad orders");
  assert.equal(M.snCommentTypedData({ token: maker, text: "gm", at: 1, wallet: maker }).domain.name, "STARKPad comments");
  assert.equal(M.snCommentTypedData({ token: maker, text: "gm", at: 1, wallet: maker }, M.SN_COMMENTS_DOMAIN_LEGACY).domain.name, "UniPad comments");
  assert.equal(R.snReferralBindTypedData(maker, maker).domain.name, "STARKPad referrals");
  assert.equal(R.snReferralBindTypedData(maker, maker, R.SN_REFERRALS_DOMAIN_LEGACY).domain.name, "UniPad referrals");
  const evm = "0x" + "a".repeat(40);
  assert.match(R.snPayoutMessage(evm, maker, 5), /^STARKPad: Starknet referral payouts\n/);
  assert.match(R.snPayoutMessage(evm, maker, 5, R.SN_PAYOUT_TITLE_LEGACY), /^UniPad: Starknet referral payouts\n/);
  // every name fits a Cairo short string
  for (const n of [C.SN_ORDERS_DOMAIN, M.SN_COMMENTS_DOMAIN, R.SN_REFERRALS_DOMAIN]) assert.ok(n.length <= 31);
  // the server tries the new name, then the old one, so an open tab or a saved session keeps working
  assert.match(src("lib/server/starknet/conditions.ts"), /if \(ok === false\) ok = await verifyStarknetTyped\(maker, snCondAuthTypedData\(maker, exp, SN_ORDERS_DOMAIN_LEGACY\)/);
  assert.match(src("app/api/comments/route.ts"), /if \(v === false\) v = await verifyStarknetTyped\(snAuthor, snCommentTypedData\(fields, SN_COMMENTS_DOMAIN_LEGACY\)/);
  const refs = src("lib/server/starknet/referrals.ts");
  assert.match(refs, /snPayoutMessage\(ref, to, at, SN_PAYOUT_TITLE_LEGACY\)/);
  assert.match(refs, /if \(v === false\) v = await verifyStarknetTyped\(trader, snReferralBindTypedData\(trader, ref, SN_REFERRALS_DOMAIN_LEGACY\)/);
});

test("the sign-in sentence: STARKPad's on STARKPad (claim b), unchanged for every earlier token", async () => {
  const A = await import("../lib/account/core.ts");
  const now = Date.now();
  const base = { a: "0x" + "b".repeat(40), iat: now, exp: now + 3_600_000, n: "abcdef0123456789" };
  const sp = A.sessionMessage({ ...base, d: "starkpad.fun", b: "sp" });
  assert.match(sp, /^starkpad\.fun wants you to sign in/);
  assert.match(sp, /Sign in to STARKPad\. .* your STARKPad profile/);
  assert.doesNotMatch(sp, /UniPad/);
  // a token signed before the change (no b) rebuilds the exact old text, so it keeps verifying
  assert.match(A.sessionMessage({ ...base, d: "starkpad.fun" }), /Sign in to UniPad\. /);
  assert.match(A.sessionMessage({ ...base, d: "unipad.club" }), /Sign in to UniPad\. /);
  const sig = "0x" + "c".repeat(130);
  assert.deepEqual(A.decodeSession(A.encodeSession({ ...base, d: "starkpad.fun", b: "sp" }, sig), now)?.claims, { ...base, d: "starkpad.fun", b: "sp" });
  assert.deepEqual(A.decodeSession(A.encodeSession({ ...base, d: "unipad.club" }, sig), now)?.claims, { ...base, d: "unipad.club" });
  assert.equal(A.decodeSession(A.encodeSession({ ...base, d: "starkpad.fun", b: "xx" }, sig), now), null, "an unknown marker is refused");
  assert.match(src("lib/client/account.ts"), /isStarkpadHost\(window\.location\.hostname\) \? \(\{ b: "sp" \}/);
});

test("shared widgets name the site they are on", () => {
  const brand = src("components/starknet/brand.tsx");
  assert.match(brand, /export function useSiteName\(\): string/);
  assert.match(brand, /useSyncExternalStore\(never, siteNameHere, \(\) => BRAND\)/, "server and first client render agree");
  for (const [file, needle] of [
    ["components/UpdateWatcher.tsx", "A new version of {site} is live."],
    ["components/wallet/CompromisedGuard.tsx", "This wallet is blocked on {site}"],
    ["components/SearchPalette.tsx", "tokens not launched on {site}"],
    ["components/tools/StarknetTools.tsx", "Fees: {site} takes nothing."],
  ]) {
    const s = src(file);
    assert.ok(s.includes("useSiteName()"), `${file} asks for the site's name`);
    assert.ok(s.includes(needle), `${file}: ${needle}`);
  }
  // the wallet menu's P&L card is UniPad's EVM trades and links to UniPad's portfolio: not on STARKPad
  assert.match(src("components/MyPnl.tsx"), /if \(s\.state === "off" \|\| site === "STARKPad"\) return null;/);
  // a search hit from another site's launchpad is not badged as STARKPad's
  assert.match(src("components/SearchPalette.tsx"), /h\.ours && \(site !== "STARKPad" \|\| h\.chain === "starknet"\)/);
});

test("STARKPad's own pages and code show no UniPad name", () => {
  const walk = (dir) => readdirSync(new URL(dir, root)).flatMap((f) => {
    const p = `${dir}/${f}`;
    return statSync(new URL(p, root)).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
  const offenders = [];
  for (const f of [...walk("app/(site)/starknet"), ...walk("components/starknet"), ...walk("lib/starknet")]) {
    let block = false;
    for (const [i, line] of src(f).split("\n").entries()) {
      const t = line.trim();
      if (block) { if (t.includes("*/")) block = false; continue; }
      if (t.startsWith("/*") || t.startsWith("{/*")) { if (!t.includes("*/")) block = true; continue; }
      if (t.startsWith("//") || t.startsWith("*")) continue;
      const code = line.replace(/\{\/\*.*?\*\/\}/g, "").replace(/\s\/\/\s.*$/, "");
      // the only UniPad wording left is what an older signature carried, kept so it still verifies
      if (/UniPad/.test(code) && !/_LEGACY\b/.test(code)) offenders.push(`${f}:${i + 1}: ${t.slice(0, 90)}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.doesNotMatch(src("lib/whitepaper.ts").split("\n").filter((l) => /key: "sn-/.test(l)).join("\n"), /UniPad/, "the Starknet rows of the fee table");
});

test("a wallet file saved on STARKPad names no other site; files saved before still open", async () => {
  const G = await import("../lib/starknet/walletGen.ts");
  const rows = G.snWallets("0x" + "11".repeat(32), 0, 2);
  const file = await G.encryptWallets(rows, "correct horse battery");
  assert.equal(file.kind, "starknet-wallets");
  assert.doesNotMatch(JSON.stringify(file), /unipad/i);
  assert.deepEqual((await G.decryptWallets(file, "correct horse battery")).map((w) => w.address), rows.map((w) => w.address));
  const old = { ...file, kind: "unipad-starknet-wallets" };
  assert.deepEqual((await G.decryptWallets(old, "correct horse battery")).map((w) => w.address), rows.map((w) => w.address));
  await assert.rejects(G.decryptWallets({ ...file, kind: "something-else" }, "correct horse battery"), /Not a Starknet wallet file saved from this app\./);
  assert.match(src("components/tools/StarknetTools.tsx"), /download\("starknet-wallets\.json"/);
});

test("alerts: STARKPad's name and mark on STARKPad's hosts, UniPad's elsewhere", () => {
  const run = (hostname) => {
    const handlers = {}; const shown = [];
    const self = { location: { hostname, origin: `https://${hostname}` }, addEventListener: (k, fn) => { handlers[k] = fn; }, registration: { showNotification: (title, o) => { shown.push({ title, ...o }); return Promise.resolve(); } } };
    vm.runInNewContext(src("public/unipad-sw.js"), { self, URL });
    handlers.push({ data: { json: () => ({ body: "TP hit" }) }, waitUntil: () => {} });
    return shown[0];
  };
  const sp = run("starkpad.fun");
  assert.equal(sp.title, "STARKPad alert");
  assert.equal(sp.icon, "/launchpad/starkpad-180.png");
  assert.equal(sp.badge, "/launchpad/starkpad-32.png");
  const up = run("unipad.club");
  assert.equal(up.title, "UniPad alert");
  assert.equal(up.icon, "/launchpad/unipad-180.png");
  assert.match(src("lib/client/push.ts"), /siteNameHere\(\) === "STARKPad" \? "\/starkpad-180\.png" : "\/unipad-180\.png"/);
});

test("STARKPad's domain: its own llms.txt, no shared 404 page, no other chain's terminal, no other site's files", async () => {
  process.env.NEXT_PUBLIC_BASE_PATH = "/launchpad";
  const cfg = createRequire(import.meta.url)("../next.config.js");
  const redirects = await cfg.redirects();
  const rewrites = await cfg.rewrites();
  const onStarkpad = (r) => (r.has ?? []).some((h) => h.type === "host" && new RegExp(`^(?:${h.value})$`).test("starkpad.fun"));
  const re = (source) => new RegExp("^" + source.replace(/\/:[a-z]+\((.*)\)$/s, "/($1)").replace(/\/:addr$/, "/[^/]+") + "$");

  const llms = src("public/starkpad-llms.txt");
  assert.match(llms, /^# STARKPad\n/);
  assert.doesNotMatch(llms, /unipad/i);
  for (const source of ["/llms.txt", "/llms-full.txt"]) {
    const r = rewrites.beforeFiles.find((x) => x.source === source);
    assert.ok(r && onStarkpad(r) && r.destination === "/starkpad-llms.txt", source);
  }

  // nothing matched -> STARKPad's home (API and build files keep their own 404)
  assert.equal(rewrites.fallback.length, 1);
  const fb = rewrites.fallback[0];
  assert.ok(onStarkpad(fb) && fb.destination === "/starknet");
  assert.ok(re(fb.source).test("/starknet/nope") && re(fb.source).test("/terminal/a/b") && re(fb.source).test("/manifest.json"));
  assert.ok(!re(fb.source).test("/api/nope") && !re(fb.source).test("/_next/static/x.js"));
  assert.match(src("app/api/[...missing]/route.ts"), /NextResponse\.json\(\{ error: "not found" \}, \{ status: 404/);

  // outside the basePath: the LAST rule, so /docs, /robots.txt, /favicon.ico and the rest keep their own
  const last = redirects.at(-1);
  assert.ok(onStarkpad(last) && last.basePath === false && last.destination === "/launchpad/starknet");
  assert.ok(re(last.source).test("/foo") && re(last.source).test("/foo/bar.png"));
  assert.ok(!re(last.source).test("/launchpad") && !re(last.source).test("/launchpad/starknet") && !re(last.source).test("/.well-known/x"));

  // the terminal on STARKPad's domain is Starknet's only
  const term = redirects.filter((r) => onStarkpad(r) && r.source.startsWith("/terminal/:addr") && r.destination === "/starknet");
  const byChain = term.find((r) => (r.has ?? []).some((h) => h.type === "query" && h.key === "chain"));
  const chainRe = new RegExp(`^(?:${byChain.has.find((h) => h.type === "query").value})$`);
  assert.ok(chainRe.test("arc-mainnet") && chainRe.test("solana") && !chainRe.test("starknet"));
  const byAddr = term.find((r) => r.source !== "/terminal/:addr");
  const sn = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
  assert.ok(re(byAddr.source).test("/terminal/0x3600000000000000000000000000000000000000"), "an EVM address is not STARKPad's");
  assert.ok(re(byAddr.source).test("/terminal/So11111111111111111111111111111111111111112"));
  assert.ok(!re(byAddr.source).test(`/terminal/${sn}`), "a Starknet address stays");

  // the other site's image files, but never the alerts service worker browsers already hold
  const files = redirects.find((r) => onStarkpad(r) && r.source.startsWith("/:file(unipad-"));
  assert.ok(re(files.source).test("/unipad-og.png") && re(files.source).test("/unipad-180.png"));
  assert.ok(!re(files.source).test("/unipad-sw.js") && !re(files.source).test("/starkpad-512.png"));
});

test("the bundle wallets' seed prompt is NOT renamed: it derives the wallets, a new name would lose them", () => {
  assert.match(src("lib/client/starknetBundleSeed.ts"), /domain: \{ name: "UniPad bundle", version: "1"/);
});
