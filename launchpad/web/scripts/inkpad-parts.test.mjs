// The parts of INK Launcher's pages that are fetched late, and a page that broke (lib/inkpad/parts.ts, components/inkpad/
// InkCrash.tsx): which errors mean that a part did not come, that it is waited for without a line, when the page may load itself
// anew, and what it must not claim.
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { justLoaded, noteLoading, part, partMissing, untilBack } = await import("../lib/inkpad/parts.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

const named = (name, message) => Object.assign(new Error(message), { name });
const lost = () => named("ChunkLoadError", "Failed to load chunk /launchpad/_next/static/immutable/chunks/0wlzvds-b6-hp.js from module 32600");

test("a part that did not come is told from a page that broke by itself", () => {
  for (const e of [
    lost(),
    new Error("Failed to load chunk /launchpad/_next/static/chunks/a.js from module 1: NetworkError"),
    new Error("Loading chunk 12 failed.\n(error: https://inklauncher.fun/launchpad/_next/static/chunks/12.js)"),
    new Error("Loading CSS chunk 3 failed."),
    new TypeError("Failed to fetch dynamically imported module: https://inklauncher.fun/a.js"), // Chrome
    new TypeError("error loading dynamically imported module: https://inklauncher.fun/a.js"), // Firefox
    new TypeError("Importing a module script failed."), // Safari
  ]) assert.equal(partMissing(e), true, e.message);
  for (const e of [new TypeError("Cannot read properties of undefined (reading 'map')"), new TypeError("Failed to fetch"), new Error("The node did not play the trade."), "Load failed", null, undefined, {}])
    assert.equal(partMissing(e), false, String(e?.message ?? e));
});

test("without a line a part waits for it, however long that takes, and is then asked for again", async () => {
  let asked = 0, looked = 0;
  const load = async () => { asked++; if (looked < 40) throw lost(); return "the trade box"; };
  assert.equal(await part(load, async () => ++looked >= 40, 1), "the trade box");
  assert.deepEqual([asked, looked], [2, 40], "asked for once more, when the server answers");
});

test("a part that is gone although the server answers is asked for three times, and an error of its own is not hidden", async () => {
  let asked = 0;
  await assert.rejects(part(async () => { asked++; throw lost(); }, async () => true, 1), { name: "ChunkLoadError" });
  assert.equal(asked, 3);
  asked = 0;
  await assert.rejects(part(async () => { asked++; throw new TypeError("x is not a function"); }, async () => assert.fail("no question to the server"), 1), /x is not a function/);
  assert.equal(asked, 1);
  assert.equal(await part(async () => 7, async () => assert.fail("no question to the server"), 1), 7);
});

test("the page waits for the server before it loads itself anew, and lets it be once somebody has gone on", async () => {
  let asked = 0;
  assert.equal(await untilBack(() => false, async () => ++asked >= 3, 1), true);
  assert.equal(asked, 3);
  assert.equal(await untilBack(() => true, async () => assert.fail("not asked"), 1), false);
  let left = false;
  assert.equal(await untilBack(() => left, async () => { left = true; return true; }, 1), false, "left while the server was being asked");
});

test("it loads itself anew once a minute at the most, and never where that cannot be noted", () => {
  const kept = new Map(), store = () => ({ getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); } });
  assert.equal(justLoaded(store, 1_000_000), false);
  assert.equal(noteLoading(store, 1_000_000), true);
  assert.equal(justLoaded(store, 1_000_001), true);
  assert.equal(justLoaded(store, 1_059_999), true);
  assert.equal(justLoaded(store, 1_060_000), false);
  const shut = () => { throw new Error("The operation is insecure."); };
  assert.equal(justLoaded(shut), true);
  assert.equal(noteLoading(shut), false);
});

test("both places have INK Launcher's own page, which claims nothing about the wallet and loads the page whole", () => {
  for (const f of ["app/(inkpad)/error.tsx", "app/(inkpad)/ink/error.tsx"]) {
    const t = read(f);
    assert.match(t, /^"use client";/, f);
    assert.match(t, /<InkCrash error=\{error\}/, f);
    assert.doesNotMatch(t, /reset/, `${f}: a part that failed once stays failed, however often the page is drawn`);
  }
  const page = read("components/inkpad/InkCrash.tsx");
  assert.doesNotMatch(page, /nothing was sent/i);
  assert.doesNotMatch(page, /next\/link/);
});

test("the last page of all leans on nothing that may be missing, and claims nothing about the wallet either", () => {
  for (const f of ["app/error.tsx", "app/global-error.tsx"]) {
    const t = read(f);
    assert.match(t, /^"use client";/, f);
    assert.match(t, /<InkLast error=\{error\} \/>/, f);
    assert.doesNotMatch(t, /reset|nothing was sent|className/i, f);
  }
  assert.match(read("app/global-error.tsx"), /<meta name="viewport" content="width=device-width/);
  const page = read("components/inkpad/InkLast.tsx");
  const frame = read("components/inkpad/InkPlain.tsx"), from = (t) => [...t.matchAll(/^import (?!type ).*from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(from(page), ["react", "@/lib/basePath", "@/lib/inkpad/secrets", "./InkPlain"]);
  for (const t of [frame, read("lib/inkpad/secrets.ts")]) assert.deepEqual(from(t), []); // (these two stand on their own)
  for (const t of [page, frame, read("app/not-found.tsx")]) assert.doesNotMatch(t, /nothing was sent|className|var\(--/i);
  assert.match(page, /Check your wallet first/);
  assert.match(page, /window\.location\.reload\(\)/);
  // the site's stylesheet makes every picture a block of its own, which put INK's mark at the edge
  assert.match(frame, /<svg [^>]*style=\{\{ display: "block", margin: "0 auto" \}\}/);
  // nor does the page that takes the place of the frame round INK's pages lean on that frame's look
  const crash = read("components/inkpad/InkCrash.tsx");
  assert.match(crash, /if \(bare\) return \(\s*<div role="alert" data-ink-crash=\{kind\}>\s*<InkPlain /);
  assert.doesNotMatch(crash, /InkpadTheme|ink-shell/);
});

test("every late part of INK's pages is fetched that way, the wallet's window too", () => {
  const under = (dir) => readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? under(`${dir}/${d.name}`) : /\.tsx$/.test(d.name) ? [`${dir}/${d.name}`] : []));
  let late = 0;
  for (const f of [...under("components/inkpad"), ...under("app/(inkpad)"), "components/TokenChart.tsx", "components/RewardsPanel.tsx", "components/bundle/MultiChainBundle.tsx", "components/bundle/BundleMarket.tsx"]) {
    const t = read(f);
    late += (t.match(/= dynamic\(\(\) => part\(\(\) => import\(/g) ?? []).length;
    assert.doesNotMatch(t, /= dynamic\((?!\(\) => part\(\(\) => import\()/, f);
  }
  assert.ok(late >= 27, String(late));
  const host = read("components/wallet/WalletHost.tsx");
  assert.doesNotMatch(host, /from "next\/dynamic"/);
  assert.equal((host.match(/part\(loadSheet\)/g) ?? []).length, 2);
});
